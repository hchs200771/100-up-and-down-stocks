import { readFileSync } from "node:fs";
import { resolve } from "node:path";

type Row = { date?: string; tradingDate?: string; retailNetPct?: number | null; retailNetLots?: number | null; taiexClose?: number | null; tpexClose?: number | null; [key: string]: unknown };
type Trend = { tradingDate?: string; close?: number; devMA20?: number; devMA60?: number; aboveMA20?: boolean; ma20AboveMA60?: boolean; ma20Rising?: boolean; ma60Rising?: boolean; level?: number; prevLevel?: number; chg5d?: number; chg20d?: number; fromHigh52w?: number };
type Breadth = { date?: string; pctAboveMa60?: number; pctAboveMa20?: number };

function load<T>(file: string): T | null {
  try { return JSON.parse(readFileSync(resolve(process.cwd(), "data", file), "utf8")) as T; }
  catch { return null; }
}
const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const change = (rows: Row[], key: "taiexClose" | "tpexClose") => {
  const valid = rows.filter(r => finite(r[key]) && r[key] > 0);
  if (valid.length !== 6) return "資料不足";
  const first = valid[0][key] as number, last = valid.at(-1)![key] as number;
  return first === 0 ? "資料不足" : `${last >= first ? "+" : ""}${((last / first - 1) * 100).toFixed(1)}%`;
};
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

/** Render the rule-based market context card strictly as of the requested trading date. */
export function renderDecisionRegime(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "";
  const market = load<Row[]>("market-history.json") ?? [];
  const trendRaw = load<Trend>("taiex-trend-latest.json");
  const breadth = load<Breadth[]>("breadth-history.json") ?? [];
  const trend = trendRaw?.tradingDate === date ? trendRaw : null;
  const marketRows = market.filter(r => r.date && r.date <= date).sort((a,b) => a.date!.localeCompare(b.date!));
  const today = marketRows.filter(r => r.date === date).at(-1);
  const closeRows = marketRows.slice(-20).filter(r => finite(r.taiexClose));
  const closes = closeRows.map(r => r.taiexClose as number);
  const rangePos = closes.length === 20 && finite(today?.taiexClose) && Math.max(...closes) > Math.min(...closes)
    ? (today!.taiexClose! - Math.min(...closes)) / (Math.max(...closes) - Math.min(...closes)) * 100 : null;
  const b = breadth.filter(x => x.date === date).at(-1);
  const directional = typeof trend?.aboveMA20 === "boolean" && typeof trend?.ma20AboveMA60 === "boolean" ? (trend.aboveMA20 === true && trend.ma20AboveMA60 === true ? "偏多" : trend.aboveMA20 === false && trend.ma20AboveMA60 === false ? "偏空" : "中性偏震盪") : "資料不足";
  let type = trend ? "震盪／待確認" : "型態待確認";
  if (trend) {
    if (finite(trend.chg5d) && trend.chg5d <= -7) type = "急跌";
    else if (trend.ma20AboveMA60 === true && trend.ma20Rising === true) type = "上升趨勢";
    else if (trend.ma20AboveMA60 === false && trend.ma20Rising === false) type = "下降趨勢";
  }
  const breadthText = b && finite(b.pctAboveMa60) ? `樣本站上 60 日線 ${b.pctAboveMa60.toFixed(1)}%` : "市場寬度資料不足";
  const recentFive = today ? marketRows.slice(-6) : [];
  const flows = `近五日加權 ${change(recentFive, "taiexClose")}、櫃買 ${change(recentFive, "tpexClose")}`;
  const viewChange = directional === "偏多" ? "若收盤跌回月線下，偏多條件失效。降到季線下方的股票增加時，留意漲勢收窄。" : trend ? `若加權重新站回月線${trend.ma20AboveMA60 ? "且月線續揚，偏多確認" : "並出現月線轉揚，偏多條件改善"}；若月線與季線維持下彎且跌勢擴大，偏空看法延續。` : "待取得同日趨勢資料後再判斷；不以舊資料推論。";
  const posText = rangePos === null ? "" : `近 20 個有效交易日區間位置：${rangePos.toFixed(0)}%（0% 近低、100% 近高）`;
  const levelText = trend && finite(trend.level) ? `${trend.level <= 1 ? "縮" : trend.level === 2 ? "半倉" : "積極"} · 抱股水位 ${trend.level}/4（${trend.level * 25}%）；${finite(trend.prevLevel) && trend.level !== trend.prevLevel ? `由 ${trend.prevLevel}/4 改為 ${trend.level}/4` : "水位未變"}` : "抱股水位資料不足";
  const criteria = "方向判準：收盤在月線上且月線高於季線＝偏多；兩者都在下方＝偏空；其餘＝中性。月線高於季線且上彎為上升趨勢，反向為下降趨勢。5 日報酬 ≤−7% 優先標示急跌。";
  return `<section class="decision-regime" aria-label="市場判讀"><style>.decision-regime{border:1px solid #dbe3ed;border-radius:12px;padding:14px;margin:12px 0;background:#f8fafc;color:#1f2937;line-height:1.55}.decision-regime h3{margin:0 0 8px;font-size:17px}.decision-regime ul{padding-left:20px;margin:6px 0}.decision-regime li{margin:4px 0}.decision-regime small{color:#64748b}@media(max-width:600px){.decision-regime{padding:12px}.decision-regime li{margin:7px 0}}</style><h3>市場方向判讀 · ${esc(date)}</h3><ul><li><b>多空方向：</b>${esc(directional)}；${esc(type)}</li><li>${esc(posText)}${posText ? "；" : ""}${esc(breadthText)}</li><li><b>現有水位與衝縮：</b>${esc(levelText)}；${esc(flows)}</li><li><b>何時改變看法：</b>${esc(viewChange)}</li></ul>${type === "急跌" ? "<b>急跌後有反彈風險，偏空不等於追空。</b>" : ""}<details><summary>判斷方式與限制</summary><small>${esc(criteria)}只使用截至 ${esc(date)} 的資料。以上是透明的啟發式條件整理，未經回測驗證，不是預測或交易指令；急跌、低檔都不代表適合追空。</small></details></section>`;
}
