/**
 * 精簡版每日行情 data/daily-quotes/YYYY-MM-DD.json：{ 代號: [收盤, 成交股數] }，隨網站推上 GitHub。
 * 全市場寬表（data/backtest/wide）太大不進版控，換電腦時靠這份算出一樣的均量與門檻。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { WideRow } from "../scan-winner-brokers";

export type DailyQuotes = Record<string, [number | null, number | null]>;
const DIR = resolve("data/daily-quotes");

export const toQuotes = (rows: WideRow[]): DailyQuotes => Object.fromEntries(rows
  .filter((r) => /^[1-9]\d{3}$/.test(r.code)).map((r) => [r.code, [r.close ?? null, r.volume ?? null]]));

export function quoteDates(dir = DIR): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map((f) => f.slice(0, 10)).sort() : [];
}

/** 寬表有的以寬表為準，缺的股票（或整天）用精簡檔補。 */
export function mergeQuotes(rows: WideRow[], date: string, dir = DIR): WideRow[] {
  const path = resolve(dir, `${date}.json`);
  if (!existsSync(path)) return rows;
  const seen = new Set(rows.map((r) => r.code));
  const quotes: DailyQuotes = JSON.parse(readFileSync(path, "utf8"));
  return [...rows, ...Object.entries(quotes).filter(([code]) => !seen.has(code))
    .map(([code, [close, volume]]) => ({ code, name: "", close, volume }) as WideRow)];
}

export function writeQuotes(date: string, rows: WideRow[], dir = DIR): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, `${date}.json`), JSON.stringify(toQuotes(rows)));
}
