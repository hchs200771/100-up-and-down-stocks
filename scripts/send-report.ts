import { instrument } from "./lib/stock-classification";
import { renderFuturesBadge } from "./lib/futures-badge";
import { renderFocus, type Focus } from "./lib/trade-focus";
import { decisionRegime, decisionFlow } from "./lib/decision-board";
import { renderToday, renderBoardPage } from "./lib/factor-board-view";
import { stockRefs } from "./lib/stock-refs";
import { outlookQuarter, type OutlookFile } from "./lib/revenue-outlook";
import { renderRecentViews, type BrokerViewsLatest } from "./lib/broker-views";
import type { FactorBoard } from "./lib/factor-registry";
import { renderForeignSpotSignal } from "./lib/foreign-spot-card";
import type { ForeignSpotReport } from "./fetch-foreign-spot-signal";
import { withRecent5, triggeredPairs, type BrokerReport } from "./fetch-broker-watch";
import { computeMarketRegime, type Ma20Fields, type MarketRegime } from "./lib/market-regime";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { HOME_LABEL, READ_ORDER, TAB_ALIASES, renderSiteNav } from "./lib/nav";
import { linkifyStocks, yahooUrl } from "./lib/stock-links";
import { type StockFutures } from "./lib/stock-futures";

// 中文字型堆疊：先吃各平台的系統黑體（蘋方／思源／正黑），最後才退回 sans-serif。
// 原本只寫 sans-serif，Windows/Android 常掉到細明體或簡中字型，數字與中文粗細也不一致。
// 用單引號包字型名，才能安全地塞進 style="..." 屬性（信件版也吃得到）。
const FONT_STACK =
  "-apple-system, BlinkMacSystemFont, 'PingFang TC', 'Noto Sans TC', 'Microsoft JhengHei', 'Heiti TC', 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

interface MarketHistoryEntry {
  date: string;
  retailNetPct: number | null;
  retailNetLots?: number | null;
  taiexClose?: number | null;
  [key: string]: unknown;
}

interface MarginHistoryEntry {
  date: string;
  marginAmount: number | null;
  maintenance: number | null;
}

interface OptionSide {
  lots: number;
  amount: number;
  dLots: number;
  dAmount: number;
}

interface MarginOptionsReport {
  tradingDate: string;
  margin: {
    twseLots: number;
    twseAmount: number;
    dAmount: number;
    twseShortLots: number;
    tpexLots: number | null;
    maintenance: number | null;
    maintenanceCoverage: { stocks: number; collateral: number } | null;
  } | null;
  options: {
    dataDate: string;
    prevDate: string;
    call: { buy: OptionSide; sell: OptionSide };
    put: { buy: OptionSide; sell: OptionSide };
    bull: { lots: number; dLots: number; amount: number; dAmount: number };
    bear: { lots: number; dLots: number; amount: number; dAmount: number };
  } | null;
}

interface CategoryGroup {
  category: string;
  stocks: string[];
  story?: string;
  confidence?: "high" | "medium" | "low";
  retreatSignal?: boolean;
}

interface StockMeta {
  pct: string | number;
  futures?: StockFutures;
  chips?: { foreignNet: number; trustNet: number; dealerNet: number; totalNet: number; foreignRatio?: number; trustRatio?: number; };
  dayTradeRatio?: number;
  flags?: { attention?: boolean; disposition?: boolean; lowLiquidity?: boolean };
  overnightDump?: boolean;
  overnightDumpRepeat?: boolean;
  /** 在多空名單的哪一邊 */
  board?: "long" | "avoid";
}

interface MarketStock {
  code: string;
  name: string;
}

interface MarketBlock {
  taiex?: { close: number; change: number; amount: number };
  tpex?: { close: number; change: number; amount: number };
  breadth?: { up: number; down: number; flat: number; limitUp: number; limitDown: number };
  dayTrade?: { twseVolumePct: number; tpexVolumePct: number };
  microFuturesRetail?: { dataDate: string; totalOI: number; instLong: number; instShort: number; retailLong: number; retailShort: number; retailNetPct: number };
  institutional?: { foreignNet: number; trustNet: number; dealerNet: number; totalNet: number } | null;
}

interface IntlIndex extends Ma20Fields {
  key: string;
  name: string;
  region: string;
  close: number;
  change: number;
  pct: number;
}

interface CreditSpread {
  key: string;
  name: string;
  note: string;
  asOf: string;
  bps: number;
  chg1d: number | null;
  chg1m: number | null;
  pctile1y: number | null;
}

/** worker 寫的「過去一天大事」時間軸（data/tmp/intl-events.json → attach-intl.ts） */
interface IntlEvent {
  when: string;   // 台北時間 MM/DD HH:MM
  cat: string;    // 央行 / 數據 / 地緣 / 關稅 / 財報 / 政治 / 原物料 / 科技
  title: string;  // 一句事實
  impact: string; // 利多 / 利空 / 中性（對台股）
  level: string;  // 高 / 中
  chain: string;  // 一句影響鏈
}

/** 未來 7 天總經行事曆（worker 寫、attach-intl.ts 過濾掉已過的） */
interface IntlCalendarItem {
  date: string;   // 台北日期 YYYY-MM-DD
  time: string;   // 台北時間 HH:MM，全天事件為空字串
  region: string; // 美國 / 日本 / 台灣 …
  cat: string;    // 數據 / 央行 / 休市 / 財報 …
  title: string;
  level: string;  // 高 / 中
  note: string;   // 前值／預期或為什麼重要
}

/** 美股指標股：價格來自 fetch-intl-market.ts，why/tw 由 worker 補 */
interface IntlMover {
  symbol: string;
  name: string;
  tag: string;
  close: number;
  change: number;
  pct: number;
  why?: string;
  tw?: string;
}

/** fetch-sector-flows.ts 的輸出（data/sector-flows-latest.json） */
interface SectorFlow {
  symbol: string;
  name: string;
  close: number;
  pct: number;
  ret1w: number | null;
  ret4w: number | null;
  rsi14: number | null;
  pe: number | null;
  aum: number | null;
  flow1w: number | null;
  flow4w: number | null;
  flowDays1w: number | null;
  flowDays4w: number | null;
}

interface IntlBlock {
  regime?: MarketRegime;
  summary: string;
  window?: string;
  events?: IntlEvent[];
  calendar?: IntlCalendarItem[];
  fedwatch?: string;
  indices: IntlIndex[];
  credit?: CreditSpread[];
  movers?: IntlMover[];
  sectors?: SectorFlow[];
}

/** attach-kol.ts 併進來的財經 KOL 新內容（kol-brief-worker 的判讀 + 來源連結） */
interface KolItem {
  source: string;
  platform: string;
  title: string;
  url: string;
  publishedAt: string;
  insight: string;
  tickers?: string[];
  stance?: string;
  basis?: string;
  opportunity?: { verdict: string; comment: string };
}

interface KolBlock {
  date?: string;
  overview: string;
  items: KolItem[];
}

/** build-taiex-trend.ts 的輸出（data/taiex-trend-latest.json） */
interface TaiexTrend {
  tradingDate: string;
  close: number;
  ma20: number;
  ma60: number;
  devMA20: number;
  devMA60: number;
  aboveMA20: boolean;
  ma20AboveMA60: boolean;
  ma20Rising: boolean;
  ma60Rising: boolean;
  ma20StreakDays: number;
  lastCrossDate: string | null;
  strongSeason: boolean;
  seasonComboHold: boolean;
  /** 抱股水位（舊檔沒有這些欄位，首頁水位區塊就不顯示） */
  level?: number;
  prevLevel?: number;
  levelSince?: string;
  lastDifferentLevel?: number | null;
  chg1d?: number;
  chg5d?: number;
  chg20d?: number;
  high52w?: number;
  fromHigh52w?: number;
}

/** build-index-contribution.ts 的輸出（data/index-contribution-latest.json） */
interface StockContribution {
  code: string;
  name: string;
  industry: string;
  pct: number;
  points: number;
}

interface SectorContribution {
  name: string;
  points: number;
  absPoints: number;
  upPoints: number;
  downPoints: number;
  count: number;
  top: StockContribution[];
}

interface IndexContribution {
  timestamp: string;
  tradingDate: string;
  index: { close: number; change: number; prev: number };
  calibration: number;
  totals: { up: number; down: number; net: number; abs: number; offset: number };
  coverage: { priced: number; matched: number };
  sectors: SectorContribution[];
  topGainers: StockContribution[];
  topLosers: StockContribution[];
}

interface RrgAlert {
  kind: string;
  sector: string;
  detail: string;
  severity: string;
}

/** build-rrg-alerts.ts 的族群強弱分級（固定籃子，跨日可比） */
interface SectorStrengthRow {
  sector: string;
  short: string;
  members?: [string, string, string][];
  tier: "主流" | "轉強中" | "退潮" | "弱勢";
  rs60: number;
  streakDays: number;
  daysCapped: boolean;
  ret20Rel: number | null;
  ret60Rel?: number | null;
}

interface RrgBlock {
  asOf: string;
  mainWindow: number;
  quadrants: Record<string, string[]>;
  regime: { kind: string; sectors: string[]; note: string }[];
  alerts: RrgAlert[];
  sectorStrength?: SectorStrengthRow[];
}

interface Analysis {
  timestamp: string;
  date: string;
  stockMap?: Record<string, StockMeta>;
  gainers: CategoryGroup[];
  losers: CategoryGroup[];
  summary: string;
  marketSummary?: string;
  longTermStrategy?: string;
  tradeFocus?: Focus;
  intl?: IntlBlock;
  kol?: KolBlock;
  rrg?: RrgBlock;
}

interface HistoryRecord {
  date: string;
  summary: string;
  gainerCategories: string[];
  loserCategories: string[];
}

interface StockLookup {
  code: string;
  name: string;
  meta?: StockMeta;
}

const HISTORY_MAX = 5;

function buildStockLookup(market: { gainers?: MarketStock[]; losers?: MarketStock[] }): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const stock of [...(market.gainers ?? []), ...(market.losers ?? [])]) {
    lookup.set(stock.name, stock.code);
  }
  return lookup;
}

function resolveStock(stockStr: string, stockMap: Record<string, StockMeta>, codeByName: Map<string, string>): StockLookup {
  const match = stockStr.match(/\((.*?)\)/);
  const rawName = stockStr.replace(/\(.*?\)/, "").trim();
  const code = match?.[1] ?? codeByName.get(rawName) ?? "";
  return {
    code,
    name: rawName,
    meta: code ? stockMap[code] : undefined,
  };
}

const boardBadge = (side: "long" | "avoid") => side === "long"
  ? `<span style="font-size: 12px; background-color: #dcfce7; color: #166534; padding: 1px 4px; border-radius: 4px; margin-left: 3px; font-weight: bold; white-space: nowrap;">做多名單</span>`
  : `<span style="font-size: 12px; background-color: #1f2937; color: #ffffff; padding: 1px 4px; border-radius: 4px; margin-left: 3px; font-weight: bold; white-space: nowrap;">不要買</span>`;

function renderStockChipBadges(meta?: StockMeta): string {
  if (!meta) return "";
  let badges = meta.board ? boardBadge(meta.board) : "";
  const flags = meta.flags ?? {};
  if (flags.attention) badges += `<span style="font-size: 12px; color: #d97706; margin-left: 3px;">⚠</span>`;
  if (flags.disposition) badges += `<span style="font-size: 12px; color: #dc2626; margin-left: 3px;">⛔</span>`;
  if (meta.chips) {
    const { foreignRatio, trustRatio } = meta.chips;
    if (foreignRatio !== undefined && Math.abs(foreignRatio) >= 0.2) {
      const sign = foreignRatio > 0 ? "+" : "";
      const color = foreignRatio > 0 ? "#dc2626" : "#16a34a";
      badges += `<span style="font-size: 12px; color: ${color}; margin-left: 3px;">外本比 ${sign}${foreignRatio.toFixed(2)}%</span>`;
    }
    if (trustRatio !== undefined && Math.abs(trustRatio) >= 0.1) {
      const sign = trustRatio > 0 ? "+" : "";
      const color = trustRatio > 0 ? "#dc2626" : "#16a34a";
      badges += `<span style="font-size: 12px; color: ${color}; margin-left: 3px;">投本比 ${sign}${trustRatio.toFixed(2)}%</span>`;
    }
  }
  if (meta.dayTradeRatio !== undefined && meta.dayTradeRatio >= 40) {
    badges += `<span style="font-size: 12px; color: #6b7280; margin-left: 3px;">沖${Math.round(meta.dayTradeRatio)}%</span>`;
  }
  if (meta.overnightDumpRepeat) {
    badges += `<span style="font-size: 12px; background-color: #dc2626; color: white; padding: 2px 4px; border-radius: 4px; margin-left: 3px;">隔日沖慣犯</span>`;
  } else if (meta.overnightDump) {
    badges += `<span style="font-size: 12px; background-color: #e5e7eb; color: #374151; padding: 2px 4px; border-radius: 4px; margin-left: 3px;">疑似隔日沖</span>`;
  }
  return badges;
}

function renderCategoryBlock(
  g: CategoryGroup,
  stockMap: Record<string, StockMeta>,
  codeByName: Map<string, string>,
  kind: "gainer" | "loser",
): string {
  const bgColor = kind === "gainer" ? "#fef2f2" : "#f0fdf4";
  const headerColor = kind === "gainer" ? "#991b1b" : "#166534";
  const chipBg = kind === "gainer" ? "#fecaca" : "#bbf7d0";
  const stockBorder = kind === "gainer" ? "#fca5a5" : "#86efac";
  const pctColor = kind === "gainer" ? "#dc2626" : "#16a34a";
  const storyLabelColor = kind === "gainer" ? "#991b1b" : "#166534";
  const storyBorder = kind === "gainer" ? "#fecaca" : "#bbf7d0";
  const storyLabel = /ETF|ETN/.test(g.category) ? "商品追蹤方向" :
    kind === "gainer" ? "💡 產業故事與上漲原因：" : "💡 產業故事與下跌原因：";

  // Header badges
  let headerBadges = "";
  if (g.confidence === "low") {
    headerBadges += `<span style="font-size: 11px; background-color: #e5e7eb; color: #6b7280; padding: 2px 6px; border-radius: 4px; margin-left: 6px;">⚠ 題材未經新聞驗證</span>`;
  }
  if (kind === "loser" && g.retreatSignal) {
    headerBadges += `<span style="font-size: 11px; background-color: #fef9c3; color: #92400e; padding: 2px 6px; border-radius: 4px; margin-left: 6px;">🔻 退潮警訊</span>`;
  }

  let stocksHtml = "";
  for (const stockStr of g.stocks) {
    const { code, name, meta } = resolveStock(stockStr, stockMap, codeByName);
    const pctRaw = meta?.pct;
    const pct = pctRaw !== undefined && pctRaw !== "" ? pctRaw : "";
    const futuresHtml = renderFuturesBadge(meta);
    const chipBadges = renderStockChipBadges(meta);
    const href = code ? yahooUrl(code, "technical-analysis") : "#";
    const codeHtml = code ? `<span style="color: #6b7280; font-size: 12px;">${escHtml(code)}</span>` : "";
    const pctHtml = pct !== "" ? `<span style="color: ${pctColor}; font-weight: bold; margin-left: 4px;">${pct}</span>` : "";
    stocksHtml += `<a href="${escHtml(href)}" target="_blank" style="text-decoration: none; display: inline-block; background-color: white; border: 1px solid ${stockBorder}; padding: 4px 8px; border-radius: 6px; margin: 0 6px 6px 0; font-size: 14px;">
      <strong style="color: #1f2937;">${escHtml(name)}</strong> ${codeHtml}
      ${pctHtml}
      ${futuresHtml}${chipBadges}
    </a>`;
  }

  // 故事是整段長文：底色維持族群的淡紅／淡綠，但內文改深灰。
  // 原本整段用紅／綠字，幾百字的紅字很難讀，漲跌語意交給標題與左側色條就夠了。
  const storyHtml = g.story
    ? `<div style="background-color: ${bgColor}; padding: 10px 12px; border-radius: 8px; border: 1px solid ${storyBorder}; margin-bottom: 10px;">
        <strong style="color: ${storyLabelColor}; font-size: 13px;">${storyLabel}</strong>
        <p style="margin: 4px 0 0 0; font-size: 14px; color: #374151; line-height: 1.75;">${escHtml(g.story)}</p>
      </div>`
    : "";

  // 卡片：白底 + 左側 4px 漲跌色條（紅＝漲、綠＝跌），取代整張粉紅／粉綠底，
  // 長頁面一路滑下來不會一片紅，每張卡的邊界也更清楚。border-left 在各家信件用戶端都支援。
  return `<div style="border: 1px solid #e5e7eb; border-left: 4px solid ${pctColor}; background: #fff; padding: 14px 16px 6px; border-radius: 10px; margin-bottom: 14px;">
    <h4 style="margin: 0 0 10px; font-size: 17px; color: ${headerColor}; display: flex; align-items: center; flex-wrap: wrap;">
      <span style="background-color: ${chipBg}; color: ${headerColor}; padding: 1px 8px; border-radius: 999px; font-size: 12px; margin-right: 8px;">${g.stocks.length}檔</span>
      ${escHtml(g.category)}${headerBadges}
    </h4>
    <div style="margin-bottom: 6px;">${stocksHtml}</div>
    ${storyHtml}
  </div>`;
}

interface CreditHistoryPoint { date: string; hyOas: number; sp500?: number }
interface BreadthHistoryPoint { date: string; pctAboveMa60: number }
interface SentimentHistory { credit?: CreditHistoryPoint[]; breadth?: BreadthHistoryPoint[] }

// Optional histories are all-or-nothing: malformed JSON or rows omit the series safely.
function loadSentimentHistory(): SentimentHistory {
  function load<T>(file: string, field: string): T[] | undefined {
    try {
      const rows = JSON.parse(readFileSync(resolve(process.cwd(), file), "utf8"));
      if (!Array.isArray(rows) || !rows.every(p => p && /^\d{4}-\d{2}-\d{2}$/.test(p.date) && typeof p[field] === "number" && Number.isFinite(p[field]))) return undefined;
      return rows;
    } catch { return undefined; }
  }
  return {
    credit: load<CreditHistoryPoint>("data/credit-spread-history.json", "hyOas")?.map(p => ({
      date: p.date, hyOas: p.hyOas,
      ...(typeof p.sp500 === "number" && Number.isFinite(p.sp500) ? { sp500: p.sp500 } : {}),
    })),
    breadth: load<BreadthHistoryPoint>("data/breadth-history.json", "pctAboveMa60"),
  };
}

/** US trading dates share one X axis; missing stock closes remain gaps. */
export function renderCreditVsSp500(credit: CreditHistoryPoint[]): string {
  const history = credit.filter(p => Number.isFinite(p.hyOas)).sort((a, b) => a.date.localeCompare(b.date));
  // OAS also has month-end weekend observations; exclude these from trading-day windows.
  const trading = history.filter(p => ![0, 6].includes(new Date(`${p.date}T00:00:00Z`).getUTCDay()));
  const points = trading.slice(-80);
  if (!points.length) return "";
  const last = points[points.length - 1];
  const stockLast = [...points].reverse().find(p => Number.isFinite(p.sp500));
  const monthAgo = trading[trading.length - 22];
  const change = monthAgo ? last.hyOas - monthAgo.hyOas : null;
  const stockColor = "#2563eb", creditColor = "#d97706";
  const w = 560, h = 210, l = 58, r = 54, t = 22, b = 40;
  const iw = w - l - r, ih = h - t - b;
  const x = (i: number) => l + (points.length === 1 ? iw / 2 : i / (points.length - 1) * iw);
  const fmt = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  function series(key: "hyOas" | "sp500", color: string, left: boolean) {
    const vals = points.map(p => Number.isFinite(p[key]) ? p[key]! : null);
    const valid = vals.filter((v): v is number => v !== null);
    if (!valid.length) return "";
    const min = Math.min(...valid), max = Math.max(...valid), pad = (max - min || Math.abs(min) * 0.01 || 1) * 0.08;
    const lo = min - pad, hi = max + pad;
    const y = (v: number) => t + ih - (v - lo) / (hi - lo) * ih;
    let connected = false;
    const path = vals.map((v, i) => {
      if (v === null) { connected = false; return ""; }
      const cmd = connected ? "L" : "M";
      connected = true;
      return `${cmd}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    }).join(" ");
    const ticks = [lo, (lo + hi) / 2, hi].map(v => `<text x="${left ? l - 6 : w - r + 6}" y="${y(v).toFixed(1)}" text-anchor="${left ? "end" : "start"}" dominant-baseline="middle" font-size="9" fill="${color}">${Math.round(v).toLocaleString("en-US")}</text>`).join("");
    return `<path class="credit-${key}" d="${path}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round"/>${ticks}`;
  }
  const dates = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])]
    .map(i => `<text x="${x(i).toFixed(1)}" y="${h - 25}" text-anchor="middle" font-size="9" fill="#64748b">${points[i].date.slice(5)}</text>`).join("");
  return `<div class="credit-sp500" style="background:#f8fafc; border:1px solid #e2e8f0; padding:12px 15px; border-radius:8px; margin-top:10px;">
    <div style="font-size:12px; font-weight:bold; color:#334155;">美國信用利差 vs 標普 500（近${points.length}個美國交易日）</div>
    <div style="font-size:12px; margin:6px 0;">最新（${last.date}）：標普 500 ${stockLast ? fmt(stockLast.sp500!) + (stockLast.date !== last.date ? `（${stockLast.date}）` : "") : "暫無資料"}；HY 利差 ${last.hyOas} bps；1 個月變化 <span style="color:${change === null ? "#64748b" : change >= 0 ? "#dc2626" : "#16a34a"}">${change === null ? "資料不足" : `${change >= 0 ? "+" : ""}${change} bps`}</span></div>
    <div style="overflow-x:auto;"><svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="max-width:100%;">
      <text x="${l}" y="12" font-size="9" fill="${stockColor}">${stockLast ? "標普 500 收盤（左軸）" : ""}</text>
      <text x="${w-r}" y="12" text-anchor="end" font-size="9" fill="${creditColor}">HY OAS bps（右軸）</text>
      ${series("sp500", stockColor, true)}${series("hyOas", creditColor, false)}${dates}
      ${stockLast ? `<line x1="${l}" x2="${l+16}" y1="${h-9}" y2="${h-9}" stroke="${stockColor}"/><text x="${l+20}" y="${h-6}" font-size="9" fill="${stockColor}">標普 500</text>` : ""}
      <line x1="240" x2="256" y1="${h-9}" y2="${h-9}" stroke="${creditColor}"/><text x="260" y="${h-6}" font-size="9" fill="${creditColor}">HY 利差（未反轉）</text>
    </svg></div>
    <div style="font-size:11px; color:#64748b; margin-top:6px;">高收益債利差與標普週報酬同步反向（相關 −0.72），是風險溫度計，不是領先指標。</div>
    <details style="font-size:11px; color:#64748b; margin-top:6px; line-height:1.7;">
      <summary style="cursor:pointer;">為什麼要看這張圖：搭配市場寬度判斷恐慌的性質</summary>
      <ul>
        <li><strong>利差是「錢有沒有真的在逃」的溫度計。</strong>高收益債利差＝垃圾債比美債多要的利息；資金怕違約時會拋售垃圾債，利差就擴大。它跟股市同步反向（美股週相關 −0.72、台股 −0.56），但用它預測之後 5～60 日的報酬，相關幾乎是 0，所以不能拿來猜明天。</li>
        <li><strong>市場寬度（站上 60 日線比例）只有極端值有用。</strong>跌破 20% 時，賣壓已擴散到幾乎所有股票，之後 20 日加權平均 +7.6%（平常 +1.8%）；30～80% 之間的水位，以及從上往下跌破 70／60／50／40／30%，都沒有顯著的後續差異，所以不要把寬度當減碼線。</li>
        <li><strong>兩個一起看：</strong>寬度跌到 20% 以下時，看這張圖判斷恐慌從哪裡來。利差沒有明顯擴大，代表賣壓主要在股市內部（籌碼、題材退潮），比較接近 20% 極端值那種「恐慌後反彈」的樣態；利差同時快速擴大，代表信用市場也在避險，BAA 利差快速擴大後台股 60 日平均最大回撤 −11.9%（平常 −8.2%），底部可能拖得更久，宜分批、不要一次接滿。</li>
        <li>注意：「寬度＜20%」加上「利差擴大」的組合只有少數幾段事件，沒辦法單獨回測，上面是解讀框架，不是經過驗證的進出場規則。</li>
      </ul>
    </details>
  </div>`;
}

/**
 * 市場總覽的主圖：微臺散戶淨多空（長條）＋ 加權指數（線）＋ 融資餘額（線）。
 *
 * **雙軌渲染**，兩者都要維護：
 * - 伺服器端先畫一張靜態 SVG（三條資料都畫上去），信件端看到的就是它，沒有 JS 也完整。
 * - 網頁端 JS 接手後，打開「顯示哪些資料」的 checkbox 與滑鼠 hover 的十字線＋數值框，
 *   站上 MA60 比例在靜態圖含 20% 參考線；網頁版可勾選，預設關閉。
 *   並在勾選改變時整張重畫（Y 軸會跟著只剩下的序列重新縮放）。
 *
 * 為什麼 checkbox 預設 `display:none` 由 JS 打開：信件沒有 JS，一排點不動的核取方塊
 * 比沒有更糟。同理 hover 提示只在網頁版出現。
 *
 * 融資餘額只有上市，且是**自己抓的另一條序列**（data/margin-history.json），
 * 日期軸不一定跟微臺完全對齊；對不上的日子畫成斷點而不是內插，不要自作聰明補值。
 */
export function renderRetailTrend(history: MarketHistoryEntry[], marginHistory?: MarginHistoryEntry[], sentiment?: SentimentHistory): string {
  const points = history
    .filter((h) => h.retailNetLots !== null && h.retailNetLots !== undefined)
    .slice(-80);

  if (points.length < 2) return "";

  const lotsValues = points.map((p) => p.retailNetLots as number);
  const maxAbsLots = Math.max(...lotsValues.map(Math.abs), 1);

  const tickUnit = (() => {
    const wan = maxAbsLots / 10000;
    if (wan >= 4) return 10000;
    if (wan >= 2) return 5000;
    if (wan >= 1) return 2000;
    return 1000;
  })();
  const maxTick = Math.ceil(maxAbsLots / tickUnit) * tickUnit;
  const halfTick = Math.round(maxTick / 2 / tickUnit) * tickUnit;
  const fmtWan = (lots: number) => `${(lots / 10000).toFixed(1)}萬`;

  const firstDate = points[0].date.slice(5);
  const lastDate = points[points.length - 1].date.slice(5);
  const lastLots = lotsValues[lotsValues.length - 1];
  const lastPct = points[points.length - 1].retailNetPct;
  const lastColor = lastLots >= 0 ? "#dc2626" : "#16a34a";
  const pctLabel =
    lastPct !== null && lastPct !== undefined ? ` (${lastPct >= 0 ? "+" : ""}${(lastPct as number).toFixed(2)}%)` : "";
  const direction = lastLots >= 0 ? "散戶淨多" : "散戶淨空";

  const statLine = `<div style="font-size:12px; margin:6px 0; padding:6px 8px; background:#ffffff; border:1px solid #e2e8f0; border-radius:6px;">
    最新（${lastDate}）：<strong style="color:${lastColor};">${direction} ${lastLots >= 0 ? "+" : ""}${fmtWan(Math.abs(lastLots))}口${pctLabel}</strong>
    <span style="color:#9ca3af; margin-left:6px;">近${points.length}日 ${firstDate}~${lastDate}</span>
  </div>`;

  // 融資餘額對齊到微臺的日期軸；對不上的留 null（畫成斷點）
  const marginByDate = new Map((marginHistory ?? []).map((m) => [m.date, m]));
  const marginSeries = points.map((p) => marginByDate.get(p.date)?.marginAmount ?? null);
  const maintSeries = points.map((p) => marginByDate.get(p.date)?.maintenance ?? null);
  const breadthByDate = new Map((sentiment?.breadth ?? []).map(p => [p.date, p.pctAboveMa60]));
  const breadthSeries = points.map(p => breadthByDate.get(p.date) ?? null);
  const hasBreadth = breadthSeries.some(v => v !== null);
  const hasMargin = marginSeries.filter((v) => v !== null).length >= 2;

  // ---- 幾何 ----
  const svgW = 560;
  const svgH = 220;
  const padL = 48;
  const padR = 54;
  const padT = 24;
  const padB = 54;
  const innerW = svgW - padL - padR;
  const innerH = svgH - padT - padB;
  const lotsMin = -maxTick;
  const lotsSpan = maxTick - lotsMin || 1;

  const xSvg = (i: number) => (points.length === 1 ? padL + innerW / 2 : padL + (i / (points.length - 1)) * innerW);
  // 月初刻度獨立於重繪群組；首筆若太靠近下個月初就略過。
  const monthStarts = points.map((p, i) => i > 0 && p.date.slice(0, 7) !== points[i - 1].date.slice(0, 7) ? i : -1).filter(i => i >= 0);
  if (!monthStarts.length || xSvg(monthStarts[0]) - xSvg(0) >= 30) monthStarts.unshift(0);
  const monthTicks = monthStarts.map(i => {
    const x = xSvg(i).toFixed(1), bottom = padT + innerH;
    return `<line x1="${x}" x2="${x}" y1="${padT}" y2="${bottom}" stroke="#e2e8f0"/>
<line x1="${x}" x2="${x}" y1="${bottom}" y2="${bottom + 4}" stroke="#94a3b8"/>
<text x="${x}" y="${bottom + 15}" text-anchor="middle" font-size="9" fill="#64748b">${Number(points[i].date.slice(5, 7))}月</text>`;
  }).join("");

  const ySvgLots = (v: number) => padT + innerH - ((v - lotsMin) / lotsSpan) * innerH;
  const zeroY = ySvgLots(0);

  const barW = Math.max(2, Math.floor(innerW / points.length) - 1);
  const svgBars = points
    .map((p, i) => {
      const val = p.retailNetLots as number;
      const y = val >= 0 ? ySvgLots(val) : zeroY;
      const h = Math.max(1, Math.abs(ySvgLots(val) - zeroY));
      return `<rect x="${(xSvg(i) - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW}" height="${h.toFixed(1)}" fill="${val >= 0 ? "#dc2626" : "#16a34a"}" fill-opacity="0.7"/>`;
    })
    .join("");

  const leftTicks = [-maxTick, -halfTick, 0, halfTick, maxTick]
    .map((v) => {
      const y = ySvgLots(v).toFixed(1);
      const label = v === 0 ? "0" : `${v >= 0 ? "+" : ""}${fmtWan(v)}`;
      return `<line x1="${padL - 4}" y1="${y}" x2="${padL}" y2="${y}" stroke="#94a3b8" stroke-width="1"/>
<text x="${padL - 6}" y="${y}" text-anchor="end" dominant-baseline="middle" font-size="9" fill="#64748b">${label}</text>`;
    })
    .join("\n");

  /** 把任一條序列（可含 null）畫成右軸折線，回傳 polyline 與刻度。 */
  function rightAxisLine(values: (number | null)[], color: string, offset: number, width = 1.8) {
    const valid = values.map((v, i) => ({ i, v })).filter((p) => p.v !== null) as { i: number; v: number }[];
    if (valid.length < 2) return { path: "", ticks: "", lo: 0, hi: 1 };
    const min = Math.min(...valid.map((p) => p.v));
    const max = Math.max(...valid.map((p) => p.v));
    const span = max - min || 1;
    const lo = min - span * 0.08;
    const hi = max + span * 0.08;
    const y = (v: number) => padT + innerH - ((v - lo) / (hi - lo)) * innerH;
    // 斷點：連續的有效值才連線，中間有 null 就斷開，不內插
    const segs: string[] = [];
    let cur: string[] = [];
    values.forEach((v, i) => {
      if (v === null) {
        if (cur.length > 1) segs.push(cur.join(" "));
        cur = [];
      } else cur.push(`${xSvg(i).toFixed(1)},${y(v).toFixed(1)}`);
    });
    if (cur.length > 1) segs.push(cur.join(" "));
    const path = segs
      .map((pts) => `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linejoin="round"/>`)
      .join("");
    const ticks = [lo, (lo + hi) / 2, hi]
      .map((v) => {
        const yy = y(v).toFixed(1);
        return `<text x="${svgW - padR + 6 + offset}" y="${yy}" text-anchor="start" dominant-baseline="middle" font-size="9" fill="${color}">${Math.round(v).toLocaleString()}</text>`;
      })
      .join("\n");
    return { path, ticks, lo, hi };
  }

  const taiexVals = points.map((p) => (p.taiexClose ?? null) as number | null);
  const taiexLine = rightAxisLine(taiexVals, "#4f46e5", 0, 2.6);
  const taiexValid = taiexVals.map((v, i) => ({ v, i })).filter(p => p.v !== null) as { v: number; i: number }[];
  const taiexExtrema = taiexValid.length < 2 ? [] : [
    { ...taiexValid.reduce((a, b) => b.v > a.v ? b : a), label: "高" },
    { ...taiexValid.reduce((a, b) => b.v < a.v ? b : a), label: "低" },
  ];
  const taiexMarkers = taiexExtrema.map(p => {
    const x = xSvg(p.i), y = padT + innerH - ((p.v - taiexLine.lo) / (taiexLine.hi - taiexLine.lo)) * innerH;
    const anchor = x < 100 ? "start" : x > svgW - 100 ? "end" : "middle";
    return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3" fill="#4f46e5"/>
<text x="${x.toFixed(1)}" y="${(y + (p.label === "高" ? -8 : 13)).toFixed(1)}" text-anchor="${anchor}" fill="#4f46e5" font-size="9">${p.label} ${Math.round(p.v).toLocaleString()}（${points[p.i].date.slice(5).replace("-", "/")}）</text>`;
  }).join("");
  const marginLine = hasMargin ? rightAxisLine(marginSeries, "#ea580c", 0) : { path: "", ticks: "" };

  const breadthY = (v: number) => padT + innerH * (1 - v / 100);
  const breadthPath = breadthSeries.map((v, i) => v === null ? "" : `${i === 0 || breadthSeries[i - 1] === null ? "M" : "L"}${xSvg(i).toFixed(1)},${breadthY(v).toFixed(1)}`).join(" ");
  const breadthStatic = hasBreadth ? `<path d="${breadthPath}" fill="none" stroke="#0f766e" stroke-width="1.8"/>
    <line x1="${padL}" x2="${svgW-padR}" y1="${breadthY(20)}" y2="${breadthY(20)}" stroke="#0f766e" stroke-dasharray="4,3"/>
    <text x="${padL+4}" y="${breadthY(20)-4}" font-size="9" fill="#0f766e">20% 極端低檔</text>
    ${[0, 20, 100].map(v => `<text x="${svgW-padR-4}" y="${breadthY(v)}" text-anchor="end" font-size="9" fill="#0f766e">${v}%</text>`).join("")}` : "";

  const zeroLine = `<line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${svgW - padR}" y2="${zeroY.toFixed(1)}" stroke="#94a3b8" stroke-width="1" stroke-dasharray="4,2"/>`;

  const legendY = svgH - 16;
  const legend =
    `<rect x="${padL}" y="${legendY - 8}" width="10" height="8" fill="#dc2626" fill-opacity="0.7"/>` +
    `<text x="${padL + 13}" y="${legendY}" font-size="9" fill="#64748b">散戶淨多空（萬口）</text>` +
    `<line x1="${padL + 108}" y1="${legendY - 4}" x2="${padL + 124}" y2="${legendY - 4}" stroke="#4f46e5" stroke-width="2.6"/>` +
    `<text x="${padL + 127}" y="${legendY}" font-size="9" fill="#4f46e5">加權指數</text>` +
    (hasMargin
      ? `<line x1="${padL + 190}" y1="${legendY - 4}" x2="${padL + 206}" y2="${legendY - 4}" stroke="#ea580c" stroke-width="1.8"/>` +
        `<text x="${padL + 209}" y="${legendY}" font-size="9" fill="#ea580c">融資餘額（億）</text>`
      : "");

  // 網頁版 hover 用的資料；短 key 控制體積
  const payload = {
    d: points.map((p) => p.date.slice(5)),
    dates: points.map(p => p.date),
    e: taiexExtrema,
    r: lotsValues,
    p: points.map((p) => (p.retailNetPct ?? null)),
    t: taiexVals,
    b: hasBreadth ? breadthSeries : null,
    m: hasMargin ? marginSeries : null,
    n: hasMargin ? maintSeries : null,
    g: { w: svgW, h: svgH, l: padL, rr: padR, t: padT, b: padB, zero: zeroY, min: lotsMin, span: lotsSpan, bw: barW },
  };

  const cb = (id: string, label: string, color: string, checked: boolean) =>
    `<label style="font-size:11px; color:#475569; margin-right:12px; cursor:pointer; white-space:nowrap;">
      <input type="checkbox" class="rt-cb" data-k="${id}"${checked ? " checked" : ""} style="vertical-align:-1px; margin-right:3px; accent-color:${color};">${label}
    </label>`;

  return `<div style="background-color:#f8fafc; border:1px solid #e2e8f0; padding:12px 15px; border-radius:8px; margin-top:10px; margin-bottom:0;" class="rt-root">
    <div style="font-size:12px; font-weight:bold; color:#334155; margin-bottom:4px;">市場情緒趨勢（近${points.length}日）</div>
    <div style="font-size:11px; color:#6b7280; margin-bottom:6px;">長條＝微臺散戶淨多空（正值紅＝偏多、負值綠＝偏空，單位萬口）；折線＝加權指數與上市融資餘額</div>
    ${statLine}
    <div class="rt-ctrl" style="display:none; margin:4px 0 2px;">
      ${cb("r", "微臺散戶口數", "#dc2626", true)}
      ${cb("t", "加權指數", "#4f46e5", true)}
      ${hasMargin ? cb("m", "融資餘額", "#ea580c", false) : ""}
      ${hasMargin ? cb("n", "融資維持率", "#0891b2", false) : ""}
      ${hasBreadth ? cb("b", "站上60日線比例", "#0f766e", false) : ""}
    </div>
    <div style="margin-top:8px; overflow-x:auto; position:relative;" class="rt-wrap">
      <svg xmlns="http://www.w3.org/2000/svg" width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" style="max-width:100%; overflow:visible;" class="rt-svg">
        <g class="rt-months">${monthTicks}</g>
        <g class="rt-bars">${svgBars}</g>
        ${zeroLine}
        ${leftTicks}
        <g class="rt-taiex">${taiexLine.path}${taiexLine.ticks}${taiexMarkers}</g>
        <g class="rt-breadth">${breadthStatic}</g>
        <g class="rt-margin" style="display:none">${marginLine.path}</g>
        <g class="rt-hover" style="display:none"><line class="rt-vline" y1="${padT}" y2="${padT + innerH}" stroke="#94a3b8" stroke-width="1" stroke-dasharray="3,2"/><rect class="rt-date-bg" y="${padT + innerH + 3}" width="52" height="18" rx="4" fill="#0f172a"/><text class="rt-date" y="${padT + innerH + 16}" text-anchor="middle" fill="#fff" font-size="10"/></g>
        <g class="rt-legend">${legend}</g>
      </svg>
      <div class="rt-tip" style="display:none; position:absolute; pointer-events:none; background:rgba(15,23,42,.92); color:#fff; font-size:11px; line-height:1.6; padding:6px 8px; border-radius:5px; white-space:nowrap; z-index:5;"></div>
    </div>
    <div style="font-size:11px; color:#94a3b8; margin-top:6px;" class="rt-hint">
      融資餘額與維持率僅含<strong>上市</strong>；維持率採財經 M 平方算法自算：「Σ普通股融資餘額張數×收盤價 ÷ 融資金額」，不含融券，分子排除 ETF，所以比含 ETF 的算法低約 8～9 點；看趨勢與 130% 追繳線即可。
    </div>
    <details style="font-size:11px; color:#64748b; margin-top:6px; line-height:1.7;">
      <summary style="cursor:pointer;">市場寬度與極端低檔</summary>
      <strong>站上60日線比例（市場寬度）</strong>
      <ul>
        <li>指數看的是「權值股漲多少」，寬度看的是「多少股票在漲」。大部分時間兩者同向（週變動相關 +0.67）。</li>
        <li>加權被台積電等權值股主導，所以寬度高低本身對指數後勢幾乎沒有預測力；「指數創高、寬度沒跟上」的背離在 2019–2026 也沒有統計意義。</li>
        <li>唯一有效的是極端值：比例跌破 20%，代表賣壓已擴散到幾乎所有股票，之後 20 日加權平均 +7.6%（平常 +1.8%）、上漲機率九成，60 日平均 +12.6%。樣本來自 8 段急跌（2020/3 疫情、2021/5、2022 升息兩段、2024/8、2025/1、2025/4 關稅），所以把它當「別在恐慌低點砍倉」的提醒，不是保證。</li>
        <li>寬度用上市櫃普通股還原除權息後的收盤價計算。</li>
      </ul>
    </details>
    <script type="application/json" class="rt-data">${JSON.stringify(payload).replace(/</g, "\\u003c")}</script>
    <script>
    (function(){
      var root=document.currentScript&&document.currentScript.parentNode; if(!root) return;
      var raw=root.querySelector('.rt-data'); if(!raw) return;
      var D=JSON.parse(raw.textContent), G=D.g;
      var svg=root.querySelector('.rt-svg'), wrap=root.querySelector('.rt-wrap'), tip=root.querySelector('.rt-tip');
      var ctrl=root.querySelector('.rt-ctrl'); if(ctrl) ctrl.style.display='block';
      var on={r:true,t:true,m:false,n:false,b:false};
      var innerW=G.w-G.l-G.rr, innerH=G.h-G.t-G.b;
      var COL={r:'#dc2626',t:'#4f46e5',m:'#ea580c',n:'#0891b2',b:'#0f766e'};
      var NAME={r:'散戶淨多空',t:'加權指數',m:'融資餘額',n:'融資維持率',b:'站上60日線比例'};
      function x(i){return D.d.length===1?G.l+innerW/2:G.l+(i/(D.d.length-1))*innerW}
      function fmtWan(v){return (v/10000).toFixed(1)+'萬'}
      function seg(vals,color,lo,hi,width){
        var y=function(v){return G.t+innerH-((v-lo)/(hi-lo))*innerH};
        var out='',cur=[];
        for(var i=0;i<vals.length;i++){
          if(vals[i]===null){ if(cur.length>1) out+='<polyline points="'+cur.join(' ')+'" fill="none" stroke="'+color+'" stroke-width="'+width+'" stroke-linejoin="round"/>'; cur=[]; }
          else cur.push(x(i).toFixed(1)+','+y(vals[i]).toFixed(1));
        }
        if(cur.length>1) out+='<polyline points="'+cur.join(' ')+'" fill="none" stroke="'+color+'" stroke-width="'+width+'" stroke-linejoin="round"/>';
        return out;
      }
      function range(vals){
        var v=vals.filter(function(a){return a!==null});
        if(v.length<2) return null;
        var mn=Math.min.apply(null,v), mx=Math.max.apply(null,v), sp=(mx-mn)||1;
        return [mn-sp*0.08, mx+sp*0.08];
      }
      function paint(){
        root.querySelector('.rt-breadth').innerHTML='';
        // 長條
        var bars='';
        if(on.r){
          for(var i=0;i<D.r.length;i++){
            var v=D.r[i], yv=G.t+innerH-((v-G.min)/G.span)*innerH;
            var top=v>=0?yv:G.zero, h=Math.max(1,Math.abs(yv-G.zero));
            bars+='<rect x="'+(x(i)-G.bw/2).toFixed(1)+'" y="'+top.toFixed(1)+'" width="'+G.bw+'" height="'+h.toFixed(1)+'" fill="'+(v>=0?'#dc2626':'#16a34a')+'" fill-opacity="0.7"/>';
          }
        }
        root.querySelector('.rt-bars').innerHTML=bars;
        // 右軸折線：一次只給一條完整刻度，多條時只畫線避免刻度打架
        var lines=[], keys=['t','m','n','b'], drawn=[], placed=[];
        keys.forEach(function(k){
          var vals=D[k]; if(!on[k]||!vals) return;
          var r=range(vals); if(!r) return;
          if(k==='b') r=[0,100];
          drawn.push({k:k,lo:r[0],hi:r[1]});
          lines.push(seg(vals,COL[k],r[0],r[1],k==='t'?2.6:1.8));
          // 每條勾選的折線都標出區間高低點，顏色跟線一致
          var hi=-1, lo=-1;
          for(var j=0;j<vals.length;j++){ if(vals[j]===null) continue; if(hi<0||vals[j]>vals[hi]) hi=j; if(lo<0||vals[j]<vals[lo]) lo=j; }
          var fmtV=function(v){return k==='n'||k==='b'?v.toFixed(1)+'%':k==='m'?Math.round(v).toLocaleString()+'億':Math.round(v).toLocaleString()};
          [{i:hi,label:'高'},{i:lo,label:'低'}].forEach(function(p){
            if(p.i<0) return;
            var v=vals[p.i], xx=x(p.i), yy=G.t+innerH-((v-r[0])/(r[1]-r[0]))*innerH;
            var anchor=xx<100?'start':xx>G.w-100?'end':'middle';
            var txt=p.label+' '+fmtV(v)+'（'+D.d[p.i].replace('-','/')+'）', tw=txt.length*7;
            var x1=anchor==='start'?xx:anchor==='end'?xx-tw:xx-tw/2, ty=yy+(p.label==='高'?-8:13), dy=p.label==='高'?-11:11;
            // 多條線同一天創高低時標籤會疊在一起：重疊就往外錯開一行
            for(var guard=0;guard<6&&placed.some(function(q){return Math.abs(q.y-ty)<10&&x1<q.x2&&x1+tw>q.x1});guard++){
              ty+=dy;
              if(ty>G.t+innerH+2){ ty=yy-8; dy=-11; }  // 往下會撞到月份刻度，改從點上方往上疊
            }
            placed.push({x1:x1,x2:x1+tw,y:ty});
            lines.push('<circle cx="'+xx.toFixed(1)+'" cy="'+yy.toFixed(1)+'" r="3" fill="'+COL[k]+'"/><text x="'+xx.toFixed(1)+'" y="'+ty.toFixed(1)+'" text-anchor="'+anchor+'" fill="'+COL[k]+'" font-size="9">'+txt+'</text>');
          });
          if(k==='b'){
            var refY=G.t+innerH*0.8;
            lines.push('<line x1="'+G.l+'" x2="'+(G.w-G.rr)+'" y1="'+refY+'" y2="'+refY+'" stroke="'+COL.b+'" stroke-dasharray="4,3"/><text x="'+(G.l+4)+'" y="'+(refY-4)+'" font-size="9" fill="'+COL.b+'">20% 極端低檔</text>');
          }
        });
        var ticks='';
        if(drawn.length===1){
          var d0=drawn[0], yy=function(v){return G.t+innerH-((v-d0.lo)/(d0.hi-d0.lo))*innerH};
          [d0.lo,(d0.lo+d0.hi)/2,d0.hi].forEach(function(v){
            ticks+='<text x="'+(G.w-G.rr+6)+'" y="'+yy(v).toFixed(1)+'" text-anchor="start" dominant-baseline="middle" font-size="9" fill="'+COL[d0.k]+'">'+(d0.k==='n'||d0.k==='b'?v.toFixed(0)+'%':Math.round(v).toLocaleString())+'</text>';
          });
        }
        root.querySelector('.rt-taiex').innerHTML=lines.join('')+ticks;
        root.querySelector('.rt-margin').innerHTML='';
        // 圖例
        var lg='', lx=G.l, ly=G.h-16, legendX=G.l;
        var legendRows=on.b?2:1;
        svg.setAttribute('height',G.h+(legendRows-1)*16);
        svg.setAttribute('viewBox','0 0 '+G.w+' '+(G.h+(legendRows-1)*16));
        if(on.r){ lg+='<rect x="'+lx+'" y="'+(ly-8)+'" width="10" height="8" fill="#dc2626" fill-opacity="0.7"/><text x="'+(lx+13)+'" y="'+ly+'" font-size="9" fill="#64748b">散戶淨多空（萬口）</text>'; lx+=122; }
        keys.forEach(function(k){
          if(!on[k]||!D[k]) return;
          if(lx+NAME[k].length*9+30>G.w-8){lx=legendX;ly+=16;}
          lg+='<line x1="'+lx+'" y1="'+(ly-4)+'" x2="'+(lx+16)+'" y2="'+(ly-4)+'" stroke="'+COL[k]+'" stroke-width="'+(k==='t'?2.6:1.8)+'"/><text x="'+(lx+19)+'" y="'+ly+'" font-size="9" fill="'+COL[k]+'">'+NAME[k]+'</text>';
          lx+=NAME[k].length*9+30;
        });
        root.querySelector('.rt-legend').innerHTML=lg;
      }
      function nearest(clientX){
        var box=svg.getBoundingClientRect();
        var sx=(clientX-box.left)/box.width*G.w;
        var best=0,bd=1e9;
        for(var i=0;i<D.d.length;i++){var dd=Math.abs(x(i)-sx); if(dd<bd){bd=dd;best=i}}
        return best;
      }
      var hov=root.querySelector('.rt-hover'), vline=root.querySelector('.rt-vline');
      function show(e){
        var i=nearest(e.clientX);
        hov.style.display=''; vline.setAttribute('x1',x(i).toFixed(1)); vline.setAttribute('x2',x(i).toFixed(1));
        var date=D.d[i].replace('-','/'), weekday='日一二三四五六'.charAt(new Date(D.dates[i]+'T00:00:00Z').getUTCDay());
        var dx=Math.max(26,Math.min(G.w-26,x(i)));
        root.querySelector('.rt-date-bg').setAttribute('x',dx-26);
        root.querySelector('.rt-date').setAttribute('x',dx);
        root.querySelector('.rt-date').textContent=date;
        var h='<div style="color:#fff;font-size:12px;font-weight:bold;margin-bottom:2px;">'+date+'（週'+weekday+'）</div>';
        if(on.r) h+='<div><span style="color:'+(D.r[i]>=0?'#f87171':'#4ade80')+'">■</span> 散戶淨'+(D.r[i]>=0?'多':'空')+' '+(D.r[i]>=0?'+':'-')+fmtWan(Math.abs(D.r[i]))+'口'+(D.p[i]!==null?'（'+(D.p[i]>=0?'+':'')+D.p[i].toFixed(2)+'%）':'')+'</div>';
        if(on.t&&D.t[i]!==null) h+='<div><span style="color:#818cf8">—</span> 加權 '+D.t[i].toLocaleString()+'</div>';
        if(on.m&&D.m&&D.m[i]!==null) h+='<div><span style="color:#fb923c">—</span> 融資 '+D.m[i].toLocaleString()+' 億</div>';
        if(on.n&&D.n&&D.n[i]!==null) h+='<div><span style="color:#22d3ee">—</span> 維持率 '+D.n[i].toFixed(1)+'%</div>';
        if(on.b&&D.b&&D.b[i]!==null) h+='<div><span style="color:#5eead4">—</span> 站上60MA '+D.b[i].toFixed(1)+'%</div>';
        tip.innerHTML=h; tip.style.display='block';
        var box=svg.getBoundingClientRect(), wb=wrap.getBoundingClientRect();
        var px=box.left-wb.left+x(i)/G.w*box.width;
        tip.style.left=Math.min(Math.max(0,px+10), wrap.clientWidth-tip.offsetWidth-4)+'px';
        tip.style.top='6px';
      }
      svg.addEventListener('mousemove',show);
      svg.addEventListener('mouseleave',function(){hov.style.display='none';tip.style.display='none'});
      [].forEach.call(root.querySelectorAll('.rt-cb'),function(c){
        c.addEventListener('change',function(){ on[c.getAttribute('data-k')]=c.checked; paint(); });
      });
      paint();
    })();
    </script>
  </div>`;
}

/**
 * 外資臺指選擇權未平倉的四個象限。
 *
 * **選擇權的多空不能只看買方**：賣方是收權利金、賭「不會漲過去／不會跌破」，
 * 所以「賣出賣權（Put 賣方）」是偏多，「賣出買權（Call 賣方）」才是偏空。
 * 只看「外資買了多少 Call」會把避險部位讀成看多，這是最常見的誤讀，所以這裡
 * 一定要四格並列、再給一行合成的多空對比，不要只挑其中一格講。
 *
 * 用未平倉而不是當日交易口數：當日交易含大量價差單與隔日沖，方向性意義弱。
 */
function renderForeignOptions(o: MarginOptionsReport["options"] | null | undefined): string {
  if (!o) return "";
  const d = (n: number, unit: string, digits = 0) => {
    const c = n > 0 ? "#dc2626" : n < 0 ? "#16a34a" : "#9ca3af";
    return `<span style="color:${c};">${n >= 0 ? "+" : ""}${n.toLocaleString(undefined, { maximumFractionDigits: digits })}${unit}</span>`;
  };
  const cell = (label: string, tone: "bull" | "bear", s: OptionSide) => {
    const bg = tone === "bull" ? "#fef2f2" : "#f0fdf4";
    const bd = tone === "bull" ? "#fecaca" : "#bbf7d0";
    const fg = tone === "bull" ? "#991b1b" : "#166534";
    return `<td style="padding:6px 8px; background:${bg}; border:1px solid ${bd}; border-radius:6px; vertical-align:top;">
      <div style="font-size:11px; color:${fg}; font-weight:bold; margin-bottom:2px;">${label}</div>
      <div style="font-size:13px; font-weight:bold; color:#334155;">${s.lots.toLocaleString()} 口 <span style="font-size:11px; font-weight:normal;">${d(s.dLots, "")}</span></div>
      <div style="font-size:11px; color:#6b7280;">${s.amount.toLocaleString()} 億 <span>${d(s.dAmount, "", 1)}</span></div>
    </td>`;
  };
  const net = o.bull.lots - o.bear.lots;
  const netD = o.bull.dLots - o.bear.dLots;
  const stance = net > 0 ? "偏多" : net < 0 ? "偏空" : "中性";
  const stanceColor = net > 0 ? "#dc2626" : net < 0 ? "#16a34a" : "#6b7280";

  return `<div style="background:#ffffff; border:1px solid #e2e8f0; padding:12px 15px; border-radius:8px; margin-top:10px;">
    <div style="font-size:12px; font-weight:bold; color:#334155; margin-bottom:2px;">外資臺指選擇權未平倉（${o.dataDate}，括號為對 ${o.prevDate} 的增減）</div>
    <div style="font-size:11px; color:#6b7280; margin-bottom:8px;">
      看多 = 買買權 + 賣賣權；看空 = 賣買權 + 買賣權。<strong>賣方是收權利金賭不會發生</strong>，所以賣賣權算偏多、賣買權算偏空。
    </div>
    <table style="width:100%; border-collapse:separate; border-spacing:4px; table-layout:fixed;">
      <tr>${cell("買進買權 Call 買方（偏多）", "bull", o.call.buy)}${cell("賣出買權 Call 賣方（偏空）", "bear", o.call.sell)}</tr>
      <tr>${cell("賣出賣權 Put 賣方（偏多）", "bull", o.put.sell)}${cell("買進賣權 Put 買方（偏空）", "bear", o.put.buy)}</tr>
    </table>
    <div style="font-size:12px; color:#334155; margin-top:8px; padding:6px 8px; background:#f8fafc; border-radius:6px;">
      合計：看多 <strong>${o.bull.lots.toLocaleString()}</strong> 口（${o.bull.amount} 億）${d(o.bull.dLots, "")}　·　
      看空 <strong>${o.bear.lots.toLocaleString()}</strong> 口（${o.bear.amount} 億）${d(o.bear.dLots, "")}　·　
      淨部位 <strong style="color:${stanceColor};">${stance} ${Math.abs(net).toLocaleString()} 口</strong>（日變化 ${d(netD, " 口")}）
    </div>
  </div>`;
}

/**
 * 大盤趨勢：月線上／下、MA20 與 MA60 的位置，加上規則狀態。
 * 「原因」收在 <details> 裡，內容是 docs/taiex-swing-results.md 的回測結論（2000～2026）。
 */
function renderTaiexTrend(t: TaiexTrend | null | undefined): string {
  if (!t) return "";
  const n0 = (v: number) => Math.round(v).toLocaleString();
  const sgn = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;
  const up = "#dc2626", down = "#16a34a";
  const posColor = t.aboveMA20 ? up : down;
  const dir = (rising: boolean) => (rising ? "上揚" : "下彎");
  const chip = (label: string, hold: boolean, note = "") =>
    `<span style="display:inline-block; margin:2px 6px 2px 0; padding:1px 8px; border-radius:10px; font-size:12px; background:${hold ? "#fef2f2" : "#f0fdf4"}; color:${hold ? up : down}; white-space:nowrap;">${label}：${hold ? "持有" : "空手"}${note}</span>`;
  const cross = t.lastCrossDate ? `，${t.lastCrossDate.slice(5)} 起${t.ma20AboveMA60 ? "黃金交叉" : "死亡交叉"}` : "，半年內沒有交叉";
  const li = (s: string) => `<li style="margin-bottom:4px;">${s}</li>`;
  return `<div style="margin-top:12px; padding:10px 12px; background:#fff; border:1px solid #e2e8f0; border-left:4px solid ${posColor}; border-radius:6px; font-size:13px; line-height:1.7;">
    <div style="font-weight:bold; color:#334155; margin-bottom:2px;">📈 大盤趨勢</div>
    <div><strong style="color:${posColor};">${t.aboveMA20 ? "月線之上" : "月線之下"}</strong>：收 ${t.close.toLocaleString()}，${t.aboveMA20 ? "高於" : "低於"} MA20 ${sgn(t.devMA20)}，已連續 ${t.ma20StreakDays} 個交易日${t.aboveMA20 ? "站上" : "跌破"}月線。</div>
    <div style="color:#475569;">MA20 ${n0(t.ma20)}（${dir(t.ma20Rising)}）／MA60 ${n0(t.ma60)}（${dir(t.ma60Rising)}，收盤${t.devMA60 >= 0 ? "高於" : "低於"} ${sgn(t.devMA60)}）；MA20 在 MA60 ${t.ma20AboveMA60 ? "之上（多頭排列）" : "之下（空頭排列）"}${cross}。</div>
    <div style="margin-top:4px;">${chip("月線規則", t.aboveMA20)}${chip("波段規則 MA20>MA60", t.ma20AboveMA60)}<span style="display:inline-block; margin:2px 6px 2px 0; padding:1px 8px; border-radius:10px; font-size:12px; background:#f1f5f9; color:#475569; white-space:nowrap;">季節：${t.strongSeason ? "11～4 月（偏強季）" : "5～10 月（偏弱季）"}</span>${chip("追蹤組合", t.seasonComboHold, "（未驗證）")}</div>
    <details style="margin-top:6px;">
      <summary style="cursor:pointer; color:#2563eb;">原因：回測依據（加權指數 2000～2026，點開）</summary>
      <ul style="margin:6px 0 0; padding-left:18px; color:#475569;">
        ${li("<strong>月線的價值在躲大空頭，不在多賺。</strong>收盤站上 MA20 持有、跌破空手：年化 9.5%、最大回撤 -24%；買進持有是 6.6%、-66%。但 2020 年後的多頭裡，每條均線規則都輸給買進持有（月線規則 19.9% 對 23.3%）。")}
        ${li("<strong>收盤確認就當下進出。</strong>改成隔天開盤成交，年化掉到 6.3%；連 2 日確認剩 4.4%、連 3 日 3.6%。指數漲幅幾乎都在隔夜跳空，多等一天就讓掉了。")}
        ${li("<strong>MA20 對 MA60 決定波段。</strong>黃金交叉持有、死亡交叉出場：一年約 2 次、勝率 55%、持有中位數 45 天，一半以上的單子抱超過 2 個月；年化 8.2%、回撤 -30%。只看月線一年會進出 12 次、持有中位數 6 天。")}
        ${li("<strong>被洗是常態。</strong>每條規則的短單合計都是虧的（虧掉 6～7 成），靠少數長波段賺回來；事前無法分辨哪一筆會變長波段。高點回落 8%、ATR 移動停利都更差。")}
        ${li("<strong>其他大盤因子都不顯著。</strong>動能、波動、融資、外資台指期淨多單、美股 SPY 都測過；融資 20 日減少之後 60 日反而偏弱，三個年代都一樣。")}
        ${li("<strong>季節是唯一方向一致的訊號，但還不夠顯著。</strong>11～4 月 25 年中有 19 年贏過 5～10 月（t=1.4）。「11～4 月全抱、5～10 月只在 MA20>MA60」年化 12.2%，是看過結果才挑出的組合，只做前瞻追蹤。")}
        ${li("以上都是 1 倍名目本金；用台指期保證金開槓桿，報酬和回撤等比放大。")}
      </ul>
    </details>
  </div>`;
}

function renderMarketDashboard(market: MarketBlock | null | undefined, retailHistory?: MarketHistoryEntry[], marginHistory?: MarginHistoryEntry[], mo?: MarginOptionsReport | null, sentiment?: SentimentHistory, taiexTrend?: TaiexTrend | null, foreignSpot?: ForeignSpotReport | null): string {
  if (!market) return "";

  const rows: string[] = [];

  const fmtIndexChange = (close: number, change: number) => {
    const sign = change >= 0 ? "+" : "";
    const color = change >= 0 ? "#dc2626" : "#16a34a";
    const prevClose = close - change;
    const pct = prevClose !== 0 ? (change / prevClose) * 100 : 0;
    return `<td style="padding: 6px 8px; border-top: 1px solid #eef2f7; color: ${color}; font-weight: bold;">${sign}${change.toFixed(2)} <span style="font-size: 12px;">(${sign}${pct.toFixed(2)}%)</span></td>`;
  };
  const taiex = market.taiex;
  if (taiex) {
    rows.push(`<tr><td style="padding: 6px 10px 6px 0; color: #6b7280; white-space: nowrap; width: 1%; border-top: 1px solid #eef2f7;">加權指數</td><td style="padding: 6px 8px; border-top: 1px solid #eef2f7; font-weight: bold;">${taiex.close.toLocaleString()}</td>${fmtIndexChange(taiex.close, taiex.change)}</tr>`);
  }
  const tpex = market.tpex;
  if (tpex) {
    rows.push(`<tr><td style="padding: 6px 10px 6px 0; color: #6b7280; white-space: nowrap; width: 1%; border-top: 1px solid #eef2f7;">櫃買指數</td><td style="padding: 6px 8px; border-top: 1px solid #eef2f7; font-weight: bold;">${tpex.close.toLocaleString()}</td>${fmtIndexChange(tpex.close, tpex.change)}</tr>`);
  }
  const breadth = market.breadth;
  if (breadth) {
    rows.push(`<tr><td style="padding: 6px 10px 6px 0; color: #6b7280; white-space: nowrap; width: 1%; border-top: 1px solid #eef2f7;">上漲/下跌</td><td style="padding: 6px 8px; border-top: 1px solid #eef2f7;" colspan="2"><span style="color: #dc2626;">${breadth.up}家</span> / <span style="color: #16a34a;">${breadth.down}家</span>　漲停 <strong style="color: #dc2626;">${breadth.limitUp}</strong> / 跌停 <strong style="color: #16a34a;">${breadth.limitDown}</strong></td></tr>`);
  }
  const dt = market.dayTrade;
  if (dt) {
    const dtPct = (v: number | null | undefined) => (typeof v === "number" && isFinite(v) ? `${v.toFixed(2)}%` : "—");
    rows.push(`<tr><td style="padding: 6px 10px 6px 0; color: #6b7280; white-space: nowrap; width: 1%; border-top: 1px solid #eef2f7;">當沖比重</td><td style="padding: 6px 8px; border-top: 1px solid #eef2f7;" colspan="2">上市 ${dtPct(dt.twseVolumePct)}　上櫃 ${dtPct(dt.tpexVolumePct)}</td></tr>`);
  }
  const insti = market.institutional;
  if (insti) {
    const fmt = (n: number) => {
      const color = n >= 0 ? "#dc2626" : "#16a34a";
      const sign = n >= 0 ? "+" : "";
      return `<span style="color: ${color}; font-weight: bold;">${sign}${n.toFixed(1)}</span>`;
    };
    rows.push(`<tr><td style="padding: 6px 10px 6px 0; color: #6b7280; white-space: nowrap; width: 1%; border-top: 1px solid #eef2f7;">三大法人(上市)</td><td style="padding: 6px 8px; border-top: 1px solid #eef2f7;" colspan="2">合計 ${fmt(insti.totalNet)} 億　<span style="color:#9ca3af; font-size:12px;">外資 ${fmt(insti.foreignNet)}／投信 ${fmt(insti.trustNet)}／自營 ${fmt(insti.dealerNet)}</span></td></tr>`);
  }
  const mfr = market.microFuturesRetail;
  if (mfr) {
    const netPct = mfr.retailNetPct.toFixed(2);
    const netColor = mfr.retailNetPct < 0 ? "#16a34a" : "#dc2626";
    rows.push(`<tr><td style="padding: 6px 10px 6px 0; color: #6b7280; white-space: nowrap; width: 1%; border-top: 1px solid #eef2f7;">微臺散戶淨多空</td><td style="padding: 6px 8px; border-top: 1px solid #eef2f7; color: ${netColor}; font-weight: bold;" colspan="2">${netPct}%　<span style="font-size: 11px; color: #9ca3af;">(${mfr.dataDate})</span></td></tr>`);
  }

  // 融資餘額／維持率。與盤後資料同一天才顯示，避免把昨天的數字混進今天的儀表板。
  const mg = mo?.margin;
  if (mg) {
    const dColor = mg.dAmount >= 0 ? "#dc2626" : "#16a34a";
    const dSign = mg.dAmount >= 0 ? "+" : "";
    // 130% 是追繳線；166.7% 約為融資 6 成買進的損益兩平水位。離追繳線還很遠時只是背景資訊，
    // 逼近時才是風險訊號，所以低於門檻才變色。
    const mt = mg.maintenance;
    const mtColor = mt === null ? "#9ca3af" : mt < 140 ? "#dc2626" : mt < 166 ? "#ea580c" : "#334155";
    rows.push(
      `<tr><td style="padding: 6px 10px 6px 0; color: #6b7280; white-space: nowrap; width: 1%; border-top: 1px solid #eef2f7;">融資餘額(上市)</td><td style="padding: 6px 8px; border-top: 1px solid #eef2f7; font-weight: bold;">${mg.twseAmount.toLocaleString()} 億</td><td style="padding: 6px 8px; border-top: 1px solid #eef2f7; color: ${dColor}; font-weight: bold;">${dSign}${mg.dAmount.toFixed(1)} 億<span style="color:#9ca3af; font-weight:normal; font-size:11px;">　${mg.twseLots.toLocaleString()} 張${mg.tpexLots ? `／上櫃 ${mg.tpexLots.toLocaleString()} 張` : ""}</span></td></tr>`,
    );
    rows.push(
      `<tr><td style="padding: 6px 10px 6px 0; color: #6b7280; white-space: nowrap; width: 1%; border-top: 1px solid #eef2f7;">融資維持率</td><td style="padding: 6px 8px; border-top: 1px solid #eef2f7; color: ${mtColor}; font-weight: bold;" colspan="2">${mt === null ? "—" : `${mt.toFixed(1)}%`}<span style="color:#9ca3af; font-weight:normal; font-size:11px;">　M 平方算法自算，追繳線 130%${mg.maintenanceCoverage ? `　涵蓋 ${mg.maintenanceCoverage.stocks} 檔` : ""}</span></td></tr>`,
    );
  }

  if (rows.length === 0) return "";

  const trendHtml = retailHistory ? renderRetailTrend(retailHistory, marginHistory, sentiment) : "";
  const optionsHtml = renderForeignOptions(mo?.options);

  return `<div style="background-color: #f8fafc; border: 1px solid #e2e8f0; padding: 15px; border-radius: 8px; margin-bottom: 20px;">
  <h3 style="margin-top: 0; color: #334155;">📊 市場儀表板</h3>
  <table style="border-collapse: collapse; font-size: 14px; width: 100%; line-height: 1.5;">
    ${rows.join("\n    ")}
  </table>
  ${renderTaiexTrend(taiexTrend)}
  ${trendHtml}
  ${renderCreditVsSp500(sentiment?.credit ?? [])}
  ${optionsHtml}
  ${renderForeignSpotSignal(foreignSpot, foreignSpot?.tradingDate ?? "")}
</div>`;
}

function renderLegend(): string {
  const item = (badge: string, desc: string) =>
    `<div style="margin-bottom: 6px; display: flex; align-items: flex-start; gap: 6px;">${badge}<span style="color: #64748b;">${desc}</span></div>`;

  return `<div style="background-color: #f8fafc; border: 1px solid #e2e8f0; padding: 15px; border-radius: 8px; margin-bottom: 20px;">
  <h3 style="margin-top: 0; color: #334155; font-size: 16px;">🔖 圖例說明</h3>
  <div style="font-size: 13px; line-height: 1.7;">
    ${item(boardBadge("long"), "今天在多空名單的做多候選")}
    ${item(boardBadge("avoid"), "今天在多空名單的「不要買」，理由看多空名單")}
    ${item(`<span style="background-color: #e0e7ff; color: #4338ca; padding: 1px 4px; border-radius: 4px; white-space: nowrap; font-size: 11px;">期貨(級距N XX% · 小型)</span>`, "個股有期貨合約；級距=保證金級距，%=原始保證金率；標「小型」代表另有小型期貨（100 股，標準型 2,000 股）")}
    ${item(`<span style="color: #dc2626; font-size: 11px;">外本比 +X%</span> / <span style="color: #16a34a; font-size: 11px;">外本比 −X%</span>`, "外資買賣超佔已發行股數比例（+買超紅、−賣超綠；顯示門檻 ≥ 0.2%）")}
    ${item(`<span style="color: #dc2626; font-size: 11px;">投本比 +X%</span> / <span style="color: #16a34a; font-size: 11px;">投本比 −X%</span>`, "投信買賣超佔已發行股數比例（與外本比同義，投信版；顯示門檻 ≥ 0.1%）")}
    ${item(`<span style="color: #6b7280; font-size: 11px;">沖X%</span>`, "當日當沖佔成交量比例（≥40% 才標，代表投機/隔日沖盤偏多）")}
    ${item(`<span style="color: #d97706; font-size: 11px;">⚠</span>`, "注意股")}
    ${item(`<span style="color: #dc2626; font-size: 11px;">⛔</span>`, "處置股")}
    ${item(`<span style="background-color: #fef9c3; color: #92400e; padding: 1px 4px; border-radius: 4px; white-space: nowrap; font-size: 11px;">🔻 退潮警訊</span>`, "前幾日強勢族群今天落入弱勢榜（換手/退潮）")}
    ${item(`<span style="background-color: #e5e7eb; color: #6b7280; padding: 1px 4px; border-radius: 4px; white-space: nowrap; font-size: 11px;">⚠ 題材未經新聞驗證</span>`, "該族群，因為沒有找到新聞，而是用 AI 模型裡的產業資料做推論，所以信心度比較低")}
    ${item(`<span style="background-color: #e5e7eb; color: #374151; padding: 1px 4px; border-radius: 4px; white-space: nowrap; font-size: 11px;">疑似隔日沖</span>`, "昨漲停今爆當沖收黑的投機出貨足跡")}
    ${item(`<span style="background-color: #dc2626; color: white; padding: 1px 4px; border-radius: 4px; white-space: nowrap; font-size: 11px;">隔日沖慣犯</span>`, "近期重複出現的隔日沖出貨足跡")}
  </div>
</div>`;
}

/**
 * 信用利差：資金鬆緊的直接讀數。利差走闊＝市場要求更高的風險補償＝資金在收縮。
 * 用 bps 呈現而不是百分比漲跌——利差本身就是「幾個百分點」，再算 % 變化沒有意義。
 * 走闊用紅（風險升高）、收斂用綠，跟報告其餘部分的紅漲綠跌一致。
 */
function renderCredit(credit: CreditSpread[] | null | undefined): string {
  if (!credit || credit.length === 0) return "";
  const cells = credit
    .map((c) => {
      const d = c.chg1d;
      const color = d === null ? "#6b7280" : d > 0 ? "#dc2626" : d < 0 ? "#16a34a" : "#6b7280";
      const dTxt = d === null ? "—" : `${d > 0 ? "+" : ""}${d}bps`;
      // 百分位是「這個利差在近一年裡的相對高低」，比絕對數字更好判斷是不是真的緊。
      const p = c.pctile1y;
      const pTxt = p === null ? "" : `<span style="color:#9ca3af;"> 近一年 ${p} 百分位</span>`;
      const m = c.chg1m;
      const mTxt = m === null ? "" : `<span style="color:#9ca3af;"> 月${m > 0 ? "+" : ""}${m}</span>`;
      return `<span style="display:inline-block; margin:0 10px 4px 0; white-space:nowrap;" title="${escHtml(c.note)}"><span style="color:#6b7280;">${escHtml(c.name)}</span> <strong>${c.bps}bps</strong> <span style="color:${color}; font-weight:bold;">${dTxt}</span>${mTxt}${pTxt}</span>`;
    })
    .join("");
  const asOf = credit[0]?.asOf ?? "";
  return `<tr><td style="padding:4px 8px; color:#6b7280; vertical-align:top; white-space:nowrap;">信用利差<div style="font-size:11px; color:#9ca3af;">${asOf}</div></td><td style="padding:4px 8px;">${cells}<div style="font-size:11px; color:#9ca3af; margin-top:2px;">ICE BofA OAS（公司債對公債的風險溢酬，CDS 的公開替代品）；走闊＝資金收縮、風險偏好下降。資料源 FRED，比美股晚一天。</div></td></tr>`;
}

/**
 * 過去一天的國際大事時間軸。
 *
 * 這一段回答的是「我睡覺的時候世界發生了什麼」——台股收盤到隔天開盤中間，美股整個
 * 交易日、各國央行與地緣事件都在這段空窗發生，光看指數漲跌幅看不出原因。
 * 每列刻意壓成一行可掃：時間 → 類別 → 事實 → 對台股方向，第二行才是影響鏈。
 *
 * 用 <table> 而不是 flex：Gmail 會剝掉 flex，表格在所有用戶端都畫得出來。
 */
const EVENT_CAT_COLOR: Record<string, [string, string]> = {
  央行: ["#e0e7ff", "#4338ca"],
  數據: ["#dbeafe", "#1d4ed8"],
  地緣: ["#fee2e2", "#991b1b"],
  政治: ["#fee2e2", "#991b1b"],
  關稅: ["#ffedd5", "#9a3412"],
  財報: ["#dcfce7", "#15803d"],
  科技: ["#dcfce7", "#15803d"],
  原物料: ["#fef9c3", "#a16207"],
  休市: ["#f3e8ff", "#7e22ce"],
};

function renderIntlEvents(events: IntlEvent[] | null | undefined, window: string | undefined): string {
  if (!events || events.length === 0) return "";
  const rows = events
    .map((e) => {
      const [bg, fg] = EVENT_CAT_COLOR[e.cat] ?? ["#e5e7eb", "#374151"];
      // 台股慣例紅漲綠跌：利多紅、利空綠。
      const impactColor = e.impact === "利多" ? "#dc2626" : e.impact === "利空" ? "#16a34a" : "#6b7280";
      const impactHtml = e.impact
        ? `<span style="color:${impactColor}; font-weight:bold; white-space:nowrap;">${e.impact}</span>`
        : "";
      // 重要度高的用左側色條標出來，掃的時候先看有色條那幾條就好。
      const accent = e.level === "高" ? "border-left:3px solid #0284c7;" : "border-left:3px solid transparent;";
      const chain = e.chain ? `<div style="color:#64748b; font-size:12px; margin-top:2px;">${escHtml(e.chain)}</div>` : "";
      return `<tr><td style="padding:6px 8px; ${accent} vertical-align:top; white-space:nowrap; color:#6b7280; font-size:12px;">${escHtml(e.when)}</td>
      <td style="padding:6px 6px; vertical-align:top; white-space:nowrap;"><span style="background-color:${bg}; color:${fg}; padding:1px 6px; border-radius:10px; font-size:11px;">${escHtml(e.cat)}</span></td>
      <td style="padding:6px 8px; vertical-align:top;"><span style="color:#1f2937; font-weight:${e.level === "高" ? "bold" : "normal"};">${escHtml(e.title)}</span> ${impactHtml}${chain}</td></tr>`;
    })
    .join("");
  const win = window
    ? `<div style="font-size:12px; color:#64748b; margin:0 0 6px 0;">涵蓋區間：${escHtml(window)}</div>`
    : "";
  return `<div style="margin-bottom:12px;">
    <div style="font-weight:bold; color:#0369a1; font-size:14px; margin-bottom:4px;">🕒 過去一天大事</div>
    ${win}
    <table style="width:100%; border-collapse:collapse; font-size:13px; background-color:#ffffff; border:1px solid #e0f2fe; border-radius:6px;"><tbody>${rows}</tbody></table>
  </div>`;
}

/**
 * 未來 7 天總經行事曆：券商週末發的「下週重要數據」，但每天以當下為起點滾動，
 * 已公布的不再出現。依日期分組，高重要度的粗體加左側色條。
 */
function renderIntlCalendar(items: IntlCalendarItem[] | null | undefined, fedwatch: string | undefined): string {
  if ((!items || items.length === 0) && !fedwatch) return "";
  const weekday = ["日", "一", "二", "三", "四", "五", "六"];
  const rows: string[] = [];
  let lastDate = "";
  for (const e of items ?? []) {
    if (e.date !== lastDate) {
      lastDate = e.date;
      const label = `${e.date.slice(5).replace("-", "/")}（${weekday[new Date(`${e.date}T12:00:00Z`).getUTCDay()]}）`;
      rows.push(`<tr><td colspan="3" style="padding:6px 8px 2px; font-weight:bold; color:#0369a1; font-size:12px; border-top:1px solid #e0f2fe;">${label}</td></tr>`);
    }
    const [bg, fg] = EVENT_CAT_COLOR[e.cat] ?? ["#e5e7eb", "#374151"];
    const high = e.level === "高";
    const accent = high ? "border-left:3px solid #0284c7;" : "border-left:3px solid transparent;";
    const note = e.note ? `<span style="color:#64748b; font-size:12px;">　${escHtml(e.note)}</span>` : "";
    const region = e.region ? `<span style="color:#6b7280;">${escHtml(e.region)}</span> ` : "";
    rows.push(`<tr><td style="padding:4px 8px; ${accent} vertical-align:top; white-space:nowrap; color:#6b7280; font-size:12px;">${e.time ? escHtml(e.time) : "全天"}</td>
      <td style="padding:4px 6px; vertical-align:top; white-space:nowrap;"><span style="background-color:${bg}; color:${fg}; padding:1px 6px; border-radius:10px; font-size:11px;">${escHtml(e.cat)}</span></td>
      <td style="padding:4px 8px; vertical-align:top;">${region}<span style="color:#1f2937; font-weight:${high ? "bold" : "normal"};">${escHtml(e.title)}</span>${note}</td></tr>`);
  }
  const fw = fedwatch
    ? `<div style="font-size:12px; color:#4338ca; margin:0 0 6px 0;">FedWatch：${escHtml(fedwatch)}</div>`
    : "";
  const table = rows.length
    ? `<table style="width:100%; border-collapse:collapse; font-size:13px; background-color:#ffffff; border:1px solid #e0f2fe; border-radius:6px;"><tbody>${rows.join("")}</tbody></table>`
    : "";
  return `<div style="margin-bottom:12px;">
    <div style="font-weight:bold; color:#0369a1; font-size:14px; margin-bottom:4px;">📅 未來 7 天重要行事曆（台北時間）</div>
    ${fw}
    ${table}
  </div>`;
}

/**
 * 美股指標股：台股電子供應鏈的隔夜對照組。
 *
 * 價格全部來自 fetch-intl-market.ts（程式抓的），worker 只補「為什麼動 / 對到台股誰」，
 * 所以就算 worker 沒跑，這段仍然有完整數字。名單固定、由強到弱排，掃第一行就知道
 * 昨晚是 AI 晶片在噴還是記憶體在殺。
 */
function renderIntlMovers(movers: IntlMover[] | null | undefined): string {
  if (!movers || movers.length === 0) return "";
  const chips = movers
    .map((m) => {
      const up = m.pct >= 0;
      const color = up ? "#dc2626" : "#16a34a";
      return `<span style="display:inline-block; margin:0 10px 4px 0; white-space:nowrap;"><span style="color:#6b7280;">${m.name}</span> <strong>${m.close.toLocaleString()}</strong> <span style="color:${color}; font-weight:bold;">${up ? "+" : ""}${m.pct.toFixed(2)}%</span></span>`;
    })
    .join("");
  // 有 worker 註解的才展開成一行說明，沒有的就只是上面那排數字，不硬湊理由。
  const notes = movers
    .filter((m) => m.why)
    .map((m) => {
      const up = m.pct >= 0;
      const color = up ? "#dc2626" : "#16a34a";
      const tw = m.tw ? `<span style="color:#9ca3af;">　台股連動：${escHtml(m.tw)}</span>` : "";
      return `<div style="margin-top:4px; font-size:12px; color:#475569;"><strong style="color:#1f2937;">${m.name}</strong> <span style="color:${color}; font-weight:bold;">${up ? "+" : ""}${m.pct.toFixed(2)}%</span>　${m.why ? escHtml(m.why) : ""}${tw}</div>`;
    })
    .join("");
  return `<div style="margin-bottom:12px;">
    <div style="font-weight:bold; color:#0369a1; font-size:14px; margin-bottom:4px;">🇺🇸 美股指標股（最近一個收盤）</div>
    <div style="font-size:13px;">${chips}</div>
    ${notes}
  </div>`;
}

/**
 * 美股板塊資金流向熱圖。
 *
 * 回答的問題是「錢往哪個板塊跑」——指數收紅收黑是結果，板塊之間的相對強弱才看得出
 * 資金在做什麼輪動，而且直接對得上台股的族群（半導體→台積電供應鏈、非必需消費→
 * 電商/零售代工）。
 *
 * 主數字有兩種來源，優先用真正的資金流：
 *  - **淨流量**：ETF 淨申購／贖回（股數變化 × 淨值），是真的有錢進出。需要跨日快照，
 *    所以剛開始跑的前幾天沒有這個數字（見 fetch-sector-flows.ts）。
 *  - **週漲跌幅**：流量還沒累積出來時的替代主數字，至少仍看得出板塊相對強弱。
 * 兩者混用會誤導，所以整張圖一次只用同一種，標題直接寫明現在看的是哪一種。
 *
 * 顏色沿用報告一貫的台股慣例**紅＝流入／上漲、綠＝流出／下跌**（與多數美股網站相反），
 * 深淺按當日最大絕對值等比例，讓小格子也拉得開。
 * 版面用固定四欄的 <table>：Gmail 不支援 grid，表格在所有用戶端都畫得出來。
 */
function sectorTileColor(v: number, max: number): { bg: string; fg: string } {
  const t = max > 0 ? Math.min(1, Math.abs(v) / max) : 0;
  const light = 0.95 - 0.35 * Math.sqrt(t);
  const [h, sat] = v >= 0 ? [0, 72] : [145, 45];
  return { bg: `hsl(${h}, ${sat}%, ${Math.round(light * 100)}%)`, fg: v >= 0 ? "#991b1b" : "#166534" };
}

function fmtFlow(usd: number): string {
  const abs = Math.abs(usd);
  if (abs >= 1e9) return `$${(abs / 1e9).toFixed(2)}B`;
  return `$${Math.round(abs / 1e6)}M`;
}

function renderSectorFlows(sectors: SectorFlow[] | null | undefined): string {
  if (!sectors || sectors.length === 0) return "";

  // 全部板塊都算得出流量才用流量當主數字：只有一半有數字的話，格子之間沒得比。
  const useFlow = sectors.every((s) => s.flow1w !== null);
  const days = sectors.find((s) => s.flowDays1w)?.flowDays1w ?? null;
  const metric = (s: SectorFlow): number | null => (useFlow ? s.flow1w : s.ret1w);
  const label = useFlow
    ? `ETF 淨流量${days ? `（近 ${days} 個交易日）` : ""}`
    : "近 5 個交易日漲跌幅";

  const values = sectors.map((s) => metric(s)).filter((v): v is number => v !== null);
  if (values.length === 0) return "";
  const max = Math.max(...values.map(Math.abs));

  // 由強到弱排：第一格就是昨晚資金最集中的板塊。
  const sorted = [...sectors].sort((a, b) => (metric(b) ?? -Infinity) - (metric(a) ?? -Infinity));

  const tile = (s: SectorFlow): string => {
    const v = metric(s);
    if (v === null) return `<td style="width:25%; padding:3px;"></td>`;
    const { bg, fg } = sectorTileColor(v, max);
    const arrow = v >= 0 ? "↑" : "↓";
    const main = useFlow ? fmtFlow(v) : `${Math.abs(v).toFixed(2)}%`;
    const sub = [
      s.rsi14 !== null ? `RSI ${s.rsi14.toFixed(1)}` : "",
      s.pe !== null ? `PE ${s.pe.toFixed(1)}x` : "",
      useFlow && s.ret1w !== null ? `週${s.ret1w >= 0 ? "+" : ""}${s.ret1w.toFixed(1)}%` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return `<td style="width:25%; padding:3px; vertical-align:top;">
      <div style="background-color:${bg}; border-radius:8px; padding:10px 8px; text-align:center;">
        <div style="color:#1f2937; font-weight:bold; font-size:13px;">${s.name}</div>
        <div style="color:${fg}; font-weight:bold; font-size:16px; margin:3px 0;">${arrow} ${main}</div>
        <div style="color:#6b7280; font-size:11px;">${sub}</div>
      </div></td>`;
  };

  const rows: string[] = [];
  for (let i = 0; i < sorted.length; i += 4) {
    const cells = sorted.slice(i, i + 4).map(tile);
    while (cells.length < 4) cells.push(`<td style="width:25%; padding:3px;"></td>`);
    rows.push(`<tr>${cells.join("")}</tr>`);
  }

  // 沒有流量時把原因寫清楚，不然看到「漲跌幅」會以為是流量。
  const note = useFlow
    ? "ETF 淨申購／贖回推算（流通股數變化 × 淨值），正＝資金淨流入。紅＝流入、綠＝流出。"
    : "淨流量需要跨日的流通股數快照，從今天開始累積，滿 5 個交易日後這張圖會改用真正的資金流量；目前先以近 5 日漲跌幅呈現板塊強弱。";

  return `<div style="margin-bottom:12px;">
    <div style="font-weight:bold; color:#0369a1; font-size:14px; margin-bottom:4px;">🗺️ 美股板塊熱圖（${label}）</div>
    <table style="width:100%; border-collapse:collapse;"><tbody>${rows.join("")}</tbody></table>
    <div style="font-size:11px; color:#9ca3af; margin-top:4px;">${note}</div>
  </div>`;
}

/** 首頁標的的外部圖表連結；key 對應 fetch-intl-market.ts 的 SYMBOLS。 */
const YAHOO_QUOTE = "https://tw.stock.yahoo.com/quote/";
const CHART_LINKS: Record<string, string> = {
  taiex: "https://tw.stock.yahoo.com/quote/%5ETWII",
  tpex: "https://tw.stock.yahoo.com/quote/%5ETWOII",
  sp500: `${YAHOO_QUOTE}%5EGSPC`,
  dji: `${YAHOO_QUOTE}%5EDJI`,
  nasdaq: `${YAHOO_QUOTE}%5EIXIC`,
  sox: `${YAHOO_QUOTE}%5ESOX`,
  us10y: `${YAHOO_QUOTE}%5ETNX`,
  wti: `${YAHOO_QUOTE}CL%3DF`,
  dxy: `${YAHOO_QUOTE}DX-Y.NYB`,
  nikkei: `${YAHOO_QUOTE}%5EN225`,
  kospi: `${YAHOO_QUOTE}%5EKS11`,
  hsi: `${YAHOO_QUOTE}%5EHSI`,
  china_adr: `${YAHOO_QUOTE}PGJ`,
  gold: `${YAHOO_QUOTE}GC%3DF`,
  btc: `${YAHOO_QUOTE}BTC-USD`,
  scfi: "https://en.sse.net.cn/indices/scfinew.jsp",
  breadth: "https://www.twse.com.tw/zh/trading/historical/mi-index.html",
  institutional: "https://www.wantgoo.com/stock/institutional-investors/three-trade-for-trading-amount",
  margin: "https://www.wantgoo.com/stock/margin-trading/market-price/taiex",
  foreignOptions: "https://www.taifex.com.tw/cht/3/callsAndPutsDate",
};

/** 同一套規則也供舊快照使用；缺少月線時明示資料缺。 */
function renderMarketRegime(intl: IntlBlock | null | undefined): string {
  const indices = intl?.indices ?? [];
  const regime = computeMarketRegime(indices);
  const MACRO_ROW_KEYS = new Set(["us10y", "wti", "dxy"]);

  /** 計分說明：股市指數在月線上加分；殖利率／油價／美元反向（月線下或月線下彎加分、月線上且上彎扣分）。 */
  function regimeScoreLine(regime: MarketRegime): string {
    if (!regime.breakdown) return "";
    const sign = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}`;
    const parts = [`基準 50`, `各項合計 ${sign(regime.itemTotal ?? 0)}`];
    if (regime.bonus) parts.push(`美股四大全在月線上 +${regime.bonus}`);
    const raw = 50 + (regime.itemTotal ?? 0) + (regime.bonus ?? 0);
    const capNote = regime.capped ? `；因美股轉弱觸發紅燈上限，壓到 ${regime.score}` : "";
    return `計分：${parts.join(" ＋ ")} ＝ ${Math.min(100, Math.max(0, raw)).toFixed(1)}${capNote}。權重以有資料的項目為分母；單項得分 = 50 × 權重 × 方向（利多 +1、利空 −1、中性 0）。股市指數月線上為利多；殖利率、油價、美元在月線下或月線下彎為利多，月線上且上彎為利空，月線上但走平為中性。`;
  }
  const lights = {
    green: { color: "#16a34a", label: "綠燈 · 環境偏多" },
    yellow: { color: "#d97706", label: "黃燈 · 環境轉弱" },
    red: { color: "#dc2626", label: "紅燈 · 環境偏空" },
  };
  const light = lights[regime.signal];
  const groups = [
    { title: "台股大盤", items: [["taiex", "加權指數"], ["tpex", "櫃買指數"]] },
    { title: "美股四大", items: [["sp500", "標普500"], ["dji", "道瓊工業"], ["nasdaq", "那斯達克"], ["sox", "費城半導體"]] },
    { title: "殖利率／油價／美元（低於月線或月線下彎有利）", items: [["us10y", "美10年期殖利率"], ["wti", "西德州原油"], ["dxy", "美元指數"]] },
    { title: "日韓／恒生／中概", items: [["nikkei", "日經225"], ["kospi", "韓國KOSPI"], ["hsi", "恒生指數"], ["china_adr", "中概股(金龍)"]] },
  ];
  const num = (n: number | undefined) => typeof n === "number" && Number.isFinite(n)
    ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "資料缺";
  const tables = groups.map((g) => {
    const rows = g.items.map(([key, name]) => {
      const i = indices.find((x) => x.key === key);
      const validMa = typeof i?.ma20 === "number" && Number.isFinite(i.ma20) && i.ma20 > 0;
      const above = validMa && typeof i?.aboveMa20 === "boolean" ? i.aboveMa20 : undefined;
      const gap = typeof i?.ma20GapPct === "number" && Number.isFinite(i.ma20GapPct) ? i.ma20GapPct : undefined;
      const color = above === undefined ? "#6b7280" : above ? "#dc2626" : "#16a34a";
      const item = regime.breakdown?.find((b) => b.key === key);
      // 殖利率／油價／美元是反向指標：位置欄直接寫對股市的意義，顏色照意義（紅＝利多、綠＝利空）。
      const macro = MACRO_ROW_KEYS.has(key);
      const meaning = !item ? "" : item.direction > 0 ? "利多" : item.direction < 0 ? "利空" : "中性";
      const meaningColor = !item ? "#6b7280" : item.direction > 0 ? "#dc2626" : item.direction < 0 ? "#16a34a" : "#6b7280";
      const position = above === undefined ? "資料缺" : `${above ? "月線上" : "月線下"}${macro && meaning ? `・${meaning}` : ""}`;
      const pts = item ? `${item.points > 0 ? "+" : ""}${item.points.toFixed(1)}` : "—";
      return `<tr><th scope="row" style="text-align:left;font-weight:normal;padding:5px 2px;"><a href="${CHART_LINKS[key]}" target="_blank" rel="noopener" style="color:inherit;">${escHtml(i?.name ?? name)}</a></th><td>${num(i?.close)}</td><td>${validMa ? num(i.ma20) : "資料缺"}</td><td style="color:${macro ? "#334155" : color};">${gap === undefined ? "資料缺" : `${gap > 0 ? "+" : ""}${gap.toFixed(2)}%`}</td><td style="color:${macro ? meaningColor : color};">${position}</td><td>${item ? `${item.weightPct.toFixed(1)}%` : "—"}</td><td style="color:${meaningColor};">${pts}</td></tr>`;
    }).join("");
    return `<div style="margin-top:10px;font-size:12px;font-weight:bold;color:#475569;">${g.title}</div>
      <table style="width:100%;table-layout:fixed;border-collapse:collapse;font-size:11px;line-height:1.5;overflow-wrap:anywhere;text-align:right;">
        <thead><tr><th scope="col" style="width:22%;text-align:left;">指數</th><th scope="col">收盤</th><th scope="col">月線</th><th scope="col">偏離%</th><th scope="col" style="width:17%;">位置</th><th scope="col">權重</th><th scope="col">得分</th></tr></thead><tbody>${rows}</tbody>
      </table>`;
  }).join("");
  return `<section class="market-regime" aria-label="台股與國際多空燈號" style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;padding:12px 14px;margin-bottom:12px;color:#334155;min-width:0;">
    <h3 style="margin:0 0 8px;font-size:16px;">台股與國際多空燈號</h3>
    <div style="font-size:20px;font-weight:800;color:${light.color};"><span aria-hidden="true" style="display:inline-block;width:20px;height:20px;border-radius:50%;background:${light.color};vertical-align:middle;"></span> ${light.label} · ${regime.score} / 100</div>
    <p style="font-size:13px;line-height:1.7;margin:6px 0;">${escHtml(regime.conclusion)}</p>
    <div style="font-size:11px;color:#64748b;">燈號：綠＝偏多、黃＝轉弱、紅＝偏空；表格沿用紅漲綠跌。燈號只描述市場環境，部位大小以「抱股水位」為準。以各市場最近已收盤資料判定。</div>
    <div style="font-size:11px;color:#64748b;line-height:1.6;margin-top:4px;">${escHtml(regimeScoreLine(regime))}</div>
    ${tables}
    <details style="font-size:12px;margin-top:10px;line-height:1.7;"><summary>逐項理由與資料缺漏</summary><ul style="padding-left:18px;">${regime.reasons.map((r) => `<li>${escHtml(r)}</li>`).join("")}</ul></details>
  </section>`;
}

function renderIntl(intl: IntlBlock | null | undefined): string {
  if (!intl) return "";
  const { summary, indices, credit, events, movers, window, sectors, calendar, fedwatch } = intl;
  if (
    !summary &&
    (!calendar || calendar.length === 0) &&
    (!indices || indices.length === 0) &&
    (!credit || credit.length === 0) &&
    (!events || events.length === 0) &&
    (!movers || movers.length === 0) &&
    (!sectors || sectors.length === 0)
  )
    return "";

  let tableHtml = "";
  const creditRow = renderCredit(credit);
  if ((indices && indices.length > 0) || creditRow) {
    // 依出現順序保留 region 分組，每個 region 一列標題 + 各標的。
    const order: string[] = [];
    const byRegion = new Map<string, IntlIndex[]>();
    for (const idx of indices ?? []) {
      if (!byRegion.has(idx.region)) {
        byRegion.set(idx.region, []);
        order.push(idx.region);
      }
      byRegion.get(idx.region)!.push(idx);
    }
    const rows: string[] = [];
    for (const region of order) {
      const items = byRegion.get(region)!;
      const cells = items
        .map((i) => {
          const up = i.pct >= 0;
          const color = up ? "#dc2626" : "#16a34a";
          const sign = up ? "+" : "";
          return `<span style="display:inline-block; margin:0 10px 4px 0; white-space:nowrap;"><span style="color:#6b7280;">${i.name}</span> <strong>${i.close.toLocaleString()}</strong> <span style="color:${color}; font-weight:bold;">${sign}${i.pct.toFixed(2)}%</span></span>`;
        })
        .join("");
      rows.push(
        `<tr><td style="padding:4px 8px; color:#6b7280; vertical-align:top; white-space:nowrap;">${region}</td><td style="padding:4px 8px;">${cells}</td></tr>`,
      );
    }
    // 信用利差排在最後一列：它是「資金鬆緊」的背景條件，先看完各市場再看它。
    if (creditRow) rows.push(creditRow);
    tableHtml = `<table style="width:100%; border-collapse:collapse; font-size:13px; margin-bottom:${summary ? "10px" : "0"};"><tbody>${rows.join("")}</tbody></table>`;
  }

  const summaryHtml = summary
    ? `<p style="line-height:1.6; margin:0;">${escHtml(summary).replace(/\n/g, "<br>")}</p>`
    : "";

  // 順序＝閱讀動線：先知道發生了什麼事（時間軸），再看誰動了（指標股、指數），最後看判讀。
  return `<div style="background-color:#f0f9ff; border:1px solid #bae6fd; padding:15px; border-radius:8px; margin-bottom:20px;">
      <h3 style="margin-top:0; color:#0369a1;">🌐 國際情勢</h3>
      ${renderMarketRegime(intl)}
      ${renderIntlEvents(events, window)}
      ${renderIntlCalendar(calendar, fedwatch)}
      ${renderIntlMovers(movers)}
      ${renderSectorFlows(sectors)}
      ${tableHtml}
      ${summaryHtml}
    </div>`;
}

function escHtml(s: string): string {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/**
 * 財經 KOL 觀點：使用已完成內容快照，沒有新摘要時沿用最近歷史。
 * 標題與連結來自外部 RSS，一律 escape；insight 是 worker 寫的摘要，不是原文。
 */
function renderKol(kol: KolBlock | null | undefined): string {
  kol ??= { overview: "尚無可用 KOL 摘要。", items: [] };
  const stanceColor: Record<string, string> = { 偏多: "#dc2626", 偏空: "#16a34a", 中性: "#6b7280" };
  const opportunityColor: Record<string, string> = { 機會: "#dc2626", 觀察: "#d97706", 非機會: "#6b7280" };
  const cards = kol.items
    .map((it) => {
      const color = stanceColor[it.stance ?? ""] ?? "#6b7280";
      const stance = it.stance
        ? `<span style="display:inline-block; font-size:11px; font-weight:bold; color:${color}; border:1px solid ${color}; border-radius:999px; padding:0 8px; margin-left:6px;">${escHtml(it.stance)}</span>`
        : "";
      const tickers = it.tickers && it.tickers.length > 0
        ? `<div style="font-size:12px; color:#6b7280; margin-top:4px;">提到：${it.tickers.map(escHtml).join("、")}</div>`
        : "";
      const assessment = it.opportunity;
      const assessmentColor = opportunityColor[assessment?.verdict ?? ""] ?? "#6b7280";
      const opportunity = assessment
        ? `<div style="font-size:12px; line-height:1.6; margin-top:6px;">💡 機會評估<span style="display:inline-block; font-size:11px; font-weight:bold; color:${assessmentColor}; border:1px solid ${assessmentColor}; border-radius:999px; padding:0 8px; margin-left:6px;">${escHtml(assessment.verdict)}</span> ${escHtml(assessment.comment)}</div>`
        : "";
      const notesOnly = it.basis === "notes"
        ? `<span style="font-size:11px; color:#9ca3af;">（僅依節目說明，未取得逐字稿）</span>`
        : "";
      return `<div style="border-top:1px solid #e9d5ff; padding:10px 0;">
        <div style="font-size:13px;"><strong style="color:#6b21a8;">${escHtml(it.source)}</strong>${stance} <span style="color:#9ca3af; font-size:12px;">${escHtml(it.publishedAt)}</span></div>
        <div style="font-size:13px; margin:2px 0 4px;">${/^https?:\/\//i.test(it.url) ? `<a href="${escHtml(it.url)}" style="color:#7c3aed;">${escHtml(it.title)}</a>` : escHtml(it.title)}</div>
        <div style="line-height:1.6;">${escHtml(it.insight).replace(/\n/g, "<br>")} ${notesOnly}</div>
        ${tickers}
        ${opportunity}
      </div>`;
    })
    .join("");
  const overview = kol.overview
    ? `<p style="line-height:1.6; margin:0 0 6px;">${escHtml(kol.overview).replace(/\n/g, "<br>")}</p>`
    : "";
  return `<div style="background-color:#faf5ff; border:1px solid #e9d5ff; padding:15px; border-radius:8px; margin-bottom:20px;">
      <h3 style="margin-top:0; color:#6b21a8;">🎙️ KOL 觀點</h3>
      <div style="font-size:12px; color:#6b7280; margin-bottom:10px;">最後更新 ${escHtml(kol.date || "尚無資料")}</div>
      ${overview}
      ${cards}
      <div style="font-size:11px; color:#9ca3af; margin-top:6px;">以上為節目／貼文內容的 AI 摘要，是他人觀點、不是事實；機會評估為 AI 評論，非投資建議；細節以原節目／貼文為準。</div>
    </div>`;
}

/**
 * 指數貢獻拆解區塊：把加權指數的漲跌拆回產業與個股。
 *
 * 為什麼值得單獨一個 tab：指數漲跌幾點是「結果」，真正能操作的是「誰推的、誰拖的」。
 * 常見狀況是指數收紅但半導體其實在拖，靠少數幾檔非電撐起來——只看指數完全看不到。
 *
 * treemap 用巢狀 <table> 而不是 CSS grid/flex/absolute：Gmail 會剝掉 position 與
 * 多數現代版面屬性，但固定 px 寬高的巢狀表格從 Outlook 到手機 Gmail 都畫得出來。
 * 版面用 strip treemap（逐列切）而非完整 squarified，因為列結構正好對應 <tr>，
 * 不需要任何定位就能還原，代價只是長寬比沒那麼方正。
 */
function contribColor(points: number, max: number): { bg: string; fg: string } {
  // 台股慣例：紅漲綠跌。強度依貢獻絕對值對當日最大值的比例，避免小格全糊在一起。
  const t = max > 0 ? Math.min(1, Math.abs(points) / max) : 0;
  const light = 0.88 - 0.55 * Math.sqrt(t); // sqrt 讓中小型格子也拉得開
  const [h, s] = points >= 0 ? [0, 72] : [145, 55];
  const bg = `hsl(${h}, ${s}%, ${Math.round(light * 100)}%)`;
  return { bg, fg: light < 0.55 ? "#fff" : "#1f2937" };
}

interface TreemapItem { name: string; value: number; points: number }

/** strip treemap：把 items 依值切成數列，每列高度正比於該列總值。回傳每列的 [高度, 該列項目]。 */
function stripRows(items: TreemapItem[], width: number, height: number): [number, TreemapItem[]][] {
  const rows: [number, TreemapItem[]][] = [];
  let rest = [...items];
  let restTotal = rest.reduce((a, i) => a + i.value, 0);
  let restH = height;

  // 一列的「最差長寬比」：愈接近 1 愈方正。用它決定何時該收掉這一列、另起新列。
  const worst = (row: TreemapItem[], rowH: number) => {
    const sum = row.reduce((a, i) => a + i.value, 0);
    if (sum <= 0 || rowH <= 0) return Infinity;
    return Math.max(
      ...row.map((i) => {
        const w = (i.value / sum) * width;
        return Math.max(w / rowH, rowH / w);
      }),
    );
  };

  while (rest.length > 0 && restTotal > 0 && restH > 1) {
    const row: TreemapItem[] = [rest[0]];
    let idx = 1;
    let rowH = (row[0].value / restTotal) * restH;
    while (idx < rest.length) {
      const cand = [...row, rest[idx]];
      const candSum = cand.reduce((a, i) => a + i.value, 0);
      const candH = (candSum / restTotal) * restH;
      if (worst(cand, candH) > worst(row, rowH)) break;
      row.push(rest[idx]);
      rowH = candH;
      idx++;
    }
    rows.push([rowH, row]);
    rest = rest.slice(idx);
    restTotal = rest.reduce((a, i) => a + i.value, 0);
    restH -= rowH;
  }
  return rows;
}

function renderTreemap(sectors: SectorContribution[]): string {
  const W = 900;
  const H = 380;
  // 面積用絕對貢獻（absPoints）：正負互相抵銷後的淨值會讓「內部廝殺很兇」的產業消失。
  const ranked = sectors
    .filter((s) => s.absPoints > 0)
    .sort((a, b) => b.absPoints - a.absPoints);
  if (ranked.length === 0) return "";

  // 長尾切掉：30 幾個產業裡有一半佔不到 1% 面積，畫出來只是幾 px 寬的色條，
  // 既讀不到名字也擠掉主要格子的空間。合併成一格「其他產業」，總面積仍然守恆。
  const totalAbs = ranked.reduce((a, s) => a + s.absPoints, 0);
  const major = ranked.filter((s) => s.absPoints / totalAbs >= 0.01);
  const minor = ranked.filter((s) => s.absPoints / totalAbs < 0.01);
  const items: TreemapItem[] = major.map((s) => ({ name: s.name, value: s.absPoints, points: s.points }));
  if (minor.length > 0) {
    items.push({
      name: `其他 ${minor.length} 產業`,
      value: minor.reduce((a, s) => a + s.absPoints, 0),
      points: minor.reduce((a, s) => a + s.points, 0),
    });
  }
  const maxAbs = Math.max(...items.map((i) => Math.abs(i.points)));

  // 每一列各自一張巢狀表格。不能全部塞進同一張表：table-layout:fixed 會用第一列
  // 決定欄數，後面列多出來的格子會被壓成寬度 0 而整個消失。
  const rows = stripRows(items, W, H)
    .map(([rowH, row]) => {
      const sum = row.reduce((a, i) => a + i.value, 0);
      const h = Math.max(18, Math.round(rowH));
      const cells = row
        .map((i) => {
          const w = Math.max(2, Math.round((i.value / sum) * W));
          const { bg, fg } = contribColor(i.points, maxAbs);
          const sign = i.points >= 0 ? "+" : "";
          // 格子太小就只留產業名，再小就整格留白——硬塞字會變成一團看不懂的色塊
          const showPts = w >= 70 && h >= 40;
          const showName = w >= 44 && h >= 22;
          const label = showName
            ? `<div style="font-size:${w >= 110 ? 13 : 11}px; font-weight:bold; line-height:1.25;">${i.name}</div>` +
              (showPts
                ? `<div style="font-size:${w >= 110 ? 15 : 12}px; line-height:1.3; margin-top:2px;">${sign}${i.points.toFixed(1)}</div>`
                : "")
            : "";
          return `<td width="${w}" height="${h}" valign="middle" align="center" style="width:${w}px; height:${h}px; background:${bg}; color:${fg}; border:1px solid #ffffff; overflow:hidden; padding:0 2px;" title="${i.name} ${sign}${i.points.toFixed(2)} 點">${label}</td>`;
        })
        .join("");
      return `<tr><td style="padding:0;"><table cellpadding="0" cellspacing="0" border="0" width="${W}" style="width:${W}px; border-collapse:collapse; table-layout:fixed;"><tbody><tr>${cells}</tr></tbody></table></td></tr>`;
    })
    .join("");

  return `<div style="overflow-x:auto; margin-bottom:12px;">
      <table cellpadding="0" cellspacing="0" border="0" width="${W}" style="width:${W}px; border-collapse:collapse;"><tbody>${rows}</tbody></table>
    </div>`;
}

function renderContribStockList(title: string, list: StockContribution[], positive: boolean): string {
  if (!list || list.length === 0) return "";
  const color = positive ? "#dc2626" : "#16a34a";
  const rows = list
    .map((s) => {
      const sign = s.points >= 0 ? "+" : "";
      const pctSign = s.pct >= 0 ? "+" : "";
      return `<tr>
        <td style="padding:3px 6px; white-space:nowrap;"><a href="https://tw.stock.yahoo.com/quote/${s.code}" target="_blank" style="color:#374151; text-decoration:none;">${s.code} ${s.name}</a></td>
        <td style="padding:3px 6px; text-align:right; color:#9ca3af; white-space:nowrap;">${pctSign}${s.pct.toFixed(2)}%</td>
        <td style="padding:3px 6px; text-align:right; font-weight:bold; color:${color}; white-space:nowrap;">${sign}${s.points.toFixed(2)}</td>
        <td style="padding:3px 6px; color:#9ca3af; font-size:11px;">${s.industry}</td>
      </tr>`;
    })
    .join("");
  return `<div style="font-size:12px; font-weight:bold; color:#6b7280; margin-bottom:4px; padding:0 6px;">${title}</div>
      <table style="width:100%; border-collapse:collapse; font-size:12px;"><tbody>${rows}</tbody></table>`;
}

/**
 * 貢獻傳導 Sankey：上漲／下跌貢獻 → 產業 → 個股，帶寬正比於點數。
 *
 * 為什麼要有這張圖：treemap 回答「哪個產業戰場最大」，但看不出「這個產業是被誰
 * 推動的」，也看不出上漲與下跌兩股力量各自流去哪裡。Sankey 把兩件事一次講完——
 * 帶子有多寬就是貢獻幾點，一眼就能比重。
 *
 * 這裡用 inline SVG，Gmail 會整段剝掉。所以它是「加分項」而非主體：下方的 treemap
 * 與表格都是純表格、信件裡照樣完整，讀者不會因為看不到這張圖而漏掉任何結論。
 *
 * 版面刻意維持淺色（跟報告其他區塊一致），沒有沿用交易終端的深色底。
 */
interface SankeyNode {
  id: string;
  col: 0 | 1 | 2;
  label: string;
  sub: string;
  value: number;
  sign: number; // 1 正貢獻 / -1 負貢獻 / 0 混合
  y: number;
  h: number;
  inOff: number;
  outOff: number;
}

interface SankeyLink {
  s: string;
  t: string;
  v: number;
  sign: number;
}

const SANKEY_RED = "#dc2626";
const SANKEY_GREEN = "#16a34a";
const SANKEY_GRAY = "#9ca3af";
const flowColor = (sign: number) => (sign > 0 ? SANKEY_RED : sign < 0 ? SANKEY_GREEN : SANKEY_GRAY);

function renderSankey(c: IndexContribution): string {
  const W = 790; // 第三欄標籤最長約到 x=770，再寬只是留白
  const H = 620;
  const PAD = 7; // 同欄節點之間的間距
  const NODE_W = 13;
  const COL_X = [78, 340, 622];
  const MAX_SECTORS = 10;
  const EXPAND_SHARE = 0.06; // 佔總戰場 6% 以上的產業才展開到個股，否則第三欄會爆掉
  const TOP_STOCKS = 3;

  const totalAbs = c.totals.abs;
  if (!(totalAbs > 0)) return "";

  // ---- 第二欄：產業。小產業合併成一個節點，總量守恆 ----
  const ranked = [...c.sectors].filter((s) => s.absPoints > 0).sort((a, b) => b.absPoints - a.absPoints);
  const major = ranked.slice(0, MAX_SECTORS).filter((s) => s.absPoints / totalAbs >= 0.015);
  const minor = ranked.filter((s) => !major.includes(s));
  type Mid = { key: string; name: string; abs: number; up: number; down: number; net: number; top: StockContribution[]; expandable: boolean };
  const mids: Mid[] = major.map((s) => ({
    key: s.name,
    name: s.name,
    abs: s.absPoints,
    up: s.upPoints,
    down: s.downPoints,
    net: s.points,
    top: s.top ?? [],
    expandable: true,
  }));
  if (minor.length > 0) {
    mids.push({
      key: "__minor__",
      name: `其他 ${minor.length} 產業`,
      abs: minor.reduce((a, s) => a + s.absPoints, 0),
      up: minor.reduce((a, s) => a + s.upPoints, 0),
      down: minor.reduce((a, s) => a + s.downPoints, 0),
      net: minor.reduce((a, s) => a + s.points, 0),
      top: [],
      expandable: false,
    });
  }
  // 上漲佔比高的排上面、被拖累的排下面，讓帶子少交叉
  mids.sort((a, b) => {
    const sa = a.up / (a.up + a.down || 1);
    const sb = b.up / (b.up + b.down || 1);
    return sb - sa || b.abs - a.abs;
  });

  const nodes: SankeyNode[] = [];
  const links: SankeyLink[] = [];
  const push = (n: Omit<SankeyNode, "y" | "h" | "inOff" | "outOff">) =>
    nodes.push({ ...n, y: 0, h: 0, inOff: 0, outOff: 0 });

  const upTotal = c.totals.up;
  const downTotal = Math.abs(c.totals.down);
  push({ id: "UP", col: 0, label: "上漲貢獻", sub: `+${upTotal.toFixed(0)}`, value: upTotal, sign: 1 });
  push({ id: "DOWN", col: 0, label: "下跌貢獻", sub: `−${downTotal.toFixed(0)}`, value: downTotal, sign: -1 });

  for (const m of mids) {
    const sign = m.net > 0 ? 1 : m.net < 0 ? -1 : 0;
    push({
      id: `S:${m.key}`,
      col: 1,
      label: m.name,
      sub: `${m.net >= 0 ? "+" : "−"}${Math.abs(m.net).toFixed(1)}`,
      value: m.abs,
      sign,
    });
    if (m.up > 0) links.push({ s: "UP", t: `S:${m.key}`, v: m.up, sign: 1 });
    if (m.down > 0) links.push({ s: "DOWN", t: `S:${m.key}`, v: m.down, sign: -1 });
  }

  // ---- 第三欄：大產業展開到個股 ----
  for (const m of mids) {
    if (!m.expandable || m.abs / totalAbs < EXPAND_SHARE) continue;
    const picks = m.top.slice(0, TOP_STOCKS).filter((s) => Math.abs(s.points) > 0);
    if (picks.length === 0) continue;
    const ordered = [
      ...picks.filter((s) => s.points > 0).sort((a, b) => b.points - a.points),
      ...picks.filter((s) => s.points < 0).sort((a, b) => a.points - b.points),
    ];
    for (const s of ordered) {
      const id = `K:${m.key}:${s.code}`;
      push({
        id,
        col: 2,
        label: `${s.code} ${s.name}`,
        sub: `${s.points >= 0 ? "+" : "−"}${Math.abs(s.points).toFixed(1)}`,
        value: Math.abs(s.points),
        sign: s.points > 0 ? 1 : -1,
      });
      links.push({ s: `S:${m.key}`, t: id, v: Math.abs(s.points), sign: s.points > 0 ? 1 : -1 });
    }
    // 剩下的成分股併一格，帶寬才守恆（不然產業節點的流出量會憑空變少）
    const rest = m.abs - ordered.reduce((a, s) => a + Math.abs(s.points), 0);
    if (rest > totalAbs * 0.004) {
      const id = `K:${m.key}:rest`;
      push({ id, col: 2, label: "其他成分股", sub: "", value: rest, sign: 0 });
      links.push({ s: `S:${m.key}`, t: id, v: rest, sign: 0 });
    }
  }

  // ---- 版面：三欄各自等比例縮放後垂直置中，共用同一個 scale 才能比寬度 ----
  const byCol = [0, 1, 2].map((ci) => nodes.filter((n) => n.col === ci));
  const scale = Math.min(
    ...byCol
      .filter((col) => col.length > 0)
      .map((col) => {
        const total = col.reduce((a, n) => a + n.value, 0);
        return (H - (col.length - 1) * PAD) / total;
      }),
  );
  for (const col of byCol) {
    if (col.length === 0) continue;
    const colH = col.reduce((a, n) => a + n.value * scale, 0) + (col.length - 1) * PAD;
    let y = (H - colH) / 2;
    for (const n of col) {
      n.h = Math.max(1.5, n.value * scale);
      n.y = y;
      y += n.h + PAD;
    }
  }

  const byId = new Map(nodes.map((n) => [n.id, n]));
  // 連線依「目標節點的排列順序」決定出口高低，交叉才會最少
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  links.sort((a, b) => (order.get(a.s)! - order.get(b.s)!) || (order.get(a.t)! - order.get(b.t)!));

  const paths = links
    .map((l) => {
      const s = byId.get(l.s)!;
      const t = byId.get(l.t)!;
      const th = l.v * scale;
      const x0 = COL_X[s.col] + NODE_W;
      const x1 = COL_X[t.col];
      const y0 = s.y + s.outOff;
      const y1 = t.y + t.inOff;
      s.outOff += th;
      t.inOff += th;
      const mx = (x0 + x1) / 2;
      const d = `M${x0},${y0} C${mx},${y0} ${mx},${y1} ${x1},${y1} L${x1},${y1 + th} C${mx},${y1 + th} ${mx},${y0 + th} ${x0},${y0 + th} Z`;
      return `<path d="${d}" fill="${flowColor(l.sign)}" fill-opacity="0.3"/>`;
    })
    .join("");

  const rects = nodes
    .map(
      (n) =>
        `<rect x="${COL_X[n.col]}" y="${n.y.toFixed(1)}" width="${NODE_W}" height="${n.h.toFixed(1)}" fill="${flowColor(n.sign)}" rx="2"><title>${n.label} ${n.sub}</title></rect>`,
    )
    .join("");

  // 文字壓在帶子上，靠白色描邊（paint-order）讓它讀得出來
  const halo = 'style="paint-order:stroke; stroke:#ffffff; stroke-width:3px; stroke-linejoin:round;"';
  const labels = nodes
    .map((n) => {
      const cy = n.y + n.h / 2;
      const small = n.h < 13;
      if (n.col === 0) {
        return `<text x="${COL_X[0] - 8}" y="${cy - 4}" text-anchor="end" font-size="13" font-weight="bold" fill="#374151" ${halo}>${n.label}</text>` +
          `<text x="${COL_X[0] - 8}" y="${cy + 12}" text-anchor="end" font-size="13" font-weight="bold" fill="${flowColor(n.sign)}" ${halo}>${n.sub}</text>`;
      }
      const x = COL_X[n.col] + NODE_W + 6;
      const fs = n.col === 1 ? 12 : 11;
      if (small) {
        // 節點太薄，名稱與數字並排一行，否則兩行會疊到隔壁
        return `<text x="${x}" y="${cy + 3.5}" font-size="${fs}" fill="#4b5563" ${halo}>${n.label} <tspan fill="${flowColor(n.sign)}" font-weight="bold">${n.sub}</tspan></text>`;
      }
      return `<text x="${x}" y="${cy - 2}" font-size="${fs}" font-weight="${n.col === 1 ? "bold" : "normal"}" fill="#374151" ${halo}>${n.label}</text>` +
        `<text x="${x}" y="${cy + 11}" font-size="${fs}" font-weight="bold" fill="${flowColor(n.sign)}" ${halo}>${n.sub}</text>`;
    })
    .join("");

  const headers = ["資金方向", "產業", "主要個股"]
    .map((t, i) => `<text x="${i === 0 ? COL_X[0] - 8 : COL_X[i] + NODE_W + 6}" y="-8" text-anchor="${i === 0 ? "end" : "start"}" font-size="11" fill="#9ca3af">${t}</text>`)
    .join("");

  return `<div style="overflow-x:auto; margin-bottom:6px;">
      <svg width="${W}" height="${H + 24}" viewBox="0 -20 ${W} ${H + 24}" style="width:${W}px; max-width:none; font-family:${FONT_STACK};" role="img" aria-label="指數貢獻傳導圖">
        ${headers}${paths}${rects}${labels}
      </svg>
    </div>`;
}

function renderIndexContribution(c: IndexContribution | null | undefined): string {
  if (!c || !c.sectors || c.sectors.length === 0) return "";
  const { index, totals } = c;
  const up = index.change >= 0;
  const idxColor = up ? "#dc2626" : "#16a34a";

  // 產業表只列有感的（≥0.5 點），其餘折成一行摘要，避免 30 幾列把重點稀釋掉。
  const shown = c.sectors.filter((s) => Math.abs(s.points) >= 0.5);
  const hidden = c.sectors.length - shown.length;
  const sectorRows = shown
    .map((s) => {
      const sign = s.points >= 0 ? "+" : "";
      const color = s.points >= 0 ? "#dc2626" : "#16a34a";
      const share = totals.abs > 0 ? (s.absPoints / totals.abs) * 100 : 0;
      const tops = s.top
        .slice(0, 3)
        .map((t) => `${t.name} ${t.points >= 0 ? "+" : ""}${t.points.toFixed(1)}`)
        .join("、");
      return `<tr style="border-top:1px solid #f3f4f6;">
        <td style="padding:4px 8px; white-space:nowrap;">${s.name}<span style="color:#d1d5db; font-size:11px;"> ${s.count}檔</span></td>
        <td style="padding:4px 8px; text-align:right; font-weight:bold; color:${color}; white-space:nowrap;">${sign}${s.points.toFixed(2)}</td>
        <td style="padding:4px 8px; text-align:right; color:#9ca3af; white-space:nowrap;">${share.toFixed(1)}%</td>
        <td style="padding:4px 8px; color:#6b7280; font-size:11px;">${tops}</td>
      </tr>`;
    })
    .join("");

  const hiddenNote = hidden > 0
    ? `<div style="font-size:11px; color:#9ca3af; margin-top:4px;">另有 ${hidden} 個產業貢獻不足 0.5 點，未列出。</div>`
    : "";

  return `<div style="background-color:#fffbeb; border:1px solid #fde68a; padding:15px; border-radius:8px; margin-bottom:20px;">
      <h3 style="margin-top:0; color:#b45309;">⚖️ 指數貢獻拆解</h3>
      <p style="font-size:13px; color:#4b5563; margin:0 0 10px; line-height:1.7;">
        加權指數收 <strong>${index.close.toLocaleString()}</strong>
        <span style="color:${idxColor}; font-weight:bold;">${up ? "+" : ""}${index.change.toFixed(2)} 點</span>，
        拆成
        <span style="color:#dc2626; font-weight:bold;">上漲貢獻 +${totals.up.toFixed(0)} 點</span>
        與 <span style="color:#16a34a; font-weight:bold;">下跌貢獻 ${totals.down.toFixed(0)} 點</span>。
        兩邊互相對沖掉 <strong>${totals.offset.toFixed(0)} 點</strong>——這是只看指數完全看不到的內部廝殺。
      </p>
      <div style="font-size:12px; color:#6b7280; font-weight:bold; margin-bottom:2px;">
        貢獻傳導（帶寬＝點數，紅＝推升、綠＝拖累）
      </div>
      <div style="font-size:11px; color:#9ca3af; margin-bottom:6px;">
        由左往右看：當日的推升與拖累力道，各自流進哪些產業、又由哪幾檔撐起來。帶子愈寬代表點數愈多。
        三個看點：<strong>左右兩根柱子誰高</strong>（多空力量對比）、
        <strong>哪個產業同時接到紅帶與綠帶</strong>（內部多空互打，方向未定）、
        <strong>產業的帶子是不是集中在一兩檔</strong>（集中＝個股事件，分散＝真的族群動能）。
      </div>
      ${renderSankey(c)}
      <div style="font-size:12px; color:#6b7280; font-weight:bold; margin-bottom:6px;">
        產業貢獻分布（面積＝絕對貢獻，紅＝推升、綠＝拖累）
      </div>
      ${renderTreemap(c.sectors)}
      <table style="width:100%; border-collapse:collapse; font-size:12px; margin-bottom:12px;">
        <thead><tr style="color:#9ca3af; font-size:11px;">
          <th style="padding:2px 8px; text-align:left;">產業</th>
          <th style="padding:2px 8px; text-align:right;">淨貢獻</th>
          <th style="padding:2px 8px; text-align:right;">佔戰場</th>
          <th style="padding:2px 8px; text-align:left;">主要來源</th>
        </tr></thead>
        <tbody>${sectorRows}</tbody>
      </table>
      ${hiddenNote}
      <div style="margin-top:10px;">${
        // 推升／拖累兩張榜：寬螢幕左右並排、窄螢幕（手機 375px）自動上下堆疊。
        // 原本是兩欄 <table>，手機上兩張各 300px 的榜硬擠一排，整頁被撐出水平捲軸。
        // inline-block + min-width 是信件也吃的寫法（同總覽頁的雙欄）；兩個 div 之間不能有空白，否則 49%+1%+49% 會被擠到換行。
        `<div class="split-col" style="display:inline-block; width:49%; min-width:290px; vertical-align:top; margin-bottom:8px;">${renderContribStockList("推升最多", c.topGainers, true)}</div>` +
        `<div class="split-col" style="display:inline-block; width:49%; min-width:290px; vertical-align:top; margin-left:1%; margin-bottom:8px;">${renderContribStockList("拖累最多", c.topLosers, false)}</div>`
      }</div>
      <div style="font-size:11px; color:#9ca3af; margin-top:10px; line-height:1.6;">
        個股貢獻點數 ＝ 漲跌價差 × 發行股數 ÷ 昨日總市值 × 昨日指數；納入 ${c.coverage.matched} 檔上市普通股
        （ETF、權證等非指數成分已排除）。發行股數為 MOPS 月更資料，且特別股／私募股／全額交割股無法從公開資料剝離，
        故原始加總與交易所公佈值有落差，已用係數 ${c.calibration} 整體校準，總數精確、個股相對比重不受影響。
        僅涵蓋上市，不含上櫃。
      </div>
    </div>`;
}

/**
 * 族群輪動（RRG）區塊：先圖後結論——上方是可切換 120/60/20 日的互動圖，下方才是
 * 象限分佈與異動判讀（不看圖也拿得到結論）。
 *
 * 互動圖本身不在這裡產生：這裡只留 <!--RRG_EMBED--> 佔位，發佈網站時由
 * build-site-html.ts 把 data/tw-rrg-embed.html 整段塞進來（沒有 iframe、沒有子頁）。
 * Email 沒有 JS，佔位符會維持空白，所以一定要保留下方文字結論與網頁版連結當退路。
 */
function renderRrg(rrg: RrgBlock | null | undefined): string {
  if (!rrg || !rrg.quadrants) return "";
  const { asOf, mainWindow, quadrants, regime, alerts } = rrg;

  // 象限分佈：領先/改善 用紅（強）、弱化/落後 用綠（弱），與報告其餘部分的漲跌配色一致
  const quadMeta: Record<string, { color: string; bg: string; desc: string }> = {
    領先: { color: "#dc2626", bg: "#fef2f2", desc: "強於大盤且動能向上" },
    改善: { color: "#2563eb", bg: "#eff6ff", desc: "仍弱於大盤但動能翻正" },
    弱化: { color: "#d97706", bg: "#fffbeb", desc: "仍強於大盤但動能轉負" },
    落後: { color: "#16a34a", bg: "#f0fdf4", desc: "弱於大盤且動能向下" },
  };
  const quadHtml = ["領先", "改善", "弱化", "落後"]
    .map((q) => {
      const m = quadMeta[q];
      const list = quadrants[q] ?? [];
      return `<tr>
        <td style="padding:6px 8px; white-space:nowrap; vertical-align:top;">
          <span style="display:inline-block; background:${m.bg}; color:${m.color}; border:1px solid ${m.color}33; border-radius:4px; padding:2px 8px; font-weight:bold;">${q}</span>
          <span style="color:#9ca3af; font-size:11px;"> ${list.length}</span>
        </td>
        <td style="padding:6px 8px; font-size:13px; color:#374151;">${list.map(escHtml).join("、") || "—"}<div style="color:#9ca3af; font-size:11px; margin-top:2px;">${m.desc}</div></td>
      </tr>`;
    })
    .join("");

  const sevMeta: Record<string, { color: string; label: string }> = {
    high: { color: "#dc2626", label: "重要" },
    medium: { color: "#d97706", label: "留意" },
    low: { color: "#6b7280", label: "參考" },
  };
  const alertsHtml = alerts.length
    ? alerts
        .map((al) => {
          const m = sevMeta[al.severity] ?? sevMeta.low;
          return `<div style="border-left:3px solid ${m.color}; padding:6px 0 6px 10px; margin-bottom:10px;">
            <div style="font-size:13px;">
              <span style="color:${m.color}; font-weight:bold;">[${m.label}]</span>
              <strong style="color:#1f2937;"> ${escHtml(al.sector)}</strong>
              <span style="color:#6b7280;"> — ${escHtml(al.kind)}</span>
            </div>
            <div style="font-size:12px; color:#4b5563; line-height:1.6; margin-top:3px;">${escHtml(al.detail)}</div>
          </div>`;
        })
        .join("")
    : `<p style="font-size:13px; color:#6b7280; margin:0;">今日無明顯象限異動。</p>`;

  // 市場狀態：多族群同時觸發同一訊號時的收斂結論，避免個別訊號被雜訊淹沒
  const regimeHtml = regime.length
    ? `<div style="background:#f9fafb; border:1px dashed #d1d5db; border-radius:6px; padding:10px 12px; margin-bottom:14px;">
        <div style="font-size:12px; color:#6b7280; font-weight:bold; margin-bottom:6px;">📐 市場狀態（多族群同時出現，屬大盤特徵而非個別族群訊號）</div>
        ${regime
          .map(
            (r) =>
              `<div style="font-size:12px; color:#4b5563; line-height:1.6; margin-bottom:4px;">・<strong>${escHtml(r.kind)}</strong>（${r.sectors.length} 個族群）：${escHtml(r.note)}</div>`,
          )
          .join("")}
      </div>`
    : "";

  return `<div style="background-color:#faf5ff; border:1px solid #e9d5ff; padding:15px; border-radius:8px; margin-bottom:20px;">
      <h3 style="margin-top:0; color:#7e22ce;">🔄 族群輪動 RRG</h3>
      <p style="font-size:12px; color:#6b7280; margin:0 0 10px;">
        以加權指數為基準、${mainWindow} 日視窗計算相對強弱與動能，資料截至 <strong>${asOf}</strong>。
        族群成分是固定籃子（與每日分類分開維護），所以軌跡可跨日比較。
      </p>
      <!--RRG_EMBED-->
      <p style="font-size:11px; color:#9ca3af; margin:0 0 14px;">
        圖上方可切換四個市場（台股族群／全球資產／美股板塊／全球市場）、120／60／20 日視窗與軌跡長度；
        勾選框控制是否畫在圖上，點族群名稱可展開成分股並連到 Yahoo 股市。
        下方文字結論不看圖也讀得懂（結論只針對台股族群）。
      </p>
      ${renderStrengthTable(rrg.sectorStrength)}
      <table style="width:100%; border-collapse:collapse; margin-bottom:14px;"><tbody>${quadHtml}</tbody></table>
      ${regimeHtml}
      <div style="font-size:12px; color:#6b7280; font-weight:bold; margin-bottom:8px;">🔔 值得注意的異動（近 5 個交易日）</div>
      ${alertsHtml}
    </div>`;
}

const STRENGTH_TIER_META: Record<SectorStrengthRow["tier"], { color: string; bg: string; desc: string }> = {
  主流: { color: "#dc2626", bg: "#fef2f2", desc: "中期強＋近 20 日贏大盤" },
  轉強中: { color: "#2563eb", bg: "#eff6ff", desc: "中期仍弱，近 20 日已贏大盤" },
  退潮: { color: "#d97706", bg: "#fffbeb", desc: "中期仍強，近 20 日已輸大盤" },
  弱勢: { color: "#16a34a", bg: "#f0fdf4", desc: "中期弱＋近 20 日也輸大盤" },
};
const STRENGTH_TIER_ORDER: SectorStrengthRow["tier"][] = ["主流", "轉強中", "退潮", "弱勢"];
const STRENGTH_DEFINITION =
  "中期強 = 60 日相對強度在均值之上（RRG 右半邊）；連續天數 = 中期持續強於（或弱於）大盤的交易日數；百分點 = 近 20 日族群報酬減加權指數報酬。族群是固定籃子，跟每日漲跌幅榜分開。";
const streakText = (r: SectorStrengthRow) => `${r.rs60 >= 100 ? "強" : "弱"} ${r.streakDays}${r.daysCapped ? "+" : ""} 日`;
const relText = (n: number | null | undefined) =>
  n == null ? "—" : `<span style="color:${upDown(n)}; font-weight:bold;">${n > 0 ? "+" : ""}${n.toFixed(1)}pp</span>`;

/**
 * 首頁「中期相對強弱」卡片。漲跌幅前 100 名偏向波動大的小型股，穩定走強的族群
 * （例：2026-10～11 的紡織、資安）常擠不進榜；這張卡片用固定籃子的中期相對強度補上這個盲點。
 */
function renderMoneyFlow(rrg: RrgBlock | null | undefined, link: string): string {
  const rows = rrg?.sectorStrength;
  if (!rows?.length) return "";
  const cols = STRENGTH_TIER_ORDER.map((tier) => {
    const m = STRENGTH_TIER_META[tier];
    const list = rows.filter((r) => r.tier === tier);
    // 弱勢只列最弱的 8 組，避免整張卡被弱勢族群淹沒
    const shown = tier === "弱勢" ? list.slice(0, 8) : list;
    const chips = shown.length
      ? shown
          .map((r) => {
            const title = escHtml(r.sector);
            const style = `display:inline-block; margin:0 4px 5px 0; padding:2px 7px; border:1px solid ${m.color}40; border-radius:6px; background:#fff; font-size:12px; white-space:nowrap;`;
            const label = `<strong style="color:#1f2937;">${escHtml(r.short)}</strong>
              <span style="color:#6b7280;"> ${streakText(r)}</span> ${relText(r.ret20Rel)}`;
            if (!r.members?.length) return `<span title="${title}" style="${style}">${label}</span>`;

            const members = r.members.map(([code, name, suffix]) => {
              const ticker = `${encodeURIComponent(code)}${encodeURIComponent(suffix || ".TW")}`;
              return `<a href="https://tw.stock.yahoo.com/quote/${ticker}/technical-analysis" target="_blank" rel="noopener">${escHtml(name)} <small>${escHtml(code)}</small></a>`;
            }).join("");
            return `<details class="money-flow-chip" title="${title}" style="${style} vertical-align:top;">
              <summary style="cursor:pointer; list-style:none;">${label}</summary>
              <div style="display:flex; flex-wrap:wrap; gap:4px 10px; margin-top:4px; white-space:normal;">${members}</div>
            </details>`;
          })
          .join("") + (list.length > shown.length ? `<span style="font-size:11px; color:#9ca3af;">…另 ${list.length - shown.length} 組</span>` : "")
      : `<span style="font-size:12px; color:#9ca3af;">—</span>`;
    return `<div style="margin-bottom:8px; padding:8px 10px; border-radius:8px; background:${m.bg};">
        <div style="font-size:13px; font-weight:800; color:${m.color}; margin-bottom:5px;">${tier} <span style="font-weight:normal; font-size:11px; color:#6b7280;">${list.length} 組 · ${m.desc}</span></div>
        <div>${chips}</div>
      </div>`;
  }).join("");
  return `<div style="background:#fff; border:2px solid #c7d2fe; border-radius:10px; padding:12px 14px; margin-bottom:12px;">
      <style>.money-flow-chip > summary::-webkit-details-marker{display:none}</style>
      <div style="margin-bottom:8px;"><span style="font-size:15px; font-weight:800; color:#111827;">🧭 中期相對強弱</span>
        <span style="font-size:11px; color:#9ca3af;"> 資料至 ${escHtml(rrg!.asOf)}</span>
        ${link ? `<span style="float:right;">${link}</span>` : ""}</div>
      ${cols}
      <div style="font-size:11px; color:#9ca3af; line-height:1.6;">${STRENGTH_DEFINITION}</div>
    </div>`;
}

/** 族群輪動分頁頂端的完整排行表（所有籃子）。 */
function renderStrengthTable(rows: SectorStrengthRow[] | undefined): string {
  if (!rows?.length) return "";
  const th = (t: string, align = "right") => `<th style="padding:5px 6px; text-align:${align}; font-size:12px; color:#6b7280; border-bottom:1px solid #e5e7eb; white-space:nowrap;">${t}</th>`;
  const td = (t: string, align = "right") => `<td style="padding:5px 6px; text-align:${align}; font-size:12px; border-bottom:1px solid #f3f4f6; white-space:nowrap;">${t}</td>`;
  const body = rows
    .map((r) => {
      const m = STRENGTH_TIER_META[r.tier];
      return `<tr>${td(`<span style="color:${m.color}; font-weight:bold;">${r.tier}</span>`, "left")}${td(escHtml(r.sector), "left")}${td(r.rs60.toFixed(1))}${td(streakText(r))}${td(relText(r.ret20Rel))}${td(relText(r.ret60Rel))}</tr>`;
    })
    .join("");
  return `<div style="font-size:13px; font-weight:bold; color:#374151; margin-bottom:6px;">🧭 族群強弱排行（主流→弱勢）</div>
    <div style="overflow-x:auto; margin-bottom:6px;"><table style="width:100%; border-collapse:collapse;">
      <thead><tr>${th("分級", "left")}${th("族群", "left")}${th("60日相對強度")}${th("連續")}${th("近20日超額")}${th("近60日超額")}</tr></thead>
      <tbody>${body}</tbody></table></div>
    <p style="font-size:11px; color:#9ca3af; margin:0 0 14px;">${STRENGTH_DEFINITION}</p>`;
}

/**
 * 頁面層級的樣式。
 *
 * 內容區的樣式大多是 inline（以前要兼顧 Email，2026-10 起不再寄信）。這段只補
 * inline 做不到的部分：
 * - 導覽列的樣式跟著 lib/nav.ts 的 <nav> 一起輸出，不在這裡。
 * - 深色模式：內容有上百處寫死的淺色 inline 顏色，逐一改 token 成本太高，所以用
 *   「反相 + 色相轉 180°」整頁翻成深色——亮度反轉、色相不變，紅漲綠跌的語意保留。
 *   內嵌的互動 RRG 有自己的深色主題，若兩者都生效會負負得正變回淺色，所以下方 script
 *   把 <html data-theme="light"> 鎖住 RRG 的淺色 token，讓它跟報告其他部分一起被反相。
 */
const WEB_CSS = `<style>
  body{margin:0;background:#faf7ef;}
  a.stk{color:inherit;text-decoration:underline dotted #a5b4fc;text-underline-offset:3px;}
  a.stk:hover{color:#4338ca;text-decoration-color:#4338ca;}
  @media (max-width:640px){
    .rpt h1{font-size:21px !important;}
    /* 雙欄區塊在手機上已經上下堆疊，改成滿版，不要只佔 300px 留一條空白 */
    .split-col{display:block !important;width:auto !important;min-width:0 !important;margin-left:0 !important;}
  }
  @media (prefers-color-scheme:dark){
    /* 反相 .86 而不是滿格：白底翻成 #242424 的深灰，不是接近純黑（使用者覺得太暗）。
       html 底色要跟反相後的白底一致，否則內容區兩側會出現色差。 */
    html,body{background:#262521;}
    /* 導覽列不反相：它有自己的深色配色，而且 filter 會讓手機底部的固定導覽失效 */
    .rpt>:not(.gnav){filter:invert(.86) hue-rotate(180deg);}
    .rpt img{filter:invert(1) hue-rotate(180deg);}
  }
</style>`;

/** 讀 data/ 底下的 JSON；缺檔或壞檔回 null（首頁摘要是加分項，不能擋掉整份報告）。 */
function readDataJson<T>(rel: string): T | null {
  try {
    return JSON.parse(readFileSync(resolve(process.cwd(), rel), "utf-8")) as T;
  } catch {
    return null;
  }
}

interface HomeInput {
  a: Analysis;
  market?: MarketBlock | null;
  mo?: MarginOptionsReport | null;
  board?: FactorBoard | null;
  taiexTrend?: TaiexTrend | null;
  /** 今天實際有輸出的分頁；不在裡面的分頁不給連結，免得點了落回首頁。 */
  tabs: string[];
}

/** 台股慣例：紅漲綠跌。 */
const upDown = (n: number) => (n > 0 ? "#dc2626" : n < 0 ? "#16a34a" : "#6b7280");
const signed = (n: number, digits = 1) => `${n > 0 ? "+" : ""}${n.toFixed(digits)}`;

/** scripts/research-holding-level.py 的輸出（data/holding-level-stats.json） */
interface LevelStrategyStats {
  from: string; to: string; cagr: number; mdd: number; sharpe: number | null; winRate: number | null;
  payoff: number | null; trades: number; avgHoldDays: number | null; exposure: number; adjustments: number;
}
interface LevelForward { level: number; days: number; share?: number; fwd60Avg?: number; fwd60Win?: number; fwd60WorstDip?: number; fwd60P10Dip?: number }
interface HoldingLevelStats {
  split: string;
  periods: Record<"train" | "valid", { level: LevelStrategyStats; legacy?: LevelStrategyStats; buyHold: LevelStrategyStats; forward: LevelForward[] }>;
}

/** 亮 k 個抱 k×25%：0 個空手。2026-11-10 試過「≤1 個半倉、≥2 個全倉」，回撤太深，改回這版 */
const positionPct = (lv: number) => lv * 25;
const positionName = (lv: number) => ["空手", "輕倉", "半倉", "七成五", "全倉"][lv];
const LEVEL_COLORS = ["#64748b", "#7dd3fc", "#38bdf8", "#0284c7", "#075985"];

/**
 * 首頁最上方「抱股水位」：四個大盤條件亮 k 個抱 k×25%。
 * 條件與成數事先固定；各水位之後的表現來自 scripts/research-holding-level.py，
 * 2000～2021 與 2022～今分開列。利差、美債、融資、外資選擇權只當背景，不計入水位。
 */
function renderHoldingLevel(t: TaiexTrend | null | undefined, mo?: MarginOptionsReport | null): string {
  if (!t || t.level === undefined || t.prevLevel === undefined) return "";
  const lv = t.level;
  const color = LEVEL_COLORS[lv];
  const pct = (v: number | undefined, d = 2) => (v === undefined ? "–" : `${v > 0 ? "+" : ""}${v.toFixed(d)}%`);
  const n0 = (v: number) => Math.round(v).toLocaleString();
  const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`;

  const pos = positionPct(lv), prevPos = positionPct(t.prevLevel);
  const move =
    pos > prevPos ? `⬆️ 加碼到 ${pos}%（前一日亮 ${t.prevLevel}/4、${prevPos}%）`
    : pos < prevPos ? `⬇️ 減碼到 ${pos}%（前一日亮 ${t.prevLevel}/4、${prevPos}%）`
    : `➡️ 持平（${md(t.levelSince ?? t.tradingDate)} 起${t.lastDifferentLevel == null ? "" : `；之前亮 ${t.lastDifferentLevel}/4`}）`;
  const gauge = [0, 1, 2, 3]
    .map((k) => `<span style="display:inline-block; width:22px; height:10px; margin-right:3px; border-radius:2px; background:${k < lv ? color : "#e2e8f0"};"></span>`)
    .join("");
  const banner = `<div style="background:#f8fafc; border-left:6px solid ${color}; border-radius:6px; padding:14px 16px; margin-bottom:12px;">
      <div style="font-size:22px; font-weight:800; color:#0f172a; line-height:1.4;">抱股水位 ${pos}%｜${positionName(lv)}</div>
      <div style="margin:4px 0 2px;">${gauge}<span style="font-size:12px; color:#64748b;">亮 ${lv}/4</span></div>
      <div style="font-size:13px; color:#64748b;">${t.tradingDate} 收盤｜加權指數</div>
      <div style="font-size:14px; font-weight:bold; color:#334155; margin-top:6px;">${move}</div>
    </div>`;

  // 主數字：加權指數，以及離「再掉一級」還差多少
  const toMa20 = (t.ma20 / t.close - 1) * 100;
  const gap2060 = t.ma20 - t.ma60;
  const distance: string[] = [];
  distance.push(t.aboveMA20
    ? `再跌 ${Math.abs(toMa20).toFixed(1)}% 就跌破月線 ${n0(t.ma20)}`
    : `再漲 ${Math.abs(toMa20).toFixed(1)}% 就站回月線 ${n0(t.ma20)}`);
  distance.push(t.ma20AboveMA60 ? `MA20 高於 MA60 ${n0(gap2060)} 點` : `MA20 低於 MA60 ${n0(-gap2060)} 點`);
  const head = `<div style="margin-bottom:12px;">
      <div style="font-size:15px; font-weight:800; color:#111827;">📈 加權指數</div>
      <div style="font-size:30px; font-weight:800; color:#0f172a; line-height:1.3;">${t.close.toLocaleString()}</div>
      <div style="font-size:13px; color:#374151; line-height:1.8;">昨日 ${pct(t.chg1d)}｜5 日 ${pct(t.chg5d)}｜20 日 ${pct(t.chg20d)}｜52 週高 ${t.high52w ? n0(t.high52w) : "–"}（${pct(t.fromHigh52w, 1)}）</div>
      <div style="font-size:13px; color:#374151; line-height:1.8;">${distance.join("｜")}</div>
    </div>`;

  // 四個條件
  const month = Number(t.tradingDate.slice(5, 7));
  const seasonNote = t.strongSeason ? `5/1 起熄滅` : `${month === 10 ? "11/1" : "11 月"} 起亮`;
  const conds = [
    { on: t.aboveMA20, name: "收盤站上月線（MA20）", now: `乖離 ${pct(t.devMA20, 1)}，已連續 ${t.ma20StreakDays} 天${t.aboveMA20 ? "站上" : "跌破"}`, why: "月線規則：年化 9.5%、最大回撤 -24%（買進持有 -66%）。價值在躲大空頭。" },
    { on: t.ma20AboveMA60, name: "MA20 在 MA60 之上", now: t.lastCrossDate ? `${md(t.lastCrossDate)} ${t.ma20AboveMA60 ? "黃金交叉" : "死亡交叉"}` : "半年內沒有交叉", why: "波段規則：一年約 2 次、持有中位數 45 天、一半以上抱超過 2 個月。" },
    { on: t.ma60Rising, name: "季線（MA60）上揚", now: `MA60 ${n0(t.ma60)}，收盤${t.devMA60 >= 0 ? "高於" : "低於"} ${pct(t.devMA60, 1)}`, why: t.ma60Rising ? "季線比 5 個交易日前高，中期趨勢向上。" : "季線沒有比 5 個交易日前高，中期趨勢還沒轉強。" },
    { on: t.strongSeason, name: "11～4 月（偏強季）", now: seasonNote, why: "25 年中有 19 年 11～4 月贏過 5～10 月，但 t=1.4，統計上還不夠。" },
  ];
  const condRows = conds
    .map(
      (c) => `<div style="padding:7px 0; border-top:1px solid #f1f5f9;">
        <div style="font-size:14px; font-weight:bold; color:${c.on ? "#0f172a" : "#94a3b8"};">${c.on ? "🔵" : "⚪"} ${c.name}</div>
        <div style="font-size:13px; color:#374151; padding-left:24px;">${c.now}</div>
        <div style="font-size:12px; color:#64748b; padding-left:24px;">${c.why}</div>
      </div>`,
    )
    .join("");
  const condBlock = `<div style="margin-bottom:12px;">
      <div style="font-size:15px; font-weight:800; color:#111827; margin-bottom:2px;">🧩 四個條件（亮 ${lv}/4；每亮一個抱 25%）</div>
      ${condRows}
    </div>`;

  // 歷史：每個水位之後 60 個交易日
  const stats = readDataJson<HoldingLevelStats>("data/holding-level-stats.json");
  let history = "";
  if (stats) {
    const th = (s: string) => `<th style="padding:4px 6px; text-align:right; font-weight:bold; color:#475569; border-bottom:1px solid #e2e8f0; white-space:nowrap;">${s}</th>`;
    const td = (s: string, bold = false) => `<td style="padding:4px 6px; text-align:right; white-space:nowrap;${bold ? " font-weight:bold;" : ""}">${s}</td>`;
    const tr = stats.periods.train, va = stats.periods.valid;
    const fwdRows = [4, 3, 2, 1, 0]
      .map((k) => {
        const a = tr.forward[k], b = va.forward[k];
        const cur = k === lv;
        const cell = (f: LevelForward) => (f.days ? `${td(pct(f.fwd60Avg, 1), cur)}${td(`${f.fwd60Win}%`, cur)}${td(pct(f.fwd60P10Dip, 1), cur)}` : td("–") + td("–") + td("–"));
        return `<tr style="${cur ? "background:#e0f2fe;" : ""}"><td style="padding:4px 6px; white-space:nowrap;${cur ? " font-weight:bold;" : ""}">亮 ${k}/4（${positionPct(k)}%）${cur ? "（現在）" : ""}</td>${cell(a)}${cell(b)}</tr>`;
      })
      .join("");
    const trainLabel = `${tr.level.from.slice(0, 4)}～${tr.level.to.slice(0, 4)}`;
    const validLabel = `${va.level.from.slice(0, 4)}～${va.level.to.slice(0, 7)}`;
    const fwdTable = `<div style="overflow-x:auto;"><table style="border-collapse:collapse; font-size:12px; color:#1f2937;">
        <tr><th></th><th colspan="3" style="padding:4px 6px; color:#475569; border-bottom:1px solid #e2e8f0;">${trainLabel}</th><th colspan="3" style="padding:4px 6px; color:#475569; border-bottom:1px solid #e2e8f0;">${validLabel}</th></tr>
        <tr><th style="padding:4px 6px; text-align:left; color:#475569; border-bottom:1px solid #e2e8f0;">水位</th>${th("60 日平均")}${th("上漲機率")}${th("最差 1 成跌幅")}${th("60 日平均")}${th("上漲機率")}${th("最差 1 成跌幅")}</tr>
        ${fwdRows}
      </table></div>`;
    const sRow = (label: string, s: LevelStrategyStats | undefined) =>
      s ? `<tr><td style="padding:4px 6px; white-space:nowrap;">${label}</td>${td(`${s.cagr}%`)}${td(`${s.mdd}%`)}${td(s.sharpe?.toFixed(2) ?? "–")}${td(`${s.exposure}%`)}${td(String(s.adjustments))}</tr>` : "";
    const stratTable = `<div style="overflow-x:auto;"><table style="border-collapse:collapse; font-size:12px; color:#1f2937;">
        <tr><th style="padding:4px 6px; text-align:left; color:#475569; border-bottom:1px solid #e2e8f0;"></th>${th("年化")}${th("最大回撤")}${th("夏普")}${th("平均部位")}${th("調整次數")}</tr>
        ${sRow(`照水位 k×25% ${trainLabel}`, tr.legacy)}${sRow(`半倉保底 ${trainLabel}`, tr.level)}${sRow(`買進持有 ${trainLabel}`, tr.buyHold)}
        ${sRow(`照水位 k×25% ${validLabel}`, va.legacy)}${sRow(`半倉保底 ${validLabel}`, va.level)}${sRow(`買進持有 ${validLabel}`, va.buyHold)}
      </table></div>`;
    history = `<div style="margin-bottom:12px;">
        <div style="font-size:15px; font-weight:800; color:#111827; margin-bottom:4px;">📊 歷史上，這個水位之後 60 個交易日</div>
        ${fwdTable}
        <div style="font-size:12px; color:#64748b; line-height:1.7; margin-top:6px;">
          <strong style="color:#334155;">怎麼讀：</strong>兩段都一致的只有「亮 0/4」那一列：0 個條件亮時，${trainLabel} 之後 60 日平均 ${pct(tr.forward[0].fwd60Avg, 1)}、最差 1 成跌超過 ${Math.abs(tr.forward[0].fwd60P10Dip ?? 0)}%。
          燈越多不代表之後漲越多：${trainLabel} 亮 4/4 之後只有 ${pct(tr.forward[4].fwd60Avg, 1)}，${validLabel} 卻是 ${pct(va.forward[4].fwd60Avg, 1)}。燈號是在管回撤，不是在預測漲幅。
        </div>
        <div style="font-size:15px; font-weight:800; color:#111827; margin:10px 0 4px;">⚖️ 照水位調整部位 vs 買進持有</div>
        ${stratTable}
        <div style="font-size:12px; color:#64748b; line-height:1.7; margin-top:6px;">
          <strong style="color:#334155;">取捨：</strong>k×25% 在大空頭會降到很低甚至空手，所以兩段期間最大回撤都最小、夏普最高；代價是多頭年份會落後買進持有。「半倉保底」（≤1 個半倉、≥2 個全倉）多頭跟得上，但大空頭（如 2008）回撤深很多。燈號少也不代表離反彈近。<br>
          加權指數（不含息）、收盤當下調整、部位每變動 100% 扣 0.03%。
          條件是看過 2000～2026 全期研究後挑的，所以 ${validLabel} 不是獨立的驗證，只能當參考。
        </div>
      </div>`;
  }

  // 背景觀察：不計入水位
  const bg: string[] = [];
  const bgRow = (name: string, value: string, note: string) =>
    bg.push(`<div style="padding:6px 0; border-top:1px solid #f1f5f9; font-size:13px; line-height:1.6;"><strong>${name}</strong>　${value}<div style="font-size:12px; color:#64748b;">${note}</div></div>`);
  type Credit = { series: { key: string; asOf: string; bps: number; chg1m: number; pctile1y: number }[] };
  const hy = readDataJson<Credit>("data/credit-spreads-latest.json")?.series.find((x) => x.key === "hyOas");
  if (hy) bgRow("美國高收益債利差", `${hy.bps}bp（一個月 ${hy.chg1m > 0 ? "+" : ""}${hy.chg1m}bp，一年百分位 ${hy.pctile1y}）`, `${hy.asOf}｜FRED 只開放近 3 年資料，無法長期回測`);
  type Intl = { tradingDate: string; indices: { key: string; close: number; change: number }[] };
  const intl = readDataJson<Intl>("data/intl-market-latest.json");
  const tnx = intl?.indices.find((x) => x.key === "us10y");
  if (tnx) bgRow("美 10 年期殖利率", `${tnx.close.toFixed(3)}%（${tnx.change > 0 ? "+" : ""}${(tnx.change * 100).toFixed(1)}bp）`, `${intl!.tradingDate}｜尚未對台股回測`);
  const mg = mo?.margin;
  if (mg) bgRow("融資（上市）", `${mg.twseAmount.toLocaleString()} 億（${mg.dAmount > 0 ? "+" : ""}${mg.dAmount.toFixed(1)} 億）${mg.maintenance === null ? "" : `，維持率 ${mg.maintenance.toFixed(0)}%`}`, "回測：融資 20 日減少之後 60 日反而偏弱，三個年代都一樣；不當擇時訊號");
  const op = mo?.options;
  if (op) {
    const net = op.bull.lots - op.bear.lots;
    bgRow("外資選擇權淨部位", `${net > 0 ? "偏多" : net < 0 ? "偏空" : "中性"} ${Math.abs(net).toLocaleString()} 口`, "回測：外資期貨／選擇權部位跟行情同步，沒有預測力");
  }
  const bgBlock = bg.length
    ? `<div><div style="font-size:15px; font-weight:800; color:#111827; margin-bottom:2px;">🔭 背景觀察（不計入水位）</div>${bg.join("")}</div>`
    : "";

  return `${banner}<div style="background:#fff; border:1px solid #e5e7eb; border-radius:10px; padding:12px 14px; margin-bottom:12px;">
      ${head}${condBlock}
      <details>
        <summary style="cursor:pointer; color:#2563eb; font-size:13px; margin-bottom:6px;">歷史對照與背景觀察（點開）</summary>
        ${history}${bgBlock}
      </details>
    </div>`;
}

/**
 * 首頁「今日重點」：打開就看到今天的結論，一個畫面看完。
 *
 * 由上而下：一段盤後總結 → 市場溫度計（指數、廣度、法人、融資、散戶、選擇權）→
 * 操作三分類 → 各名單今天的狀態與資料日期 → 國際／KOL 各一句。
 * 每一塊都連到詳細分頁或子頁。
 *
 * 跟報告其他部分一樣用 inline style；溫度計格子用 inline-block，窄螢幕自動折行。
 */
function renderSummaryParagraphs(a: Analysis, style: string): string {
  const paragraph = (text: string) => `<p style="${style}">${escHtml(text).replace(/\n/g, "<br>")}</p>`;
  if (!a.marketSummary?.trim()) return paragraph(a.summary);
  const heading = (text: string) => `<h4 style="font-size:13px; margin:8px 0 4px; color:#4f46e5;">${text}</h4>`;
  return `${heading("市場總覽")}${paragraph(a.marketSummary)}${heading("產業與個股")}${paragraph(a.summary)}`;
}

function renderHome(h: HomeInput): string {
  const { a } = h;
  const tabHref = (label: string) => (h.tabs.includes(label) ? `#tab=${encodeURIComponent(label)}` : null);
  const more = (href: string | null, text = "看詳細") =>
    href ? `<a href="${href}" style="color:#4f46e5; font-size:12px; font-weight:bold; text-decoration:none; white-space:nowrap;">${text} →</a>` : "";
  const card = (title: string, inner: string, link = "") =>
    `<div style="background:#fff; border:1px solid #e5e7eb; border-radius:10px; padding:12px 14px; margin-bottom:12px;">
      <div style="margin-bottom:8px;"><span style="font-size:15px; font-weight:800; color:#111827;">${title}</span>${link ? `<span style="float:right;">${link}</span>` : ""}</div>
      ${inner}
    </div>`;

  // 音訊晚於主報告完成，由瀏覽器讀取最新來源。
  const audioDate = (a.date || a.timestamp || "").replace(/\//g, "-");
  const audioPlayer = `<div id="daily-audio" hidden style="border:1px solid currentColor; border-radius:10px; padding:12px 14px; margin-bottom:12px;">
    <div id="daily-audio-title" style="font-weight:bold; margin-bottom:8px;"></div>
    <audio id="daily-audio-player" controls preload="none" style="width:100%;"></audio>
    <a id="daily-audio-feed" href="podcast.xml" style="color:inherit;">Podcast 訂閱</a>
  </div><script>
  (function () {
    var box = document.getElementById('daily-audio');
    var player = document.getElementById('daily-audio-player');
    var title = document.getElementById('daily-audio-title');
    var date = ${JSON.stringify(audioDate).replace(/</g, "\\u003c")};
    function load() {
      Promise.all(['audio-latest.json', 'audio-status.json'].map(function(path) {
        return fetch(path, {cache:'no-store'}).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; });
      })).then(function(results) {
        var a = results[0], status = results[1];
        if (!a || a.date !== date) {
          // 沒有語音就整塊不顯示，不佔首頁最上面的位置
          title.textContent = '⏳ 語音版製作中';
          player.hidden = true;
          document.getElementById('daily-audio-feed').hidden = true;
          box.hidden = !(status && status.date === date && status.state === 'running'); return;
        }
        if (a.date !== date || !a.url || !Number.isFinite(a.durationSec)) { box.hidden = true; return; }
        var url = new URL(a.url);
        if (url.protocol !== 'https:') throw new Error('audio URL');
        title.textContent = '🎧 今日語音版（約 ' + Math.round(a.durationSec / 60) + ' 分鐘）';
        if (player.getAttribute('src') !== a.url) player.src = a.url;
        player.hidden = false; document.getElementById('daily-audio-feed').hidden = false; box.hidden = false;
        player.onplay = function() {
          if ('mediaSession' in navigator && typeof MediaMetadata !== 'undefined') navigator.mediaSession.metadata = new MediaMetadata({title:date + ' 台股盤後語音版', artist:'台股盤後報告'});
        };
      }).catch(function() { box.hidden = true; });
    }
    load(); setInterval(load, 60000);
  })();
  </script>`;

  // 盤後總結
  const summary = `<div style="background:#eef2ff; border:1px solid #c7d2fe; border-radius:10px; padding:12px 14px; margin-bottom:12px;">
      <div style="font-size:12px; font-weight:bold; color:#4f46e5; margin-bottom:4px;">📝 今天的結論 · ${a.timestamp}</div>
      ${renderSummaryParagraphs(a, "margin:0; font-size:14px; line-height:1.8; color:#1f2937;")}
    </div>`;

  // 市場溫度計：每格一個數字＋一行補充。inline-block 讓寬螢幕排成一列、手機自動折行。
  const tiles: string[] = [];
  const tile = (label: string, value: string, sub: string, color = "#111827", href?: string) => {
    const tag = href ? "a" : "div";
    const linkAttrs = !href ? "" : href.startsWith("#") ? `href="${href}" ` : `href="${href}" target="_blank" rel="noopener" `;
    tiles.push(`<${tag} ${linkAttrs}style="display:inline-block; text-decoration:none; vertical-align:top; box-sizing:border-box; width:132px; margin:0 4px 6px 0; padding:8px 9px; border:1px solid #e5e7eb; border-radius:8px; background:#f9fafb;">
      <div style="font-size:11px; color:#6b7280;">${label}${href ? " ↗" : ""}</div>
      <div style="font-size:16px; font-weight:800; color:${color}; line-height:1.4; white-space:nowrap;">${value}</div>
      <div style="font-size:11px; color:#6b7280; line-height:1.4;">${sub}</div>
    </${tag}>`);
  };
  const m = h.market;
  const idx = (name: string, x: { close: number; change: number } | undefined, href: string) => {
    if (!x) return;
    const prev = x.close - x.change;
    const pct = prev ? (x.change / prev) * 100 : 0;
    tile(name, x.close.toLocaleString(), `<span style="color:${upDown(x.change)}; font-weight:bold;">${signed(x.change, 2)}（${signed(pct, 2)}%）</span>`, undefined, href);
  };
  idx("加權指數", m?.taiex, CHART_LINKS.taiex);
  idx("櫃買指數", m?.tpex, CHART_LINKS.tpex);
  // 黃金、比特幣取自國際快照（美元計價，最近一根已收完的日 K）
  const intlIdx = readDataJson<{ indices: { key: string; close: number; change: number }[] }>("data/intl-market-latest.json")?.indices;
  idx("黃金（美元）", intlIdx?.find((x) => x.key === "gold"), CHART_LINKS.gold);
  idx("比特幣（美元）", intlIdx?.find((x) => x.key === "btc"), CHART_LINKS.btc);
  // SCFI 每週五公布，漲跌是週對週
  idx("SCFI 運價（週）", intlIdx?.find((x) => x.key === "scfi"), CHART_LINKS.scfi);
  if (m?.breadth) {
    const b = m.breadth;
    tile("上漲／下跌", `<span style="color:#dc2626;">${b.up}</span> / <span style="color:#16a34a;">${b.down}</span>`, `漲停 ${b.limitUp}／跌停 ${b.limitDown}`, undefined, CHART_LINKS.breadth);
  }
  if (m?.institutional) {
    const i = m.institutional;
    tile("三大法人（上市）", `${signed(i.totalNet)} 億`, `外 ${signed(i.foreignNet)}／投 ${signed(i.trustNet)}／自 ${signed(i.dealerNet)}`, upDown(i.totalNet), CHART_LINKS.institutional);
  }
  const mg = h.mo?.margin;
  if (mg) {
    const mt = mg.maintenance;
    tile("融資餘額（上市）", `${mg.twseAmount.toLocaleString()} 億`, `<span style="color:${upDown(mg.dAmount)};">${signed(mg.dAmount)} 億</span>${mt === null ? "" : `　維持率 ${mt.toFixed(0)}%`}`, undefined, CHART_LINKS.margin);
  }
  // 跟儀表板一樣只用當天快照；不從歷史序列回補，免得把好幾天前的數字當成今天的
  const retail = m?.microFuturesRetail ? { pct: m.microFuturesRetail.retailNetPct, date: m.microFuturesRetail.dataDate } : null;
  if (retail) {
    // 散戶是反指標：淨空（負值）對大盤偏多，所以顏色跟數字方向相反
    tile("微台散戶淨多空", `${signed(retail.pct, 2)}%`, `${retail.pct < 0 ? "散戶偏空（反指標偏多）" : "散戶偏多（反指標偏空）"}<br>${retail.date}`, upDown(retail.pct), tabHref("📊 市場總覽") ?? undefined);
  }
  const op = h.mo?.options;
  if (op) {
    const net = op.bull.lots - op.bear.lots;
    const dNet = op.bull.dLots - op.bear.dLots;
    tile("外資選擇權淨部位", `${net > 0 ? "偏多" : net < 0 ? "偏空" : "中性"} ${Math.abs(net).toLocaleString()} 口`, `日變化 ${dNet > 0 ? "+" : ""}${dNet.toLocaleString()} 口`, upDown(net), CHART_LINKS.foreignOptions);
  }
  const gauges = tiles.length ? card("🌡️ 市場溫度計", `<div style="margin-bottom:-6px;">${tiles.join("")}</div>`, more(tabHref("📊 市場總覽"), "儀表板")) : "";

  const bw = readDataJson<BrokerReport>("data/broker-watch-latest.json");
  const tp = readDataJson<{ closeDate: string; rows: { stale: boolean; lastEvent: { date: string; direction: string } }[] }>("data/target-price-latest.json");
  const cuts = tp?.rows.filter(r => {
    const age = Date.parse(a.date) - Date.parse(r.lastEvent?.date);
    return !r.stale && r.lastEvent?.direction === "down" && age >= 0 && age < 7 * 86400000;
  }).length;
  const rev = readDataJson<{ month: string; counts: Record<string, number> }>("data/revenue-momentum-latest.json");
  const dec = readDataJson<{ active: string; lists: { month: string; entries: unknown[] }[] }>("data/revenue-decline-latest.json");
  const decList = dec?.lists.find(l => l.month === dec.active);
  const es = readDataJson<{ tradingDate: string; seasons: { quarter: string; filed: number }[] }>("data/earnings-scan-latest.json");
  const season = es?.seasons.at(-1);
  const conf = readDataJson<{ date: string; items: unknown[] }>("data/investor-conf-latest.json");
  const source = (label: string, href: string, date?: string, text?: string) =>
    `<p><a href="${href}.html">${label}</a>　${date && text ? escHtml(date + " · " + text) : "今天沒有資料"}</p>`;
  const lists = [
    source("月營收","revenue",rev?.month,rev && `年增至少 20% 有 ${rev.counts["門檻"] ?? 0} 家`),
    source("營收衰退","revenue-decline",dec?.active,decList && `年減至少 20% 有 ${decList.entries.length} 家`),
    source("財報選股","earnings-scan",es?.tradingDate,season && `${season.quarter} 已公布 ${season.filed} 家`),
    source("目標價","target-price",tp?.closeDate,`近 7 日下修 ${cuts} 檔`),
    source("贏家分點","broker-watch",bw?.tradingDate,bw && `近 5 日觸發 ${triggeredPairs(withRecent5(bw).items).length} 組，你的規則，不計分`),
    source("法說會","investor-conf",conf?.date,conf && `共 ${conf.items.length} 場`),
  ].join("");
  // 背景
  const ctx: string[] = [];
  // 只放第一句，其餘看詳細分頁
  const line = (title: string, full: string | undefined, href: string | null) => {
    const text = full?.trim().split(/(?<=。)/)[0];
    if (!text) return;
    ctx.push(`<div style="padding:7px 0; border-top:1px solid #f1f5f9; font-size:13px; line-height:1.7; color:#374151;">
      <strong style="color:#111827;">${title}</strong>　${escHtml(text)} ${more(href)}
    </div>`);
  };
  line("🌐 國際", a.intl?.summary, tabHref("📊 市場總覽"));
  line("🎙️ KOL", a.kol?.overview, tabHref("🎙️ KOL 觀點"));
  const context = ctx.length ? card("🌐 國際與 KOL", `<div style="margin-top:-7px;">${ctx.join("")}</div>`) : "";

  const b = h.board?.date === a.date ? h.board : null;
  const focus = a.tradeFocus?.date === a.date ? a.tradeFocus : undefined;
  const items = focus?.items?.filter(i => b && (i.side === "多" ? b.long.some(r => r.code === i.code)
    : b.eventShort.some(r => r.code === i.code) || b.hedge.includes(i.code))) ?? [];
  const fold = (title: string, note: string, body: string) =>
    `<details class="fb-fold"><summary>${title}<span>${escHtml(note || "今天沒有資料")}</span></summary>${body || "今天沒有資料"}</details>`;
  const flow = decisionFlow(a.date);
  const leaders = a.rrg?.sectorStrength?.filter(r => r.tier === "主流").slice(0,3).map(r => r.short).join("、");
  const brief = (text?: string) => {
    const first = text?.trim().split(/[。；\n]/)[0] ?? "";
    return first.length > 65 ? first.slice(0, 64) + "…" : first;
  };
  const story = fold("盤後總結", brief(a.marketSummary || a.summary), summary)
    + fold("資金往哪走", leaders ? "主流族群有" + leaders : flow === "今天沒有資料" ? flow : "看各族群成交比重",
      renderMoneyFlow(a.rrg, more(tabHref("🔄 族群輪動"), "族群輪動")) + flow);
  const views = renderRecentViews(readDataJson<BrokerViewsLatest>("data/broker-views-latest.json"), a.date);
  const details = `${items.length && focus ? fold("今日交易重點", items.map(i => i.name+" · "+i.level).join("、"),
      renderFocus(a.date,{...focus,items,reason:items.length === focus.items.length ? focus.reason : "只列出今天仍在多空名單的股票。"})) : ""}
    ${fold("大盤水位細節", b?.level == null ? "大盤水位未確認" : `亮 ${b.level} 燈，水位上限 ${b.level*25}%`,
      renderHoldingLevel(h.taiexTrend,h.mo) + decisionRegime(a.date) + renderMarketRegime(a.intl))}
    ${fold("市場溫度計", m?.breadth ? `上漲 ${m.breadth.up} 家，下跌 ${m.breadth.down} 家` : "台股與國際市場", gauges + "<!--WORLD_MARKETS-->")}
    ${fold("其他名單", "月營收、財報選股、目標價、贏家分點、法說會", lists)}
    ${fold("國際與 KOL",brief(a.intl?.summary || a.kol?.overview),context)}`;
  return audioPlayer + renderToday(b, { date: a.date, market: m, taiexTrend: h.taiexTrend, maintenance: mg?.maintenance,
    sox: intlIdx?.find(x => x.key === "sox"), views, refs: refsOf(a.date), more: details }, story);
}

function refsOf(date: string) {
  return stockRefs(readDataJson<OutlookFile>(`data/revenue-outlook-history/${outlookQuarter(date)}.json`),
    readDataJson<BrokerViewsLatest>("data/broker-views-latest.json"), date);
}

function sortGroupsByMemberCount(groups: CategoryGroup[]): CategoryGroup[] {
  // 族群共振是主訊號：一起發動的公司越多，越能代表資金進駐。
  // 「其他／個股事件整理」不是共同題材，固定放最後；同檔數維持 controller 原始順序。
  const isMisc = (group: CategoryGroup) => /^其他/.test(group.category);
  return groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => Number(isMisc(a.group)) - Number(isMisc(b.group)) || b.group.stocks.length - a.group.stocks.length || a.index - b.index)
    .map(({ group }) => group);
}

function renderHtml(a: Analysis, stockMap: Record<string, StockMeta>, codeByName: Map<string, string>, market?: MarketBlock | null, retailHistory?: MarketHistoryEntry[], contrib?: IndexContribution | null, marginHistory?: MarginHistoryEntry[], mo?: MarginOptionsReport | null, board?: FactorBoard | null, sentiment?: SentimentHistory, taiexTrend?: TaiexTrend | null, foreignSpot?: ForeignSpotReport | null): string {
  const groupList = (groups: CategoryGroup[], kind: "gainer" | "loser") => {
    const ordered = sortGroupsByMemberCount(groups);
    const funds = new Set(ordered.filter(g=>g.stocks.length && g.stocks.every(label=>instrument(resolveStock(label,stockMap,codeByName)))));
    const section = (title:string, rows: CategoryGroup[]) => {
      if (!rows.length) return "";
      const count = rows.reduce((n,g)=>n+g.stocks.length,0);
      return `<section data-asset-section><h3>${title} · ${rows.length} 組 / ${count} 檔</h3>${rows.map(g=>
        `<div data-sector-key="${escHtml([g.category,...g.stocks].join(" ")).replaceAll('"',"&quot;")}">${renderCategoryBlock(g,stockMap,codeByName,kind)}</div>`
      ).join("")}</section>`;
    };
    return `<div class="sector-directory">
      <input type="search" aria-label="搜尋本榜代號、名稱或族群" placeholder="搜尋本榜代號、名稱或族群" style="box-sizing:border-box;width:100%;padding:10px 12px;border-radius:8px;border:1px solid #94a3b8;font-size:16px">
      <p hidden data-no-sector>本榜沒有符合的族群或標的。</p>
      ${section("個股族群",ordered.filter(g=>!funds.has(g)))}
      ${section("ETF 與 ETN",ordered.filter(g=>funds.has(g)))}
      <script>
      (function(root){
        root.querySelector('input').addEventListener('input',function(){
          var query=this.value.toLowerCase().trim(), found=false;
          root.querySelectorAll('[data-asset-section]').forEach(function(section){
            var visible=false;
            section.querySelectorAll('[data-sector-key]').forEach(function(row){
              row.hidden=!row.dataset.sectorKey.toLowerCase().includes(query);
              if(!row.hidden) visible=found=true;
            });
            section.hidden=!visible;
          });
          root.querySelector('[data-no-sector]').hidden=found;
        });
      })(document.currentScript.parentElement);
      </script></div>`;
  };
  const gainersHtml = groupList(a.gainers,"gainer");
  const losersHtml = groupList(a.losers,"loser");
  const longTermStrategyHtml = a.longTermStrategy
    ? `<div style="background-color: #eef6ff; border: 1px solid #bfdbfe; padding: 15px; border-radius: 8px; margin-bottom: 20px;">
      <h3 style="margin-top: 0; color: #1d4ed8;">🎯 產業主線</h3>
      <p style="font-size: 12px; color: #64748b; margin: 0 0 8px;">產業趨勢的看法，不是買賣訊號。要買什麼、不要買什麼看「多空名單」。</p>
      <p style="line-height: 1.7; margin-bottom: 0; color: #1e3a8a;">${escHtml(a.longTermStrategy).replace(/\n/g, "<br>")}</p>
    </div>`
    : "";
  const marketDashboardHtml = renderMarketDashboard(market, retailHistory, marginHistory, mo, sentiment, taiexTrend, foreignSpot);
  const intlHtml = renderIntl(a.intl);
  const kolHtml = renderKol(a.kol);
  const rrgHtml = renderRrg(a.rrg) || "今天沒有資料";
  const contribHtml = renderIndexContribution(contrib);
  const legendHtml = renderLegend();

  const summaryHtml = `<div style="background-color: #f3f4f6; padding: 15px; border-radius: 8px; margin-bottom: 20px;">
      <h3 style="margin-top: 0; color: #1f2937;">📝 盤後總結</h3>
      ${renderSummaryParagraphs(a, "line-height: 1.6; margin-bottom: 0;")}
    </div>`;

  // 圖例放在會用到它的分頁**最上方的摺疊區塊**（<details>，預設收合）。
  const foldNote = (label: string, inner: string) =>
    `<details style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; margin-bottom:14px;">
      <summary style="cursor:pointer; padding:9px 14px; font-size:13px; font-weight:bold; color:#475569; user-select:none;">📖 ${label}（點開）</summary>
      <div style="padding:0 10px;">${inner}</div>
    </details>`;
  const groupGHtml = `${foldNote("本頁說明：圖例", legendHtml)}<h3 style="color: #dc2626; margin-top: 0;">🔥 強勢焦點（族群共振：檔數多→少）</h3>${gainersHtml}`;
  const groupLHtml = `${foldNote("本頁說明：圖例", legendHtml)}<h3 style="color: #16a34a; margin-top: 0;">🧊 弱勢焦點（族群共振：檔數多→少）</h3>${losersHtml}`;

  // 每個區塊都是一個 tab panel，由頂端導覽列（lib/nav.ts）的 #tab= 連結切換，預設落在首頁。
  const sections: Array<{ label: string; html: string }> = [
    { label: "🔥 上漲族群", html: groupGHtml },
    { label: "🧊 下跌族群", html: groupLHtml },
    { label: "🎯 產業主線", html: longTermStrategyHtml },
    // 盤後總結與市場儀表板都是整體市場觀點，合併成一個「市場總覽」tab。
    { label: "📊 市場總覽", html: `${summaryHtml}${marketDashboardHtml}${intlHtml}` },
    // 指數貢獻：把當日指數漲跌拆回產業與個股，緊接在市場總覽之後回答「這幾點是誰推的」
    { label: "⚖️ 指數貢獻", html: contribHtml },
    // 族群輪動：中期資金流向，放在市場總覽之後
    { label: "🔄 族群輪動", html: rrgHtml },
    { label: "🧭 多空名單", html: renderBoardPage(board?.date === a.date ? board : null, refsOf(a.date)) },
    { label: "🎙️ KOL 觀點", html: kolHtml },
  ].filter((s) => s.html && s.html.trim());

  // 面板順序照 READ_ORDER；不在動線上的（下跌族群）排最後，維持原相對順序。
  const rank = (label: string) => {
    const i = READ_ORDER.indexOf(label);
    return i < 0 ? 99 : i;
  };
  sections.sort((x, y) => rank(x.label) - rank(y.label));

  const header = `<div style="padding:20px 0 14px; border-bottom:1px solid #e5e7eb; margin-bottom:4px;">
      <div style="font-size:12px; font-weight:bold; color:#855f0d; margin-bottom:4px;">台股盤後報告</div>
      <h1 style="margin:0; font-size:24px; line-height:1.35; color:#111827; font-weight:800;">台股盤後資金流向與 AI 總結 <span style="display:inline-block; vertical-align:middle; font-size:14px; font-weight:bold; color:#6b4c09; background:#f4edda; border:1px solid #dcc78f; border-radius:999px; padding:2px 10px; white-space:nowrap;">${a.timestamp}</span></h1>
    </div>`;

  sections.unshift({ label: HOME_LABEL, html: renderHome({ a, market, mo, board, taiexTrend, tabs: sections.map((s) => s.label) }) });

  // 敘述文字裡提到的公司（盤後總結、族群故事、產業主線、KOL…）一律接上 Yahoo 連結；
  // 表格與 chip 本來就有連結，linkifyStocks 會跳過既有的 <a>。
  const panelsHtml = linkifyStocks(
    sections.map((s) => `<div class="tabpanel" data-label="${s.label}">${s.html}</div>`).join(""),
  );

  // 單欄 + RWD：viewport 讓手機正確縮放；容器 max-width 1060、左右留白隨螢幕縮放。
  // 內容樣式是 inline；WEB_CSS 只做 inline 做不到的事：hover、手機版面、深色模式。
  return `<meta name="viewport" content="width=device-width, initial-scale=1">
  ${WEB_CSS}
  <div class="rpt" style="font-family:${FONT_STACK}; font-variant-numeric:tabular-nums; -webkit-text-size-adjust:100%; max-width:1060px; margin:0 auto; color:#1f2937; line-height:1.6; padding:0 16px;">
    ${header}
    ${renderSiteNav("index.html", HOME_LABEL)}
    ${panelsHtml}
    <div style="text-align:center; margin-top:32px; padding:18px 0 24px; border-top:1px solid #e5e7eb; color:#9ca3af; font-size:12px;">
      台股盤後報告
    </div>
  </div>
  <script>
  (function(){
    // 深色模式由 WEB_CSS 整頁反相處理；內嵌 RRG 鎖在淺色主題，才不會被反相兩次（見 WEB_CSS 說明）
    document.documentElement.setAttribute('data-theme','light');
    var nav=document.querySelector('.gnav');
    var panels=[].slice.call(document.querySelectorAll('.tabpanel'));
    if(!nav||!panels.length)return;
    var labels=panels.map(function(p){return p.getAttribute('data-label');});
    var idxByLabel={};
    labels.forEach(function(l,i){idxByLabel[l]=i;});
    var ALIASES=${JSON.stringify(TAB_ALIASES).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))};
    // 導覽列是全站共用的（lib/nav.ts），今天沒有輸出的分頁（例如沒有新 KOL 節目）就藏起來
    [].slice.call(nav.querySelectorAll('[data-tab]')).forEach(function(a){
      if(idxByLabel[a.getAttribute('data-tab')]===undefined)a.style.display='none';
    });
    function activate(i){
      panels.forEach(function(p,j){p.style.display=j===i?'':'none';});
      if(window.gnavMark)window.gnavMark(labels[i]);
    }
    // 導覽列是 sticky：在長頁面底部切分頁時，捲回導覽列位置，新分頁才會從頭開始看
    function toTop(){
      var head=nav.previousElementSibling;
      var y=head?head.getBoundingClientRect().bottom+window.pageYOffset:0;
      if(window.pageYOffset>y)window.scrollTo(0,y);
    }
    // 導覽連結都是 #tab=xxx：切分頁一律走 hashchange，重新整理或從子頁連回來也會停在同一頁
    function fromHash(){
      var m=/^#tab=(.+)$/.exec(location.hash||'');
      if(!m)return -1;
      var label=decodeURIComponent(m[1]);
      var i=idxByLabel[ALIASES[label]||label];
      return i===undefined?-1:i;
    }
    var start=fromHash();
    activate(start<0?0:start);
    window.addEventListener('hashchange',function(){var i=fromHash();activate(i<0?0:i);toTop();});
  })();
  </script>`;
}

function updateHistory(a: Analysis): void {
  const historyPath = resolve(process.cwd(), "data/history.json");
  let history: HistoryRecord[] = [];
  if (existsSync(historyPath)) {
    try {
      history = JSON.parse(readFileSync(historyPath, "utf-8"));
    } catch (e) {
      // 存在但讀不了：不能當成空的，否則下面寫回會把歷史覆寫成只剩今天
      throw new Error(`${historyPath} exists but is unreadable or invalid: ${(e as Error).message}. Fix or restore it before re-running.`);
    }
  }
  const record: HistoryRecord = {
    date: a.date,
    summary: a.summary,
    gainerCategories: a.gainers.map((g) => g.category),
    loserCategories: a.losers.map((g) => g.category),
  };
  const filtered = history.filter((h) => h.date !== a.date);
  filtered.unshift(record);
  const trimmed = filtered.slice(0, HISTORY_MAX);
  mkdirSync(dirname(historyPath), { recursive: true });
  writeFileSync(historyPath, JSON.stringify(trimmed, null, 2), "utf-8");
  console.log(`Updated history (${trimmed.length} records) at ${historyPath}`);
}

async function main() {
  // 略過旗標，第一個非 -- 開頭的參數才是輸入檔
  const inputPath = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "data/analysis-latest.json";
  const resolved = resolve(process.cwd(), inputPath);
  if (!existsSync(resolved)) {
    console.error(`Analysis file not found: ${resolved}`);
    process.exit(1);
  }
  const analysis: Analysis = JSON.parse(readFileSync(resolved, "utf-8"));

  // finalizer 只負責敘事，可能不帶 RRG 欄位；象限與警示是獨立腳本產生的確定資料。
  // 在寄信前補回，否則 renderRrg() 會連同網頁版的互動圖佔位符一起略過。
  if (!analysis.rrg) {
    const rrgPath = resolve(process.cwd(), "data/tw-rrg-alerts.json");
    if (existsSync(rrgPath)) {
      try {
        const rrg: RrgBlock = JSON.parse(readFileSync(rrgPath, "utf-8"));
        if (rrg.asOf === analysis.date && rrg.quadrants && Array.isArray(rrg.alerts) && Array.isArray(rrg.regime)) {
          analysis.rrg = rrg;
          console.log(`Loaded RRG for ${rrg.asOf}`);
        } else {
          console.warn(`[warn] RRG 日期 ${rrg.asOf ?? "未知"} 與分析日 ${analysis.date} 不符或資料不完整，略過族群輪動`);
        }
      } catch {
        console.warn("[warn] tw-rrg-alerts.json 無法解析，略過族群輪動");
      }
    }
  }

  const marketPath = resolve(process.cwd(), "data/market-latest.json");
  let stockMap: Record<string, StockMeta> = analysis.stockMap ?? {};
  let codeByName = new Map<string, string>();
  let marketBlock: MarketBlock | null = null;
  if (existsSync(marketPath)) {
    try {
      const market = JSON.parse(readFileSync(marketPath, "utf-8"));
      stockMap = market.stockMap ?? stockMap;
      codeByName = buildStockLookup(market);
      if (market.market && typeof market.market === "object") {
        marketBlock = market.market as MarketBlock;
      }
      // Also enrich stockMap with chips/dayTradeRatio/flags from market gainers/losers arrays
      for (const entry of [...(market.gainers ?? []), ...(market.losers ?? [])]) {
        if (entry.code && !stockMap[entry.code]) {
          stockMap[entry.code] = { pct: entry.pct ?? "" };
        }
        if (entry.code && stockMap[entry.code]) {
          if (entry.chips !== undefined) stockMap[entry.code].chips = entry.chips;
          if (entry.dayTradeRatio !== undefined) stockMap[entry.code].dayTradeRatio = entry.dayTradeRatio;
          if (entry.flags !== undefined) stockMap[entry.code].flags = entry.flags;
        }
      }
    } catch {
      // fall back to analysis.stockMap
    }
  }

  // Load market history for retail trend chart
  const marketHistoryPath = resolve(process.cwd(), "data/market-history.json");
  // 融資序列（互動圖的第三條線）與當日融資／外資選擇權快照。
  // 兩者由 fetch-margin-options.ts 產出，缺檔就退回沒有這些資料的版本。
  let marginHistory: MarginHistoryEntry[] | undefined;
  const marginHistoryPath = resolve(process.cwd(), "data/margin-history.json");
  if (existsSync(marginHistoryPath)) {
    try {
      marginHistory = JSON.parse(readFileSync(marginHistoryPath, "utf-8"));
    } catch {
      console.warn("[warn] margin-history.json 解析失敗，圖表少一條融資線");
    }
  }
  let marginOptions: MarginOptionsReport | null = null;
  const marginOptionsPath = resolve(process.cwd(), "data/margin-options-latest.json");
  if (existsSync(marginOptionsPath)) {
    try {
      const parsed: MarginOptionsReport = JSON.parse(readFileSync(marginOptionsPath, "utf-8"));
      // 新鮮度檢查：交易所在收盤前／假日會回上一個交易日，日期對不上就不顯示，
      // 免得把昨天的融資餘額掛在今天的儀表板上
      if (parsed.tradingDate === analysis.date) marginOptions = parsed;
      else console.warn(`[warn] margin-options 的日期 ${parsed.tradingDate} 與分析日 ${analysis.date} 不符，略過`);
    } catch {
      console.warn("[warn] margin-options-latest.json 解析失敗");
    }
  }

  let retailHistory: MarketHistoryEntry[] | undefined;
  if (existsSync(marketHistoryPath)) {
    try {
      retailHistory = JSON.parse(readFileSync(marketHistoryPath, "utf-8"));
    } catch {
      // ignore
    }
  }

  // 指數貢獻拆解（build-index-contribution.ts 的輸出）。缺檔或過期就不顯示這個 tab，
  // 不影響其他區塊——這支是獨立可選步驟，失敗不該擋掉整份報告。
  const contribPath = resolve(process.cwd(), "data/index-contribution-latest.json");
  let contrib: IndexContribution | null = null;
  if (existsSync(contribPath)) {
    try {
      const parsed: IndexContribution = JSON.parse(readFileSync(contribPath, "utf-8"));
      // 交易日對不上代表這份是舊的（例如當天沒重跑），寧可不顯示也不要秀錯的數字。
      if (parsed?.tradingDate === analysis.date || !analysis.date) contrib = parsed;
      else console.warn(`index-contribution 交易日 ${parsed?.tradingDate} 與分析 ${analysis.date} 不符，略過`);
    } catch {
      console.warn("index-contribution-latest.json 無法解析，略過");
    }
  }

  // 大盤趨勢（build-taiex-trend.ts 的輸出）。交易日對不上就不顯示，避免秀舊的均線位置。
  const taiexTrendPath = resolve(process.cwd(), "data/taiex-trend-latest.json");
  let taiexTrend: TaiexTrend | null = null;
  if (existsSync(taiexTrendPath)) {
    try {
      const parsed: TaiexTrend = JSON.parse(readFileSync(taiexTrendPath, "utf-8"));
      if (parsed?.tradingDate === analysis.date || !analysis.date) taiexTrend = parsed;
      else console.warn(`taiex-trend 交易日 ${parsed?.tradingDate} 與分析 ${analysis.date} 不符，略過`);
    } catch {
      console.warn("taiex-trend-latest.json 無法解析，略過");
    }
  }

  const snapshot = readDataJson<FactorBoard>("data/factor-board-latest.json");
  const board = snapshot && snapshot.date === analysis.date &&
    [snapshot.long, snapshot.avoid, snapshot.eventShort, snapshot.hedge, snapshot.calendar].every(Array.isArray) &&
    snapshot.changes ? snapshot : null;
  for (const side of ["long", "avoid"] as const)
    for (const r of board?.[side] ?? []) if (stockMap[r.code]) stockMap[r.code].board = side;

  let foreignSpot: ForeignSpotReport | null = null;
  const foreignSpotPath = resolve(process.cwd(), "data/foreign-spot-signal-latest.json");
  if (existsSync(foreignSpotPath)) {
    try {
      const parsed: ForeignSpotReport = JSON.parse(readFileSync(foreignSpotPath, "utf-8"));
      if (parsed.tradingDate === analysis.date && !parsed.stale) {
        // Validate rendering here too, so malformed snapshots cannot break the report.
        renderForeignSpotSignal(parsed, analysis.date);
        foreignSpot = parsed;
      } else console.warn(`[warn] foreign-spot-signal 日期 ${parsed.tradingDate} 與分析日 ${analysis.date} 不符或 stale，略過`);
    } catch {
      console.warn("[warn] foreign-spot-signal-latest.json 解析失敗，略過");
    }
  }

  const html = renderHtml(analysis, stockMap, codeByName, marketBlock, retailHistory, contrib, marginHistory, marginOptions, board, loadSentimentHistory(), taiexTrend, foreignSpot);
  const htmlOutPath = resolve(process.cwd(), "data/report-latest.html");
  writeFileSync(htmlOutPath, html, "utf-8");
  console.log(`Wrote HTML preview to ${htmlOutPath}（${(html.length / 1024).toFixed(0)}KB）`);

  updateHistory(analysis);
}

main().catch((err) => {
  console.error("send-report failed:", err);
  process.exit(1);
});
