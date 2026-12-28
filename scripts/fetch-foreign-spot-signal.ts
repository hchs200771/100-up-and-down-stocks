import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface SpotDay { date: string; close: number; spot: number }
export const RULE = { lookback: 40, threshold: 1.5, cooldown: 20, sellDays: 2, stopLoss: -0.03, maxHold: 40, liveFrom: "2026-11-10", flowDefinition: "上市外資及陸資（不含外資自營商），元", execution: "觸發後下一交易日收盤進場；連賣或停損後下一交易日收盤出場；進場後第40交易日收盤到期" } as const;
export interface SpotEvent { date: string; side: "buy" | "sell"; ratio: number; spot: number }
export interface SpotTrade {
  eventDate: string; entryDate: string; entryPrice: number;
  exitDate: string; exitPrice: number; reason: string; holdingDays: number; returnPct: number; mode: "backtest" | "live";
}
export interface SpotPosition {
  status: "none" | "pending-entry" | "holding" | "pending-exit";
  eventDate?: string; entryDate?: string; entryPrice?: number; holdingDays?: number;
  returnPct?: number; sellStreak?: number; stopPrice?: number | null; reason?: string;
}
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s.length ? (s[Math.floor((s.length - 1) / 2)] + s[Math.floor(s.length / 2)]) / 2 : null; };
function summarize(trades: SpotTrade[]) {
  const v = trades.map(t => t.returnPct);
  return { n: v.length, winRate: v.length ? v.filter(x => x > 0).length / v.length * 100 : null, mean: v.length ? v.reduce((a, b) => a + b, 0) / v.length : null, median: median(v) };
}

/** Pure replay. The stop override is exclusively for comparison with the original no-stop study. */
export function calculateForeignSpotSignal(data: readonly SpotDay[], options: { stopLoss?: number | null } = {}) {
  if (!data.length) throw new Error("foreign spot history is empty");
  const stopLoss = options.stopLoss === undefined ? RULE.stopLoss : options.stopLoss;
  const events: SpotEvent[] = [], trades: SpotTrade[] = [];
  const last = { buy: -10000, sell: -10000 };
  let position: SpotPosition = { status: "none" }, entryIndex = -1, sellStreak = 0;
  let today = { spot: 0, spotYi: 0, buyRatio: null as number | null, sellRatio: null as number | null, buyThresholdYi: null as number | null, sellThresholdYi: null as number | null, buyGapYi: null as number | null, sellGapYi: null as number | null, buyCandidate: false, sellCandidate: false, buyTriggered: false, sellTriggered: false, buyCooldownRemaining: 0, sellCooldownRemaining: 0 };
  for (let i = 0; i < data.length; i++) {
    const r = data[i];
    if (!Number.isFinite(r.close) || r.close <= 0 || !Number.isFinite(r.spot) || (i && r.date <= data[i - 1].date)) throw new Error(`Invalid history at ${r.date}`);
    sellStreak = r.spot < 0 ? sellStreak + 1 : 0;
    // Execute yesterday's decisions at today's close before making any new decision.
    if (position.status === "pending-exit") {
      trades.push({ eventDate: position.eventDate!, entryDate: position.entryDate!, entryPrice: position.entryPrice!, exitDate: r.date, exitPrice: r.close, reason: position.reason!, holdingDays: i - entryIndex, returnPct: (r.close / position.entryPrice! - 1) * 100, mode: position.entryDate! >= RULE.liveFrom ? "live" : "backtest" });
      position = { status: "none" };
    } else if (position.status === "pending-entry") {
      entryIndex = i;
      position = { status: "holding", eventDate: position.eventDate, entryDate: r.date, entryPrice: r.close };
    }
    if (position.status === "holding") {
      position = { ...position, holdingDays: i - entryIndex, returnPct: (r.close / position.entryPrice! - 1) * 100, sellStreak, stopPrice: stopLoss === null ? null : position.entryPrice! * (1 + stopLoss) };
      if (i - entryIndex >= RULE.maxHold) {
        trades.push({ eventDate: position.eventDate!, entryDate: position.entryDate!, entryPrice: position.entryPrice!, exitDate: r.date, exitPrice: r.close, reason: "40日到期", holdingDays: i - entryIndex, returnPct: position.returnPct!, mode: position.entryDate! >= RULE.liveFrom ? "live" : "backtest" });
        position = { status: "none" };
      } else if (sellStreak >= RULE.sellDays || (stopLoss !== null && r.close <= position.stopPrice!)) {
        position = { ...position, status: "pending-exit", reason: sellStreak >= RULE.sellDays ? "外資連2日賣超" : "−3%停損" };
      }
    }
    const trailing = data.slice(Math.max(0, i - RULE.lookback), i);
    const buyMax = Math.max(0, ...trailing.map(x => x.spot));
    const sellMax = Math.max(0, ...trailing.map(x => -x.spot));
    const buyRatio = i >= RULE.lookback && buyMax > 0 ? Math.max(0, r.spot) / buyMax : null;
    const sellRatio = i >= RULE.lookback && sellMax > 0 ? Math.max(0, -r.spot) / sellMax : null;
    const buyCandidate = buyRatio !== null && buyRatio >= RULE.threshold;
    const sellCandidate = sellRatio !== null && sellRatio >= RULE.threshold;
    const buyTriggered = buyCandidate && i - last.buy > RULE.cooldown;
    const sellTriggered = sellCandidate && i - last.sell > RULE.cooldown;
    for (const side of ["buy", "sell"] as const) {
      if (side === "buy" ? buyTriggered : sellTriggered) {
        events.push({ date: r.date, side, ratio: (side === "buy" ? buyRatio : sellRatio)!, spot: r.spot }); last[side] = i;
      }
    }
    if (buyTriggered && position.status === "none") position = { status: "pending-entry", eventDate: r.date };
    today = { spot: r.spot, spotYi: r.spot / 1e8, buyRatio, sellRatio, buyThresholdYi: buyRatio === null ? null : buyMax * RULE.threshold / 1e8, sellThresholdYi: sellRatio === null ? null : sellMax * RULE.threshold / 1e8, buyGapYi: buyRatio === null ? null : Math.max(0, buyMax * RULE.threshold - r.spot) / 1e8, sellGapYi: sellRatio === null ? null : Math.max(0, sellMax * RULE.threshold + r.spot) / 1e8, buyCandidate, sellCandidate, buyTriggered, sellTriggered, buyCooldownRemaining: Math.max(0, RULE.cooldown + 1 - (i - last.buy)), sellCooldownRemaining: Math.max(0, RULE.cooldown + 1 - (i - last.sell)) };
  }
  return { tradingDate: data.at(-1)!.date, today, position, trades, events, summary: { backtest: summarize(trades.filter(t => t.mode === "backtest")), live: summarize(trades.filter(t => t.mode === "live")) } };
}
export type ForeignSpotReport = ReturnType<typeof calculateForeignSpotSignal> & { generatedAt: string; requestedTradingDate: string; stale: boolean; rule: typeof RULE };

const EXPECTED_DATES = "2019-06-19,2019-08-30,2020-04-14,2020-09-16,2021-07-22,2022-03-17,2022-11-09,2023-01-30,2023-09-14,2023-11-15,2024-01-19,2024-10-18,2026-04-08".split(",");
const EXPECTED_RETURNS = [-0.1, 1.8, 1.4, -0.6, -2.5, 1.6, 7, 2.3, -2.3, 1.1, 11.5, -0.8, 12.7];
export function compareResearch(data: SpotDay[]) {
  const trades = calculateForeignSpotSignal(data.filter(r => r.date <= "2026-11-05"), { stopLoss: null }).trades;
  const mismatches: string[] = [];
  if (trades.length !== 13) mismatches.push(`筆數 ${trades.length} != 13`);
  EXPECTED_DATES.forEach((date, i) => {
    const t = trades[i];
    if (!t || t.eventDate !== date || Number(t.returnPct.toFixed(1)) !== EXPECTED_RETURNS[i]) mismatches.push(`${date}: actual ${t?.eventDate} ${t?.returnPct.toFixed(1)}%, expected ${EXPECTED_RETURNS[i]}%`);
  });
  return { matched: !mismatches.length, n: trades.length, mismatches };
}

const num = (v: unknown) => Number(String(v ?? "").replace(/,/g, "").trim());
export function parseForeignSpot(json: any, date: string): number | null {
  if (json?.stat !== "OK" || String(json.date) !== date.replace(/-/g, "")) return null;
  const row = json.data?.find((r: unknown[]) => ["外資及陸資", "外資及陸資(不含外資自營商)", "外資及陸資（不含外資自營商）"].includes(String(r[0]).replace(/\s/g, "")));
  if (!row || String(row[3]).trim() === "") return null;
  const value = num(row[3]); return Number.isFinite(value) ? value : null;
}
export function parseIndexMonth(json: any): Map<string, number> {
  const out = new Map<string, number>();
  if (json?.stat !== "OK") return out;
  const column = json.fields?.findIndex((f: string) => f.includes("發行量加權股價指數"));
  if (!(column >= 0)) throw new Error("FMTQIK missing 發行量加權股價指數 column");
  for (const row of json.data ?? []) {
    const [y, m, d] = String(row[0]).split("/").map(Number), close = num(row[column]);
    if (y > 0 && m > 0 && d > 0 && close > 0) out.set(`${y + 1911}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`, close);
  }
  return out;
}

async function main() {
  const historyPath = resolve("data/foreign-spot-history.json");
  // 歷史檔進版控，換機器直接沿用；只有歷史檔不見時才回頭用回測種子（data/backtest，不進版控）。
  const seedPath = "data/backtest/foreign-spot-shock/daily.json";
  if (!existsSync(historyPath) && !existsSync(seedPath)) throw new Error("缺少 data/foreign-spot-history.json，請先 git pull 取回");
  const history: SpotDay[] = JSON.parse(readFileSync(existsSync(historyPath) ? historyPath : seedPath, "utf8")).map(({ date, close, spot }: SpotDay) => ({ date, close, spot }));
  const market = JSON.parse(readFileSync("data/market-latest.json", "utf8"));
  const requestedTradingDate = String(market.tradingDate ?? market.date ?? market.timestamp).replace(/\//g, "-").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedTradingDate)) throw new Error("market-latest missing trading date");
  let lastRequest = 0;
  const request = async (url: string) => {
    await new Promise(r => setTimeout(r, Math.max(0, 1100 - (Date.now() - lastRequest))));
    lastRequest = Date.now();
    const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  };
  const lastDate = history.at(-1)!.date;
  let blocked = false;
  // The official index calendar identifies holidays. Never compress a missing flow day.
  for (let month = lastDate.slice(0, 7); month <= requestedTradingDate.slice(0, 7);) {
    try {
      const prices = parseIndexMonth(await request(`https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date=${month.replace("-", "")}01&response=json`));
      if (!prices.size) throw new Error(`FMTQIK ${month} unavailable`);
      for (const [date, close] of [...prices].sort(([a], [b]) => a.localeCompare(b))) {
        if (date <= lastDate || date > requestedTradingDate) continue;
        try {
          const spot = parseForeignSpot(await request(`https://www.twse.com.tw/rwd/zh/fund/BFI82U?dayDate=${date.replace(/-/g, "")}&type=day&response=json`), date);
          if (spot === null) throw new Error("外資及陸資尚未公布或日期不符");
          history.push({ date, close, spot }); console.log(`[foreign-spot] 補齊 ${date}`);
        } catch (e) { console.warn(`[warn] foreign-spot ${date}: ${e}; 停在前一完整交易日，稍後重試`); blocked = true; break; }
      }
    } catch (e) { console.warn(`[warn] foreign-spot ${month}: ${e}`); blocked = true; }
    if (blocked) break;
    const [y, m] = month.split("-").map(Number); month = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}`;
  }
  const replay = calculateForeignSpotSignal(history.filter(r => r.date <= requestedTradingDate));
  const cutoff = new Date(`${replay.tradingDate}T00:00:00Z`); cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  const report: ForeignSpotReport = { generatedAt: new Date().toISOString(), requestedTradingDate, stale: replay.tradingDate !== requestedTradingDate, rule: RULE, ...replay, events: replay.events.filter(e => e.date >= cutoff.toISOString().slice(0, 10)) };
  writeFileSync(historyPath, JSON.stringify(history, null, 2) + "\n");
  writeFileSync("data/foreign-spot-signal-latest.json", JSON.stringify(report, null, 2) + "\n");
  const comparison = compareResearch(history);
  console.log(`[foreign-spot] 13筆比對（不加停損）: ${comparison.matched ? "PASS，事件日與報酬全部一致" : `FAIL: ${comparison.mismatches.join("; ")}；請檢查種子資料或成交時序，未調整規則`}`);
  const t = report.today;
  console.log(`[foreign-spot] ${report.tradingDate}${report.stale ? " stale" : ""}: ${t.spotYi.toFixed(2)}億，買 ${t.buyRatio?.toFixed(3) ?? "NA"}倍／賣 ${t.sellRatio?.toFixed(3) ?? "NA"}倍，距大買 ${t.buyGapYi?.toFixed(2)}億／大賣 ${t.sellGapYi?.toFixed(2)}億；觸發 buy=${t.buyTriggered} sell=${t.sellTriggered}；持倉 ${report.position.status}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(e => { console.error(e); process.exitCode = 1; });
