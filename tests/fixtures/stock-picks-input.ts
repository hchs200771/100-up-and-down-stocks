/**
 * 選股池的合成輸入：固定種子產生 80 檔股票、70 個交易日，寫進指定目錄。
 * 全部是假資料。只用整數亂數與四則運算，換機器結果也一樣。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const TRADING_DATE = "2026-12-23";
const STOCKS = 80;
const DAYS = 70;

export function rng(seed: number) {
  let state = seed;
  return () => (state = (state * 48271) % 2147483647) / 2147483647;
}

export function writeStockPicksInput(root: string, { days = DAYS } = {}) {
  const rand = rng(20261223);
  const chance = (p: number) => rand() < p;
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const range = (lo: number, hi: number) => +(lo + rand() * (hi - lo)).toFixed(4);
  const save = (path: string, value: unknown) => {
    const full = join(root, "data", path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, JSON.stringify(value));
  };

  const codes = Array.from({ length: STOCKS }, (_, i) => String(1101 + i * 7));
  const name = (code: string) => `測試${code}`;
  const label = (code: string) => `${name(code)}(${code})`;

  // 日期只需要能排序，週末略過
  const dates: string[] = [];
  for (let t = Date.parse(`${TRADING_DATE}T00:00:00Z`); dates.length < days; t -= 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) dates.unshift(d.toISOString().slice(0, 10));
  }
  const price = new Map(codes.map((c, i) => [c, i === 0 ? 7 : range(12, 900)]));
  const drift = new Map(codes.map((c) => [c, range(-0.008, 0.016)]));
  // 最後幾檔是新上市，歷史不足 60／20 天
  const listedFrom = new Map(codes.map((c, i) => [c, i >= 77 ? days - 15 : i >= 73 ? days - 40 : 0]));
  let closeMap: Record<string, number> = {};
  dates.forEach((date, i) => {
    closeMap = {};
    for (const c of codes) {
      const next = price.get(c)! * (1 + drift.get(c)! + (rand() - 0.5) * 0.04);
      price.set(c, next);
      if (i >= listedFrom.get(c)!) closeMap[c] = +next.toFixed(2);
    }
    save(`price-history/${date}.json`, closeMap);
  });

  const channel = (p: number) => {
    const significantBuy = chance(p);
    return { zScore: significantBuy ? range(2, 5) : range(-2, 2), capitalRatio: range(0.2, 1), significantBuy };
  };
  const stockMap = Object.fromEntries(codes.map((c) => {
    const foreignNet = Math.floor(range(-3000, 5000)), trustNet = Math.floor(range(-500, 900));
    return [c, {
      name: name(c), pct: `${range(-9, 9.9).toFixed(2)}%`,
      dayTradeRatio: chance(0.1) ? null : range(5, 60),
      flags: { attention: chance(0.1), disposition: chance(0.08), lowLiquidity: chance(0.1) },
      chips: chance(0.1) ? null : {
        foreignNet, trustNet, dealerNet: 0, totalNet: foreignNet + trustNet, foreignBuyStreak: Math.floor(rand() * 8),
        strength: { foreign: channel(0.3), trust: channel(0.25), total: channel(0.25) },
      },
    }];
  }));
  const moves = codes.map((c) => ({ code: c, name: name(c), pct: parseFloat(stockMap[c].pct), close: closeMap[c] }))
    .sort((a, b) => b.pct - a.pct);
  save("market-latest.json", { tradingDate: TRADING_DATE, closeMap, stockMap, gainers: moves.slice(0, 40), losers: moves.slice(-10) });

  const group = (category: string, stage: string, entryAction: string, from: number) =>
    ({ category, stage, entryAction, stocks: codes.slice(from, from + 8).map(label) });
  save("analysis-latest.json", {
    date: TRADING_DATE,
    gainers: [
      group("族群甲", "啟動", "核心加碼", 2), group("族群乙", "擴散", "標準持有", 12), group("族群丙", "連3日+", "標準持有", 22),
      group("族群丁", "", "觀察不追", 32), group("族群戊", "末升", "不碰減碼", 42),
    ],
    losers: [group("弱勢族群", "", "", 66)],
  });
  const sectors = ["產業一", "產業二", "產業三", "產業四", "產業五"];
  save("sector-baskets.json", {
    baskets: sectors.map((canonical, s) => ({ canonical, members: codes.filter((_, i) => i % 6 === s).map((c) => [c, name(c)]) })),
  });
  save("tw-rrg-alerts.json", {
    asOf: TRADING_DATE, regime: [{ kind: "測試警告", note: "合成資料" }],
    quadrants: { 領先: ["產業一"], 改善: ["產業二"], 弱化: ["產業三"], 落後: ["產業四"] },
    sectorStrength: [
      { sector: "產業一", tier: "主流", streakDays: 20 }, { sector: "產業二", tier: "主流", streakDays: 3 }, { sector: "產業三", tier: "弱勢", streakDays: 5 },
    ],
  });
  const tdccRows = (p: number) => codes.filter(() => chance(p))
    .map((code) => ({ code, name: name(code), score: range(1, 9), dCum: range(0.2, 4), streak: 1 + Math.floor(rand() * 4), aboveMa20: chance(0.5) }));
  save("tdcc-divergence-latest.json", {
    curWeek: "20261218",
    views: [{ key: "diverge", byCutoff: { 400: tdccRows(0.2), 1000: tdccRows(0.1) } }, { key: "converge", byCutoff: { 400: tdccRows(0.2) } }],
  });
  save("cb-pledge-latest.json", {
    isoWeek: "2026-W52", boardDate: TRADING_DATE,
    candidates: codes.filter(() => chance(0.2)).map((code) => ({ code, name: name(code), score: Math.floor(rand() * 100), flags: ["CB"], pledgeRatio: range(0, 80), vsConversionPct: null })),
  });
  const revenue = (code: string) => {
    const core = chance(0.6);
    return {
      code, name: name(code), tier: core ? "核心" : null, momentum: chance(0.5), yoy: range(0.2, 2), streak: 3, flags: ["連3月成長"],
      ttmYoy: chance(0.15) ? null : range(-0.15, 0.4), marginQuarter: "2026Q3", margin: 0.3,
      marginQoq: chance(0.15) ? null : range(-0.05, 0.05), marginHigh4: chance(0.4), price: { aboveMa20: chance(0.7), r20: range(-0.1, 0.3) },
    };
  };
  save("revenue-momentum-latest.json", { month: "2026-11", partial: true, entries: codes.slice(0, 50).map(revenue) });
  save("revenue-momentum-history/2026-10.json", { month: "2026-10", entries: codes.slice(40, 76).map(revenue) });
  save("revenue-history/2026-11.json", { stocks: Object.fromEntries(codes.slice(0, 55).map((c) => [c, {}])) });
  save("taiex-trend-latest.json", { tradingDate: TRADING_DATE, level: 3 });
}
