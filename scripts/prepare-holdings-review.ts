/** Build a compact, review-only holdings summary from local snapshots. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

type Obj = Record<string, any>;
type Input = { tech: Obj; chip: Obj; winners: Obj; broker: Obj };
const list = (value: unknown): Obj[] => Array.isArray(value) ? value : [];
const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const pct = (value: unknown): string | null => number(value) ? `${value >= 0 ? "+" : ""}${value.toFixed(1)}%` : null;
const flow = (value: unknown): string | null => number(value) ? value > 0 ? "買超" : value < 0 ? "賣超" : "持平" : null;
const alignment = (value: unknown, direction: string): string | null => !number(value) ? null : value === 0 ? "持平" : (value > 0) === (direction === "多") ? "同向" : "反向";

/** Preserve technical snapshot order and duplicates. Never expose chip quantities. */
export function prepareHoldingsReview(input: Input) {
  const date = input.tech.date;
  if (typeof date !== "string" || !date.trim()) throw new Error("缺少主交易日（holdings-tech date）");
  const chipDate = input.chip.date;
  const winnerDate = input.winners.tradingDate;
  const brokerDate = input.broker.tradingDate;
  const holdings = list(input.tech.holdings).map((tech) => {
    const techOk = tech.date === date;
    const chip = list(input.chip.items).find((row) => row.code === tech.code && row.direction === tech.direction);
    const chipOk = chipDate === date && !!chip;
    const pairs = new Map<string, Obj>();
    const merge = (name: unknown, fields: Obj) => {
      if (typeof name !== "string" || !name.trim()) return;
      const key = name.trim();
      pairs.set(key, { ...pairs.get(key), ...fields, broker: key });
    };
    if (chipOk) for (const pair of list(chip.brokers)) merge(pair.broker, pair);
    if (winnerDate === date) for (const action of list(input.winners.actions).filter((row) => row.stock === tech.code)) {
      merge(action.broker, { winnerTodayNet: action.net, grade: "A 級名單", geo: action.geo ?? null });
    }
    if (brokerDate === date) for (const watch of list(input.broker.items).filter((row) => row.stockCode === tech.code)) {
      const key = typeof watch.broker === "string" ? watch.broker.trim() : "";
      if (!pairs.has(key) && watch.triggered !== true) continue;
      const fields: Obj = { grade: watch.grade ?? pairs.get(key)?.grade ?? null, geo: watch.geo ?? pairs.get(key)?.geo ?? null };
      if (watch.status === "ok") {
        fields.todayNet = watch.net;
        fields.todayTriggered = watch.triggered;
        if ("net20" in watch) fields.net20 = watch.net20;
        if (Array.isArray(watch.recent5)) fields.recent5 = watch.recent5;
        if ("threshold" in watch) fields.threshold = watch.threshold;
        if ("direction" in watch) fields.direction = watch.direction;
        if (watch.lastTrigger) fields.latestTrigger = watch.lastTrigger;
      } else { fields.todayNet = null; fields.todayTriggered = null; }
      merge(watch.broker, fields);
    }
    const brokers = [...pairs.values()].map((pair) => {
      const trigger = pair.latestTrigger;
      const hasToday = Object.hasOwn(pair, "todayTriggered");
      const winnerToday = number(pair.winnerTodayNet);
      const todayNet = winnerToday ? pair.winnerTodayNet : hasToday ? pair.todayNet : trigger?.date === date ? trigger.net : null;
      const today = !number(todayNet) ? null : !winnerToday && hasToday && pair.todayTriggered === false ? "未觸發" : alignment(todayNet, tech.direction);
      const previous = list(pair.recent5).filter((row) => {
        if (typeof row.date !== "string" || row.date >= date || !number(row.net)) return false;
        if (row.triggered === true) return true;
        if (row.triggered === false || !number(pair.threshold) || pair.threshold <= 0) return false;
        if (pair.direction === "買超") return row.net >= pair.threshold;
        if (pair.direction === "賣超") return -row.net >= pair.threshold;
        return pair.direction === "雙向" && Math.abs(row.net) >= pair.threshold;
      });
      previous.sort((a, b) => b.date.localeCompare(a.date));
      const previousAlignment = previous.length ? alignment(previous[0].net, tech.direction) : null;
      const reversed = today === "反向" || ((today === null || today === "未觸發") && previousAlignment === "反向");
      const ma10Wrong = techOk && number(tech.ma10Pct) ? (tech.direction === "多" ? tech.ma10Pct < 0 : tech.ma10Pct > 0) : null;
      return { broker: pair.broker, grade: pair.grade ?? null, geo: pair.geo ?? null,
        today, previousFiveDays: previousAlignment,
        twentyDay: alignment(pair.net20, tech.direction),
        reverseAndMa10: reversed && ma10Wrong === true ? "反向且不利於十日線" : reversed && ma10Wrong === false ? "反向但十日線未確認" : null };
    });
    const institution = (row: Obj | null | undefined) => row ? {
      foreign: flow(row.foreignNet), trust: flow(row.trustNet), dealer: flow(row.dealerNet), total: flow(row.totalNet),
      trustLed: number(row.trustNet) && number(row.foreignNet) && number(row.dealerNet) ? Math.abs(row.trustNet) > Math.abs(row.foreignNet) && Math.abs(row.trustNet) > Math.abs(row.dealerNet) : null,
      aligned: alignment(row.totalNet, tech.direction),
    } : null;
    const validClose = techOk && number(tech.close) && tech.close > 0;
    return {
      code: tech.code, name: tech.name ?? chip?.name ?? tech.code, direction: tech.direction,
      dataStatus: techOk ? (tech.status ?? "資料不足") : "技術日期不符",
      chipStatus: chipDate !== date ? `資料日期不符：${chipDate ?? "未知"}` : !chip ? "無籌碼資料" : "ok",
      winnerStatus: winnerDate === date ? "ok" : `資料日期不符：${winnerDate ?? "未知"}`,
      brokerStatus: brokerDate === date ? "ok" : `資料日期不符：${brokerDate ?? "未知"}`,
      verdict: techOk ? tech.verdict ?? "資料不足" : null, trend: techOk ? tech.trend ?? "資料不足" : null,
      ma10: techOk ? pct(tech.ma10Pct) : null, ma20: techOk ? pct(tech.ma20Pct) : null, ma60: techOk ? pct(tech.ma60Pct) : null,
      stop: number(tech.stop) ? tech.stop : null, stopStatus: techOk ? tech.stopStatus ?? "資料不足" : null,
      supportDistance: validClose && number(tech.support?.low20) ? pct((tech.close - tech.support.low20) / tech.close * 100) : null,
      resistanceDistance: validClose && number(tech.resistance?.high20) ? pct((tech.resistance.high20 - tech.close) / tech.close * 100) : null,
      institutions: { daily: institution(chipOk ? chip.institutions?.daily : null), fiveDay: institution(chipOk ? chip.institutions?.fiveDay : null) }, brokers,
    };
  });
  const names = (status: string) => holdings.filter((h) => h.stopStatus === status).map((h) => `${h.code} ${h.name}（${h.direction}）`);
  // 放在最前面：每日功課先回報必須出場的，再看其他檢查。
  return { date, mustExit: names("已觸發"), noStop: names("未設停損"), holdings };
}

export function loadHoldingsReview(root = process.cwd()) {
  const read = (file: string, required = false): Obj => {
    try { return JSON.parse(readFileSync(resolve(root, file), "utf8")); }
    catch (error) {
      if (required || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      console.error(`警告：缺少 ${file}`);
      return {};
    }
  };
  return prepareHoldingsReview({ tech: read("data/holdings-tech-latest.json", true), chip: read("data/holdings-chip-latest.json"), winners: read("data/winner-actions-latest.json"), broker: read("data/broker-watch-latest.json") });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length > 2) throw new Error("不接受輸出檔案參數");
    console.log(JSON.stringify(loadHoldingsReview()));
  } catch (error) { console.error((error as Error).message); process.exitCode = 1; }
}
