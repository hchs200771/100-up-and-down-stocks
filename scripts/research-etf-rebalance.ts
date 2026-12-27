/**
 * ETF 換股被動資金策略回測（2026-12-27）— 因子驗證條目 2026-12-27-etf-rebalance 的圖表產生器。
 *
 * 資料來源（原始回測 2026-12-27 執行，逐筆數據在 research/etf-rebalance/events.csv）：
 * - 換股名單：0056／00878／00919 各次指數定期審核公告（指數公司與新聞彙整）。
 * - 股價：證交所 STOCK_DAY 每日收盤（未還原權息）；大盤：證交所 FMTQIK 加權指數。
 * - 市值：證交所 openapi t187ap03_L 實收資本額 ÷10 × 公告前股價（近似值）。
 * - 被動金額占比多數事件查不到個股目標權重，用代理變數
 *   「ETF 規模 × 平均權重（0056 2%、00878 3.3%、00919 2.5%）÷ 市值」，上限截斷 6%。
 *
 * 樣本：13 次換股（2024-06～2026-12）共 160 筆個股事件；主統計排除 2026-12 兩次
 * 未走完窗口者，新增 n=75、刪除 n=59（上櫃股 12 筆無證交所資料而排除）。
 * 超額報酬 = 個股報酬 − 同期加權指數報酬，單位百分點；未扣成本（來回約 0.585%）。
 *
 * 用法：node --import tsx scripts/research-etf-rebalance.ts
 * 輸出：research/factor-lab/charts/2026-12-27-etf-rebalance/01-windows.svg
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "research/factor-lab/charts/2026-12-27-etf-rebalance/01-windows.svg");

// 各窗口平均超額報酬（百分點）與勝率（%），n = 參與計算的個股事件筆數。
// 數字來自 2026-12-27 回測報告主表，events.csv 為逐筆原始數據。
const WINDOWS = [
  { label: "公告反應", sub: "前一日→公告日", add: 0.69, addWin: 57, del: 0.07, delWin: 55 },
  { label: "公告→過渡期結束", sub: "新增 n=75／刪除 n=59", add: 1.61, addWin: 44, del: -1.18, delWin: 36 },
  { label: "公告日收盤買→過渡期結束", sub: "可實際執行的近似", add: 0.93, addWin: 39, del: -1.4, delWin: 44 },
  { label: "過渡期結束後 +10 日", sub: "新增 n=74／刪除 n=59", add: -1.82, addWin: 38, del: -2.78, delWin: 29 },
  { label: "過渡期結束後 +20 日", sub: "新增 n=72／刪除 n=57", add: -3.88, addWin: 35, del: -3.97, delWin: 37 },
];

const W = 760;
const H = 430;
const X0 = 70;
const X1 = 735;
const Y_TOP = 78;
const Y_BOT = 352;
const V_MAX = 2.5;
const V_MIN = -4.5;
const y = (v: number) => Y_TOP + ((V_MAX - v) / (V_MAX - V_MIN)) * (Y_BOT - Y_TOP);
const fmt = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(2)}`;

let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="-apple-system,PingFang TC,Noto Sans TC,sans-serif">`;
svg += `<rect width="${W}" height="${H}" fill="#fff"/>`;
svg += `<text x="24" y="30" font-size="17" fill="#111827" font-weight="700">買新增股沒有穩定優勢，過渡期結束後新增與刪除一起回吐</text>`;
svg += `<text x="24" y="52" font-size="12" fill="#6b7280">0056／00878／00919 共 13 次換股的平均超額報酬（個股減加權指數，百分點，未扣成本）；括號內是贏大盤的勝率</text>`;

for (let v = 2; v >= -4; v -= 1) {
  const yy = y(v).toFixed(1);
  svg += `<line x1="${X0}" x2="${X1}" y1="${yy}" y2="${yy}" stroke="${v === 0 ? "#6b7280" : "#e5e7eb"}"/>`;
  svg += `<text x="${X0 - 8}" y="${Number(yy) + 4}" font-size="11" fill="#6b7280" text-anchor="end">${v > 0 ? "+" : ""}${v}</text>`;
}

const groupW = (X1 - X0) / WINDOWS.length;
const barW = 34;
WINDOWS.forEach((w, i) => {
  const cx = X0 + groupW * i + groupW / 2;
  const bars = [
    { v: w.add, win: w.addWin, color: "#2563eb", dx: -barW - 3 },
    { v: w.del, win: w.delWin, color: "#9ca3af", dx: 3 },
  ];
  for (const b of bars) {
    const top = Math.min(y(b.v), y(0));
    const height = Math.abs(y(b.v) - y(0));
    svg += `<rect x="${(cx + b.dx).toFixed(1)}" y="${top.toFixed(1)}" width="${barW}" height="${height.toFixed(1)}" fill="${b.color}" rx="2"/>`;
    const ty = b.v >= 0 ? y(b.v) - 6 : y(b.v) + 16;
    svg += `<text x="${(cx + b.dx + barW / 2).toFixed(1)}" y="${ty.toFixed(1)}" font-size="11" fill="#111827" text-anchor="middle">${fmt(b.v)}</text>`;
    const wy = b.v >= 0 ? y(b.v) - 20 : y(b.v) + 30;
    svg += `<text x="${(cx + b.dx + barW / 2).toFixed(1)}" y="${wy.toFixed(1)}" font-size="10" fill="#6b7280" text-anchor="middle">(${b.win}%)</text>`;
  }
  svg += `<text x="${cx}" y="${Y_BOT + 22}" font-size="12" fill="#111827" text-anchor="middle">${w.label}</text>`;
  svg += `<text x="${cx}" y="${Y_BOT + 40}" font-size="10" fill="#6b7280" text-anchor="middle">${w.sub}</text>`;
});

svg += `<rect x="${X1 - 190}" y="62" width="12" height="12" fill="#2563eb" rx="2"/><text x="${X1 - 172}" y="72" font-size="12" fill="#111827">新增股</text>`;
svg += `<rect x="${X1 - 110}" y="62" width="12" height="12" fill="#9ca3af" rx="2"/><text x="${X1 - 92}" y="72" font-size="12" fill="#111827">刪除股</text>`;
svg += `</svg>`;

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, svg);
console.log(`wrote ${path.relative(ROOT, OUT)}`);
for (const w of WINDOWS) console.log(w.label, "新增", fmt(w.add), `勝率${w.addWin}%`, "刪除", fmt(w.del), `勝率${w.delWin}%`);
