/**
 * 贏家分點追蹤：讀 Notion「分點追蹤名單」中已啟用的「股票 × 分點」，
 * 到富邦 e01（MoneyDJ）抓該分點在該股的每日買賣超，超過門檻就標為觸發。
 *
 * 必要環境變數（放在 .env.local，勿提交）：
 *   NOTION_TOKEN                          —— integration 需被加到「贏家分點」頁
 *   NOTION_BROKER_WATCH_DATA_SOURCE_ID    —— 可省略，預設為目前的名單資料庫
 *
 * 產出：
 *   data/broker-watch-latest.json         —— 當日結果，send-report 用
 *   data/broker-watch-history/<股票>-<分點>.json —— 每日買賣超累積（e01 只保留約 45 個交易日）
 *   data/broker-watch-config.json         —— 上次成功讀到的名單；Notion 讀不到時沿用
 *
 * 回寫 Notion：只寫「最近觸發日」「最近買賣超張數」「分點代號」（名單只填分點名稱時自動補上）。
 */
import "dotenv/config";
import dotenv from "dotenv";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { renderSubpageNav } from "./lib/nav";
import { yahooUrl } from "./lib/stock-links";
import { closesOn, isTradingDay, localCloses } from "./lib/twse-closes";
import { fetchStockFuturesMap, type StockFutures } from "./lib/stock-futures";
import { isHeadOfficeOrForeign } from "./lib/broker-geo";
import { p1UiSnippet } from "./lib/p1-ui";
import { branchAmounts, loadBars, loadShares, missingBarDates, parseDailyLots, rangePosition, toFill, vwap, type DayBar, type DayFill } from "./lib/broker-fills";
import type { WinnerActionsReport } from "./scan-winner-actions";

dotenv.config({ path: resolve(process.cwd(), ".env.local"), override: true, quiet: true });

const NOTION_VERSION = "2025-09-03";
const DEFAULT_DATA_SOURCE_ID = "f5774c39-be43-426c-8b02-85657137f35e";
export const E01_HOSTS = [
  "https://fubon-ebrokerdj.fbs.com.tw",
  "https://jdata.yuanta.com.tw",
  "https://newjust.masterlink.com.tw",
  "https://concords.moneydj.com",
  "https://justdata.moneydj.com",
  "https://stock.capital.com.tw",
  "https://kgieworld.moneydj.com",
];
const UA = { "User-Agent": "Mozilla/5.0" };

export type Direction = "雙向" | "買超" | "賣超";
type Geo = "地緣" | "同生活圈" | "否" | "未知";

export type WatchItem = {
  pageId: string;
  title: string;
  stockCode: string;
  stockName: string;
  broker: string;
  brokerCode: string;
  threshold: number;
  direction: Direction;
  grade: string;
  geo?: Geo;
  geoReason?: string;
  note: string;
  lastTriggerDate: string;
  lastTriggerNet: number | null;
};

export type DayNet = { date: string; close: number; net: number };

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

/**
 * zco0 頁把近 ~45 日資料寫在 GetBcdData('MMDD,... 收盤,... 買賣超,...')。
 * 日期只有月日：比交易日的月日還大就是去年（跨年時）。
 */
export function parseBcdData(html: string, tradingDate: string): DayNet[] {
  const match = html.match(/GetBcdData\('([^']*)'\)/);
  if (!match || match[1] === "無資料") return [];
  const [dates, closes, nets] = match[1].split(" ").map((part) => part.split(","));
  if (!dates || !closes || !nets) return [];
  const year = Number(tradingDate.slice(0, 4));
  const todayMd = tradingDate.slice(5, 7) + tradingDate.slice(8, 10);
  return dates
    .map((md, i) => ({
      date: `${md > todayMd ? year - 1 : year}-${md.slice(0, 2)}-${md.slice(2, 4)}`,
      close: Number(closes[i]),
      net: Number(nets[i]),
    }))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date) && Number.isFinite(d.net));
}

/**
 * zbrokerjs.djjs 的 g_BrokerList：各券商以 ';' 分隔，券商內各分點以 '!' 分隔，
 * 每個分點是「代號,名稱」，第一筆是總公司（會重複出現一次）。
 */
export function parseBrokerList(js: string): Map<string, { code: string; name: string; hq: string }> {
  const list = js.match(/g_BrokerList\s*=\s*'([^']*)'/)?.[1] ?? "";
  const byKey = new Map<string, { code: string; name: string; hq: string }>();
  for (const group of list.split(";")) {
    const entries = group.split("!").map((e) => e.split(","));
    const hq = entries[0]?.[0];
    if (!hq) continue;
    for (const [code, name] of entries) {
      if (!code || !name) continue;
      const item = { code, name, hq };
      // 4 碼代號區分大小寫（700b 兆豐-中壢 ≠ 700B 兆豐-板橋）：精確鍵優先，大寫鍵只當後備
      for (const key of [code, displayBrokerCode(code)]) {
        byKey.set(key, item);
        if (!byKey.has(key.toUpperCase())) byKey.set(key.toUpperCase(), item);
      }
      byKey.set(normalizeBrokerName(name), item);
    }
  }
  return byKey;
}

/** e01 分點代號常寫成 UTF-16 hex（0035003800350051 = 585Q），轉回 4 碼給人看、存 Notion。 */
export function displayBrokerCode(code: string): string {
  return /^(00[0-9a-f]{2}){4}$/i.test(code) ? code.match(/.{4}/g)!.map((h) => String.fromCharCode(parseInt(h, 16))).join("") : code;
}

/** 「富邦建國」「富邦-建國」「中國信託（總公司）」都對得上 e01 的名稱。 */
export function normalizeBrokerName(name: string): string {
  return name.replace(/[（(].*?[)）]/g, "").replace(/[-－\s]/g, "").trim();
}

export function isTriggered(net: number, threshold: number, direction: Direction): boolean {
  if (!(threshold > 0)) return false;
  if (direction === "買超") return net >= threshold;
  if (direction === "賣超") return -net >= threshold;
  return Math.abs(net) >= threshold;
}

/** 合併新舊歷史，同一天以新抓的為準，依日期排序。 */
export function mergeHistory(old: DayNet[], fresh: DayNet[]): DayNet[] {
  const byDate = new Map(old.map((d) => [d.date, d]));
  for (const d of fresh) byDate.set(d.date, d);
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// ---------------------------------------------------------------------------
// Notion
// ---------------------------------------------------------------------------

function text(property: any): string {
  if (!property) return "";
  if (property.type === "title" || property.type === "rich_text") return (property[property.type] ?? []).map((x: any) => x.plain_text ?? "").join("").trim();
  if (property.type === "select") return property.select?.name ?? "";
  return "";
}

async function notion(path: string, init: RequestInit = {}) {
  const response = await fetch(`https://api.notion.com/v1${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${process.env.NOTION_TOKEN}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json", ...init.headers },
  });
  if (!response.ok) throw new Error(`Notion API ${response.status}: ${await response.text()}`);
  return response.json();
}

async function loadWatchlist(dataSourceId: string): Promise<WatchItem[]> {
  const items: WatchItem[] = [];
  let cursor: string | undefined;
  do {
    const data = await notion(`/data_sources/${dataSourceId}/query`, {
      method: "POST",
      body: JSON.stringify({ page_size: 100, start_cursor: cursor, filter: { property: "啟用", checkbox: { equals: true } } }),
    });
    for (const page of data.results ?? []) {
      const p = page.properties ?? {};
      items.push({
        pageId: page.id,
        title: text(p["名稱"]),
        stockCode: text(p["股票代號"]),
        stockName: text(p["股票名稱"]),
        broker: text(p["分點"]),
        brokerCode: text(p["分點代號"]),
        threshold: p["門檻張數"]?.number ?? 0,
        direction: (text(p["觸發方向"]) || "雙向") as Direction,
        grade: text(p["等級"]),
        note: text(p["備註"]),
        lastTriggerDate: p["最近觸發日"]?.date?.start ?? "",
        lastTriggerNet: p["最近買賣超張數"]?.number ?? null,
      });
    }
    cursor = data.has_more ? data.next_cursor : undefined;
  } while (cursor);
  return items;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

export function tradingDate(): string {
  const path = resolve(process.cwd(), "data/market-latest.json");
  if (!existsSync(path)) throw new Error("找不到 data/market-latest.json，無法判定本次交易日。");
  const date = JSON.parse(readFileSync(path, "utf8")).tradingDate;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) throw new Error("market-latest.json 缺少有效 tradingDate。");
  return date;
}

async function fetchBig5(url: string): Promise<string> {
  // 逾時就丟錯，讓 fetchE01 換下一個站；11/2 曾卡在一條連線 40 分鐘擋住整份報告
  const response = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`);
  return new TextDecoder("big5").decode(await response.arrayBuffer());
}

export async function fetchE01(path: string, index: number): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < E01_HOSTS.length; attempt++) {
    const host = E01_HOSTS[(index + attempt) % E01_HOSTS.length];
    try {
      const body = await fetchBig5(`${host}${path}`);
      const valid = path === "/z/js/zbrokerjs.djjs"
        ? parseBrokerList(body).size > 0
        : path.startsWith("/z/zg/zgb/") ? /資料日期：\d{8}/.test(body)
        : /GetBcdData\('/.test(body); // 「無資料」是正常回應（近期沒進出），不換站
      if (!valid) throw new Error(`空白或無法解析的 e01 資料 ${host}${path}`);
      return body;
    } catch (error) {
      lastError = error;
      if (attempt + 1 < E01_HOSTS.length) {
        const nextHost = E01_HOSTS[(index + attempt + 1) % E01_HOSTS.length];
        console.warn(`[broker-watch] [warn] ${host} 抓取失敗（${(error as Error).message}），改用 ${nextHost}`);
      }
    }
  }
  throw lastError;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 平行抓取工作池：workers 路同時跑，第 w 路固定從 E01_HOSTS[w] 起抓
 * （fetchE01 的 index 傳 worker，失敗才輪替到下一個主機），
 * 所以同一時間每個主機最多一條連線。結果依輸入順序回傳，不受完成先後影響。
 */
export async function mapBrokerWorkers<T, R>(
  items: T[],
  workers: number,
  fn: (item: T, worker: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, async (_, worker) => {
    for (let i = next++; i < items.length; i = next++) {
      out[i] = await fn(items[i], worker);
    }
  }));
  return out;
}

// ---------------------------------------------------------------------------
// 子頁 HTML（data/broker-watch.html → 網站的 broker-watch.html）
// ---------------------------------------------------------------------------

export type ReportItem = WatchItem & {
  brokerHq?: string;
  status: "ok" | "stale" | "unresolved";
  net?: number | null;
  triggered?: boolean;
  lastTrigger?: DayNet | null;
  recent?: DayNet[];
  recent5?: { date: string; net: number }[];
  /** 長條圖用的近 10 個交易日；觸發判斷仍只看 recent5。 */
  recent10?: { date: string; net: number }[];
  triggered5?: boolean;
  net20?: number;
  net20Days?: number;
  net20Partial?: boolean;
  close?: number | null;
  ma10?: number;
  aboveMa10?: boolean;
  ma10Pct?: number;
  ma20?: number;
  aboveMa20?: boolean;
  ma20Pct?: number;
  /** 個股期貨（期交所保證金 API）；small=true 另有小型合約。抓不到時為 undefined */
  futures?: StockFutures | null;
};

export type BrokerReport = {
  tradingDate: string; notion: boolean; items: ReportItem[];
  /** 觸發股票近 10 日行情：股票 → 日期 → 當日開高低收與量 */
  bars?: Record<string, Record<string, DayBar>>;
  /** 觸發分點近 10 日買賣張數與均價：「股票-分點」→ 日期 */
  fills?: Record<string, Record<string, DayFill>>;
  /** 已發行股數 */
  shares?: Record<string, number>;
};

type ClosesLookup = (date: string) => Record<string, number> | undefined | Promise<Record<string, number> | undefined>;

type Sessions = Record<string, number>[];
type Averages = Pick<ReportItem, "close" | "ma10" | "aboveMa10" | "ma10Pct" | "ma20" | "aboveMa20" | "ma20Pct">;
const round1 = (n: number) => Math.round(n * 1000) / 10;

/** Walk back over cached trading sessions. A missing cache ends the walk; it is never skipped. */
async function loadSessions(tradingDate: string, lookup: ClosesLookup, count: number): Promise<Sessions> {
  const sessions: Sessions = [];
  const date = new Date(`${tradingDate}T00:00:00Z`);
  for (let back = 0; back < 60 && sessions.length < count; back++, date.setUTCDate(date.getUTCDate() - 1)) {
    let closes: Record<string, number> | undefined;
    try { closes = await lookup(date.toISOString().slice(0, 10).replace(/-/g, "")); }
    catch { break; }
    // An absent cache is unknown, unlike a cached empty holiday. Do not skip it.
    if (!closes) break;
    if (isTradingDay(closes)) sessions.push(closes);
    else if (back === 0) break; // The displayed close must belong to the report date.
  }
  return sessions;
}

/** MA10 uses the newest ten sessions; MA20 needs all twenty, otherwise it stays unknown (never bridged). */
function averagesFor(sessions: Sessions, stockCode: string, withTwenty: boolean): Averages {
  const span = (size: number) => {
    if (sessions.length < size) return undefined;
    const values = sessions.slice(0, size).map((closes) => closes[stockCode]);
    return values.every((n) => Number.isFinite(n) && n > 0) ? values : undefined;
  };
  const out: Averages = { close: undefined, ma10: undefined, aboveMa10: undefined, ma10Pct: undefined };
  const ten = span(10);
  if (ten) {
    const close = ten[0];
    const ma10 = ten.reduce((sum, n) => sum + n, 0) / 10;
    Object.assign(out, { close, ma10, aboveMa10: close >= ma10, ma10Pct: round1(close / ma10 - 1) });
  }
  if (withTwenty) {
    const twenty = span(20);
    const ma20 = twenty ? twenty.reduce((sum, n) => sum + n, 0) / 20 : undefined;
    out.ma20 = ma20;
    out.aboveMa20 = twenty && ma20 !== undefined ? twenty[0] > ma20 : undefined;
    out.ma20Pct = twenty && ma20 !== undefined ? round1(twenty[0] / ma20 - 1) : undefined;
  }
  return out;
}

function applyAverages(report: BrokerReport, sessions: Sessions, withTwenty: boolean): BrokerReport {
  const byStock = new Map<string, Averages>();
  return { ...report, items: report.items.map((item) => {
    if (!byStock.has(item.stockCode)) byStock.set(item.stockCode, averagesFor(sessions, item.stockCode, withTwenty));
    return { ...item, ...byStock.get(item.stockCode) };
  }) };
}

/** Holdings callers: fetches and uses only the newest ten sessions. */
export async function withMa10(report: BrokerReport, lookup: ClosesLookup = closesOn): Promise<BrokerReport> {
  return applyAverages(report, await loadSessions(report.tradingDate, lookup, 10), false);
}

/** Daily report and --render-only: one shared twenty-session fetch feeds both MA10 and MA20. */
export async function withMovingAverages(report: BrokerReport, lookup: ClosesLookup = closesOn): Promise<BrokerReport> {
  return applyAverages(report, await loadSessions(report.tradingDate, lookup, 20), true);
}

/** One shared trading calendar, so sparse branches cannot pull older trades into the window. */
export function withRecent5(report: BrokerReport, historyDir = resolve(process.cwd(), "data/broker-watch-history")): BrokerReport {
  const histories = new Map<string, DayNet[]>();
  const dates = new Set<string>([report.tradingDate]);
  const marketPath = resolve(process.cwd(), "data/market-history.json");
  if (existsSync(marketPath)) {
    for (const day of JSON.parse(readFileSync(marketPath, "utf8"))) dates.add(day.date);
  }
  if (existsSync(historyDir)) {
    for (const file of readdirSync(historyDir).filter((f) => f.endsWith(".json"))) {
      const days: DayNet[] = JSON.parse(readFileSync(resolve(historyDir, file), "utf8")).days ?? [];
      histories.set(file.slice(0, -5), days);
      for (const day of days) dates.add(day.date);
    }
  }
  for (const item of report.items) {
    for (const day of [...(item.recent ?? []), ...(item.recent5 ?? [])]) dates.add(day.date);
  }
  const window20 = [...dates].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= report.tradingDate).sort().slice(-20);
  const window = window20.slice(-5);
  return { ...report, items: report.items.map((item) => {
    // History is authoritative; embedded observations support reports without a local history file.
    const days = new Map([...(item.recent ?? []), ...(item.recent5 ?? []),
      ...(histories.get(`${item.stockCode}-${item.brokerCode}`) ?? [])].map((d) => [d.date, d.net]));
    const observations = new Map([...(item.recent ?? []),
      ...(histories.get(`${item.stockCode}-${item.brokerCode}`) ?? [])]
      .filter((d) => d.date <= report.tradingDate).map((d) => [d.date, d.net]));
    const earliest = [...observations.keys()].sort()[0];
    const net20Days = earliest ? window20.filter((date) => date >= earliest).length : 0;
    const net20 = window20.reduce((sum, date) => sum + (observations.get(date) ?? 0), 0);
    const recent10 = window20.slice(-10).map((date) => ({ date, net: days.get(date) ?? 0 }));
    const recent5 = recent10.slice(-window.length);
    return { ...item, net20, net20Days, net20Partial: net20Days < 20, ...(isHeadOfficeOrForeign(item.broker) ? { geo: "否" as Geo, geoReason: "券商總公司／外資，不算地緣" } : { geo: item.geo ?? "未知", geoReason: item.geoReason ?? "" }), recent5, recent10, triggered5: recent5.some((d) => isTriggered(d.net, item.threshold, item.direction)) };
  }) };
}

/** 補個股期貨資訊（含小型旗標）；抓不到只警告，頁面照常產生（不顯示標籤）。 */
export async function withFutures(report: BrokerReport, lookup: () => Promise<Record<string, StockFutures>> = fetchStockFuturesMap): Promise<BrokerReport> {
  try {
    const map = await lookup();
    return { ...report, items: report.items.map((item) => ({ ...item, futures: map[item.stockCode] ?? null })) };
  } catch (error) {
    console.warn(`[broker-watch] [warn] 個股期貨清單抓取失敗（${(error as Error).message}），這次不標期貨`);
    return report;
  }
}

/** 觸發分點補上近 10 日股價、買賣均價與股本；任何一塊抓不到只警告，頁面照常產生。 */
export async function withPrices(report: BrokerReport): Promise<BrokerReport> {
  const pairs = triggeredPairs(report.items);
  const codes = new Set(pairs.map((i) => i.stockCode));
  const dates = [...new Set(pairs.flatMap((i) => (i.recent10 ?? []).map((d) => d.date)))].sort();
  // 別台電腦沒有全市場行情快取，缺的日子先補抓，否則股價線會消失
  const absent = missingBarDates(dates);
  if (absent.length) {
    console.log(`[broker-watch] 補抓 ${absent.join("、")} 的全市場行情`);
    const { status, stderr, error } = spawnSync("python3", ["scripts/fetch-wide-market-history.py", "--delay", "0.5", "--dates", absent.join(",")], { encoding: "utf8", timeout: 180_000 });
    if (status !== 0) console.warn(`[broker-watch] [warn] 行情補抓不完整：${(error?.message ?? stderr ?? "").trim()}`);
  }
  const bars: NonNullable<BrokerReport["bars"]> = {};
  for (const date of dates) for (const [code, bar] of Object.entries(loadBars(date, codes))) (bars[code] ??= {})[date] = bar;
  const missing = dates.filter((date) => !Object.values(bars).some((days) => days[date]));
  if (missing.length) console.warn(`[broker-watch] [warn] 缺 ${missing.join("、")} 的全市場行情，這幾天不畫股價`);

  // 元大站沒有分點日榜頁（一律 404），只用其他站
  const hosts = E01_HOSTS.map((_, n) => n).filter((n) => !E01_HOSTS[n].includes("yuanta"));
  const lots = new Map<string, Map<string, [number, number]>>();
  const amounts = new Map<string, Record<string, [number, number]>>();
  let failed = 0;
  const attempt = async (job: () => Promise<void>) => { try { await job(); } catch { failed++; } };
  await mapBrokerWorkers(pairs, hosts.length, (i, worker) => attempt(async () => {
    lots.set(`${i.stockCode}-${i.brokerCode}`, parseDailyLots(await fetchE01(`/z/zc/zco/zco0/zco0.djhtm?a=${i.stockCode}&BHID=${i.brokerHq || i.brokerCode}&b=${i.brokerCode}`, hosts[worker])));
  }));
  const branchDays = new Map(pairs.flatMap((i) => (i.recent10 ?? []).filter((d) => d.net).map((d) => [`${d.date}/${i.brokerCode}`, { date: d.date, code: i.brokerCode, hq: i.brokerHq || i.brokerCode }] as const)));
  await mapBrokerWorkers([...branchDays], hosts.length, ([key, b], worker) => attempt(async () => {
    amounts.set(key, await branchAmounts(b.code, b.hq, b.date, async (path) => {
      await sleep(300); // 連續抓太快會被 429
      return fetchE01(path, hosts[worker]);
    }));
  }));
  if (failed) console.warn(`[broker-watch] [warn] ${failed} 個分點均價頁抓取失敗，缺的日子不標均價`);

  const fills: NonNullable<BrokerReport["fills"]> = {};
  for (const i of pairs) {
    const key = `${i.stockCode}-${i.brokerCode}`;
    for (const { date } of i.recent10 ?? []) {
      const day = lots.get(key)?.get(date);
      if (day && (day[0] || day[1])) (fills[key] ??= {})[date] = toFill(day, amounts.get(`${date}/${i.brokerCode}`)?.[i.stockCode]);
    }
  }
  return { ...report, bars, fills, shares: loadShares(codes) };
}

export function recentTrigger(item: ReportItem): { date: string; net: number } | undefined {
  return [...(item.recent5 ?? [])].reverse().find((d) => isTriggered(d.net, item.threshold, item.direction));
}

const geoRank = (geo: Geo | undefined) => geo === "地緣" ? 0 : geo === "同生活圈" ? 1 : 2;

export function triggeredPairs(items: ReportItem[]): ReportItem[] {
  return items.filter((i) => i.triggered5).sort((a, b) => {
    const x = recentTrigger(a)!;
    const y = recentTrigger(b)!;
    return y.date.localeCompare(x.date) || geoRank(a.geo) - geoRank(b.geo) || Math.abs(y.net) - Math.abs(x.net) || a.stockCode.localeCompare(b.stockCode);
  });
}

function detailUrl(i: Pick<ReportItem, "stockCode" | "brokerCode" | "brokerHq">): string {
  // Keep the e01 wire code (including UTF-16 hex codes) intact.
  return `https://fubon-ebrokerdj.fbs.com.tw/z/zc/zco/zco0/zco0.djhtm?a=${encodeURIComponent(i.stockCode)}&BHID=${encodeURIComponent(i.brokerHq || i.brokerCode)}&b=${encodeURIComponent(i.brokerCode)}`;
}

const price = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 0 : n >= 100 ? 1 : 2 });
const positionLabel = (p: number) => p <= 33 ? "低檔" : p <= 66 ? "中段" : "高檔";

/** 分點某一邊的均價說明：均價、比當日均價高低多少、落在當日高低區間哪裡。 */
function fillText(side: "買" | "賣", avg: number | null, lots: number, bar: DayBar | undefined): string {
  if (!lots) return "";
  if (avg == null) return `${side} ${lots.toLocaleString()} 張（均價查無）`;
  const day = bar && vwap([bar]);
  const position = bar ? rangePosition(avg, lots, bar) : null;
  if (!day || position == null) return `${side} ${lots.toLocaleString()} 張，均價約 ${price(avg)}`;
  const gap = Math.round((avg / day - 1) * 1000) / 10;
  return `${side} ${lots.toLocaleString()} 張，均價 ${price(avg)}（${gap ? `比當日均價${gap > 0 ? "高" : "低"} ${Math.abs(gap)}%` : "等於當日均價"}，在當日${positionLabel(position)}）`;
}

/** 長條是買賣超張數（左軸），折線是每日收盤價（右軸，上下緣為近 10 日最高與最低價）。沒有行情時只畫長條。 */
function renderBars(i: ReportItem, bars: Record<string, DayBar> = {}, fills: Record<string, DayFill> = {}): string {
  const days = i.recent10 ?? i.recent5 ?? [];
  const thresholds = i.threshold > 0
    ? (i.direction === "買超" ? [i.threshold] : i.direction === "賣超" ? [-i.threshold] : [i.threshold, -i.threshold]) : [];
  const values = [0, ...days.map((d) => d.net), ...thresholds];
  const extent = Math.max(1, ...values.map(Math.abs));
  // Round to readable ticks; include threshold lines even when bars are much smaller.
  const magnitude = 10 ** Math.floor(Math.log10(extent));
  const limit = Math.ceil(extent / magnitude) * magnitude;
  const candles = days.flatMap((d) => bars[d.date] ? [bars[d.date]] : []);
  const last = candles.at(-1);
  const left = 43, right = left + 33 * Math.max(5, days.length), top = 12, bottom = last ? 122 : 82;
  const width = right + (last ? 42 : 2);
  const y = (net: number) => bottom - (net + limit) / (2 * limit) * (bottom - top);
  const step = (right - left) / Math.max(1, days.length);
  const ticks = [-limit, 0, limit];
  const high = Math.max(...candles.map((b) => b.high)), low = Math.min(...candles.map((b) => b.low));
  const py = (p: number) => high === low ? (top + bottom) / 2 : bottom - (p - low) / (high - low) * (bottom - top);
  // 最新收盤標籤避開上下刻度；中間刻度太近就不印
  const tagY = last ? Math.max(top + 11, Math.min(bottom - 11, py(last.close))) : 0;
  const priceTicks = [...new Set([low, (low + high) / 2, high])].filter((p) => p === low || p === high || Math.abs(py(p) - tagY) > 10);
  const points = days.flatMap((d, n) => bars[d.date] ? [`${left + step * (n + .5)},${py(bars[d.date].close)}`] : []);
  const tipFor = (d: { date: string; net: number }) => {
    const b = bars[d.date], f = fills[d.date];
    const avg = d.net > 0 ? f?.buyAvg : d.net < 0 ? f?.sellAvg : null;
    return [
      `${d.date.slice(5).replace("-", "/")} ${d.net ? `${d.net > 0 ? "買超" : "賣超"} ${Math.abs(d.net).toLocaleString()} 張` : "無買賣超"}`,
      d.net && b ? `佔當日成交 ${share(Math.abs(d.net) * 1000 / b.volume)}` : "",
      avg != null ? `分點${d.net > 0 ? "買進" : "賣出"}均價 ${price(avg)}` : "",
      b ? `收盤 ${price(b.close)}` : "",
    ].filter(Boolean).join("\n");
  };
  return `<svg class="bars" viewBox="0 0 ${width} ${bottom + 24}" width="100%" role="img" aria-label="${esc(i.stockName)} ${esc(i.broker)} 近 ${days.length} 日${last ? "股價與" : ""}買賣超（張）">
<text x="2" y="9" class="axis-label">張</text>
${ticks.map((n) => `<line x1="${left}" x2="${right}" y1="${y(n)}" y2="${y(n)}" class="${n === 0 ? "zero" : "grid"}"/><text x="${left - 4}" y="${y(n) + 3}" text-anchor="end" class="axis-label">${signed(n)}</text>`).join("")}
<line x1="${left}" x2="${left}" y1="${top}" y2="${bottom}" class="zero"/>
${days.map((d, n) => {
    const x = left + step * (n + .5);
    return `<rect class="bar" x="${x - step * .22}" y="${Math.min(y(0), y(d.net))}" width="${step * .44}" height="${Math.abs(y(d.net) - y(0))}" fill="var(${d.net >= 0 ? "--up" : "--down"})"><title>${d.date}：${signed(d.net)} 張</title></rect>
<line x1="${x}" x2="${x}" y1="${bottom}" y2="${bottom + 4}" class="zero"/>
<text x="${x}" y="${bottom + 14}" text-anchor="middle" class="axis-label">${d.date.slice(5).replace("-", "/")}</text>`;
  }).join("")}
${thresholds.map((n) => `<line x1="${left}" x2="${right}" y1="${y(n)}" y2="${y(n)}" class="threshold"><title>門檻 ${signed(n)} 張</title></line>`).join("")}
${last ? `<text x="${width}" y="9" text-anchor="end" class="axis-label">元</text>
${priceTicks.map((p) => `<text x="${right + 4}" y="${py(p) + 3}" class="axis-label">${price(p)}</text>`).join("")}
<line x1="${right}" x2="${right}" y1="${top}" y2="${bottom}" class="zero"/>
<polyline points="${points.join(" ")}" class="price-line"/>
<g class="price-tag"><title>最新收盤 ${price(last.close)} 元</title><circle cx="${points.at(-1)!.split(",")[0]}" cy="${py(last.close)}" r="2.5"/><path d="M${right} ${py(last.close)}L${right + 4} ${tagY - 6}H${width}V${tagY + 6}H${right + 4}z"/><text x="${right + 6}" y="${tagY + 3}">${price(last.close)}</text></g>` : ""}
${days.map((d, n) => {
    const tip = tipFor(d);
    return `<rect x="${left + step * n}" y="${top}" width="${step}" height="${bottom - top}" fill="transparent" pointer-events="all" data-tip="${esc(tip)}" aria-label="${esc(tip)}"/>`;
  }).join("")}
</svg>`;
}

/** 比例轉百分比；很小的值多留位數，不顯示成 0%。 */
const share = (ratio: number) => `${(ratio * 100).toFixed(ratio >= 0.1 ? 0 : ratio >= 0.01 ? 1 : ratio >= 0.0001 ? 2 : 3)}%`;

const brokerType = (i: ReportItem) => displayBrokerCode(i.brokerCode) === i.brokerHq || (!i.brokerHq && !i.broker.includes("-")) ? "總公司" : "分點";
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const signed = (n: number) => `${n > 0 ? "+" : ""}${n.toLocaleString()}`;
const netCell = (n: number, strong = false) => `<span class="${n > 0 ? "pos" : n < 0 ? "neg" : ""}"${strong ? ' style="font-weight:700"' : ""}>${signed(n)}</span>`;
const futuresChip = (f: StockFutures | null | undefined) => f
  ? `<span class="chip fut" title="期交所個股期貨${f.small ? "，另有小型合約（100 股）" : ""}">${f.small ? "個股期貨 · 小型" : "個股期貨"}</span>` : "";
const ma10Chip = (i: ReportItem, full = true) => typeof i.aboveMa10 === "boolean" && i.close != null && i.ma10 != null && i.ma10Pct != null
  ? `<span class="chip ma10 ${i.aboveMa10 ? "pos" : "neg"}" title="收盤 ${i.close}／10 日均 ${Number(i.ma10.toFixed(2))}">${full ? "10日線" : ""}${i.aboveMa10 ? "上" : "下"} ${i.ma10Pct >= 0 ? "+" : ""}${i.ma10Pct.toFixed(1)}%</span>` : "";

const pct = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;

/** Float error from summing 20 prices (then dividing) must not flip a flat close to above/below. */
const MA20_EPSILON = 1e-6;

/** Unadjusted report-day close against the 20-session average; equal (within float noise) is neutral. */
export function ma20Position(item: Pick<ReportItem, "close" | "ma20">): "above" | "below" | "equal" | undefined {
  if (typeof item.close !== "number" || typeof item.ma20 !== "number") return undefined;
  const diff = item.close - item.ma20;
  if (Math.abs(diff) < MA20_EPSILON) return "equal";
  return diff > 0 ? "above" : "below";
}

/** Section headings for the 當日分點 × 月線 side columns. */
export function ma20SideTitle(side: MaSide): string {
  return side === "long" ? "多方：當日買超，收盤高於 20 日線" : "空方：當日賣超，收盤低於 20 日線";
}

const ma20Chip = (i: ReportItem, full = true) => {
  const position = ma20Position(i);
  if (!position || typeof i.ma20Pct !== "number") return `<span class="chip ma20 nil" title="近 20 個交易日資料不足，未計算">${full ? "20日線 " : ""}資料不足</span>`;
  const side = position === "above" ? "上" : position === "below" ? "下" : "持平";
  const tone = position === "above" ? "pos" : position === "below" ? "neg" : "nil";
  return `<span class="chip ma20 ${tone}" title="收盤 ${i.close}／20 日均 ${Number(i.ma20!.toFixed(2))}（未還原）">${full ? "20日線" : ""}${side} ${pct(i.ma20Pct)}</span>`;
};

export type MaSide = "long" | "short";

/**
 * 當日分點 × 月線：今日淨買賣超（不是最近觸發）+ 報告日收盤相對 20 日線。
 * 多方＝買超且收盤在 20 日線上；空方＝賣超且收盤在 20 日線下；持平不列入。
 * 預設要達門檻（與 isTriggered 相同）；納入未達門檻時仍依觸發方向。
 */
export function todayMa20Qualifies(item: ReportItem, side: MaSide, includeBelowThreshold = false): boolean {
  if (item.status !== "ok" || typeof item.net !== "number" || item.net === 0) return false;
  const position = ma20Position(item);
  if (side === "long") {
    if (item.direction === "賣超" || item.net < 0 || position !== "above") return false;
  } else if (item.direction === "買超" || item.net > 0 || position !== "below") return false;
  return includeBelowThreshold || isTriggered(item.net, item.threshold, item.direction);
}

/** Groups one side by stock. A stock is "strict" when at least one of its branches reaches the threshold. */
export function maSideGroups(items: ReportItem[], side: MaSide) {
  const strict = new Set(items.filter((i) => todayMa20Qualifies(i, side, false)));
  const all = items.filter((i) => todayMa20Qualifies(i, side, true))
    .sort((a, b) => Math.abs(b.net ?? 0) - Math.abs(a.net ?? 0) || a.stockCode.localeCompare(b.stockCode));
  const byStock = new Map<string, ReportItem[]>();
  for (const item of all) byStock.set(item.stockCode, [...(byStock.get(item.stockCode) ?? []), item]);
  const groups = [...byStock.values()].map((pairs) => ({ pairs, strict: pairs.some((p) => strict.has(p)) }));
  return { groups, strictCount: groups.filter((g) => g.strict).length, allCount: groups.length };
}

function net20Cell(item: ReportItem): string {
  const partial = item.net20Partial ? `（資料僅 ${item.net20Days ?? 0} 日）` : "";
  return `<span title="近 20 個交易日累計淨買賣超">${typeof item.net20 === "number" ? `${netCell(item.net20)} 張${partial}` : "—"}</span>`;
}

/** 今日 A 級分點動作（scan-winner-actions 產出）；讀不到就不顯示，不影響其他區塊。 */
export function loadWinnerActions(path = resolve(process.cwd(), "data/winner-actions-latest.json")): WinnerActionsReport | null {
  try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null; }
  catch { return null; }
}

/** 十六進位 wire code（含英文字母的分點代號，如 9A9x → 0039004100390078）；純數字照原樣。 */
export function wireBrokerCode(display: string): string {
  return /[A-Za-z]/.test(display) ? [...display].map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("") : display;
}

/**
 * A 級贏家名單近 5 日達門檻者併入追蹤清單（與分點追蹤名單重複的組合不重複列）；日期不符就不動。
 * 它們沿用同一套多方／空方分區、期貨標籤與 20 日線篩選，等級顯示「A 級名單」。
 */
export function withWinnerActions(report: BrokerReport, winners: WinnerActionsReport | null = loadWinnerActions()): BrokerReport {
  if (!winners || winners.tradingDate !== report.tradingDate) {
    console.warn(`[broker-watch] [warn] A 級名單掃描是 ${winners?.tradingDate ?? "無資料"}，不是 ${report.tradingDate}，這次不併入；先跑 scan-winner-actions.ts --date ${report.tradingDate}`);
    return report;
  }
  const key = (stock: string, code: string) => `${stock}/${displayBrokerCode(code)}`;
  const seen = new Set(report.items.map((i) => key(i.stockCode, i.brokerCode)));
  const added: ReportItem[] = [];
  const recent = winners.recent ?? winners.actions.map((action) => ({
    date: report.tradingDate, action, days: [{ date: report.tradingDate, close: action.close ?? 0, net: action.net }],
  }));
  for (const { date, action: a, days } of recent) {
    if (seen.has(key(a.stock, a.brokerCode))) continue;
    seen.add(key(a.stock, a.brokerCode));
    const today = days.find((d) => d.date === report.tradingDate);
    added.push({
      pageId: "", title: `${a.stockName} × ${a.broker}`, stockCode: a.stock, stockName: a.stockName,
      broker: a.broker, brokerCode: a.rawCode ?? wireBrokerCode(a.brokerCode), brokerHq: a.hq,
      threshold: a.threshold, direction: "雙向", grade: "A 級名單", geo: a.geo as Geo, geoReason: a.geoReason,
      note: `A 級贏家名單（${a.list === "futures" ? "有個股期貨" : "沒有個股期貨"}）：大贏 ${a.wins} 次、累計 ${a.pnl.toFixed(2)} 億`,
      lastTriggerDate: date, lastTriggerNet: a.net,
      status: "ok", net: today?.net ?? 0, triggered: date === report.tradingDate,
      lastTrigger: { date, close: a.close ?? 0, net: a.net }, recent: days,
    });
  }
  return { ...report, items: [...report.items, ...added] };
}

/** `item.futures` (withFutures) wins; `futures` is a fallback set of codes, e.g. for tests or offline renders. */
export function renderHtml(report: BrokerReport, futures?: Set<string>): string {
  const futOf = (i: ReportItem): StockFutures | null | undefined =>
    i.futures ?? (futures?.has(i.stockCode) ? { level: "", margin: "" } : undefined);
  const items = report.items;
  /** 力道 = 最近觸發那天的買賣超 ÷ 該股當日成交量；沒有行情時為 0，排序退回地緣與張數。 */
  const strength = (i: ReportItem) => {
    const hit = recentTrigger(i)!;
    const bar = report.bars?.[i.stockCode]?.[hit.date];
    return bar?.volume ? Math.abs(hit.net) * 1000 / bar.volume : 0;
  };
  const triggered = triggeredPairs(items).sort((a, b) =>
    recentTrigger(b)!.date.localeCompare(recentTrigger(a)!.date) || strength(b) - strength(a));
  const hits = triggered.length;
  // 依最近一次觸發的方向分成多（買超）、空（賣超）兩區
  const longs = triggered.filter((i) => recentTrigger(i)!.net > 0);
  const shorts = triggered.filter((i) => recentTrigger(i)!.net < 0);
  const renderGroups = (list: ReportItem[], want: "above" | "below") => {
  const byStock = new Map<string, ReportItem[]>();
  for (const item of list) {
    const group = byStock.get(item.stockCode) ?? [];
    group.push(item);
    byStock.set(item.stockCode, group);
  }
  const groups = [...byStock.values()].map((pairs) => {
    const date = recentTrigger(pairs[0])!.date;
    return { pairs, date, strength: Math.max(...pairs.filter((i) => recentTrigger(i)!.date === date).map(strength)), rank: Math.min(...pairs.map((i) => geoRank(i.geo))),
      net: Math.max(...pairs.filter((i) => recentTrigger(i)!.date === date).map((i) => Math.abs(recentTrigger(i)!.net))) };
  }).sort((a, b) => b.date.localeCompare(a.date) || b.strength - a.strength || a.rank - b.rank || b.net - a.net || a.pairs[0].stockCode.localeCompare(b.pairs[0].stockCode));
  return groups.map(({ pairs }) => {
    const stock = pairs[0];
    const brokerRows = pairs.map((i) => {
      const hit = recentTrigger(i)!;
      const geoBadge = i.geo === "地緣" || i.geo === "同生活圈"
        ? `<span class="chip geo-badge${i.geo === "地緣" ? " geo-local" : ""}" title="${esc(i.geoReason ?? "")}">${i.geo}</span>` : "";
      const bars = report.bars?.[i.stockCode] ?? {}, fills = report.fills?.[`${i.stockCode}-${i.brokerCode}`] ?? {};
      const bar = bars[hit.date], fill = fills[hit.date], shares = report.shares?.[i.stockCode];
      const recentBars = (i.recent10 ?? []).flatMap((d) => bars[d.date] ? [bars[d.date]] : []);
      const average = vwap(recentBars);
      const power = [
        i.threshold > 0 ? `門檻的 <b>${(Math.abs(hit.net) / i.threshold).toFixed(1)} 倍</b>` : "",
        bar?.volume ? `佔當日成交 <b>${share(strength(i))}</b>` : "",
        shares ? `佔股本 ${share(Math.abs(hit.net) * 1000 / shares)}` : "",
      ].filter(Boolean).join(" · ");
      const fillLine = fill ? (hit.net > 0 ? [fillText("買", fill.buyAvg, fill.buy, bar), fillText("賣", fill.sellAvg, fill.sell, bar)]
        : [fillText("賣", fill.sellAvg, fill.sell, bar), fillText("買", fill.buyAvg, fill.buy, bar)]).filter(Boolean).join("；") : "";
      const last = recentBars.at(-1), low = Math.min(...recentBars.map((b) => b.low)), high = Math.max(...recentBars.map((b) => b.high));
      const position = last && high > low ? Math.round((last.close - low) / (high - low) * 100) : null;
      const range = position == null ? "" : `近 10 日股價 ${price(low)}–${price(high)}，最新收盤 ${price(last!.close)} 在區間 <b>${position}%</b>（${positionLabel(position)}）`;
      const prices = [bar ? `當日均價 ${price(vwap([bar])!)}` : "", average ? `近 10 日均價 ${price(average)}` : ""].filter(Boolean).join(" · ");
      return `<div class="watch-row">
<div class="broker"><a href="${esc(detailUrl(i))}" target="_blank" rel="noopener">${esc(i.broker)}</a> <span class="broker-type muted">${brokerType(i)}</span></div>
<div class="row-main">
<div class="meta">${geoBadge} <span class="chip">等級：${esc(i.grade || "未分級")}</span> <span>門檻 ${i.threshold.toLocaleString()} 張${i.direction === "雙向" ? "" : ` · ${esc(i.direction)}`}</span></div>
<div class="latest-trigger">最近觸發：${hit.date.slice(5).replace("-", "/")} ${netCell(hit.net, true)} 張 · 近20日 ${net20Cell(i)}</div>
<div class="power">${power}</div>
${fillLine || prices || range ? `<div class="fills">${[fillLine && `${hit.date.slice(5).replace("-", "/")} ${fillLine}`, prices, range].filter(Boolean).join("<br>")}</div>` : ""}
</div>
<p class="row-note" title="${esc(i.note || "—")}">備註：${esc(i.note || "—")}</p>
${renderBars(i, bars, fills)}
</div>`;
    }).join("\n");
    return `<article class="stock-group" data-ma="${ma20Position(stock) === want ? 1 : 0}" data-fut="${futOf(stock) ? 1 : 0}" data-small="${futOf(stock)?.small ? 1 : 0}" data-n="${pairs.length}">
<header class="stock-header"><h2><a href="${yahooUrl(stock.stockCode)}" target="_blank" rel="noopener">${esc(stock.stockName)} ${esc(stock.stockCode)}</a></h2>${futuresChip(futOf(stock))}${ma10Chip(stock)}${ma20Chip(stock)}<a class="ext-link" href="https://fubon-ebrokerdj.fbs.com.tw/z/zc/zco/zco.djhtm?a=${encodeURIComponent(stock.stockCode)}" target="_blank" rel="noopener">個股主力進出 ↗</a>${pairs.map((i) => `<a class="ext-link" href="${esc(detailUrl(i))}" target="_blank" rel="noopener">${pairs.length > 1 ? `${esc(i.broker)} ` : ""}分點進出明細 ↗</a>`).join("")}</header>
${brokerRows}
</article>`;
  }).join("\n");
  };
  const section = (title: string, cls: string, list: ReportItem[]) => {
    const want = cls === "pos" ? "above" : "below";
    const maCount = list.filter((i) => ma20Position(i) === want).length;
    return `<div class="side" data-side="${cls}"><h2 class="side-title ${cls}">${title}（<span class="cnt">${maCount}</span> 組）</h2>
<p class="muted empty"${maCount ? " hidden" : ""}>目前篩選條件下沒有${cls === "pos" ? "多方" : "空方"}分點</p>
<section class="stock-groups side-${cls}" aria-label="近五日${title}">${renderGroups(list, want)}</section></div>`;
  };
  const others = items.filter((i) => !i.triggered5).sort((a, b) => a.stockCode.localeCompare(b.stockCode));
  const rows = others.map((i) => {
    const today = i.status === "ok" && typeof i.net === "number"
      ? netCell(i.net, i.triggered)
      : `<span class="muted">${i.status === "unresolved" ? "找不到分點" : "e01 未更新"}</span>`;
    const recent = (i.recent5 ?? []).map((d) => `<span class="day" title="${d.date}">${d.date.slice(5)} ${netCell(d.net)}</span>`).join("");
    const link = esc(detailUrl(i));
    return `<tr class="${i.triggered ? "hit" : ""}" data-fut="${futOf(i) ? 1 : 0}" data-small="${futOf(i)?.small ? 1 : 0}">
<td>${i.triggered ? "🚨 " : ""}<a href="${yahooUrl(i.stockCode)}" target="_blank" rel="noopener">${esc(i.stockName)}</a> <span class="muted">${esc(i.stockCode)}</span> ${futuresChip(futOf(i))}</td>
<td><a href="${link}" target="_blank" rel="noopener">${esc(i.broker)}</a> <span class="broker-type muted">${brokerType(i)}</span></td>
<td>${i.grade && i.grade !== "未分級" ? `<span class="chip">${esc(i.grade)}</span>` : '<span class="muted">—</span>'}</td>
<td>${i.geo === "地緣" || i.geo === "同生活圈" ? esc(i.geo) : ""}</td>
<td>${today}</td>
<td class="muted">${i.threshold || "未設"}${i.direction === "雙向" ? "" : `（${esc(i.direction)}）`}</td>
<td class="muted">${i.lastTrigger ? `${i.lastTrigger.date.slice(5)} ${netCell(i.lastTrigger.net)}` : "—"}</td>
<td>${net20Cell(i)}</td>
<td class="recent">${recent}</td>
<td class="note">${esc(i.note ?? "")}</td>
<td>${ma20Chip(i, false)}</td>
<td>${ma10Chip(i, false)}</td>
</tr>`;
  }).join("\n");

  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>贏家分點追蹤</title>
<meta name="robots" content="noindex">
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text y=".9em" font-size="88">🕵️</text></svg>')}">
<style>
:root{--bg:#f7f8fa;--card:#fff;--fg:#1a202c;--muted:#64748b;--line:#e2e8f0;--accent:#2563eb;--up:#dc2626;--down:#15803d;--chip:#eef2f7;--hit:#fef3c7}
@media (prefers-color-scheme:dark){:root{--bg:#0f1420;--card:#171e2e;--fg:#e5eaf3;--muted:#8b98ad;--line:#28334a;--accent:#7aa2ff;--up:#f87171;--down:#4ade80;--chip:#222c42;--hit:#3a2f12}}
*{box-sizing:border-box}
.stock-groups{display:grid;gap:12px;margin:8px 0 16px;min-width:0}
.side-title{font-size:16px;margin:18px 0 0}
.stock-group{min-width:0;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
.stock-header{display:flex;flex-wrap:wrap;align-items:center;gap:4px 16px;padding:8px 12px;background:var(--chip);font-size:12px}
.stock-header h2{font-size:16px;margin:0;overflow-wrap:anywhere}
.side-pos .stock-header h2 a{color:var(--up)}.side-neg .stock-header h2 a{color:var(--down)}
.ext-link{color:var(--muted);border:1px solid var(--line);border-radius:99px;padding:1px 8px;font-size:11px;white-space:nowrap}.ext-link:hover{color:var(--fg)}
.watch-row{display:grid;grid-template-columns:minmax(0,1fr) 415px;grid-template-rows:auto auto 1fr;gap:4px 16px;align-items:start;padding:5px 12px;border-top:1px solid var(--line);min-width:0}
.watch-row>.broker,.row-main,.row-note{grid-column:1}
.row-main{display:flex;align-items:center;flex-wrap:wrap;gap:4px 16px;min-width:0}
.broker{flex:1;min-width:0;overflow-wrap:anywhere;font-weight:600}
.broker-type{font-size:11px;font-weight:400;white-space:nowrap}
.meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 6px;font-size:12px;min-width:0}
.latest-trigger{font-size:12px;white-space:nowrap}
.power,.fills{font-size:12px;flex-basis:100%;overflow-wrap:anywhere}.fills{color:var(--muted)}
.price-line{fill:none;stroke:var(--fg);stroke-width:1.6;stroke-linejoin:round}.price-tag path,.price-tag circle{fill:var(--fg)}.price-tag text{fill:var(--card);font-size:8.5px;font-weight:700}
.row-note{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden;overflow-wrap:anywhere;white-space:pre-wrap;color:var(--muted);font-size:12px;margin:0 0 3px}
.bars{display:block;grid-column:2;grid-row:1 / -1;align-self:start;width:415px;max-width:100%;height:auto;font-family:inherit}
.axis-label{fill:var(--muted);font-size:8px}.grid{stroke:var(--line)}.zero{stroke:var(--muted)}
.bar-tooltip{position:absolute;white-space:pre-line;z-index:10;pointer-events:none;max-width:calc(100vw - 16px);padding:4px 8px;background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:5px;box-shadow:0 2px 8px #0002;font-size:12px}
@media(max-width:640px){html body{padding:10px}.watch-row{grid-template-columns:minmax(0,1fr);grid-template-rows:none;gap:5px}.row-main{gap:5px 10px}.meta{flex-basis:100%;overflow-wrap:anywhere}.latest-trigger{white-space:normal;min-width:0}.bars{grid-column:1;grid-row:auto}.stock-header{gap:2px 10px}}
.threshold{stroke:var(--accent);stroke-width:1.5;stroke-dasharray:5 4}
details.others>summary{cursor:pointer;padding:12px 0;font-weight:600}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,"PingFang TC","Noto Sans TC",sans-serif;padding:16px}
.wrap{max-width:1200px;margin:0 auto}
h1{font-size:20px;margin:4px 0 2px}
.sub{color:var(--muted);font-size:13px;margin:2px 0}
.tablebox{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:10px;margin-top:12px}
table{border-collapse:collapse;width:100%;min-width:980px;font-size:13px}
th,td{padding:6px 10px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap;vertical-align:top}
th{color:var(--muted);font-weight:600}
tr.hit td{background:var(--hit)}
td.note{white-space:normal;min-width:180px;color:var(--muted);font-size:12px}
.recent .day{display:inline-block;margin-right:8px;font-size:12px;color:var(--muted)}
a{color:var(--accent);text-decoration:none}
.muted{color:var(--muted)}
.chip{display:inline-block;background:var(--chip);border-radius:99px;padding:0 8px;font-size:11px;color:var(--up);font-weight:700}
.geo-badge{color:var(--muted)}.chip.fut{color:var(--accent)}
.filters{display:flex;flex-wrap:wrap;gap:0 18px;margin:10px 0 0}
.ma-toggle{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--muted)}
.watch-lists:not(.show-all) .stock-group[data-ma="0"]{display:none}
.watch-lists.fut-only .stock-group[data-fut="0"],.watch-lists.fut-only tr[data-fut="0"]{display:none}
.chip.nil{color:var(--muted)}
/* 多空切換：滑動時固定在導覽列下方（--tabs-top 由下方 script 量導覽高度） */
.side-tabs{position:sticky;top:var(--tabs-top,0);z-index:30;display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:10px 0 0;padding:8px 0;background:var(--bg)}
.side-tabs button{min-height:44px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--muted);font:inherit;font-size:16px;font-weight:700;cursor:pointer}
.side-tabs button[aria-pressed="true"]{background:var(--chip);border:2px solid currentColor}
.side-tabs button[data-side="pos"][aria-pressed="true"]{color:var(--up)}.side-tabs button[data-side="neg"][aria-pressed="true"]{color:var(--down)}
.side-tabs+input+.side .side-title,.side+.side .side-title{margin-top:8px}
.watch-lists.small-only .stock-group[data-small="0"],.watch-lists.small-only tr[data-small="0"]{display:none}.geo-local{color:var(--up);border:1px solid var(--up)}
.pos{color:var(--up)}.neg{color:var(--down)}
.nav{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}
.nav a{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:7px 12px;font-size:13px;font-weight:700;background:var(--card);color:var(--fg)}
.nav a:hover{border-color:var(--accent);color:var(--accent)}
.nav a.here{background:var(--accent);border-color:var(--accent);color:#fff}
details.howto{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:12px 0;font-size:13px;color:var(--muted)}
details.howto summary{cursor:pointer;padding:10px 16px;font-size:14px;font-weight:600;color:var(--fg)}
details.howto .body{padding:0 16px 12px;border-top:1px solid var(--line)}
details.howto li{margin:3px 0}
</style>
</head>
<body><div class="wrap">
${renderSubpageNav("broker-watch.html")}
<h1>🕵️ 贏家分點追蹤</h1>
<p class="sub">交易日 ${report.tradingDate}｜追蹤 ${items.filter((i) => i.pageId).length} 組${items.some((i) => !i.pageId) ? `＋A 級名單近 5 日達門檻 ${items.filter((i) => !i.pageId).length} 組` : ""}｜${hits ? `<b class="pos">近 5 日 ${hits} 組觸發</b>` : "近 5 日無觸發"}｜單位：張，正為買超、負為賣超${report.notion ? "" : "｜名單沿用本機快取"}</p>
<details class="howto">
<summary>📖 本頁說明（點開）</summary>
<div class="body"><ul>
<li>名單維護在 Notion「投資 / 台股 / 贏家分點 / 分點追蹤名單」，每列一組「股票 × 分點」，取消「啟用」即停止追蹤。</li>
<li>近 20 日累計 = 該分點近 20 個交易日買賣超加總，用來判斷分點目前偏多（仍在場上）或偏空（已出貨）；單日觸發看動作，累計看態度。</li>
<li>觸發條件：截至報告交易日（含當日）的最近 5 個交易日，任一天買超／賣超依方向達到門檻；雙向採絕對值。未設門檻不觸發，無交易日補零。觸發分點依最近一次觸發方向分成多方（買超）、空方（賣超）兩區，區內依股票分組，每個分點一列；最近觸發日期越新排越前面，同一天再依力道（買賣超張數 ÷ 該股當日成交張數）由大到小排。</li>
<li>圖：紅綠長條是買賣超張數（看左邊刻度），藍色虛線是門檻；折線是每日收盤價（看右邊刻度，最上緣是近 10 日最高價、最下緣是最低價），右邊反白的數字是最新收盤。滑過或點一下每天的位置可看張數、佔當日成交比例、分點均價與收盤價。</li>
<li>分點均價 = 該分點當天買（賣）這檔股票的金額 ÷ 張數。低檔、中段、高檔是指均價落在當日最低到最高價的下、中、上三分之一。來源只列每個分點當天買賣超金額前 50 名的股票，沒進榜就標「均價查無」；張數很少時四捨五入誤差大，只寫「約」。</li>
<li>資料來源：富邦 e01 券商分點進出（約 45 個交易日滾動），每天累積存檔，時間越久歷史越長。</li>
<li>10 日線 = 近 10 個交易日收盤平均（未還原），報告日收盤在其上為「線上」。</li>
<li>20 日線 = 近 20 個交易日收盤平均（未還原，截至報告日含當日）；收盤高於為上、低於為下、相等為持平，不足 20 日標示「資料不足」。觸發清單預設只顯示多方且收盤在 20 日線上、空方且收盤在 20 日線下的股票；勾選「顯示全部分點」看完整清單。僅整理籌碼與均線位置，不代表獲利機率，也不代表可借券或可放空。</li>
<li>「個股期貨」標籤代表期交所有掛該檔個股期貨；標「小型」代表另有小型合約（100 股，標準型 2,000 股）。「只看有個股期貨／只看有小型期貨」兩個篩選可同時使用。</li>
<li>分點不代表特定人，僅作籌碼參考；點分點名稱可到 e01 看完整走勢。</li>
</ul></div>
</details>
${hits ? `<div class="watch-lists">
<div class="filters"><label class="ma-toggle"><input type="checkbox" id="show-all-groups"> 顯示全部分點（關閉時只看：多方且收盤在 20 日線上、空方且收盤在 20 日線下）</label>
<label class="ma-toggle"><input type="checkbox" id="futures-only"> 只看有個股期貨</label><label class="ma-toggle"><input type="checkbox" id="small-only"> 只看有小型期貨</label></div>
${report.bars ? '<p class="sub">圖例：<span class="pos">紅</span>／<span class="neg">綠</span>長條＝買超／賣超張數（左軸），折線＝收盤價（右軸，上下緣為近 10 日最高／最低），藍虛線＝門檻｜最近觸發日相同時，佔當日成交比例大的排前面</p>' : ""}
<div class="side-tabs" role="group" aria-label="切換多方與空方"><button type="button" data-side="pos" aria-pressed="true">多方 <span></span></button><button type="button" data-side="neg" aria-pressed="false">空方 <span></span></button></div>
<input type="checkbox" id="short-side" hidden>
${section("多方：最近觸發為買超", "pos", longs)}
${section("空方：最近觸發為賣超", "neg", shorts)}
</div>` :'<p class="muted">近 5 個交易日沒有達門檻的分點。</p>'}
<details class="others"><summary>其餘 ${others.length} 組（近 5 日未達門檻）</summary>
<div class="tablebox"><table>
<tr><th>股票</th><th>分點</th><th>等級</th><th>地緣</th><th>今日</th><th>門檻</th><th>最近觸發</th><th>近20日</th><th>近 5 日</th><th>備註</th><th>20日線</th><th>10日線</th></tr>
${rows}
</table></div></details>
</div>
</div>
<div class="bar-tooltip" role="tooltip" hidden></div>
<script>
(() => {
  const tip = document.querySelector('.bar-tooltip');
  let pinned = null;
  const target = (event) => event.target instanceof Element ? event.target.closest('[data-tip]') : null;
  const hide = () => { tip.hidden = true; };
  const show = (bar, event) => {
    tip.textContent = bar.dataset.tip;
    tip.hidden = false;
    const left = Math.max(8, Math.min(event.clientX + 10, window.innerWidth - tip.offsetWidth - 8));
    const top = event.clientY + 12 + tip.offsetHeight > window.innerHeight
      ? Math.max(8, event.clientY - tip.offsetHeight - 12) : event.clientY + 12;
    tip.style.left = (left + window.scrollX) + 'px';
    tip.style.top = (top + window.scrollY) + 'px';
  };
  document.addEventListener('pointerenter', (event) => {
    const bar = target(event);
    if (bar && !pinned && event.pointerType !== 'touch') show(bar, event);
  }, true);
  document.addEventListener('pointermove', (event) => {
    const bar = target(event);
    if (bar && !pinned && event.pointerType !== 'touch') show(bar, event);
  });
  document.addEventListener('pointerleave', (event) => {
    if (target(event) && !pinned) hide();
  }, true);
  document.addEventListener('click', (event) => {
    const bar = target(event);
    if (!bar || pinned === bar) { pinned = null; hide(); }
    else { pinned = bar; show(bar, event); }
  });
  window.addEventListener('scroll', () => { pinned = null; hide(); }, true);
})();
(() => {
  const lists = document.querySelector('.watch-lists');
  const showAll = document.getElementById('show-all-groups');
  const futOnly = document.getElementById('futures-only');
  const smallOnly = document.getElementById('small-only');
  const shortSide = document.getElementById('short-side');
  if (!lists || !showAll || !futOnly || !smallOnly || !shortSide) return;
  const tabs = lists.querySelector('.side-tabs');
  const tab = (side) => tabs.querySelector('[data-side="' + side + '"]');
  const showSide = () => ['pos', 'neg'].forEach((side) => {
    const on = (side === 'neg') === shortSide.checked;
    tab(side).setAttribute('aria-pressed', String(on));
    lists.querySelector('.side[data-side="' + side + '"]').hidden = !on;
  });
  tabs.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    const top = fit();
    shortSide.checked = button.dataset.side === 'neg';
    shortSide.dispatchEvent(new Event('change'));
    // 已經滑進名單時，切換後回到另一邊的第一檔
    const first = lists.querySelector('.side:not([hidden])').getBoundingClientRect().top;
    if (first < top + tabs.offsetHeight) window.scrollBy(0, first - top - tabs.offsetHeight);
  });
  const fit = () => {
    const nav = document.querySelector('.gnav');
    const height = nav ? nav.offsetHeight : 0;
    tabs.style.setProperty('--tabs-top', height + 'px');
    return height;
  };
  window.addEventListener('resize', fit);
  shortSide.addEventListener('change', showSide);
  fit();
  showSide();
  const apply = () => {
    lists.classList.toggle('show-all', showAll.checked);
    lists.classList.toggle('fut-only', futOnly.checked);
    lists.classList.toggle('small-only', smallOnly.checked);
    lists.querySelectorAll('.stock-groups').forEach((box) => {
      let n = 0;
      box.querySelectorAll('.stock-group').forEach((g) => {
        if ((showAll.checked || g.dataset.ma === '1') && (!futOnly.checked || g.dataset.fut === '1') && (!smallOnly.checked || g.dataset.small === '1')) n += Number(g.dataset.n);
      });
      box.previousElementSibling.hidden = n > 0;
      box.previousElementSibling.previousElementSibling.querySelector('.cnt').textContent = String(n);
      tab(box.parentElement.dataset.side).querySelector('span').textContent = String(n);
    });
  };
  showAll.addEventListener('change', apply);
  futOnly.addEventListener('change', apply);
  smallOnly.addEventListener('change', apply);
  apply();
})();
</script>
${p1UiSnippet()}
</body></html>
`;
}

async function main() {
  if (process.argv.includes("--render-only")) {
    const path = resolve(process.cwd(), "data/broker-watch-latest.json");
    const latest: BrokerReport = JSON.parse(readFileSync(path, "utf8"));
    const configPath = resolve(process.cwd(), "data/broker-watch-config.json");
    const config: WatchItem[] = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")).items : [];
    const byPageId = new Map(config.filter((i) => i.pageId).map((i) => [i.pageId, i]));
    const byPair = new Map(config.map((i) => [`${i.stockCode}-${i.brokerCode}`, i]));
    const report = await withFutures(await withMovingAverages(withRecent5(withWinnerActions({ ...latest, items: latest.items.filter((item) => item.pageId).map((item) => {
      const cached = byPageId.get(item.pageId) ?? byPair.get(`${item.stockCode}-${item.brokerCode}`);
      return { ...item, geo: item.geo ?? cached?.geo ?? "未知", geoReason: item.geoReason ?? cached?.geoReason ?? "" };
    }) })), (date) => localCloses(date) ?? undefined));
    writeFileSync(path, JSON.stringify(report, null, 2));
    writeFileSync(resolve(process.cwd(), "data/broker-watch.html"), renderHtml(report));
    console.log(`[broker-watch] render-only ${report.tradingDate}：追蹤 ${report.items.length} 組，近 5 日觸發 ${triggeredPairs(report.items).length} 組（無網路抓取）`);
    return;
  }
  const at = process.argv.indexOf("--date"); // 日報還沒跑、只更新分點頁時指定交易日
  const date = at >= 0 ? process.argv[at + 1] ?? "" : tradingDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("--date 需為 YYYY-MM-DD");
  const configPath = resolve(process.cwd(), "data/broker-watch-config.json");
  const dataSourceId = process.env.NOTION_BROKER_WATCH_DATA_SOURCE_ID || DEFAULT_DATA_SOURCE_ID;

  let watchlist: WatchItem[];
  let notionOk = false;
  try {
    if (!process.env.NOTION_TOKEN) throw new Error("缺少 NOTION_TOKEN");
    watchlist = await loadWatchlist(dataSourceId);
    notionOk = true;
    writeFileSync(configPath, JSON.stringify({ fetchedAt: new Date().toISOString(), items: watchlist }, null, 2));
  } catch (error) {
    if (!existsSync(configPath)) throw new Error(`讀不到 Notion 分點名單，也沒有本機快取：${(error as Error).message}`);
    console.warn(`[broker-watch] [warn] 讀不到 Notion 名單（${(error as Error).message}），沿用 data/broker-watch-config.json`);
    watchlist = JSON.parse(readFileSync(configPath, "utf8")).items;
  }

  const brokers = parseBrokerList(await fetchE01("/z/js/zbrokerjs.djjs", 0));
  const historyDir = resolve(process.cwd(), "data/broker-watch-history");
  mkdirSync(historyDir, { recursive: true });

  // 先解析分點並依「股票 × 分點」分組：同組只抓一次、歷史只寫一次，
  // 平行時不會兩路同時寫同一個 history 檔。結果依 watchlist 原順序放回。
  const results = new Array<ReportItem>(watchlist.length);
  type Resolved = { index: number; item: WatchItem; broker: { code: string; name: string; hq: string } };
  const groups = new Map<string, Resolved[]>();
  for (const [index, item] of watchlist.entries()) {
    const broker = brokers.get(item.brokerCode) ?? brokers.get(item.brokerCode.toUpperCase()) ?? brokers.get(normalizeBrokerName(item.broker));
    if (!item.stockCode || !broker) {
      console.warn(`[broker-watch] [warn] ${item.title}：${!item.stockCode ? "缺股票代號" : `找不到分點「${item.brokerCode || item.broker}」`}，略過`);
      results[index] = { ...item, status: "unresolved" as const };
      continue;
    }
    const key = `${item.stockCode}-${broker.code}`;
    groups.set(key, [...(groups.get(key) ?? []), { index, item, broker }]);
  }

  const writebacks: { index: number; item: WatchItem; props: Record<string, unknown> }[] = [];
  const totalToFetch = [...groups.values()].reduce((n, g) => n + g.length, 0);
  let done = 0;
  const fetchStarted = Date.now();
  console.log(`[broker-watch] 平行抓取 ${watchlist.length} 組（${groups.size} 個股票×分點），${E01_HOSTS.length} 路、每路固定一個 e01 主機`);
  await mapBrokerWorkers([...groups.values()], E01_HOSTS.length, async (group, worker) => {
    const { item, broker } = group[0];
    let fresh: DayNet[] = [];
    try {
      fresh = parseBcdData(await fetchE01(`/z/zc/zco/zco0/zco0.djhtm?a=${item.stockCode}&BHID=${broker.hq}&b=${broker.code}`, worker), date);
    } catch (error) {
      console.warn(`[broker-watch] [warn] ${item.title} 抓取失敗：${(error as Error).message}`);
    }
    await sleep(300);

    const historyPath = resolve(historyDir, `${item.stockCode}-${broker.code}.json`);
    const old: DayNet[] = existsSync(historyPath) ? JSON.parse(readFileSync(historyPath, "utf8")).days : [];
    const days = mergeHistory(old, fresh);
    writeFileSync(historyPath, JSON.stringify({ stockCode: item.stockCode, broker: broker.name, brokerCode: broker.code, days }, null, 2));

    const today = days.find((d) => d.date === date) ?? null;
    for (const { index, item: it } of group) {
      const lastTrigger = [...days].reverse().find((d) => isTriggered(d.net, it.threshold, it.direction)) ?? null;
      results[index] = {
        ...it,
        broker: broker.name,
        brokerCode: broker.code,
        brokerHq: broker.hq,
        status: today ? ("ok" as const) : ("stale" as const),
        net: today?.net ?? null,
        close: today?.close ?? null,
        triggered: today ? isTriggered(today.net, it.threshold, it.direction) : false,
        lastTrigger,
        recent: days.slice(-5),
      };

      // 回寫：最近觸發以歷史推算，重跑冪等；只在值有變時 PATCH。
      // 先收集、抓完再依原順序逐筆回寫，避免平行 PATCH 撞 Notion 限流。
      if (!notionOk) continue;
      const props: Record<string, unknown> = {};
      if (!it.brokerCode) props["分點代號"] = { rich_text: [{ type: "text", text: { content: displayBrokerCode(broker.code) } }] };
      if (lastTrigger && (lastTrigger.date !== it.lastTriggerDate || lastTrigger.net !== it.lastTriggerNet)) {
        props["最近觸發日"] = { date: { start: lastTrigger.date } };
        props["最近買賣超張數"] = { number: lastTrigger.net };
      }
      if (Object.keys(props).length) writebacks.push({ index, item: it, props });
    }

    done += group.length;
    if (done % 50 < group.length || done === totalToFetch) {
      console.log(`[broker-watch] 抓取進度 ${done}/${totalToFetch} 組（${Math.round((Date.now() - fetchStarted) / 1000)} 秒）`);
    }
  });
  console.log(`[broker-watch] 抓取完成，耗時 ${Math.round((Date.now() - fetchStarted) / 1000)} 秒`);

  for (const { item, props } of writebacks.sort((a, b) => a.index - b.index)) {
    try {
      await notion(`/pages/${item.pageId}`, { method: "PATCH", body: JSON.stringify({ properties: props }) });
    } catch (error) {
      console.warn(`[broker-watch] [warn] ${item.title} 回寫 Notion 失敗：${(error as Error).message}`);
    }
  }

  const report = await withPrices(await withFutures(await withMovingAverages(withRecent5(withWinnerActions({ tradingDate: date, notion: notionOk, items: results })))));
  writeFileSync(resolve(process.cwd(), "data/broker-watch-latest.json"), JSON.stringify(report, null, 2));
  writeFileSync(resolve(process.cwd(), "data/broker-watch.html"), renderHtml(report));
  const hits = triggeredPairs(report.items);
  const stale = results.filter((r) => r.status === "stale").length;
  console.log(`[broker-watch] ${date}：追蹤 ${results.length} 組，近 5 日觸發 ${hits.length} 組${stale ? `，${stale} 組 e01 尚未更新到當日` : ""}`);
  for (const item of hits) {
    const r = { ...item, ...recentTrigger(item) };
    console.log(`[broker-watch]   ${r.stockName}(${r.stockCode}) × ${r.broker}：${r.net > 0 ? "買超" : "賣超"} ${Math.abs(r.net)} 張（門檻 ${r.threshold}，${r.date}）`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error("[broker-watch] failed:", error); process.exitCode = 1; });
}
