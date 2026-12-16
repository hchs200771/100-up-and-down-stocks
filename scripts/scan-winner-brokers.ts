/** 週榜前 15 名是截斷觀測；未入榜不代表沒有交易，報酬使用快取週均價估算。 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { E01_HOSTS, displayBrokerCode, parseBrokerList } from "./fetch-broker-watch";

export type Branch = { code: string; hq: string; name: string; buy: number; sell: number; net: number };
export type Week = { stock: string; monday: string; friday: string; fetchedAt: string; host: string; branches: Branch[] };
export type Price = { mean: number | null; days: number };
type Episode = {
  side: "long" | "short"; start: string; end: string; weeks: number; observedWeeks: number;
  unknownWeeks: number; missingPriceWeeks: string[]; status: "open" | "closed";
  bought: number; sold: number; qty: number; position: number; peakPosition: number;
  avgIn: number | null; avgOut: number | null; return: number | null;
  unrealizedReturn: number | null; churn: number; amount: number | null; amountYi: number | null;
};
export const MIN_FUT_VOLUME = 50;
export const WIN_RETURN = 0.15;
export const BIG_LOSS = -0.2;
export const MIN_AVG_LOTS = 300;
export const FUT_MID_LOW = 30; // 口；30 ≤ 期貨日均量 < 50 的標的納入 volume300
export const MIN_OBSERVED_WEEKS = 3;
export const MIN_OBSERVED_DAYS = 2;
export const MIN_DIRECTIONALITY = 0.6;
const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as { JSDOM: new () => { window: { document: Document } } };
const textElement = new JSDOM().window.document.createElement("div");
// Decode named/numeric HTML entities with the HTML parser, including Big5 extension references.
export function clean(s: string): string {
  textElement.innerHTML = s;
  return (textElement.textContent ?? "").replace(/\u00a0/g, " ").replace(/\(牛牛牛\)/g, "犇").trim();
}

const UNDERLYINGS_PATH = "data/broker-scan-universe/stock-futures-underlyings.json";
export function futuresAllUniverse(): string[] {
  const { codes } = JSON.parse(readFileSync(resolve(UNDERLYINGS_PATH), "utf8"));
  if (!Array.isArray(codes) || !codes.length) throw new Error(`${UNDERLYINGS_PATH} 無 codes`);
  return codes;
}

export function futuresUniverse(): string[] {
  if (!existsSync(resolve("data/pullback-scan-latest.json"))) return futuresAllUniverse();
  const { futVolume } = JSON.parse(readFileSync(resolve("data/pullback-scan-latest.json"), "utf8"));
  if (!futVolume || typeof futVolume !== "object") throw new Error("缺少 futVolume");
  return Object.keys(futVolume).filter((code) => futVolume[code]?.avg >= MIN_FUT_VOLUME);
}

const dayMs = 86400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (s: string, n: number) => iso(new Date(Date.parse(s) + n * dayMs));
const mondayOf = (s: string) => addDays(s, -((new Date(s).getUTCDay() + 6) % 7));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function dailyDates(files: string[], from: string, to: string): string[] {
  return files.filter((s) => /^close-\d{8}\.json$/.test(s)).map((file) => {
    const digits = file.slice(6, 14);
    return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6)}`;
  }).filter((date) => date >= from && date <= to).sort();
}

export function parseRanking(html: string, stock: string): Branch[] {
  const branches = new Map<string, Branch>();
  for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
    if (cells.length !== 10) continue;
    for (const offset of [0, 5]) {
      const link = cells[offset].match(/href\s*=\s*["']([^"']*zco0\.djhtm[^"']*)["']/i);
      if (!link) continue;
      const url = new URL(clean(link[1]), E01_HOSTS[0]);
      const code = url.searchParams.get("b");
      const hq = url.searchParams.get("BHID") ?? "";
      if (url.searchParams.get("a") !== stock || !code) throw new Error("券商連結缺少股票／分點代號");
      const values = cells.slice(offset + 1, offset + 4).map((s) => Number(clean(s).replace(/,/g, "")));
      if (!values.every(Number.isFinite)) throw new Error("券商張數無法解析");
      const [buy, sell] = values;
      const key = displayBrokerCode(code); // 大小寫是不同分點，不可 uppercase
      const branch = { code, hq, name: clean(cells[offset]), buy, sell, net: buy - sell };
      const old = branches.get(key);
      if (old && (old.buy !== buy || old.sell !== sell)) throw new Error(`兩側榜單數字不一致 ${code}`);
      branches.set(key, branch); // 同一分點在兩側只計一次
    }
  }
  return [...branches.values()];
}

// 每個 host 序列化，起始間距至少一秒；fallback 也共用同一把鎖。
const queues = E01_HOSTS.map(() => Promise.resolve());
const lastStart = E01_HOSTS.map(() => 0);
async function onHost<T>(index: number, work: () => Promise<T>): Promise<T> {
  const previous = queues[index];
  let release!: () => void;
  queues[index] = new Promise<void>((r) => { release = r; });
  await previous;
  try {
    await sleep(Math.max(0, lastStart[index] + 1000 - Date.now()));
    lastStart[index] = Date.now();
    return await work();
  } finally { release(); }
}

async function fetchWeek(stock: string, monday: string, index: number, friday = addDays(monday, 4)): Promise<Week> {
  const errors: string[] = [];
  for (let attempt = 0; attempt < E01_HOSTS.length; attempt++) {
    const hostIndex = (index + attempt) % E01_HOSTS.length;
    const host = E01_HOSTS[hostIndex];
    try {
      return await onHost(hostIndex, async () => {
        const response = await fetch(`${host}/z/zc/zco/zco.djhtm?a=${stock}&e=${monday}&f=${friday}`, {
          headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const html = new TextDecoder("big5").decode(await response.arrayBuffer());
        const start = html.match(/var\s+getYMD2\s*=\s*'([^']+)'/)?.[1]?.replaceAll("/", "-");
        const end = html.match(/var\s+getYMD1\s*=\s*'([^']+)'/)?.[1]?.replaceAll("/", "-");
        if (start !== monday || end !== friday) throw new Error(`區間不符 ${start}~${end}`);
        const branches = parseRanking(html, stock);
        if (!branches.length && !/無資料|查無|沒有資料/.test(html)) throw new Error("空白／非排名頁");
        return { stock, monday, friday, fetchedAt: new Date().toISOString(), host, branches };
      });
    } catch (error) {
      errors.push(`${host}: ${(error as Error).message}`);
      if (attempt === 0) console.warn(`[scan] ${stock} ${monday} ${errors[0]}，換站`);
    }
  }
  throw new Error(`${stock} ${monday} 全站失敗: ${errors.join("; ")}`);
}

export function analyzeEpisodes(weeks: Week[], code: string, prices: Map<string, Price>, mark: number | null): Episode[] {
  const episodes: Episode[] = [];
  let active: { episode: Episode; buyCost: number; sellValue: number; gross: number; net: number } | null = null;
  for (const week of weeks) {
    const branch = week.branches.find((b) => displayBrokerCode(b.code) === code);
    const net = branch?.net ?? 0;
    if (!active && !net) continue;
    if (!active) active = {
      episode: { side: net > 0 ? "long" : "short", start: week.monday, end: week.friday,
        weeks: 0, observedWeeks: 0, unknownWeeks: 0, missingPriceWeeks: [], status: "open",
        bought: 0, sold: 0, qty: 0, position: 0, peakPosition: 0, avgIn: null, avgOut: null,
        return: null, unrealizedReturn: null, churn: 0, amount: null, amountYi: null },
      buyCost: 0, sellValue: 0, gross: 0, net: 0,
    };
    const a = active;
    const e = a.episode;
    e.weeks++;
    e.end = week.friday;
    if (branch) e.observedWeeks++; else e.unknownWeeks++;
    a.gross += (branch?.buy ?? 0) + (branch?.sell ?? 0);
    a.net += net;
    const price = prices.get(week.monday)?.mean ?? null;
    if (net && price === null) e.missingPriceWeeks.push(week.monday);
    if (net > 0) { e.bought += net; a.buyCost += net * (price ?? 0); }
    if (net < 0) { e.sold -= net; a.sellValue -= net * (price ?? 0); }
    e.position = e.side === "long" ? e.bought - e.sold : e.sold - e.bought;
    e.peakPosition = Math.max(e.peakPosition, e.position);
    e.qty = e.side === "long" ? e.bought : e.sold;
    e.churn = a.gross ? Math.abs(a.net) / a.gross : 0;
    if (!e.missingPriceWeeks.length) {
      e.avgIn = e.side === "long" ? a.buyCost / e.bought : a.sellValue / e.sold;
      e.avgOut = e.side === "long" ? (e.sold ? a.sellValue / e.sold : null) : (e.bought ? a.buyCost / e.bought : null);
      e.amount = (e.side === "long" ? a.buyCost : a.sellValue) * 1000; // 張 → 股 → 元
      e.amountYi = e.amount / 1e8;
    } else {
      e.avgIn = null;
      e.avgOut = null;
      e.amount = null;
      e.amountYi = null;
    }
    const closed = e.side === "long" ? e.sold >= e.bought / 2 : e.bought >= e.sold / 2;
    if (closed) {
      e.status = "closed";
      if (e.avgIn !== null && e.avgOut !== null) e.return = e.side === "long" ? e.avgOut / e.avgIn - 1 : e.avgIn / e.avgOut - 1;
      episodes.push(e);
      active = null; // 半渡即結束，殘餘部位不帶入下一段
    }
  }
  if (active) {
    const e = active.episode;
    if (mark !== null && e.avgIn !== null) e.unrealizedReturn = e.side === "long" ? mark / e.avgIn - 1 : e.avgIn / mark - 1;
    episodes.push(e);
  }
  return episodes;
}

function dateArg(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || iso(new Date(value)) !== value) throw new Error(`日期無效: ${value}`);
  return value;
}

// Episode P&L is NT$; branch/candidate P&L below is 億 NT$.
export function episodePnl(e: Episode, mark: number | null): number | null {
  if (e.avgIn === null) return null;
  if (e.status === "closed") {
    if (e.avgOut === null) return null;
    return Math.min(e.bought, e.sold) * (e.side === "long" ? e.avgOut - e.avgIn : e.avgIn - e.avgOut) * 1000;
  }
  if (mark === null) return null;
  return Math.abs(e.position) * (e.side === "long" ? mark - e.avgIn : e.avgIn - mark) * 1000;
}

function compactEpisode(e: Episode, mark: number | null) {
  return { side: e.side, start: e.start, end: e.end, status: e.status,
    observedWeeks: e.observedWeeks, unknownWeeks: e.unknownWeeks, position: e.position,
    bought: e.bought, sold: e.sold, avgIn: e.avgIn, avgOut: e.avgOut,
    return: e.status === "closed" ? e.return : e.unrealizedReturn, pnl: episodePnl(e, mark) };
}

export async function loadBrokerNames(root: string, offline: boolean): Promise<Map<string, string>> {
  const path = resolve(root, "zbrokerjs.djjs");
  let js = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (!js && !offline) {
    for (let i = 0; i < E01_HOSTS.length; i++) {
      try {
        js = await onHost(i, async () => {
          const response = await fetch(`${E01_HOSTS[i]}/z/js/zbrokerjs.djjs`, { signal: AbortSignal.timeout(20_000) });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const body = new TextDecoder("big5").decode(await response.arrayBuffer());
          if (!parseBrokerList(body).size) throw new Error("空白券商名單");
          return body;
        });
        writeFileSync(path, js);
        break;
      } catch (error) { console.warn(`[scan] 券商名單 ${E01_HOSTS[i]}: ${(error as Error).message}，換站`); }
    }
  }
  const names = new Map<string, string>();
  // Iterate values: parseBrokerList's uppercase lookup keys collapse case-sensitive codes.
  for (const b of parseBrokerList(js).values()) names.set(displayBrokerCode(b.code), clean(b.name));
  if (!names.size) console.warn("[scan] 無券商名單快取；空白名稱無法補齊");
  return names;
}

/** 標註、非篩選：任何時期已結束且報酬 ≤ -20%，或仍持有且未實現 ≤ -20% 的段落。 */
export function bigLossOf(episodes: Episode[]) {
  const hit = episodes.filter((e) => {
    const r = e.status === "closed" ? e.return : e.unrealizedReturn;
    return r !== null && r <= BIG_LOSS;
  }).map((e) => ({ side: e.side, start: e.start, end: e.end, status: e.status, return: e.status === "closed" ? e.return : e.unrealizedReturn }));
  return { count: hit.length, episodes: hit };
}

/** mark must be a close available at cutoff; prices are keyed by period start (week Monday, or the day in daily mode). */
export function gradeBranches(
  inputWeeks: Week[], prices: Map<string, Price>, mark: number | null,
  brokerNames: Map<string, string>, options: { cutoff?: string; winReturn?: number; minObserved?: number } = {},
) {
  const weeks = options.cutoff ? inputWeeks.filter((w) => w.friday <= options.cutoff!) : inputWeeks;
  const winReturn = options.winReturn ?? WIN_RETURN;
  const minObserved = options.minObserved ?? MIN_OBSERVED_WEEKS;
  const raw = weeks.flatMap((w) => w.branches);
  const identities = new Map(raw.map((b) => [displayBrokerCode(b.code), b]));
  const totals = new Map<string, { net: number; gross: number }>();
  for (const b of raw) {
    const code = displayBrokerCode(b.code);
    const t = totals.get(code) ?? { net: 0, gross: 0 };
    t.net += Math.abs(b.net);
    t.gross += b.buy + b.sell;
    totals.set(code, t);
  }
  const filteredReasons = { directionality: 0, inactive: 0, nonPositivePnl: 0, noQualifyingEpisode: 0, missingPrice: 0 };
  const unresolvedNames: string[] = [];
  const branches = [...identities].flatMap(([code, b]) => {
    const resolvedName = clean(b.name) || brokerNames.get(code) || "";
    const name = resolvedName || `未命名分點(${code})`;
    const total = totals.get(code)!;
    const D = total.gross ? total.net / total.gross : 0;
    if (name.includes("(停)")) { filteredReasons.inactive++; return []; }
    if (D < MIN_DIRECTIONALITY) { filteredReasons.directionality++; return []; }
    const episodes = analyzeEpisodes(weeks, code, prices, mark);
    const wins = episodes.filter((e) => e.observedWeeks >= minObserved && e.status === "closed" && e.return !== null && e.return >= winReturn).length;
    const holdingWinner = episodes.some((e) => e.observedWeeks >= minObserved && e.status === "open" && e.unrealizedReturn !== null && e.unrealizedReturn >= winReturn);
    const pnls = episodes.map((e) => episodePnl(e, mark));
    // An unknown episode P&L makes the branch total unknown; never rank a partial sum.
    if (pnls.some((p) => p === null)) { filteredReasons.missingPrice++; return []; }
    const pnl = pnls.reduce((sum, p) => sum + p!, 0) / 1e8;
    if (pnl <= 0) { filteredReasons.nonPositivePnl++; return []; }
    const list = wins >= 2 ? "A" : wins === 1 ? "B" : holdingWinner ? "holding" : null;
    if (!list) { filteredReasons.noQualifyingEpisode++; return []; }
    if (!resolvedName) unresolvedNames.push(code);
    const open = [...episodes].reverse().find((e) => e.status === "open");
    const bigLoss = bigLossOf(episodes);
    return [{ name, displayCode: code, hq: b.hq, D, wins, pnl, list, bigLoss,
      latestOpen: open ? compactEpisode(open, mark) : null,
      episodes: episodes.map((e) => compactEpisode(e, mark)) }];
  });
  return { identities, filteredReasons, unresolvedNames, branches };
}

type WideRow = { code: string; name: string; close: number | null; volume: number | null };
const WIDE_DIR = "data/backtest/wide/daily";
function wideDates(): string[] {
  const dir = (m: string) => existsSync(resolve(WIDE_DIR, m)) ? readdirSync(resolve(WIDE_DIR, m)).filter((f) => f.endsWith(".json.gz")).map((f) => f.slice(0, 10)) : [];
  return [...new Set([...dir("twse"), ...dir("tpex")])].sort();
}
function readWide(date: string): WideRow[] {
  return ["twse", "tpex"].flatMap((m) => {
    const path = resolve(WIDE_DIR, m, `${date}.json.gz`);
    return existsSync(path) ? (JSON.parse(gunzipSync(readFileSync(path)).toString("utf8")).rows as WideRow[]) : [];
  });
}

type UnderlyingFile = { codes: string[]; contracts?: Record<string, string[]> };
export type UniverseEntry = { code: string; name: string; avgLots: number; source: "no-futures" | "futures-30-50"; futAvg?: number };

/** TAIFEX 期貨每日行情下載：該契約所有到期月份（一般＋盤後，不含價差單）成交量加總 ÷ 視窗交易日數。 */
async function futuresAvgVolume(contract: string, dates: string[]): Promise<number> {
  const slash = (d: string) => d.replaceAll("-", "/");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch("https://www.taifex.com.tw/cht/3/futDataDown", {
        method: "POST", headers: { "User-Agent": "Mozilla/5.0", "Content-Type": "application/x-www-form-urlencoded" },
        body: `down_type=1&commodity_id=${contract}&commodity_id2=&queryStartDate=${slash(dates[0])}&queryEndDate=${slash(dates.at(-1)!)}`,
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const lines = new TextDecoder("big5").decode(await response.arrayBuffer()).split(/\r?\n/);
      if (!lines[0]?.includes("交易日期")) throw new Error("非預期回應");
      const set = new Set(dates.map(slash));
      let total = 0;
      for (const line of lines.slice(1)) {
        const c = line.split(",");
        if (c.length < 10 || !set.has(c[0]) || c[2].includes("/")) continue;
        const v = Number(c[9].replace(/,/g, ""));
        if (Number.isFinite(v)) total += v;
      }
      return total / dates.length;
    } catch (error) { if (attempt === 2) throw error; await sleep(2000); }
  }
  throw new Error("unreachable");
}

async function volumeUniverse(to: string): Promise<UniverseEntry[]> {
  const dates = wideDates().filter((d) => d <= to).slice(-20);
  if (dates.length < 20) throw new Error(`寬表快取不足 20 個交易日（至 ${to}）`);
  const sums = new Map<string, { name: string; vol: number }>();
  for (const date of dates) for (const r of readWide(date)) {
    if (!/^[1-9]\d{3}$/.test(r.code)) continue;
    const e = sums.get(r.code) ?? { name: r.name, vol: 0 };
    e.name = r.name;
    e.vol += Number.isFinite(r.volume) ? r.volume! : 0;
    sums.set(r.code, e);
  }
  const under: UnderlyingFile = JSON.parse(readFileSync(resolve(UNDERLYINGS_PATH), "utf8"));
  const underlyings = new Set(under.codes);
  const cachePath = resolve("data/broker-scan-universe", `futures-volume-${to}.json`);
  const cache: { window: string[]; avg: Record<string, { contract: string; avg: number }> } =
    existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, "utf8")) : { window: dates, avg: {} };
  const out: UniverseEntry[] = [];
  for (const [code, e] of [...sums].sort((a, b) => a[0].localeCompare(b[0]))) {
    const avgLots = Math.round(e.vol / dates.length / 1000);
    if (avgLots < MIN_AVG_LOTS) continue;
    if (!underlyings.has(code)) { out.push({ code, name: e.name, avgLots, source: "no-futures" }); continue; }
    const contract = under.contracts?.[code]?.[0];
    if (!contract) throw new Error(`underlyings 缺少 ${code} 的契約代號`);
    if (!cache.avg[code]) {
      cache.avg[code] = { contract, avg: await futuresAvgVolume(contract, dates) };
      mkdirSync(resolve("data/broker-scan-universe"), { recursive: true });
      writeFileSync(cachePath, JSON.stringify(cache, null, 1));
      await sleep(1000);
    }
    const futAvg = Math.round(cache.avg[code].avg * 10) / 10;
    if (futAvg >= FUT_MID_LOW && futAvg < MIN_FUT_VOLUME) out.push({ code, name: e.name, avgLots, source: "futures-30-50", futAvg });
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const options = new Map<string, string>();
  let offline = false, daily = false, fetchOnly = false, listUniverse = false;
  const usage = "用法: (--stocks 5347,6269 | --universe futures|futures-all|volume300) [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--daily] [--win 0.2 | --win-return 0.2] [--offline] [--fetch-only] [--list-universe]";
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] === "--offline") { offline = true; i--; continue; }
    if (args[i] === "--daily") { daily = true; i--; continue; }
    if (args[i] === "--fetch-only") { fetchOnly = true; i--; continue; }
    if (args[i] === "--list-universe") { listUniverse = true; i--; continue; }
    if (!["--stocks", "--universe", "--from", "--to", "--win", "--win-return"].includes(args[i]) || !args[i + 1]) throw new Error(usage);
    options.set(args[i] === "--win-return" ? "--win" : args[i], args[i + 1]);
  }
  const universeName = options.get("--universe");
  if (universeName && !["futures", "futures-all", "volume300"].includes(universeName)) throw new Error("--universe 僅支援 futures / futures-all / volume300");
  const winReturn = options.has("--win") ? Number(options.get("--win")) : WIN_RETURN;
  if (!(winReturn >= 0 && winReturn < 5)) throw new Error("--win / --win-return 無效（非負報酬率，如 0.15）");
  const minObserved = daily ? MIN_OBSERVED_DAYS : MIN_OBSERVED_WEEKS;
  const today = iso(new Date(Date.now() + 8 * 3600_000));
  const currentMonday = mondayOf(today);
  // 星期五盤後即為完成週；其餘平日使用前一週。
  const taipeiHour = new Date(Date.now() + 8 * 3600_000).getUTCHours();
  const weekday = new Date(today).getUTCDay();
  const defaultTo = (weekday === 5 && taipeiHour >= 15) || weekday === 6 || weekday === 0 ? addDays(currentMonday, 4) : addDays(currentMonday, -3);
  const cacheFiles = (existsSync(resolve("data/cache")) ? readdirSync(resolve("data/cache")) : []).filter((s) => /^close-\d{8}\.json$/.test(s)).sort();
  // 週末／休市日的收盤快取是空物件 {}，不是交易日。
  const tradingFiles = daily ? cacheFiles.filter((f) => statSync(resolve("data/cache", f)).size > 2) : cacheFiles;
  const dailyTo = daily ? dailyDates(tradingFiles, "0000-01-01", today).at(-1) : undefined;
  if (daily && !options.has("--to") && !dailyTo) throw new Error("缺少今日以前的收盤快取");
  const start = dateArg(options.get("--from") ?? "2022-06-06");
  const from = daily ? start : mondayOf(start);
  const to = dateArg(options.get("--to") ?? (daily ? dailyTo! : defaultTo));
  if (to > today || from > to) throw new Error("日期區間無效或在未來");
  let universeInfo: UniverseEntry[] | null = null;
  let stocks: string[];
  if (options.has("--stocks")) stocks = [...new Set(options.get("--stocks")!.split(","))];
  else if (universeName === "volume300") {
    universeInfo = await volumeUniverse(to);
    stocks = universeInfo.map((e) => e.code);
  } else if (universeName === "futures-all") stocks = [...new Set(futuresAllUniverse())];
  else if (universeName === "futures") stocks = [...new Set(futuresUniverse())];
  else stocks = [];
  if (!stocks.length || !stocks.every((s) => /^\d{4,6}$/.test(s))) throw new Error("請指定 --stocks 或 --universe");
  if (universeName) {
    mkdirSync(resolve("data/broker-scan-universe"), { recursive: true });
    const file = resolve("data/broker-scan-universe", `${universeName}-${to}.json`);
    writeFileSync(file, JSON.stringify({ universe: universeName, to, generatedAt: new Date().toISOString(), minAvgLots: universeName === "volume300" ? MIN_AVG_LOTS : null,
      count: stocks.length, codes: stocks, stocks: universeInfo ?? undefined }, null, 1));
    const bySource = universeInfo ? ` (no-futures ${universeInfo.filter((e) => e.source === "no-futures").length}，futures-30-50 ${universeInfo.filter((e) => e.source === "futures-30-50").length})` : "";
    console.log(`[scan] universe ${universeName} ${stocks.length} 檔${bySource} → ${file}`);
  }
  if (listUniverse) { console.log(`[scan] universe 數量 ${stocks.length}`); return; }
  const mondays: string[] = daily ? dailyDates(tradingFiles, from, to) : [];
  if (!daily) {
    for (let d = from; d <= to; d = addDays(d, 7)) mondays.push(d);
    if (to !== addDays(mondays.at(-1)!, 4)) throw new Error("--to 請指定星期五（週榜以完整週區間查詢）");
  }
  const root = resolve("data/broker-scan");
  mkdirSync(root, { recursive: true });
  const brokerNames = fetchOnly ? new Map<string, string>() : await loadBrokerNames(root, offline);
  const weeklyPrices = new Map<string, Map<string, Price>>();
  const latest = new Map<string, { date: string; close: number }>();
  const stockNames = new Map<string, string>();
  const days = new Map<string, Record<string, number>>();
  if (!fetchOnly) {
    const wanted = new Set(stocks);
    const wide = wideDates().filter((d) => d >= from && d <= to);
    const wideSet = new Set(wide);
    for (const date of wide) {
      const closes: Record<string, number> = {};
      for (const r of readWide(date)) {
        if (!wanted.has(r.code)) continue;
        stockNames.set(r.code, r.name);
        if (Number.isFinite(r.close) && r.close! > 0) closes[r.code] = r.close!;
      }
      days.set(date, closes);
      for (const stock of stocks) if (closes[stock]) latest.set(stock, { date, close: closes[stock] });
    }
    const fallback: [string, Record<string, number>][] = [];
    for (const file of cacheFiles) {
      const digits = file.slice(6, 14);
      const date = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6)}`;
      if (date < from || date > to || wideSet.has(date)) continue;
      fallback.push([date, JSON.parse(readFileSync(resolve("data/cache", file), "utf8"))]);
    }
    for (const [date, closes] of fallback) days.set(date, closes);
    for (const [date, closes] of [...days].sort((a, b) => a[0].localeCompare(b[0])))
      for (const stock of stocks) if (Number.isFinite(closes[stock]) && closes[stock] > 0 && (!latest.get(stock) || latest.get(stock)!.date <= date)) latest.set(stock, { date, close: closes[stock] });
    for (const stock of stocks) {
      const prices = new Map<string, Price>();
      for (const monday of mondays) {
        const closes = Array.from({ length: daily ? 1 : 5 }, (_, i) => days.get(addDays(monday, i))?.[stock]).filter((n): n is number => Number.isFinite(n) && n > 0);
        prices.set(monday, { mean: closes.length ? closes.reduce((a, b) => a + b, 0) / closes.length : null, days: closes.length });
      }
      weeklyPrices.set(stock, prices);
    }
  }
  const tasks = stocks.flatMap((stock) => mondays.map((monday) => ({ stock, monday })));
  const results = new Map<string, Week>();
  const failures: string[] = [];
  const skipped = new Set<string>();
  const startedAt = Date.now();
  let next = 0, cached = 0, fetched = 0, done = 0;
  console.log(`[scan] universe ${stocks.length} 檔 ${from}~${to}，${mondays.length} ${daily ? "日" : "週"}／${tasks.length} 請求，${E01_HOSTS.length} hosts；價格讀寬表快取（缺日用 data/cache）${fetchOnly ? "（--fetch-only 只抓原始榜單）" : ""}`);
  const progress = () => {
    const elapsed = (Date.now() - startedAt) / 1000;
    const eta = done ? Math.ceil(elapsed / done * (tasks.length - done) / 60) : "?";
    console.log(`[scan] ${done}/${tasks.length}，快取 ${cached}，新抓 ${fetched}，失敗 ${failures.length}，ETA ${eta} 分`);
  };
  const heartbeat = setInterval(progress, 30_000);
  try {
    await Promise.all(E01_HOSTS.map(async (_, worker) => {
      while (next < tasks.length) {
        const { stock, monday } = tasks[next++];
        if (skipped.has(stock)) { done++; if (done % 200 === 0) progress(); continue; }
        const path = resolve(root, daily ? "raw-daily" : "raw", stock, `${monday}.json`);
        try {
          let week: Week;
          if (existsSync(path) && (daily || monday !== currentMonday || to <= defaultTo)) { week = JSON.parse(readFileSync(path, "utf8")); cached++; }
          else {
            if (offline) throw new Error(`離線快取缺漏 ${stock}/${monday}`);
            week = await fetchWeek(stock, monday, worker, daily ? monday : undefined);
            mkdirSync(resolve(root, daily ? "raw-daily" : "raw", stock), { recursive: true });
            writeFileSync(path, JSON.stringify(week, null, 2));
            fetched++;
          }
          results.set(`${stock}/${monday}`, week);
        } catch (error) {
          failures.push((error as Error).message);
          skipped.add(stock);
          console.warn(`[scan] 跳過 ${stock}（保留成功快取）: ${failures.at(-1)}`);
        }
        done++;
        if (done % 200 === 0) progress();
      }
    }));
  } finally { clearInterval(heartbeat); }
  if (fetchOnly) {
    console.log(`\n[scan] --fetch-only 完成：快取 ${cached}，新抓 ${fetched}，失敗 ${failures.length}${skipped.size ? `；跳過 ${[...skipped].join(",")}` : ""}`);
    return;
  }
  const futuresListPath = resolve("data/stock-futures-list.json"), marketPath = resolve("data/market-latest.json");
  const dailyNames: Record<string, { name: string }> = !daily ? {} : {
    ...(existsSync(marketPath) ? JSON.parse(readFileSync(marketPath, "utf8")).stockMap ?? {} : {}),
    ...(existsSync(futuresListPath) ? JSON.parse(readFileSync(futuresListPath, "utf8")).stocks ?? {} : {}),
  };
  const output = stocks.filter((stock) => !skipped.has(stock)).map((stock) => {
    const weeks = mondays.map((m) => results.get(`${stock}/${m}`)!);
    const prices = weeklyPrices.get(stock)!;
    const mark = latest.get(stock)?.close ?? null;
    const { identities, filteredReasons, unresolvedNames, branches } = gradeBranches(weeks, prices, mark, brokerNames, { minObserved, winReturn });
    const sorted = (list: string) => branches.filter((b) => b.list === list).sort((a, b) => b.pnl - a.pnl || a.displayCode.localeCompare(b.displayCode));
    // B / holding 仍由 gradeBranches 計算，但依使用者決定（2026-12-16）不輸出，只保留 A（≥2 勝）。
    const A = sorted("A");
    const B = daily ? sorted("B") : [], holding = daily ? sorted("holding") : []; // daily 沿用 upstream 契約輸出 B / holding
    const filtered = Object.values(filteredReasons).reduce((sum, n) => sum + n, 0);
    const flag = (list: typeof A) => { const n = list.filter((b) => b.bigLoss.count > 0).length; return n ? `⚠虧≥20%×${n}` : ""; };
    const top = (list: typeof A) => list[0] ? `${list[0].name}(${list[0].displayCode}) ${list[0].pnl.toFixed(2)}億${list[0].bigLoss.count ? ` ⚠虧≥20%×${list[0].bigLoss.count}` : ""}` : "—";
    console.log(`[${stock}] ${identities.size} 分點 filtered ${filtered}；A ${A.length}${flag(A)} #1 ${top(A)}${daily ? `；B ${B.length}；holding ${holding.length}` : ""}${unresolvedNames.length ? `；名單無名稱 ${unresolvedNames.join(",")}` : ""}`);
    const stockName = stockNames.get(stock) ?? universeInfo?.find((e) => e.code === stock)?.name ?? (daily ? dailyNames[stock]?.name : undefined) ?? "";
    return { stock, stockName, weekCount: weeks.length, filtered, filteredReasons, unresolvedNames,
      emptyRankingWeeks: weeks.filter((w) => !w.branches.length).map((w) => w.monday),
      missingPriceWeeks: mondays.filter((m) => prices.get(m)!.mean === null), latestClose: latest.get(stock) ?? null, A, ...(daily ? { B, holding } : {}) };
  });
  const listOrder: Record<string, number> = { A: 0, B: 1, holding: 2 };
  const candidates = output.flatMap((s) => (daily ? [...s.A, ...s.B, ...s.holding] : s.A).map((b) => ({ stock: s.stock, stockName: s.stockName, ...b })))
    .sort((a, b) => (listOrder[a.list] - listOrder[b.list]) || b.pnl - a.pnl || a.stock.localeCompare(b.stock) || a.displayCode.localeCompare(b.displayCode));
  writeFileSync(resolve(root, `candidates-${daily ? "daily-" : ""}${to}.json`), JSON.stringify(candidates, null, 2));
  const path = resolve(root, `winners-${daily ? "daily-" : ""}${to}.json`);
  const thresholds = daily
    ? { MIN_FUT_VOLUME, MIN_DIRECTIONALITY, mode: "daily", minObserved, winReturn }
    : { MIN_FUT_VOLUME, WIN_RETURN: winReturn, BIG_LOSS, MIN_AVG_LOTS: universeName === "volume300" ? MIN_AVG_LOTS : null, MIN_OBSERVED_WEEKS, MIN_DIRECTIONALITY };
  writeFileSync(path, JSON.stringify({ from, to, generatedAt: new Date().toISOString(), skippedStocks: [...skipped], thresholds, pnlUnit: "億 NT$ (episodes: NT$)",
    caveats: [daily ? "日榜前15名截斷；缺席日以未知零量計，非實際無交易" : "週榜前15名截斷；缺席週以未知零量計，非實際無交易", daily ? "價格讀寬表快取（缺日用 data/cache）當日收盤價，未還原除權息" : "價格讀寬表快取（缺日用 data/cache）；週均價可能只有部分交易日，未還原除權息", "期初部位未知；半渡結束忽略殘餘；開放段以最新快取收盤價估算"], stocks: output }, null, 2));
  console.log(`\n[scan] 完成：快取 ${cached}，新抓 ${fetched}；${path}`);
  console.log(daily ? "[scan] 跨股 top 30（依 A/B/holding、損益）" : "[scan] 跨股 top 30（僅 A；依損益）");
  for (const b of candidates.slice(0, 30)) console.log(`  ${b.list} ${b.stock} ${b.stockName} ${b.name}(${b.displayCode}) D=${b.D.toFixed(3)} ${b.wins}勝 ${b.pnl.toFixed(2)}億${b.bigLoss.count ? ` ⚠虧≥20%×${b.bigLoss.count}` : ""}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error("[scan] failed:", error); process.exitCode = 1; });
}
