#!/usr/bin/env npx tsx
/**
 * 大盤趨勢：加權指數對 MA20／MA60 的位置，輸出 data/taiex-trend-latest.json，
 * 供 send-report.ts 的「大盤趨勢」區塊使用。
 *
 * 規則與判讀依據來自 docs/taiex-swing-results.md（2000～2026 回測）：
 *   - 月線規則：收盤站上 MA20 持有、跌破空手
 *   - 波段規則：MA20 > MA60 持有（黃金交叉），死亡交叉空手
 *   - 季節：11～4 月偏強；「11～4 月全抱、5～10 月只在 MA20>MA60」是事後挑出的組合，只做前瞻追蹤
 *
 * `--as-of YYYY-MM-DD`：只用該日（含）以前的資料，用來補跑舊日期的報告。
 *
 * 抱股水位（scripts/research-holding-level.py 回測）：站上 MA20、MA20>MA60、MA60 上揚、11～4 月，
 * 亮 k 個抱 k×25%（0 個空手）。2026-11-10 試過「≤1 個半倉、≥2 個全倉」，回撤太深已改回，
 * 換算在 send-report.ts 的 renderHoldingLevel。
 *
 * 資料：證交所 FMTQIK 每月一次請求，抓最近 13 個月（算 MA60、52 週高點，並往回找上一次交叉與水位變動）。
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { twIso, twNow } from "./lib/time";

const OUT = resolve(process.cwd(), "data/taiex-trend-latest.json");
const MONTHS = 13;

export interface TaiexTrend {
  tradingDate: string;
  generatedAt: string;
  close: number;
  ma20: number;
  ma60: number;
  /** 收盤相對 MA20／MA60 的乖離（%） */
  devMA20: number;
  devMA60: number;
  aboveMA20: boolean;
  ma20AboveMA60: boolean;
  /** MA20 比 5 個交易日前高 */
  ma20Rising: boolean;
  ma60Rising: boolean;
  /** 目前「站上／跌破月線」已連續幾個交易日 */
  ma20StreakDays: number;
  /** 上一次 MA20 與 MA60 交叉的日期（6 個月內找不到就是 null） */
  lastCrossDate: string | null;
  /** 11～4 月 */
  strongSeason: boolean;
  /** 前瞻追蹤：11～4 月全抱，5～10 月只在 MA20>MA60 時抱 */
  seasonComboHold: boolean;
  /** 抱股水位：四個條件亮幾個（0～4）；部位 = level ≤ 1 ? 50% : 100% */
  level: number;
  /** 前一個交易日的水位 */
  prevLevel: number;
  /** 目前水位從哪個交易日開始 */
  levelSince: string;
  /** 上一個不同水位（null = 13 個月內都沒變） */
  lastDifferentLevel: number | null;
  /** 漲跌幅（%）：1／5／20 個交易日 */
  chg1d: number;
  chg5d: number;
  chg20d: number;
  /** 52 週（約 245 個交易日，資料不足就用全部）最高收盤與距離（%） */
  high52w: number;
  fromHigh52w: number;
}

async function fetchMonth(yyyymm01: string): Promise<[string, number][]> {
  const url = `https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?response=json&date=${yyyymm01}`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`FMTQIK ${yyyymm01} HTTP ${res.status}`);
  const j = (await res.json()) as { stat: string; data?: string[][] };
  if (j.stat !== "OK" || !j.data) return [];
  return j.data.map((r) => {
    const [y, m, d] = r[0].split("/");
    return [`${Number(y) + 1911}-${m}-${d}`, Number(r[4].replace(/,/g, ""))] as [string, number];
  });
}

const avg = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length;

async function main() {
  const asOfArg = process.argv.indexOf("--as-of");
  const asOf = asOfArg > 0 ? process.argv[asOfArg + 1] : null;
  const now = asOf ? new Date(`${asOf}T00:00:00Z`) : twNow();
  const months: string[] = [];
  for (let k = MONTHS - 1; k >= 0; k--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1));
    months.push(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}01`);
  }
  const rows: [string, number][] = [];
  for (const m of months) {
    rows.push(...(await fetchMonth(m)));
    await new Promise((r) => setTimeout(r, 400)); // 證交所對連續請求很敏感
  }
  rows.sort((a, b) => a[0].localeCompare(b[0]));
  if (asOf) rows.splice(rows.findIndex((r) => r[0] > asOf) >>> 0);
  if (rows.length < 66) throw new Error(`只拿到 ${rows.length} 個交易日，不足以算 MA60`);

  const closes = rows.map((r) => r[1]);
  const ma = (n: number, end: number) => avg(closes.slice(end - n + 1, end + 1));
  const last = closes.length - 1;
  const ma20 = ma(20, last), ma60 = ma(60, last), close = closes[last];

  const above = (i: number) => closes[i] > ma(20, i);
  let streak = 0;
  for (let i = last; i >= 19 && above(i) === above(last); i--) streak++;

  let lastCrossDate: string | null = null;
  for (let i = last; i > 60; i--) {
    if ((ma(20, i) > ma(60, i)) !== (ma(20, i - 1) > ma(60, i - 1))) { lastCrossDate = rows[i][0]; break; }
  }

  const month = Number(rows[last][0].slice(5, 7));
  const strongSeason = month >= 11 || month <= 4;

  const levelAt = (i: number) => {
    const m = Number(rows[i][0].slice(5, 7));
    return [closes[i] > ma(20, i), ma(20, i) > ma(60, i), ma(60, i) > ma(60, i - 5), m >= 11 || m <= 4].filter(Boolean).length;
  };
  const level = levelAt(last);
  let since = last;
  while (since - 1 >= 65 && levelAt(since - 1) === level) since--;
  const lastDifferentLevel = since - 1 >= 65 ? levelAt(since - 1) : null;
  const pct = (a: number, b: number) => Math.round((a / b - 1) * 10000) / 100;
  const high52w = Math.max(...closes.slice(-245));
  const trend: TaiexTrend = {
    tradingDate: rows[last][0],
    generatedAt: twIso(),
    close,
    ma20: Math.round(ma20 * 100) / 100,
    ma60: Math.round(ma60 * 100) / 100,
    devMA20: Math.round((close / ma20 - 1) * 10000) / 100,
    devMA60: Math.round((close / ma60 - 1) * 10000) / 100,
    aboveMA20: close > ma20,
    ma20AboveMA60: ma20 > ma60,
    ma20Rising: ma20 > ma(20, last - 5),
    ma60Rising: ma60 > ma(60, last - 5),
    ma20StreakDays: streak,
    lastCrossDate,
    strongSeason,
    seasonComboHold: strongSeason || ma20 > ma60,
    level,
    prevLevel: levelAt(last - 1),
    levelSince: rows[since][0],
    lastDifferentLevel,
    chg1d: pct(close, closes[last - 1]),
    chg5d: pct(close, closes[last - 5]),
    chg20d: pct(close, closes[last - 20]),
    high52w,
    fromHigh52w: pct(close, high52w),
  };
  writeFileSync(OUT, JSON.stringify(trend, null, 2));
  console.log(`taiex-trend ${trend.tradingDate}: 收 ${close}，MA20 ${trend.ma20}（${trend.devMA20}%），MA60 ${trend.ma60}（${trend.devMA60}%），亮 ${level}/4（前一日 ${trend.prevLevel}/4，${trend.levelSince} 起）`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
