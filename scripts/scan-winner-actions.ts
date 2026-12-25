/**
 * A 級贏家分點「今日動作」：讀 data/winner-a/{futures,nofutures}.json 的股票×分點，
 * 抓當日富邦 e01 分點榜，買賣超達門檻者寫入 data/winner-actions-latest.json。
 *
 * 用法：node --import tsx scripts/scan-winner-actions.ts [--date YYYY-MM-DD]
 *   （預設為 data/market-latest.json 的交易日；補跑較舊日期時只寫逐日存檔，不覆蓋 latest）
 *
 * 每日另存 data/winner-actions-history/YYYY-MM-DD.json（隨網站推上 GitHub，換機器也接得上）。
 * 近 5 個交易日達過門檻的組合會再抓個別分點明細，讓頁面顯示真實的逐日買賣超。
 *
 * 門檻＝ceil(max(10 張, 近 20 日均量 × 0.4%, 500 萬元 ÷（收盤價 × 1,000）))；收盤或均量缺就用 10 張（thresholdBasis: fallback）。
 * 每檔股票只抓一次當日分點榜（data/broker-scan/raw-daily/ 有快取就不重抓），單檔失敗只略過該檔。
 * 榜單只有買賣超前 15 名：若第 15 名已超過門檻，沒上榜的名單分點仍可能達門檻，這些分點改抓個別分點明細補查。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { E01_HOSTS, displayBrokerCode, fetchE01, mergeHistory, parseBcdData, tradingDate, wireBrokerCode, type DayNet } from "./fetch-broker-watch";
import { mergeQuotes, quoteDates } from "./lib/daily-quotes";
import { fetchWeek, readWide, wideDates, type Week, type WideRow } from "./scan-winner-brokers";

export type ListName = "futures" | "nofutures";
export const LIST_NAMES: ListName[] = ["futures", "nofutures"];
export type WinnerPair = {
  stock: string; stockName: string; broker: string; brokerCode: string; hq: string;
  wins: number; pnl: number; geo?: string; geoReason?: string;
};
export type ThresholdBasis = "formula" | "fallback";
export type WinnerAction = {
  list: ListName; stock: string; stockName: string; broker: string; brokerCode: string;
  hq?: string; rawCode?: string; geo: string; geoReason: string; wins: number; pnl: number;
  buy: number; sell: number; net: number; side: "買超" | "賣超";
  threshold: number; thresholdBasis: ThresholdBasis; close: number | null; amount: number | null;
  /** true＝不在前 15 名榜上，由個別分點明細補查（買、賣張數未知，只有淨額） */
  fromDetail?: boolean;
};
export type ListSummary = { pairs: number; stocks: number; fetched: number; cached: number; failed: string[] };
/** 近 5 個交易日達過門檻的組合：action 為最近一次達門檻那天的紀錄，days 為逐日淨買賣超。 */
export type RecentWinner = { date: string; action: WinnerAction; days: DayNet[] };
export type WinnerActionsReport = {
  tradingDate: string; generatedAt: string; lists: Record<ListName, ListSummary>; actions: WinnerAction[];
  recent?: RecentWinner[];
};

export type ScanDeps = {
  readPairs(list: ListName): WinnerPair[];
  readDay(stock: string, date: string, worker: number): Promise<{ week: Week; source: "cached" | "fetched" }>;
  wideDates(): string[];
  readWide(date: string): WideRow[];
  readCloses(date: string): Record<string, number> | undefined;
  /** 個別分點明細當日淨買賣超；沒進出回 0，抓不到丟錯。未提供就不補查。 */
  readDetail?(pair: WinnerPair, date: string, worker: number): Promise<number>;
  workers?: number;
};

export const WINDOW_DAYS = 20;
export const MAX_LOOKBACK_DAYS = 40;

export type StockMarket = { avgLots: number | null; close: number | null; closeSource: "wide" | "cache" | "latest-wide" | null };
type StockStatus = { source?: "cached" | "fetched"; week?: Week; error?: string };

export function thresholdFor(avgLots: number | null, close: number | null): { threshold: number; thresholdBasis: ThresholdBasis } {
  if (avgLots === null || close === null || !(close > 0)) return { threshold: 10, thresholdBasis: "fallback" };
  return { threshold: Math.ceil(Math.max(10, 0.004 * avgLots, 5000 / close)), thresholdBasis: "formula" };
}

/**
 * 寬表由新到舊掃，直到每檔都湊滿 20 個有成交量的日子與收盤為止，最多回看 40 個交易日（新上市或停牌不足 20 日就用現有日數；股 → 張 ÷1000）。
 * 收盤優先序：當日寬表 → data/cache/close-YYYYMMDD.json → 最近一次寬表收盤（<= 當日）。
 */
export function resolveMarket(date: string, stocks: string[], deps: Pick<ScanDeps, "wideDates" | "readWide" | "readCloses">): Map<string, StockMarket> {
  const wanted = new Set(stocks);
  const volumes = new Map<string, number[]>();
  const exact = new Map<string, number>();
  const latest = new Map<string, number>();
  const days = deps.wideDates().filter((d) => d <= date).sort().reverse().slice(0, MAX_LOOKBACK_DAYS);
  const complete = () => stocks.every((s) => (volumes.get(s)?.length ?? 0) >= WINDOW_DAYS && latest.has(s));
  for (const day of days) {
    if (complete()) break;
    for (const row of deps.readWide(day)) {
      if (!wanted.has(row.code)) continue;
      const close = typeof row.close === "number" && row.close > 0 ? row.close : undefined;
      if (close !== undefined) {
        if (day === date) exact.set(row.code, close);
        if (!latest.has(row.code)) latest.set(row.code, close);
      }
      const vols = volumes.get(row.code) ?? [];
      if (vols.length < WINDOW_DAYS && typeof row.volume === "number" && Number.isFinite(row.volume)) {
        vols.push(row.volume);
        volumes.set(row.code, vols);
      }
    }
  }
  const cache = deps.readCloses(date);
  return new Map(stocks.map((stock): [string, StockMarket] => {
    const vols = volumes.get(stock) ?? [];
    const avgLots = vols.length ? vols.reduce((sum, v) => sum + v, 0) / vols.length / 1000 : null;
    const cached = cache?.[stock];
    let close: number | null = null;
    let closeSource: StockMarket["closeSource"] = null;
    if (exact.has(stock)) { close = exact.get(stock)!; closeSource = "wide"; }
    else if (typeof cached === "number" && cached > 0) { close = cached; closeSource = "cache"; }
    else if (latest.has(stock)) { close = latest.get(stock)!; closeSource = "latest-wide"; }
    return [stock, { avgLots, close, closeSource }];
  }));
}

/** 每檔只抓一次；單檔失敗記在 error，不影響其他檔。 */
export async function fetchDays(date: string, stocks: string[], deps: Pick<ScanDeps, "readDay" | "workers">): Promise<Map<string, StockStatus>> {
  const status = new Map<string, StockStatus>();
  const queue = [...stocks];
  const workers = deps.workers ?? E01_HOSTS.length;
  await Promise.all(Array.from({ length: workers }, async (_, worker) => {
    for (let stock = queue.shift(); stock !== undefined; stock = queue.shift()) {
      try {
        const day = await deps.readDay(stock, date, worker);
        status.set(stock, { source: day.source, week: day.week });
      } catch (error) {
        const message = (error as Error).message;
        status.set(stock, { error: message });
        console.warn(`[winner-actions] 跳過 ${stock}（${message}）`);
      }
    }
  }));
  return status;
}

/** 分點代號比對區分大小寫（700b ≠ 700B）。 */
export function matchActions(list: ListName, pairs: WinnerPair[], weeks: Map<string, Week>, markets: Map<string, StockMarket>): WinnerAction[] {
  const out: WinnerAction[] = [];
  for (const pair of pairs) {
    const week = weeks.get(pair.stock);
    const market = markets.get(pair.stock);
    if (!week || !market) continue;
    const branch = week.branches.find((b) => displayBrokerCode(b.code) === pair.brokerCode);
    if (!branch) continue;
    const { threshold, thresholdBasis } = thresholdFor(market.avgLots, market.close);
    if (Math.abs(branch.net) < threshold) continue;
    out.push({
      list, stock: pair.stock, stockName: pair.stockName, broker: pair.broker, brokerCode: pair.brokerCode,
      hq: branch.hq || pair.hq, rawCode: branch.code, geo: pair.geo ?? "未知", geoReason: pair.geoReason ?? "",
      wins: pair.wins, pnl: pair.pnl, buy: branch.buy, sell: branch.sell, net: branch.net,
      side: branch.net > 0 ? "買超" : "賣超", threshold, thresholdBasis, close: market.close,
      amount: market.close !== null ? Math.abs(branch.net) * market.close / 10 : null, // 張×1000股×價 ÷10000 = 萬元
    });
  }
  return out;
}

/** 第 15 名的買超／賣超張數（不滿 15 名代表沒上榜的都更小，回 0）。 */
export function boardCutoff(week: Week): { buy: number; sell: number } {
  const nth = (ns: number[]) => ns.length >= 15 ? ns.sort((a, b) => b - a)[14] : 0;
  return { buy: nth(week.branches.filter((b) => b.net > 0).map((b) => b.net)), sell: nth(week.branches.filter((b) => b.net < 0).map((b) => -b.net)) };
}

/** 榜上找不到、但第 15 名已超過門檻的股票：這些名單分點要補查明細。 */
export function pairsNeedingDetail(pairs: WinnerPair[], weeks: Map<string, Week>, markets: Map<string, StockMarket>): WinnerPair[] {
  return pairs.filter((pair) => {
    const week = weeks.get(pair.stock);
    const market = markets.get(pair.stock);
    if (!week || !market || week.branches.some((b) => displayBrokerCode(b.code) === pair.brokerCode)) return false;
    const { threshold } = thresholdFor(market.avgLots, market.close);
    const cut = boardCutoff(week);
    return Math.max(cut.buy, cut.sell) > threshold;
  });
}

const geoRank = (geo: string) => geo === "地緣" ? 0 : geo === "同生活圈" ? 1 : 2;

/** 地緣 → 同生活圈 → 其餘；金額由大到小，缺金額排最後。 */
export function sortWinnerActions(actions: WinnerAction[]): WinnerAction[] {
  return [...actions].sort((a, b) => {
    if (geoRank(a.geo) !== geoRank(b.geo)) return geoRank(a.geo) - geoRank(b.geo);
    if (a.amount === null || b.amount === null) {
      if (a.amount !== b.amount) return a.amount === null ? 1 : -1;
    } else if (a.amount !== b.amount) return b.amount - a.amount;
    return a.stock.localeCompare(b.stock) || a.brokerCode.localeCompare(b.brokerCode) || a.list.localeCompare(b.list);
  });
}

export async function buildWinnerActions(date: string, deps: ScanDeps, log: (line: string) => void = console.log): Promise<WinnerActionsReport> {
  const pairsBy = Object.fromEntries(LIST_NAMES.map((list) => [list, deps.readPairs(list)])) as Record<ListName, WinnerPair[]>;
  const stocks = [...new Set(LIST_NAMES.flatMap((list) => pairsBy[list].map((p) => p.stock)))];
  const status = await fetchDays(date, stocks, deps);
  const markets = resolveMarket(date, stocks, deps);
  const weeks = new Map<string, Week>();
  for (const [stock, s] of status) if (s.week) weeks.set(stock, s.week);
  const lists = {} as Record<ListName, ListSummary>;
  const actions: WinnerAction[] = [];
  for (const list of LIST_NAMES) {
    const pairs = pairsBy[list];
    const listStocks = [...new Set(pairs.map((p) => p.stock))];
    const failed = listStocks.filter((s) => status.get(s)?.error !== undefined);
    const fetched = listStocks.filter((s) => status.get(s)?.source === "fetched").length;
    const cached = listStocks.filter((s) => status.get(s)?.source === "cached").length;
    const found = matchActions(list, pairs, weeks, markets);
    let detailChecked = 0, detailFailed = 0;
    if (deps.readDetail) {
      const need = pairsNeedingDetail(pairs, weeks, markets);
      const queue = [...need];
      await Promise.all(Array.from({ length: deps.workers ?? E01_HOSTS.length }, async (_, worker) => {
        for (let pair = queue.shift(); pair !== undefined; pair = queue.shift()) {
          try {
            const net = await deps.readDetail!(pair, date, worker);
            detailChecked++;
            const market = markets.get(pair.stock)!;
            const { threshold, thresholdBasis } = thresholdFor(market.avgLots, market.close);
            if (Math.abs(net) < threshold) continue;
            found.push({
              list, stock: pair.stock, stockName: pair.stockName, broker: pair.broker, brokerCode: pair.brokerCode,
              hq: pair.hq, rawCode: wireBrokerCode(pair.brokerCode), geo: pair.geo ?? "未知", geoReason: pair.geoReason ?? "",
              wins: pair.wins, pnl: pair.pnl, buy: Math.max(net, 0), sell: Math.max(-net, 0), net,
              side: net > 0 ? "買超" : "賣超", threshold, thresholdBasis, close: market.close,
              amount: market.close !== null ? Math.abs(net) * market.close / 10 : null, fromDetail: true,
            });
          } catch (error) {
            detailFailed++;
            console.warn(`[winner-actions] 明細補查失敗 ${pair.stock} ${pair.brokerCode}（${(error as Error).message}）`);
          }
        }
      }));
    }
    actions.push(...found);
    lists[list] = { pairs: pairs.length, stocks: listStocks.length, fetched, cached, failed };
    log(`[winner-actions] ${list}：${pairs.length} 組／${listStocks.length} 檔，新抓 ${fetched}、快取 ${cached}、失敗 ${failed.length}${failed.length ? `（${failed.join(",")}）` : ""}，達門檻 ${found.length} 筆（榜外補查明細 ${detailChecked} 組${detailFailed ? `、失敗 ${detailFailed}` : ""}）`);
  }
  const sorted = sortWinnerActions(actions);
  log(`[winner-actions] ${date} 合計 ${sorted.length} 筆 A 級分點達門檻`);
  return { tradingDate: date, generatedAt: new Date().toISOString(), lists, actions: sorted };
}

// ---------------------------------------------------------------------------
// 真實 I/O（測試用的 deps 會整包替換）
// ---------------------------------------------------------------------------

const ROOT = resolve("data/broker-scan");

function realReadPairs(list: ListName): WinnerPair[] {
  const path = resolve("data/winner-a", `${list}.json`);
  if (!existsSync(path)) {
    console.warn(`[winner-actions] 缺 ${path}，${list} 列表略過`);
    return [];
  }
  return JSON.parse(readFileSync(path, "utf8")).pairs ?? [];
}

async function realReadDay(stock: string, date: string, worker: number): Promise<{ week: Week; source: "cached" | "fetched" }> {
  const path = resolve(ROOT, "raw-daily", stock, `${date}.json`);
  if (existsSync(path)) {
    try {
      const week = JSON.parse(readFileSync(path, "utf8")) as Week;
      if (Array.isArray(week.branches)) return { week, source: "cached" };
    }
    catch { /* 快取壞掉就重抓 */ }
  }
  const week = await fetchWeek(stock, date, worker, date);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(week, null, 2));
  return { week, source: "fetched" };
}

async function realReadDetail(pair: WinnerPair, date: string, worker: number): Promise<number> {
  const html = await fetchE01(`/z/zc/zco/zco0/zco0.djhtm?a=${pair.stock}&BHID=${pair.hq}&b=${wireBrokerCode(pair.brokerCode)}`, worker);
  return parseBcdData(html, date).find((d) => d.date === date)?.net ?? 0;
}

function realReadCloses(date: string): Record<string, number> | undefined {
  const path = resolve("data/cache", `close-${date.replaceAll("-", "")}.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

const RECENT_SESSIONS = 5;
const HISTORY_DIR = resolve("data/winner-actions-history");

/** 合併近 5 個交易日的存檔；明細抓不到時退回只有達門檻那幾天。 */
export async function buildRecent(reports: WinnerActionsReport[], readDays: (action: WinnerAction, worker: number) => Promise<DayNet[]>, workers = E01_HOSTS.length): Promise<RecentWinner[]> {
  const byPair = new Map<string, RecentWinner>();
  for (const report of [...reports].sort((a, b) => a.tradingDate.localeCompare(b.tradingDate))) {
    for (const action of report.actions) {
      const key = `${action.stock}/${action.brokerCode}`;
      const days = (byPair.get(key)?.days ?? []).filter((d) => d.date !== report.tradingDate);
      byPair.set(key, { date: report.tradingDate, action, days: [...days, { date: report.tradingDate, close: action.close ?? 0, net: action.net }] });
    }
  }
  const out = [...byPair.values()];
  const queue = [...out];
  let failed = 0;
  await Promise.all(Array.from({ length: workers }, async (_, worker) => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      try {
        // 分點榜比明細早更新，達門檻那幾天以榜上數字為準
        item.days = mergeHistory(await readDays(item.action, worker), item.days).slice(-20);
      } catch { failed++; }
    }
  }));
  console.log(`[winner-actions] 近 ${RECENT_SESSIONS} 日達門檻 ${out.length} 組，逐日明細失敗 ${failed} 組`);
  return out;
}

function readRecentReports(date: string): WinnerActionsReport[] {
  const saved = readdirSync(HISTORY_DIR).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map((f) => f.slice(0, 10));
  const marketPath = resolve("data/market-history.json");
  const market: string[] = existsSync(marketPath) ? JSON.parse(readFileSync(marketPath, "utf8")).map((d: { date: string }) => d.date) : [];
  const window = [...new Set([...market, ...saved, date])].filter((d) => d <= date).sort().slice(-RECENT_SESSIONS);
  const missing = window.filter((d) => !saved.includes(d));
  if (missing.length) console.warn(`[winner-actions] [warn] 近 ${RECENT_SESSIONS} 日缺 ${missing.join("、")}，可用 --date 補跑`);
  return window.filter((d) => saved.includes(d)).map((d) => JSON.parse(readFileSync(resolve(HISTORY_DIR, `${d}.json`), "utf8")));
}

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--date");
  const date = at >= 0 ? args[at + 1] ?? "" : tradingDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("--date 需為 YYYY-MM-DD");
  const report = await buildWinnerActions(date, {
    readPairs: realReadPairs, readDay: realReadDay, readCloses: realReadCloses, readDetail: realReadDetail,
    wideDates: () => [...new Set([...wideDates(), ...quoteDates()])].sort(),
    readWide: (d) => mergeQuotes(readWide(d), d),
  });
  mkdirSync(HISTORY_DIR, { recursive: true });
  writeFileSync(resolve(HISTORY_DIR, `${date}.json`), JSON.stringify(report));
  console.log(`[winner-actions] 已寫入 data/winner-actions-history/${date}.json`);
  if (date < tradingDate()) return; // 補跑舊日期不覆蓋當日結果
  report.recent = await buildRecent(readRecentReports(date), async (a, worker) =>
    parseBcdData(await fetchE01(`/z/zc/zco/zco0/zco0.djhtm?a=${a.stock}&BHID=${a.hq}&b=${a.rawCode ?? wireBrokerCode(a.brokerCode)}`, worker), date));
  writeFileSync(resolve("data/winner-actions-latest.json"), JSON.stringify(report, null, 2));
  console.log("[winner-actions] 已寫入 data/winner-actions-latest.json");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error("[winner-actions] failed:", error); process.exitCode = 1; });
}
