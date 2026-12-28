#!/usr/bin/env node
/**
 * 換電腦或跑不起來時先執行：npm run doctor
 * 只檢查、不修改任何檔案；.env.local 只看變數有沒有填，不會印出內容。
 * 只用 Node 內建模組，還沒 npm ci 也能跑。
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.DOCTOR_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");
const at = (path) => join(root, path);
let failed = 0;
const print = (mark, text, hint = "") => {
  if (mark === "❌") failed++;
  console.log(`  ${mark} ${text}${hint ? `\n       → ${hint}` : ""}`);
};
const run = (cmd, args, seconds = 20) => new Promise((done) => {
  execFile(cmd, args, { cwd: root, timeout: seconds * 1000 }, (error, stdout, stderr) =>
    done({ ok: !error, missing: error?.code === "ENOENT", out: `${stdout}${stderr}`.trim() }));
});
const files = (dir, pattern) => existsSync(at(dir)) ? readdirSync(at(dir)).filter((f) => pattern.test(f)).sort() : [];

const isRepo = existsSync(at(".git"));
const [git, identity, python, claude, codex, push, ytdlp, whisper, gh] = await Promise.all([
  run("git", ["--version"]), run("git", ["var", "GIT_COMMITTER_IDENT"]), run("python3", ["--version"]), run("claude", ["auth", "status"]), run("codex", ["login", "status"]),
  // --dry-run 只確認權限，不會真的推送或建立分支
  isRepo ? run("git", ["push", "--dry-run", "origin", "HEAD:refs/heads/doctor-check"], 30) : { ok: false, out: "" },
  run("yt-dlp", ["--version"]), run("mlx_whisper", ["--help"]), run("gh", ["auth", "status"]),
]);

console.log("\n必要程式");
const major = +process.versions.node.split(".")[0];
print(major >= 20 ? "✅" : "❌", `Node.js ${process.versions.node}`, major >= 20 ? "" : "需要 20 以上");
print(git.ok ? "✅" : "❌", "Git", git.ok ? "" : "請先安裝 Git");
print(python.ok ? "✅" : "❌", `Python 3${python.ok ? `（${python.out.replace("Python ", "")}）` : ""}`, python.ok ? "" : "補全市場行情與除權息資料時要用");
const installed = at("node_modules/.package-lock.json");
const fresh = existsSync(installed) && statSync(at("package-lock.json")).mtimeMs <= statSync(installed).mtimeMs;
print(fresh ? "✅" : "ℹ️ ", fresh ? "npm 套件已安裝" : "npm 套件還沒安裝或有更新", fresh ? "" : "npm run report 會自動安裝");

console.log("\n登入狀態");
print(claude.ok ? "✅" : "❌", "Claude Code", claude.ok ? "" : claude.missing ? "請安裝 Claude Code 後執行 claude 登入" : "請執行 claude 登入");
print(codex.ok ? "✅" : "ℹ️ ", codex.ok ? "Codex" : "Codex 沒有安裝或登入", codex.ok ? "" : "會自動改用只需要 Claude 的流程");
if (!identity.ok) print("⚠️ ", "Git 還沒設定名字與信箱", "報告照樣產生，但不會更新網站；請執行 git config --global user.name 與 git config --global user.email");
print(push.ok ? "✅" : "⚠️ ", push.ok ? "可以推送到 GitHub" : "目前不能推送到 GitHub", push.ok ? "" : "報告照樣產生，但不會更新網站；請設定 GitHub 的 SSH 金鑰或登入");

console.log("\n每日報告需要的資料（都在專案裡，拉下來就有）");
const today = Date.now();
const DAY = /^\d{4}-\d{2}-\d{2}\.json$/;
for (const [dir, label, pattern, least] of [
  ["data/price-history", "每日收盤價", DAY, 251],
  ["data/daily-quotes", "每日收盤價與成交量", DAY, 20],
  ["data/revenue-history", "月營收", /^\d{4}-\d{2}\.json$/, 25],
  ["data/financials-history", "季報損益", /^\d{4}Q\d\.json$/, 6],
  ["data/contract-liabilities-history", "季報合約負債", /^\d{4}Q\d\.json$/, 2],
  ["data/analysis-history", "每日分析", DAY, 20],
  ["data/tdcc-history", "集保大戶", /\.json$/, 2],
]) {
  const list = files(dir, pattern);
  const last = list.at(-1)?.replace(".json", "");
  const enough = list.length >= least;
  const stale = enough && DAY.test(list.at(-1)) && today - Date.parse(last) > 7 * 86_400_000;
  print(!enough ? "❌" : stale ? "⚠️ " : "✅", `${label}：${list.length} 份${last ? `，最新 ${last}` : ""}`,
    !enough ? `至少要 ${least} 份；先執行 git pull，還是不夠就用 README「補資料」的指令` : stale ? "超過一週沒更新，先執行 git pull；下次跑報告會補近期缺口" : "");
}
// 上市或上櫃其中一邊沒抓到時，檔案只有一半股票，均線與選股都會算錯
const half = files("data/price-history", DAY).slice(-60).filter((f) => Object.keys(JSON.parse(readFileSync(at(`data/price-history/${f}`), "utf8"))).length < 1500);
if (half.length) print("⚠️ ", `有 ${half.length} 天的收盤價只抓到一部分股票（${half[0].slice(0, 10)} 起）`, "執行 npm run report:prices 補齊");
for (const [file, label] of [["data/taxonomy.json", "族群名稱表"], ["data/sector-baskets.json", "族群固定籃子"], ["data/broker-watch-config.json", "贏家分點名單"]])
  if (!existsSync(at(file))) print("❌", `缺少${label}`, `git checkout -- ${file}`);

console.log("\n選用設定（.env.local，不在專案裡，要自己從舊電腦搬）");
const env = existsSync(at(".env.local")) ? readFileSync(at(".env.local"), "utf8") : "";
const has = (name) => Boolean(process.env[name]) || new RegExp(`^(?:export\\s+)?${name}=["']?[^\\s"']`, "m").test(env);
print(has("SITE_PASSWORD") ? "✅" : "ℹ️ ", `交易檢討頁密碼 SITE_PASSWORD：${has("SITE_PASSWORD") ? "已設定" : "沒有設定"}`, has("SITE_PASSWORD") ? "" : "網站會沿用上一版的加密頁，不會更新");
const speech = has("GROQ_API_KEY") || has("KOL_TRANSCRIBE_CMD") || whisper.ok;
print(speech ? "✅" : "ℹ️ ", `影音轉文字：${speech ? "可用" : "沒有可用的工具"}`, speech ? "" : "設定 GROQ_API_KEY 後，沒有字幕的 Podcast 與法說會影音才會整理");
print(ytdlp.ok ? "✅" : "ℹ️ ", `yt-dlp：${ytdlp.ok ? "已安裝" : "沒有安裝"}`, ytdlp.ok ? "" : "部分 YouTube 影片會抓不到聲音");
print(gh.ok ? "✅" : "ℹ️ ", `GitHub CLI：${gh.ok ? "已登入" : "沒有安裝或登入"}`, gh.ok ? "" : "網站部署失敗時不會自動重跑");

console.log("\n研究用行情（跑回測才需要，每日報告不需要）");
for (const [path, label, how] of [
  ["data/backtest/wide/daily/twse", "全市場歷史日行情", "npm run backtest:wide:fetch"],
  ["data/backtest/chips", "三大法人歷史買賣超", "指令見 README「研究資料」"],
  ["data/backtest/factor-panel/panel.npz", "因子研究面板", "指令見 README「研究資料」（需要 numpy）"],
]) print(existsSync(at(path)) ? "✅" : "ℹ️ ", `${label}：${existsSync(at(path)) ? "有" : "沒有"}`, existsSync(at(path)) ? "" : how);

console.log(failed ? `\n有 ${failed} 項要先處理，再執行 npm run report\n` : "\n可以直接執行 npm run report\n");
process.exitCode = failed ? 1 : 0;
