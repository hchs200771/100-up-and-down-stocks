import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deriveTradingDate } from "../scripts/fetch-market-data.ts";
import { isCompleteDay, localCloseDates, localCloses } from "../scripts/lib/twse-closes.ts";

const temp = (use: (root: string) => void) => {
  const root = mkdtempSync(join(tmpdir(), "portable-"));
  try { use(root); } finally { rmSync(root, { recursive: true, force: true }); }
};

test("two markets on different dates stop the run instead of saving yesterday's closes", () => {
  assert.equal(deriveTradingDate({ date: "20261224" }, { date: "20261224" }).tradingDate, "2026-12-24");
  assert.throws(() => deriveTradingDate({ date: "20260814" }, { date: "20260813" }), /不是同一個交易日/);
  assert.equal(deriveTradingDate({ date: "20261224" }, {}).tradingDate, "2026-12-24");
});

test("closes come from the tracked history when the local cache is empty", () => temp((root) => {
  mkdirSync(join(root, "data/price-history"), { recursive: true });
  writeFileSync(join(root, "data/price-history/2026-12-23.json"), '{"2330":1}');
  writeFileSync(join(root, "data/price-history/2026-12-24.json"), '{"2330":2}');
  assert.deepEqual(localCloses("20261224", root), { 2330: 2 });
  assert.equal(localCloses("20261222", root), null);
  mkdirSync(join(root, "data/cache"));
  writeFileSync(join(root, "data/cache/close-20261224.json"), '{"2330":3}');
  assert.deepEqual(localCloses("20261224", root), { 2330: 3 });
  assert.deepEqual(localCloseDates(root), ["20261223", "20261224"]);
  // 版控裡的資料完整時優先，不受這台電腦的舊快取影響
  const full = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [String(1101 + i), 10]));
  writeFileSync(join(root, "data/price-history/2026-12-24.json"), JSON.stringify(full));
  assert.deepEqual(localCloses("20261224", root), full);
}));

test("every untracked data file is published or ignored, so another machine gets it", () => {
  const listed = readFileSync("scripts/publish-github-pages.sh", "utf8").match(/HISTORY_PATHS=\(([\s\S]*?)\n\)/)![1].split("\n").map((l) => l.trim()).filter((l) => l.startsWith("data/"));
  const loose = execFileSync("git", ["ls-files", "-o", "--exclude-standard", "--", "data"], { encoding: "utf8" }).split("\n").filter(Boolean)
    .filter((f) => !listed.some((p) => f === p || f.startsWith(`${p}/`)));
  assert.deepEqual(loose, [], "新的資料檔要列進 publish-github-pages.sh 的 HISTORY_PATHS，或加進 .gitignore");
});

test("tests only read data files that git carries", () => {
  const tracked = new Set(execFileSync("git", ["ls-files", "--", "data", "research"], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\n"));
  const reads = readdirSync("tests").filter((f) => f.endsWith(".ts")).flatMap((f) => [...readFileSync(join("tests", f), "utf8").matchAll(/new URL\("\.\.\/((?:data|research)\/[^"]+)"/g)].map((m) => [f, m[1]]));
  assert.ok(reads.length > 0);
  assert.deepEqual(reads.filter(([, file]) => !tracked.has(file)), [], "測試讀的檔案沒進版控，換一台電腦就會失敗");
});

test("a day with only half of the market is not complete", () => {
  const day = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [String(1101 + i), 10]));
  assert.equal(isCompleteDay(day(1499)), false);
  assert.equal(isCompleteDay({ ...day(1499), "00878": 20 }), false);
  assert.equal(isCompleteDay(day(1500)), true);
});

test("report entry point pulls other machines' data first and never overwrites local work", () => temp((root) => {
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const remote = join(root, "remote.git"), a = join(root, "a"), b = join(root, "b");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, a], { stdio: "pipe" });
  mkdirSync(join(a, "scripts"));
  copyFileSync("scripts/run-daily-report-auto.sh", join(a, "scripts/run-daily-report-auto.sh"));
  writeFileSync(join(a, "scripts/run-daily-report-claude.sh"), 'echo "RAN $(cat data.json)"\n');
  writeFileSync(join(a, "data.json"), "old");
  writeFileSync(join(a, "package-lock.json"), "{}");
  writeFileSync(join(a, ".gitignore"), "node_modules/\n");
  git(a, "checkout", "-q", "-B", "main"); git(a, "add", "-A"); git(a, "commit", "-qm", "one"); git(a, "push", "-q", "origin", "main");
  execFileSync("git", ["clone", "-q", remote, b], { stdio: "pipe" });
  // 套件視為已安裝，測試不真的跑 npm ci
  mkdirSync(join(b, "node_modules"));
  writeFileSync(join(b, "node_modules/.package-lock.json"), "{}");
  const publish = (text: string) => { writeFileSync(join(a, "data.json"), text); git(a, "commit", "-qam", text); git(a, "push", "-q", "origin", "main"); };
  const report = (env = {}) => spawnSync("bash", [join(b, "scripts/run-daily-report-auto.sh")], { encoding: "utf8", env: { ...process.env, DAILY_REPORT_ENGINE: "claude", ...env } });

  publish("new");
  let run = report();
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /已更新到最新版本（1 個提交）[\s\S]*RAN new/);

  publish("newer");
  writeFileSync(join(b, "data.json"), "local work");
  run = report();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /先停下來避免蓋掉資料/);
  assert.doesNotMatch(run.stdout, /RAN/);
  assert.match(report({ DAILY_REPORT_SKIP_SYNC: "1" }).stdout, /RAN local work/);

  git(b, "remote", "set-url", "origin", join(root, "missing.git"));
  run = report();
  assert.equal(run.status, 0);
  assert.match(run.stderr, /連不上 GitHub/);
  assert.match(run.stdout, /RAN local work/);
}));
