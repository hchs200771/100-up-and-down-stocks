/**
 * 查每檔持股的公司與產業近況，寫到 data/holdings-news-latest.json（私人檔，不進版控）。
 * 同一交易日查過的不重查，所以可以先跑一次、持倉更新後再跑一次補新買的。
 * 用法：npx tsx scripts/build-holdings-news.ts [--date YYYY-MM-DD] [--force]
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { addDays, checkNews, newsPrompt, newsSchema, profilePrompt, profileSchema, sinceOf, targetsOf, type HoldingNews, type HoldingsNewsFile, type Profile, type Snippet, type Target } from "./lib/holdings-news";
import { shortDecimals } from "./lib/short-decimals.mjs";
import { claudeStructured } from "./lib/theme-tagger";
import { logUsage } from "./lib/token-usage.mjs";

const OUT = "data/holdings-news-latest.json", MODEL = "sonnet", QUICK_MODEL = "haiku", FULL_EVERY_DAYS = 7, PARALLEL = 7, TIMEOUT = 300_000;
const read = <T>(file: string): T | null => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as T : null;

/** 從本站的盤後報告、KOL、法說會、券商觀點找出提到這檔或同產業的段落；別人家法說會常先透露競爭變化。 */
export function localSnippets(t: Target, p: Profile, date: string, root = "data"): Snippet[] {
  const words = [t.name, ...(/^\d/.test(t.code) ? [] : [t.code]), ...p.keywords].filter((w) => w.length >= 2);
  const at = (s: string) => Math.min(...words.map((w) => s.indexOf(w)).filter((i) => i >= 0));
  const cut = (s: string) => s.slice(Math.max(0, at(s) - 80), at(s) + 240).replace(/\s+/g, " ");
  const hit = (s?: string) => !!s && Number.isFinite(at(s));
  const files = (dir: string, from: string) => existsSync(`${root}/${dir}`) ? readdirSync(`${root}/${dir}`).filter((f) => f.endsWith(".json") && f >= from) : [];
  const day = (d: string) => d.slice(5).replace("-", "/");
  const reports: Snippet[] = [], confs: Snippet[] = [], views: Snippet[] = [];
  for (const f of files("analysis-history", addDays(date, -21))) {
    const d = f.slice(0, 10), r = read<any>(`${root}/analysis-history/${f}`);
    if (d > date) continue;
    for (const g of [...r.gainers ?? [], ...r.losers ?? []]) if (hit(g.story)) reports.push({ date: d, source: `本站 ${day(d)} 盤後報告`, text: cut(g.story) });
    for (const k of r.kol?.items ?? []) if (hit(k.insight)) reports.push({ date: d, source: `本站 ${day(d)} KOL 重點`, text: cut(k.insight) });
  }
  for (const f of files("investor-conf-history", addDays(date, -60).slice(0, 7))) for (const c of Object.values(read<any>(`${root}/investor-conf-history/${f}`) ?? {}) as any[]) {
    if (!c?.analysis || c.date > date || c.date < addDays(date, -60)) continue;
    const a = c.analysis, text = [a.headline, a.reason, a.guidance, ...a.drivers ?? [], ...a.risks ?? []].filter(Boolean).join("；");
    if (c.code === t.code || hit(text)) confs.push({ date: c.date, source: `${c.name} ${day(c.date)} 法說會`, text: c.code === t.code ? text.slice(0, 500) : cut(text) });
  }
  for (const v of read<any>(`${root}/broker-views-latest.json`)?.items ?? []) {
    if (v.date > date || v.date < addDays(date, -45) || !v.digest) continue;
    const text = [...v.digest.points, v.digest.risk].filter(Boolean).join("；");
    if (v.code === t.code || hit(text)) views.push({ date: v.date, source: `${v.broker ?? "券商"} ${day(v.date)} 對${v.name}的觀點`, text: text.slice(0, 300) });
  }
  const newest = (s: Snippet[], n: number) => s.sort((a, b) => b.date.localeCompare(a.date)).slice(0, n);
  return [...newest(reports, 12), ...newest(confs, 10), ...newest(views, 6)];
}

/** 用 stream-json 才看得到實際的搜尋結果，拿來核對網址與數字。 */
function askWeb(prompt: string, code: string, model: string): Promise<{ value: unknown; seen: string }> {
  return new Promise((ok, fail) => {
    const tools = "WebSearch,WebFetch";
    const child = spawn("claude", ["-p", "--model", model, "--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands", "--tools", tools, "--allowedTools", tools,
      "--output-format", "stream-json", "--verbose", "--json-schema", JSON.stringify(newsSchema)], { cwd: tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); fail(new Error("逾時（300 秒）")); }, TIMEOUT);
    child.stdout.setEncoding("utf8").on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { err = (err + c).slice(-500); });
    child.on("error", (e) => { clearTimeout(timer); fail(e); });
    child.stdin.on("error", () => {});
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const events = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
        const result = events.filter((e) => e.type === "result").at(-1);
        if (!result || result.is_error || !result.structured_output) throw new Error(`沒有結果 ${err || (result?.result ?? "")}`.slice(0, 300));
        logUsage(JSON.stringify(result), `holdings-news-${code}`, model);
        const texts: string[] = [];
        for (const e of events) if (e.type === "user") for (const c of Array.isArray(e.message?.content) ? e.message.content : []) if (c.type === "tool_result") texts.push(typeof c.content === "string" ? c.content : (c.content ?? []).map((x: any) => x.text ?? "").join("\n"));
        // WebFetch 的結果不含網址，從呼叫參數補；只補抓成功的
        const failed = new Set(events.flatMap((e) => e.type === "user" && Array.isArray(e.message?.content) ? e.message.content.filter((c: any) => c.is_error).map((c: any) => c.tool_use_id) : []));
        for (const e of events) if (e.type === "assistant") for (const c of e.message?.content ?? []) if (c.type === "tool_use" && c.name === "WebFetch" && !failed.has(c.id)) texts.push(String(c.input?.url ?? ""));
        ok({ value: result.structured_output, seen: texts.join("\n") });
      } catch (e) { fail(e); }
    });
    child.stdin.end(shortDecimals(prompt));
  });
}

export async function buildHoldingsNews(targets: Target[], date: string, today: string, previous: HoldingsNewsFile | null, force = false, save: (f: HoldingsNewsFile) => void = () => {}): Promise<HoldingsNewsFile> {
  const old = new Map((previous?.items ?? []).map((i) => [i.code, i])), done = new Map<string, HoldingNews>();
  const todo = targets.filter((t) => force || old.get(t.code)?.checked !== date);
  const current = () => ({ date, items: targets.flatMap((t) => done.get(t.code) ?? old.get(t.code) ?? []) });
  const profiles = new Map<string, Profile>([...old.values()].map((i) => [i.code, i.profile]));
  const unknown = todo.filter((t) => !profiles.has(t.code));
  if (unknown.length) {
    const rows = await claudeStructured(profilePrompt(unknown), { type: "object", additionalProperties: false, required: ["items"], properties: { items: { type: "array", items: profileSchema } } }, "items", MODEL) as (Profile & { code: string })[];
    for (const { code, industry, keywords } of rows) profiles.set(code, { industry, keywords });
  }
  const queue = [...todo];
  const work = async () => {
    for (let t = queue.shift(); t; t = queue.shift()) {
      const started = Date.now(), before = old.get(t.code), profile = profiles.get(t.code) ?? { industry: t.name, keywords: [] };
      try {
        const since = before?.checked === date ? before.since : sinceOf(date, before?.checked), snippets = localSnippets(t, profile, date);
        const ask = async (quick: boolean) => {
          const { value, seen } = await askWeb(newsPrompt(t, profile, date, today, since, snippets, before, quick), t.code, quick ? QUICK_MODEL : MODEL);
          const checked = checkNews(value, { target: t, profile, date, today, since, seen, snippets, old: before });
          return { ...checked, item: { ...checked.item, full: quick ? before!.full ?? before!.checked : date } };
        };
        // 平日用便宜的模型巡查；新持股、滿 7 天、或巡查認為結論變了，才用較強的模型完整查
        const quick = !force && !!before && addDays(before.full ?? before.checked, FULL_EVERY_DAYS) > date;
        let result = await ask(quick);
        if (quick && result.item.thesis !== before!.thesis) result = await ask(false);
        const { item, dropped } = result;
        for (const d of dropped) console.warn(`[持股近況] ${t.name} 不採用：${d}`);
        done.set(t.code, item);
        save(current());
        console.log(`[持股近況] ${t.name}：${item.thesis}（${item.full === date ? "完整" : "巡查"}），新聞 ${item.company.news.length + item.industry.news.length} 則（${Math.round((Date.now() - started) / 1000)} 秒）`);
      } catch (e) {
        // 用量到上限時，後面的也會失敗，不再送
        if (/hit your .*limit/i.test((e as Error).message)) queue.length = 0;
        console.warn(`[持股近況] [warn] ${t.name} 查詢失敗，${before ? `沿用 ${before.checked} 的內容` : "這次沒有內容"}：${(e as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, work));
  return current();
}

async function main() {
  const arg = (name: string) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
  const review = read<any>("data/trade-review-latest.json"), tech = read<any>("data/holdings-tech-latest.json");
  const date = arg("--date") ?? [review?.date, tech?.date].filter(Boolean).sort().at(-1);
  if (!date) throw new Error("沒有持倉資料，先寫 data/trade-review-latest.json");
  // 檢討檔含美股；技術檔可能先有今天新買的台股
  const targets = targetsOf([...review?.holdings ?? [], ...(tech?.date > (review?.date ?? "") ? tech.holdings.map((h: any) => ({ code: h.code, name: h.name, side: h.direction })) : [])]);
  const save = (f: HoldingsNewsFile) => { writeFileSync(`${OUT}.tmp`, JSON.stringify(f, null, 1), { mode: 0o600 }); renameSync(`${OUT}.tmp`, OUT); };
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Taipei" });
  const result = await buildHoldingsNews(targets, date, today, read(OUT), process.argv.includes("--force"), save);
  save(result);
  const changed = result.items.filter((i) => i.thesis !== "holds");
  console.log(`[持股近況] ${date}：${result.items.filter((i) => i.checked === date).length}/${targets.length} 檔已更新；有不利變化 ${changed.length} 檔`);
  for (const i of changed) console.log(`- ${i.name}（${i.thesis}）：${i.why}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(`[持股近況] ${(e as Error).message}`); process.exitCode = 1; });
