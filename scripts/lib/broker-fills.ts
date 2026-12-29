/**
 * 贏家分點頁的價格面：近 10 日股價、當日均價，以及分點自己的買賣均價。
 * 分點均價 = e01 分點日榜的買賣金額（千元，只列買賣超金額前 50 名）÷ 個股分點明細的買賣張數；沒進榜就沒有均價，不推估。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";

/** 價格單位元、volume 單位股、money 單位元 */
export type DayBar = { open: number; high: number; low: number; close: number; volume: number; money: number };
/** 買賣張數與均價（元）；均價查不到為 null */
export type DayFill = { buy: number; sell: number; buyAvg: number | null; sellAvg: number | null };

const num = (s: string) => Number(s.replace(/,/g, ""));

/** zco0 明細表：日期、買進、賣出、總額、買賣超（張）。 */
export function parseDailyLots(html: string): Map<string, [number, number]> {
  const rows = html.matchAll(/<td[^>]*>(\d{4})\/(\d{2})\/(\d{2})<\/td>\s*<td[^>]*>([\d,]+)<\/td>\s*<td[^>]*>([\d,]+)<\/td>/gi);
  return new Map([...rows].map((m) => [`${m[1]}-${m[2]}-${m[3]}`, [num(m[4]), num(m[5])]]));
}

/** zgb0（c=B）分點日榜：股票 → [買進金額, 賣出金額]（千元）。日期不符視為沒資料。 */
export function parseBranchAmounts(html: string, date: string): Record<string, [number, number]> | null {
  if (html.match(/資料日期：(\d{8})/)?.[1] !== date.replaceAll("-", "")) return null;
  const rows = html.matchAll(/GenLink2stk\('(?:AS|AT)?(\w+)','[^']*'\);[^<]*<\/script>\s*<\/td>\s*<td[^>]*>([\d,]+)<\/td>\s*<td[^>]*>([\d,]+)<\/td>/gi);
  return Object.fromEntries([...rows].map((m) => [m[1], [num(m[2]), num(m[3])]]));
}

export function toFill([buy, sell]: [number, number], amounts: [number, number] | undefined): DayFill {
  const avg = (amount: number | undefined, lots: number) => amount && lots ? Math.round(amount / lots * 100) / 100 : null;
  return { buy, sell, buyAvg: avg(amounts?.[0], buy), sellAvg: avg(amounts?.[1], sell) };
}

export const vwap = (bars: DayBar[]): number | null => {
  const volume = bars.reduce((sum, b) => sum + b.volume, 0);
  return volume ? bars.reduce((sum, b) => sum + b.money, 0) / volume : null;
};

/**
 * 成交均價在當日高低區間的位置（0＝最低、100＝最高）。
 * 張數四捨五入到整張，小單均價誤差大；誤差超過區間 15% 就回傳 null，不硬說買在哪裡。
 */
export function rangePosition(price: number, lots: number, bar: DayBar): number | null {
  const range = bar.high - bar.low;
  if (!(range > 0) || !(lots > 0) || price * 0.5 / lots > range * 0.15) return null;
  return Math.round(Math.max(0, Math.min(1, (price - bar.low) / range)) * 100);
}

/** 上市或上櫃任一邊沒有行情檔的日期。 */
export const missingBarDates = (dates: string[], dir = resolve("data/backtest/wide/daily")): string[] =>
  dates.filter((date) => ["twse", "tpex"].some((market) => !existsSync(resolve(dir, market, `${date}.json.gz`))));

/** 全市場寬表（update-wide-market-daily.sh 產出）；沒有當天檔案就回傳空的，圖上那天不畫股價。 */
export function loadBars(date: string, codes: Set<string>, dir = resolve("data/backtest/wide/daily")): Record<string, DayBar> {
  const out: Record<string, DayBar> = {};
  for (const market of ["twse", "tpex"]) {
    const path = resolve(dir, market, `${date}.json.gz`);
    if (!existsSync(path)) continue;
    for (const { code, open, high, low, close, volume, money } of JSON.parse(gunzipSync(readFileSync(path)).toString("utf8")).rows) {
      if (codes.has(code) && [open, high, low, close, volume, money].every((n) => typeof n === "number")) out[code] = { open, high, low, close, volume, money };
    }
  }
  return out;
}

/** 已發行股數：集保最新一期最大一級的「股數 ÷ 占比」。 */
export function loadShares(codes: Set<string>, dir = resolve("data/tdcc-history")): Record<string, number> {
  const file = existsSync(dir) ? readdirSync(dir).filter((f) => /^\d{8}\.json$/.test(f)).sort().at(-1) : undefined;
  if (!file) return {};
  const stocks = JSON.parse(readFileSync(resolve(dir, file), "utf8")).stocks as Record<string, { lv?: Record<string, [number, number, number]> }>;
  const out: Record<string, number> = {};
  for (const code of codes) {
    const top = Object.values(stocks[code]?.lv ?? {}).sort((a, b) => b[0] - a[0])[0];
    if (top?.[0] > 0) out[code] = top[2] / top[0] * 100;
  }
  return out;
}

/** 分點日榜快取在 data/cache（可重抓，不進版控）；空頁不存。 */
export async function branchAmounts(brokerCode: string, brokerHq: string, date: string, fetchPage: (path: string) => Promise<string>, dir = resolve("data/cache/broker-amounts")) {
  const path = resolve(dir, `${date}-${brokerCode}.json`);
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8")) as Record<string, [number, number]>;
  const amounts = parseBranchAmounts(await fetchPage(`/z/zg/zgb/zgb0.djhtm?a=${brokerHq}&b=${brokerCode}&c=B&e=${date}&f=${date}`), date);
  if (amounts && Object.keys(amounts).length) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify(amounts));
  }
  return amounts ?? {};
}
