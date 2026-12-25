/** 把寬表最近 40 個交易日中還沒存的日子，存成 data/daily-quotes/（上市、上櫃都到齊才存）。 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { quoteDates, writeQuotes } from "./lib/daily-quotes";
import { readWide, wideDates } from "./scan-winner-brokers";

const saved = new Set(quoteDates());
const added = wideDates().slice(-40).filter((date) => !saved.has(date)
  && ["twse", "tpex"].every((m) => existsSync(resolve("data/backtest/wide/daily", m, `${date}.json.gz`))));
for (const date of added) writeQuotes(date, readWide(date));
console.log(`[daily-quotes] 新增 ${added.length} 天，最新 ${quoteDates().at(-1) ?? "無"}`);
