import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { parseFinraVolume } from "../scripts/fetch-hedge-fund-watch";
import { buildHedgeFundWatchPage } from "../scripts/lib/hedge-fund-watch-page";
import {
  alarmIndices, computeCot, computeMomentum, computeWatchShares, cotNet, cotRelease, isUsSession, quantile, shiftDay,
  summarizeWatch, usClock, usSessionOffset, warningWindow, windowPercentile, type CotPosition, type WatchSnapshot,
} from "../scripts/lib/hedge-fund-watch";

test("linear quantiles and average ranks match the backtests", () => {
  assert.equal(quantile([20, 0, 10], .05), 1);
  assert.equal(windowPercentile([0, 1, 1, 4], 1), 50);
  assert.equal(windowPercentile([0, 1, 1, 4], 0), 0);
  assert.equal(windowPercentile([0, 1, 1, 4], 4), 100);
  assert.equal(windowPercentile([3], 3), null);
});

test("a new alarm requires an entry after five sessions outside and never fires on the first in-zone reading", () => {
  assert.deepEqual(alarmIndices([true, true]), []);
  assert.deepEqual(alarmIndices([false, true, true, false, false, false, false, true, true]), [1]);
  assert.deepEqual(alarmIndices([false, true, false, false, false, false, false, true, true]), [1, 7]);
  assert.deepEqual(alarmIndices([true, false, false, false, false, false, true]), [6]);
});

test("MTUM/SPY uses five-session adjusted log changes and strictly prior returns for the threshold", () => {
  const dates = Array.from({ length: 850 }, (_, i) => shiftDay("2023-01-03", i)).filter(isUsSession);
  const closes = dates.map((date) => ({ date, mtum: 100, spy: 100 }));
  closes.at(-1).mtum = 80;
  const result = computeMomentum(closes);
  assert.equal(result.returnPct, 100 * Math.log(.8));
  assert.equal(result.thresholdPct, 0);
  assert.equal(result.percentile, 0);
  assert.equal(result.inZone, true);
  // Equal returns are already inside the zone, so it has not re-entered.
  assert.equal(result.lastAlarm, null);
});

test("warning starts on the firing day and lasts through the 60th subsequent US session", () => {
  const day = "2026-11-20";
  const sessions = Array.from({ length: 62 }, (_, i) => usSessionOffset(day, i));
  assert.equal(sessions[60], "2027-02-19");
  assert.deepEqual(warningWindow(sessions.slice(0, 1), day), { active: true, daysSince: 0, through: sessions[60] });
  assert.deepEqual(warningWindow(sessions.slice(0, 61), day), { active: true, daysSince: 60, through: sessions[60] });
  assert.deepEqual(warningWindow(sessions, day), { active: false, daysSince: 61, through: sessions[60] });
  assert.deepEqual(warningWindow(sessions, null), { active: false, daysSince: null, through: null });
});

test("overall level prioritizes the first five sessions, then the warning window or an extreme COT reading", () => {
  const alarm = "2026-11-20";
  const missing = { value: null, stale: true };
  const neutralCot = { ES: missing, NQ: missing, VIX: missing };
  const extreme = computeCot(Array.from({ length: 156 }, (_, i) => ({
    date: shiftDay("2023-01-03", 7 * i), long: 100 + i, short: 700, openInterest: 1000,
  })));
  const extremeCot = { ...neutralCot, ES: { value: extreme, stale: false } };
  const mtum = (daysSince: number) => ({
    stale: false,
    value: {
      date: usSessionOffset(alarm, daysSince), lastAlarm: alarm, daysSince,
      active: daysSince <= 60, through: "2027-02-19", alarms: [alarm], sessionHistory: [],
      returnPct: -3.1, percentile: 4, thresholdPct: -2.9, inZone: false,
    },
  });
  for (let day = 0; day < 5; day++) {
    const result = summarizeWatch(mtum(day), extremeCot);
    assert.equal(result.level, "red");
    assert.equal(result.status, "新亮燈");
    assert.deepEqual(result.lit, ["MTUM/SPY 11/20 新亮燈", "標普 500 槓桿基金極端偏多"]);
  }
  for (const day of [5, 60]) {
    const result = summarizeWatch(mtum(day), neutralCot);
    assert.equal(result.level, "yellow");
    assert.equal(result.status, "警戒期");
    assert.deepEqual(result.lit, ["MTUM/SPY 警戒期至 2027-02-19"]);
  }
  assert.equal(summarizeWatch(mtum(61), neutralCot).level, "green");
  assert.equal(summarizeWatch(mtum(61), extremeCot).level, "yellow");
  const changeOnly: CotPosition = { ...extreme, zones: ["changeHigh"] };
  assert.equal(summarizeWatch(mtum(61), { ...neutralCot, ES: { value: changeOnly, stale: false } }).level, "green");
  assert.equal(summarizeWatch({ ...mtum(0), stale: true }, neutralCot, usSessionOffset(alarm, 5)).level, "yellow");
});

test("two-year shares carry forward each contract's published percentile without looking ahead", () => {
  const dates = ["11-12", "11-13", "11-16", "11-17", "11-18", "11-19", "11-20", "11-23", "11-24"];
  const sessions = dates.map((date, i) => ({ date: `2026-${date}`, daysSince: i < 6 ? null : i - 6 }));
  const neutral = { date: "2026-11-03", percentile: 50 };
  const cot = {
    ES: [neutral, { date: "2026-11-10", percentile: 90 }, { date: "2026-11-17", percentile: 50 }],
    NQ: [neutral],
    VIX: [neutral, { date: "2026-11-17", percentile: 10 }],
  };
  assert.deepEqual(computeWatchShares(sessions, cot), {
    from: "2026-11-12", through: "2026-11-24", sessions: 9,
    pct: { red: 100 * 3 / 9, yellow: 100 * 4 / 9, green: 100 * 2 / 9 },
  });
  assert.equal(computeWatchShares(sessions, { ...cot, ES: cot.ES.slice(1) }), null);
});

test("US trading dates handle closures, an early close, and the New Year Saturday exception", () => {
  assert.equal(isUsSession("2026-04-03"), false); // Good Friday
  assert.equal(isUsSession("2026-11-26"), false); // Thanksgiving
  assert.equal(isUsSession("2026-11-27"), true);
  assert.equal(isUsSession("2027-12-31"), true);
  assert.equal(usClock(new Date("2026-11-27T17:59:00Z")).lastClose, "2026-11-25");
  assert.equal(usClock(new Date("2026-11-27T18:00:00Z")).lastClose, "2026-11-27");
});

test("COT uses relative rank even when all net positions are short, and records only entries as events", () => {
  assert.equal(cotNet({ date: "2026-11-17", long: 20, short: 30, openInterest: 100 }), -.1);
  const rows = Array.from({ length: 320 }, (_, i) => ({
    date: shiftDay("2023-01-03", i * 7), long: 100 + i + Math.floor(i / 3) % 4, short: 700, openInterest: 1000,
  }));
  const high = computeCot(rows);
  assert.ok(Math.abs(high.netPct - (-27.9)) < 1e-10);
  assert.equal(high.percentile, 100);
  assert.deepEqual(high.zones, ["levelHigh"]);
  assert.deepEqual(high.events, []);
  assert.ok(high.history.length >= 156);

  rows.at(-1).long = 5;
  const low = computeCot(rows);
  assert.equal(low.percentile, 0);
  assert.deepEqual(low.zones, ["levelLow", "changeLow"]);
  assert.deepEqual(low.events, ["levelLow", "changeLow"]);
  assert.ok(low.changeZ <= -2);
  assert.ok(Math.abs(low.changePp - (-41.1)) < 1e-10);
  assert.equal(cotRelease("2026-11-17"), "2026-11-20");
  assert.equal(cotRelease("2026-11-10"), "2026-11-16");
  assert.equal(cotRelease("2026-11-24"), "2026-11-30");
  assert.equal(cotRelease("2025-10-14"), "2025-11-25");
});

test("FINRA aggregates the named columns by volume and rejects truncated files", () => {
  const header = "Date|Symbol|ShortVolume|ShortExemptVolume|TotalVolume|Market";
  const contents = [header, "20261120|AAA|1.5|1|10|Q", "20261120|BBB|48.5|0|90|N", "2"].join("\r\n");
  assert.deepEqual(parseFinraVolume(contents, "2026-11-20"), { date: "2026-11-20", ratioPct: 50 });
  assert.throws(() => parseFinraVolume(contents.slice(0, -1), "2026-11-20"), /Incomplete/);
});

test("page builds with missing backtests and labels retained values with their date", () => {
  const missing = { value: null, stale: true };
  const cot = { ES: missing, NQ: missing, VIX: missing };
  const snapshot: WatchSnapshot = {
    generatedAt: "2026-11-22T00:00:00Z", asOf: "2026-11-20",
    ...summarizeWatch(missing, cot), momentum: missing, cot,
    levelShares: { from: "2024-11-20", through: "2026-11-20", sessions: 500, pct: { red: 15, yellow: 60, green: 25 } },
    finra: { stale: true, value: { date: "2026-11-20", ratioPct: 41.3, avg20Pct: 42.4, percentile: 31, days: 29 } },
  };
  const dir = mkdtempSync(join(tmpdir(), "hedge-fund-watch-test-"));
  try {
    const doc = new JSDOM(buildHedgeFundWatchPage(snapshot, dir)).window.document;
    const body = doc.querySelector("main").textContent;
    assert.match(body, /回測結果未找到/);
    assert.match(body, /今日未取得最新資料，沿用 2026-11-20/);
    assert.match(body, /41\.30%/);
    assert.match(body, /平靜/);
    assert.equal(doc.querySelector(".hero.green h2")?.textContent, "綠燈 · 平靜");
    assert.match(body, /過去兩年：紅燈 15\.0%、黃燈 60\.0%、綠燈 25\.0% 的交易日/);
    assert.match(body, /黃燈是常態提醒；紅燈才是要立刻檢查部位的時候。/);
    assert.match(body, /警示資料不完整/);
    assert.doesNotMatch(body, /\p{Extended_Pictographic}/u);
    assert.equal(doc.querySelector('nav a[href="hedge-fund-watch.html"]'), null);
    assert.ok(doc.querySelector("nav").textContent.includes("多空名單"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
