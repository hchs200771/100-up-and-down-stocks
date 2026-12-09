import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  computeCot, computeMomentum, computeWatchShares, CONTRACTS, COT_CONTRACTS, cotRelease, shiftDay, summarizeWatch,
  usClock, usSessionOffset, windowPercentile, yearsBefore,
  type Contract, type CotPosition, type CotRow, type FinraVolume, type Source, type WatchSnapshot,
} from "./lib/hedge-fund-watch";
import { buildHedgeFundWatchPage } from "./lib/hedge-fund-watch-page";

async function request(url: string) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(10_000),
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} (${new URL(url).hostname})`);
  return response;
}

interface YahooChart {
  chart?: { result?: {
    meta?: { symbol?: string; dataGranularity?: string };
    timestamp?: number[];
    indicators?: { adjclose?: { adjclose?: (number | null)[] }[] };
  }[] };
}

async function yahooCloses(symbol: string, asOf: string) {
  // Warm up the three-year reference before alarms that can carry into the two-year window.
  const from = shiftDay(yearsBefore(asOf, 5), -120);
  const query = new URLSearchParams({
    interval: "1d", period1: String(Date.parse(from) / 1000),
    period2: String(Date.parse(shiftDay(asOf, 1)) / 1000),
  });
  const errors: string[] = [];
  for (const host of ["query1", "query2"]) {
    try {
      const response = await request(`https://${host}.finance.yahoo.com/v8/finance/chart/${symbol}?${query}`);
      const payload: YahooChart = await response.json();
      const data = payload.chart?.result?.[0];
      const stamps = data?.timestamp;
      const closes = data?.indicators?.adjclose?.[0]?.adjclose;
      if (data?.meta?.symbol !== symbol || data.meta.dataGranularity !== "1d"
        || !stamps?.length || stamps.length !== closes?.length) throw new Error("Incomplete Yahoo chart");
      const rows = stamps.map((stamp, i) => ({ date: usClock(new Date(stamp * 1000)).day, close: closes[i] }))
        .filter(({ date }) => date <= asOf);
      if (rows[0]?.date > shiftDay(from, 7) || rows.at(-1)?.date !== asOf
        || rows.some(({ date, close }, i) => !Number.isFinite(close) || close <= 0 || (i > 0 && date <= rows[i - 1].date))) {
        throw new Error(`Missing or invalid ${symbol} adjusted closes through ${asOf}`);
      }
      return rows;
    } catch (error) {
      errors.push(String(error));
    }
  }
  throw new Error(errors.join(" / "));
}

async function fetchMomentum(asOf: string) {
  const [mtum, spy] = await Promise.all([yahooCloses("MTUM", asOf), yahooCloses("SPY", asOf)]);
  if (mtum.length !== spy.length || mtum.some(({ date }, i) => date !== spy[i].date)) {
    throw new Error("MTUM and SPY have different trading dates");
  }
  return computeMomentum(mtum.map(({ date, close }, i) => ({ date, mtum: close, spy: spy[i].close })));
}

const CFTC = "https://publicreporting.cftc.gov/resource/gpe5-46if.json";
const REPORT_DATE = "report_date_as_yyyy_mm_dd";

async function fetchCot(contract: Contract, clock: ReturnType<typeof usClock>) {
  const { code, aliases } = COT_CONTRACTS[contract];
  const exchange = contract === "VIX" ? "CBOE FUTURES EXCHANGE" : "CHICAGO MERCANTILE EXCHANGE";
  const names = aliases.map((alias) => `${alias} - ${exchange}`);
  // Three years of chart points need their own trailing three years of input.
  const from = shiftDay(yearsBefore(clock.day, 6), -35);
  const query = new URLSearchParams({
    $select: `${REPORT_DATE},market_and_exchange_names,cftc_contract_market_code,lev_money_positions_long,lev_money_positions_short,open_interest_all`,
    $where: `cftc_contract_market_code = '${code}' AND ${REPORT_DATE} BETWEEN '${from}T00:00:00' AND '${clock.day}T00:00:00'`,
    $order: `${REPORT_DATE} ASC`, $limit: "500",
  });
  const payload: Record<string, string>[] = await (await request(`${CFTC}?${query}`)).json();
  if (!Array.isArray(payload) || !payload.length || payload.length >= 500) throw new Error("Incomplete CFTC response");
  const isReleased = (date: string) => date < clock.day || (date === clock.day && clock.time >= "15:30");
  const rows: CotRow[] = [];
  for (const item of payload) {
    const date = item[REPORT_DATE]?.slice(0, 10);
    const long = Number(item.lev_money_positions_long);
    const short = Number(item.lev_money_positions_short);
    const openInterest = Number(item.open_interest_all);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))
      || item.cftc_contract_market_code !== code || !names.includes(item.market_and_exchange_names)
      || ![long, short, openInterest].every(Number.isSafeInteger)
      || Math.min(long, short) < 0 || openInterest <= 0 || Math.max(long, short) > openInterest) {
      throw new Error(`Invalid CFTC ${contract} row`);
    }
    if (!isReleased(cotRelease(date))) continue;
    if (rows.length && rows.at(-1).date >= date) throw new Error(`Duplicate or out-of-order CFTC ${contract} date`);
    rows.push({ date, long, short, openInterest });
  }
  if (rows.length < 156 || rows[0].date > shiftDay(from, 14)) throw new Error(`Incomplete CFTC ${contract} history`);
  const value = computeCot(rows);
  // A missing weekly publication can be a holiday or backlog. Preserve the newest
  // published data and flag an extended gap instead of guessing unpublished values.
  return { value, stale: value.releaseDate < shiftDay(clock.day, -9) };
}

const FINRA = "https://cdn.finra.org/equity/regsho/daily/CNMSshvol";

export function parseFinraVolume(contents: string, date: string) {
  const stamp = date.replaceAll("-", "");
  const lines = contents.trim().split(/\r?\n/);
  const header = lines.shift();
  const count = lines.pop();
  if (!header?.startsWith("Date|Symbol|ShortVolume|ShortExemptVolume|TotalVolume|")
    || count !== String(lines.length) || !lines.length) throw new Error(`Incomplete FINRA file for ${date}`);
  let short = 0;
  let total = 0;
  for (const line of lines) {
    const [tradeDate, symbol, shortRaw, , totalRaw] = line.split("|");
    const s = Number(shortRaw);
    const t = Number(totalRaw);
    if (tradeDate !== stamp || !symbol || !shortRaw || !totalRaw
      || !Number.isFinite(s) || !Number.isFinite(t) || s < 0 || t < s) {
      throw new Error(`Invalid FINRA trade volume for ${date}`);
    }
    short += s;
    total += t;
  }
  if (total <= 0) throw new Error(`Empty FINRA trade volume for ${date}`);
  return { date, ratioPct: 100 * short / total };
}

async function fetchFinra(asOf: string): Promise<Source<FinraVolume>> {
  const days = [asOf];
  while (days.length < 30) days.push(usSessionOffset(days.at(-1), -1));
  const available: ReturnType<typeof parseFinraVolume>[] = [];
  // Limit concurrency against the CDN, keeping newer sessions first.
  const failures: string[] = [];
  for (let i = 0; i < days.length; i += 6) {
    const batch = await Promise.allSettled(days.slice(i, i + 6).map(async (day) => {
      const response = await request(`${FINRA}${day.replaceAll("-", "")}.txt`);
      return parseFinraVolume(await response.text(), day);
    }));
    for (const [j, result] of batch.entries()) {
      if (result.status === "fulfilled") available.push(result.value);
      else failures.push(`${days[i + j]} ${result.reason}`);
    }
    if (i === 0 && failures.length === batch.length) throw new Error(failures[0]);
  }
  if (failures.length) console.warn(`[warn] FINRA ${failures.length} 日未取得，${failures[0]}`);
  const current = available[0];
  const last20 = available.slice(0, 20);
  const avg20Pct = last20.length === 20 ? last20.reduce((sum, row) => sum + row.ratioPct, 0) / 20 : null;
  return {
    stale: current.date !== asOf,
    value: { ...current, avg20Pct, days: available.length,
      percentile: windowPercentile(available.map(({ ratioPct }) => ratioPct), current.ratioPct) },
  };
}

function readPrevious(dir: string): WatchSnapshot | null {
  try {
    return JSON.parse(readFileSync(join(dir, "hedge-fund-watch-latest.json"), "utf8"));
  } catch {
    return null;
  }
}

async function keepLatest<T extends { date: string }>(
  name: string, fetchSource: () => Promise<Source<T>>, previous?: Source<T>,
): Promise<Source<T>> {
  try {
    const result = await fetchSource();
    if (previous?.value && (!result.value || previous.value.date > result.value.date)) {
      console.warn(`[warn] ${name} 回傳較舊資料，沿用 ${previous.value.date}`);
      return { value: previous.value, stale: true };
    }
    if (result.stale) console.warn(`[warn] ${name} 最新一期未取得`);
    return result;
  } catch (error) {
    const value = previous?.value ?? null;
    console.warn(`[warn] ${name} ${error}${value ? `，沿用 ${value.date}` : ""}`);
    return { value, stale: true };
  }
}

function replaceFile(path: string, contents: string) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, contents, "utf8");
  renameSync(temporary, path);
}

async function main() {
  const dir = "data";
  const now = new Date();
  const clock = usClock(now);
  const previous = readPrevious(dir);
  const [momentum, cotEntries, finra] = await Promise.all([
    keepLatest("MTUM/SPY", async () => ({ value: await fetchMomentum(clock.lastClose), stale: false }), previous?.momentum),
    Promise.all(CONTRACTS.map(async (contract) => {
      const source = await keepLatest(`CFTC ${contract}`, () => fetchCot(contract, clock), previous?.cot?.[contract]);
      return [contract, source] as const;
    })),
    keepLatest("FINRA", () => fetchFinra(clock.lastClose), previous?.finra),
  ]);
  const cot = Object.fromEntries(cotEntries) as Record<Contract, Source<CotPosition>>;
  const dates = [momentum.value?.date, finra.value?.date, ...Object.values(cot).map(({ value }) => value?.releaseDate)];
  const summary = summarizeWatch(momentum, cot, clock.lastClose);
  const levelShares = summary.incomplete ? null : computeWatchShares(momentum.value.sessionHistory, {
    ES: cot.ES.value.history, NQ: cot.NQ.value.history, VIX: cot.VIX.value.history,
  });
  const snapshot: WatchSnapshot = {
    generatedAt: now.toISOString(), asOf: dates.filter(Boolean).sort().at(-1) ?? "—",
    ...summary, levelShares: levelShares ?? previous?.levelShares ?? null, momentum, cot, finra,
  };
  const html = buildHedgeFundWatchPage(snapshot, join(dir, "backtest"));
  mkdirSync(dir, { recursive: true });
  replaceFile(join(dir, "hedge-fund-watch-latest.json"), JSON.stringify(snapshot, null, 2) + "\n");
  replaceFile(join(dir, "hedge-fund-watch.html"), html);
  console.log(`[hedge-fund-watch] ${snapshot.asOf} ${snapshot.status}${snapshot.lit.length ? `｜${snapshot.lit.join("、")}` : ""}${snapshot.incomplete ? "｜警示資料不完整" : ""}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error("[hedge-fund-watch]", error);
    process.exitCode = 1;
  });
}
