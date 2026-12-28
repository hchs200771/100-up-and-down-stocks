/** 把寬表最近 40 個交易日中還沒存的日子，存成 data/daily-quotes/（上市、上櫃都到齊才存）。 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { quoteDates, writeQuotes } from "./lib/daily-quotes";
import { readWide, wideDates } from "./scan-winner-brokers";
import { calculateAdjustments, readAdjustments } from "./lib/price-adjust";

const saved = new Set(quoteDates());
const added = wideDates().slice(-40).filter((date) => !saved.has(date)
  && ["twse", "tpex"].every((m) => existsSync(resolve("data/backtest/wide/daily", m, `${date}.json.gz`))));
for (const date of added) writeQuotes(date, readWide(date));
console.log(`[daily-quotes] 新增 ${added.length} 天，最新 ${quoteDates().at(-1) ?? "無"}`);

/** 除權息調整：已算過的日子用版控裡的收盤價接續，新的日子照交易日曆逐日往後算。 */
function updateAdjustments() {
  const path = "data/price-adjustments.json", refsPath = "data/backtest/wide/actions/twse-ex-references.json";
  const first = quoteDates("data/price-history")[0];
  if (!first || !existsSync(refsPath)) return;
  const old = readAdjustments(path);
  const calendar: string[] = JSON.parse(readFileSync("research/wide-market/benchmark-input.json", "utf8")).benchmarkTotalReturn.TaiwanStockPrice.map((r: { date: string }) => r.date);
  const fresh = calendar.filter(d => d >= first && (!old || d > old.through));
  if (!fresh.length) return;
  const refs: Record<string, Record<string, number>> = {};
  for (const { date, code, reference } of JSON.parse(readFileSync(refsPath, "utf8")).rows)
    (refs[date] ??= {})[code] = reference;
  function* days() {
    if (old) for (const date of quoteDates("data/price-history").filter(d => d <= old.through))
      yield { date, rows: Object.entries<number>(JSON.parse(readFileSync(`data/price-history/${date}.json`, "utf8"))).map(([code, close]) => ({ code, close })), seed: true };
    for (const date of fresh) {
      // 少一天就停，下次從那天補起；跳過會漏掉那天的除權息
      if (!["twse", "tpex"].every(m => existsSync(`data/backtest/wide/daily/${m}/${date}.json.gz`))) { console.warn(`[price-adjustments] 缺 ${date} 的行情，先停在 ${old?.through ?? "未開始"} 之後已補齊的日子`); break; }
      yield { date, rows: readWide(date) };
    }
  }
  const out = calculateAdjustments(days(), refs, old);
  if (!out.through || out.through === old?.through) return;
  const tmp = path + "." + process.pid;
  writeFileSync(tmp, JSON.stringify(out));
  renameSync(tmp, path);
}
updateAdjustments();
