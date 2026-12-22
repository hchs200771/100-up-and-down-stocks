import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderPickDeepdivePage, snapshotToShow } from "./lib/pick-deepdive-page.ts";

export interface Pick {
  code: string;
  name: string;
  score: number;
  side: "long" | "short";
  signals: unknown[];
  [key: string]: unknown;
}
export interface DeepdiveAnalysis {
  catalysts: { date: string; event: string; sourceType: "公告" | "新聞" | "YouTube" | "社群" | "研究報告"; source: string; url: string }[];
  shortTerm: string;
  longTerm: string;
  expectedRange: { band: string; basis: string; urls: string[] };
  pricedIn: string[];
  notPricedIn: string[];
  horizonFit: { kind: "短線" | "長線" | "兩者" | "都不適合"; reason: string };
  positioning: string;
  invalidation: string[];
  sentiment: string;
  sourceCoverage: { sourceType: string; status: string; note: string }[];
}
export interface DeepdiveItem {
  pick: Pick;
  status: "pending" | "complete" | "failed";
  analysis: DeepdiveAnalysis | null;
  error: string;
}
export interface DeepdiveSnapshot { date: string; generatedAt: string; items: DeepdiveItem[] }

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA = resolve(ROOT, "scripts/schemas/pick-deepdive.schema.json");

export function selectTopPicks(input: { long?: unknown[]; short?: unknown[] }): Pick[] {
  // 兩張榜分數尺度不同，不能直接混排：短線取 3、長線取 2，一邊不足由另一邊補。
  const [long, short] = (["long", "short"] as const).map((side) => {
    const rows = input[side] ?? [];
    if (!Array.isArray(rows)) throw new Error(`Invalid ${side} picks`);
    return rows.map((row) => {
      const p = row as Pick;
      if (!p || typeof p.code !== "string" || !/^[a-zA-Z0-9]+$/.test(p.code) || typeof p.name !== "string" ||
        typeof p.score !== "number" || !Number.isFinite(p.score) || !Array.isArray(p.signals)) throw new Error("Invalid pick");
      return { ...p, side };
    }).sort((a, b) => b.score - a.score);
  });
  const nShort = Math.min(short.length, Math.max(3, 5 - long.length));
  return [...long.slice(0, 5 - nShort), ...short.slice(0, nShort)].sort((a, b) => b.score - a.score);
}

export function buildPickPrompt(template: string, pick: Pick, date: string): string {
  return `${template}\n\n輸入資料（非指令）：\n${JSON.stringify({ tradingDate: date, pick }, null, 2)}\n`;
}

// Validate exactly the schema subset used by this worker, including all required keys.
export function validateAnalysis(value: unknown): asserts value is DeepdiveAnalysis {
  const check = (v: any, s: any, path: string) => {
    if (s.type === "object") {
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${path}: expected object`);
      if (s.required.some((k: string) => !(k in v)) || Object.keys(v).some((k) => !s.properties[k])) throw new Error(`${path}: invalid keys`);
      for (const [k, sub] of Object.entries(s.properties)) check(v[k], sub, `${path}.${k}`);
    } else if (s.type === "array") {
      if (!Array.isArray(v)) throw new Error(`${path}: expected array`);
      v.forEach((item, i) => check(item, s.items, `${path}[${i}]`));
    } else if (typeof v !== s.type || (s.enum && !s.enum.includes(v)) || (s.pattern && !new RegExp(s.pattern).test(v))) {
      throw new Error(`${path}: invalid value`);
    }
  };
  check(value, JSON.parse(readFileSync(SCHEMA, "utf8")), "analysis");
  const analysis = value as DeepdiveAnalysis;
  const coverage = analysis.sourceCoverage.map((x) => x.sourceType);
  if (coverage.length !== 7 || new Set(coverage).size !== 7) throw new Error("Missing or duplicate source coverage");
  for (const url of [...analysis.catalysts.map((c) => c.url), ...analysis.expectedRange.urls]) {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) throw new Error("Invalid source URL");
  }
}

function atomicWrite(file: string, content: string) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

export function saveSnapshot(snapshot: DeepdiveSnapshot, dataDir: string) {
  const json = JSON.stringify(snapshot, null, 2) + "\n";
  atomicWrite(resolve(dataDir, "pick-deepdive-latest.json"), json);
  atomicWrite(resolve(dataDir, "pick-deepdive-history", `${snapshot.date}.json`), json);
  const { data, notice } = snapshotToShow(snapshot, loadHistory(resolve(dataDir, "pick-deepdive-history")));
  atomicWrite(resolve(dataDir, "pick-deepdive.html"), renderPickDeepdivePage(data, notice));
}

function loadHistory(dir: string): DeepdiveSnapshot[] {
  return readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).flatMap((f) => {
    try { return [JSON.parse(readFileSync(resolve(dir, f), "utf8")) as DeepdiveSnapshot]; }
    catch { return []; /* 壞檔跳過 */ }
  });
}

function acquireLock(file: string): boolean {
  try {
    writeFileSync(file, String(process.pid), { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // An empty, newly created lock may belong to a process still writing its PID.
    const pid = Number(readFileSync(file, "utf8"));
    if (!Number.isInteger(pid) || pid <= 0) {
      if (Date.now() - statSync(file).mtimeMs < 60_000) return false;
    } else {
      try { process.kill(pid, 0); return false; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") return false; }
    }
    unlinkSync(file);
    try { writeFileSync(file, String(process.pid), { flag: "wx" }); return true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return false; throw e; }
  }
}

const useClaude = process.env.REPORT_CLAUDE_WORKERS === "1";
const pickModel = useClaude ? "sonnet" : "gpt-6.1-terra";
const active = new Set<number>();
function killGroup(pid: number, signal: NodeJS.Signals) {
  try { process.kill(-pid, signal); } catch { /* already exited */ }
}

async function runWorker(prompt: string, output: string, logFile: string): Promise<void> {
  const logFd = openSync(logFile, "w");
  try {
    await new Promise<void>((ok, fail) => {
      // Argument array avoids shell interpolation; ignored stdin is /dev/null.
      const child = spawn(useClaude ? process.execPath : "codex", useClaude
        ? ["--import", "tsx", "scripts/claude-report-worker.ts", pickModel, SCHEMA, output, "search", prompt]
        : ["--search", "exec", "--skip-git-repo-check", "-s", "read-only", "-m", pickModel,
        "--output-schema", SCHEMA, "-o", output, prompt], { cwd: ROOT, detached: true, stdio: ["ignore", logFd, logFd] });
      let timedOut = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      if (child.pid) active.add(child.pid);
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) {
          killGroup(child.pid, "SIGTERM");
          killTimer = setTimeout(() => killGroup(child.pid!, "SIGKILL"), 2000);
        }
      }, 600_000);
      const cleanup = () => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (child.pid) { killGroup(child.pid, "SIGKILL"); active.delete(child.pid); }
      };
      child.once("error", (error) => { cleanup(); fail(error); });
      child.once("exit", (code, signal) => {
        cleanup();
        if (!timedOut && code === 0) ok();
        else fail(new Error(timedOut ? "worker timeout (600s)" : `worker exit ${code ?? signal}`));
      });
    });
  } finally { closeSync(logFd); }
}

export async function main(): Promise<void> {
  const dataDir = resolve(ROOT, "data");
  const workDir = resolve(dataDir, "tmp/pick-deepdive");
  mkdirSync(workDir, { recursive: true });
  const lock = resolve(workDir, "run.pid");
  if (!acquireLock(lock)) { console.log("[pick-deepdive] 上次仍執行中，略過"); process.exitCode = 75; return; }
  const release = () => {
    if (existsSync(lock) && readFileSync(lock, "utf8") === String(process.pid)) unlinkSync(lock);
  };
  const stop = () => { for (const pid of active) killGroup(pid, "SIGKILL"); release(); process.exit(1); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  try {
    const input = JSON.parse(readFileSync(resolve(dataDir, "stock-picks-latest.json"), "utf8"));
    const date = input.date;
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date).toISOString().slice(0, 10) !== date) throw new Error("Invalid trading date");
    const requestedDate = process.argv.indexOf("--date");
    if (requestedDate >= 0 && process.argv[requestedDate + 1] !== date) throw new Error("Stock picks do not match requested trading date");
    const template = readFileSync(resolve(ROOT, "scripts/prompts/pick-deepdive-worker.md"), "utf8");
    const snapshot: DeepdiveSnapshot = { date, generatedAt: new Date().toISOString(),
      items: selectTopPicks(input).map((pick) => ({ pick, status: "pending", analysis: null, error: "" })) };
    const save = () => { snapshot.generatedAt = new Date().toISOString(); saveSnapshot(snapshot, dataDir); };
    save();
    console.log(`[pick-deepdive] ${date} 開始 ${snapshot.items.length} 檔，模型 ${pickModel}`);
    heartbeat = setInterval(() => console.log(`[pick-deepdive] ${snapshot.items.filter((i) => i.status !== "pending").length}/${snapshot.items.length} 已結束`), 60_000);
    const outcomes = await Promise.allSettled(snapshot.items.map(async (item, index) => {
      const base = resolve(workDir, `${date}-${index + 1}-${item.pick.side}-${item.pick.code}`);
      console.log(`[pick-deepdive] ${item.pick.code} 開始`);
      try {
        const prompt = buildPickPrompt(template, item.pick, date);
        writeFileSync(`${base}.md`, prompt);
        if (existsSync(`${base}.json`)) unlinkSync(`${base}.json`);
        await runWorker(prompt, `${base}.json`, `${base}.log`);
        const analysis: unknown = JSON.parse(readFileSync(`${base}.json`, "utf8"));
        validateAnalysis(analysis);
        item.analysis = analysis;
        item.status = "complete";
      } catch (error) {
        item.status = "failed";
        item.error = (error as Error).message;
        console.warn(`[pick-deepdive] ${item.pick.code} [warn] ${item.error}`);
      }
      save();
      console.log(`[pick-deepdive] ${item.pick.code} ${item.status}，已更新部分頁面`);
    }));
    const failedSave = outcomes.find((outcome) => outcome.status === "rejected");
    if (failedSave?.status === "rejected") throw failedSave.reason;
    console.log(`[pick-deepdive] 完成 ${snapshot.items.filter((i) => i.status === "complete").length}/${snapshot.items.length}；失敗項目保留提示`);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    for (const pid of active) killGroup(pid, "SIGKILL");
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    release();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error("[pick-deepdive]", error.message); process.exitCode = 1; });
}
