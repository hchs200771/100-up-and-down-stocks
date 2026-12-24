import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { calculateForeignSpotSignal as replay, compareResearch, parseForeignSpot, parseIndexMonth, type SpotDay } from "../scripts/fetch-foreign-spot-signal";

/** 這份行情檔不進版控，只有跑過回測的機器才有；沒有就略過，不算失敗。 */
const localOnly = existsSync(new URL("../data/backtest/foreign-spot-shock/daily.json", import.meta.url)) ? false : "缺本機行情檔";

function days(n: number): SpotDay[] {
  return Array.from({ length: n }, (_, i) => ({ date: new Date(Date.UTC(2020, 0, i + 1)).toISOString().slice(0, 10), close: 100, spot: i % 2 ? -100 : 100 }));
}
function buy(n: number) { const d = days(n); d[40].spot = 150; return d; }

test("40-day denominator excludes today; exact 1.5 threshold and same-side max", () => {
  const d = days(41); d[40].spot = 149.99;
  assert.equal(replay(d).today.buyTriggered, false);
  d[40].spot = 150;
  assert.equal(replay(d).today.buyRatio, 1.5);
  assert.equal(replay(d).today.buyTriggered, true);
  assert.equal(replay(d).today.buyGapYi, 0);
  d[40].spot = -150;
  assert.equal(replay(d).today.sellTriggered, true);
  assert.equal(replay(d).position.status, "none");
  assert.equal(replay(d.slice(0, 40)).today.buyRatio, null);
  for (const r of d) r.spot = -100;
  d[40].spot = 100;
  assert.equal(replay(d).today.buyRatio, null, "zero denominator must not trigger");
});

test("cooldown uses i-last > 20, candidates do not reset it, directions independent", () => {
  const d = buy(62); d[60].spot = 225; d[61].spot = 337.5; d[41].spot = -150;
  const r = replay(d);
  assert.deepEqual(r.events.filter(e => e.side === "buy").map(e => e.date), [d[40].date, d[61].date]);
  assert.ok(r.events.some(e => e.side === "sell" && e.date === d[41].date));
  assert.equal(replay(d.slice(0, 61)).today.buyCandidate, true);
  assert.equal(replay(d.slice(0, 61)).today.buyTriggered, false);
});

test("t+1 close entry, no repeated entry on a buy event while held", () => {
  const d = buy(63); for (let i = 41; i < d.length; i++) d[i].spot = 100;
  d[41].close = 110; d[61].spot = 225;
  assert.equal(replay(d.slice(0, 41)).position.status, "pending-entry");
  const r = replay(d, { stopLoss: null });
  assert.equal(r.events.filter(e => e.side === "buy").length, 2);
  assert.equal(r.position.entryDate, d[41].date);
  assert.equal(r.position.entryPrice, 110);
  assert.equal(r.trades.length, 0);
});

test("two consecutive foreign selling days decide exit, executed at next close", () => {
  const d = buy(45); d[41].spot = -10; d[42].spot = -10;
  d[43].close = 104;
  assert.equal(replay(d.slice(0, 43)).position.status, "pending-exit");
  const t = replay(d).trades[0];
  assert.equal(t.entryDate, d[41].date); assert.equal(t.exitDate, d[43].date);
  assert.equal(t.reason, "外資連2日賣超"); assert.equal(t.holdingDays, 2);
  assert.ok(Math.abs(t.returnPct - 4) < 1e-10);
});

test("−3% stop triggers at threshold and fills next day's close, not stop price", () => {
  const d = buy(45); d[42].close = 97; d[43].close = 95;
  assert.equal(replay(d.slice(0, 43)).position.stopPrice, 97);
  assert.equal(replay(d.slice(0, 43)).position.status, "pending-exit");
  const t = replay(d).trades[0];
  assert.equal(t.exitDate, d[43].date); assert.equal(t.exitPrice, 95); assert.equal(t.reason, "−3%停損");
  d[42].close = 97.001;
  assert.equal(replay(d.slice(0, 43)).position.status, "holding");
});

test("40 trading-day expiry is entry index +40, no extra execution delay", () => {
  const d = buy(83); for (let i = 41; i < d.length; i++) d[i].spot = 10;
  assert.equal(replay(d.slice(0, 81)).position.status, "holding");
  const t = replay(d).trades[0];
  assert.equal(t.holdingDays, 40); assert.equal(t.exitDate, d[81].date); assert.equal(t.reason, "40日到期");
});

test("live classification is based on entry date including 2026-11-10", () => {
  const d = buy(45); const offset = Date.parse("2026-11-10") - Date.parse(d[41].date);
  for (const r of d) r.date = new Date(Date.parse(r.date) + offset).toISOString().slice(0, 10);
  d[41].spot = -10; d[42].spot = -10;
  const r = replay(d);
  assert.equal(r.trades[0].mode, "live"); assert.equal(r.summary.live.n, 1); assert.equal(r.summary.backtest.n, 0);
});

test("original 2018–2026-11-05 no-stop reference: all 13 dates and rounded returns", { skip: localOnly }, () => {
  const d = JSON.parse(readFileSync(new URL("../data/backtest/foreign-spot-shock/daily.json", import.meta.url), "utf8"));
  assert.deepEqual(compareResearch(d), { matched: true, n: 13, mismatches: [] });
  const trades = replay(d, { stopLoss: null }).trades;
  for (const t of trades) assert.equal(t.entryDate, d[d.findIndex((r: SpotDay) => r.date === t.eventDate) + 1].date);
});

test("official parsers exclude foreign dealers and use named FMTQIK index column", () => {
  const json = { stat: "OK", date: "20261106", data: [["外資及陸資(不含外資自營商)", "0", "0", "1,234"], ["外資自營商", "0", "0", "999"]] };
  assert.equal(parseForeignSpot(json, "2026-11-06"), 1234);
  assert.equal(parseForeignSpot(json, "2026-11-09"), null);
  assert.equal(parseForeignSpot({ ...json, data: [json.data[1]] }, "2026-11-06"), null);
  assert.deepEqual([...parseIndexMonth({ stat: "OK", fields: ["日期", "發行量加權股價指數", "其他"], data: [["115/11/06", "41,234.56", "1"]] })], [["2026-11-06", 41234.56]]);
});
