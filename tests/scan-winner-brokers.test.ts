import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { dailyDates, gradeBranches, MIN_OBSERVED_DAYS, type Price, type Week } from "../scripts/scan-winner-brokers.ts";

const dates = ["2026-11-16", "2026-11-18"];
const weeks: Week[] = dates.map((date, i) => ({
  stock: "2330", monday: date, friday: date, fetchedAt: date, host: "cached",
  branches: [{ code: "9658", hq: "9600", name: "富邦-建國", buy: i ? 0 : 100, sell: i ? 100 : 0, net: i ? -100 : 100 }],
}));
const prices = new Map<string, Price>(dates.map((date, i) => [date, { mean: i ? 120 : 100, days: 1 }]));

test("dailyDates uses only close-cache dates within inclusive, unaligned bounds", () => {
  const files = ["close-20261118.json", "close-20261116.json", "close-20261119.json", "close-20261113.json", "other.json", "close-20261117.json.bak"];
  assert.deepEqual(dailyDates(files, "2026-11-15", "2026-11-18"), dates);
  assert.deepEqual(dailyDates(files, "2026-11-18", "2026-11-18"), [dates[1]]);
  assert.deepEqual(dailyDates(files, "2026-11-17", "2026-11-17"), []);
});

test("daily two-observation winner qualifies; weekly default still requires three", () => {
  assert.equal(gradeBranches(weeks, prices, 120, new Map()).branches.length, 0);
  const options = { minObserved: MIN_OBSERVED_DAYS };
  const [branch] = gradeBranches(weeks, prices, 120, new Map(), options).branches;
  assert.equal(branch.list, "B");
  assert.equal(branch.wins, 1);
  assert.equal(branch.episodes[0].observedWeeks, 2);
  assert.equal(gradeBranches(weeks, prices, 120, new Map(), { ...options, winReturn: 0.25 }).branches.length, 0);
  const repeated = [...weeks, ...weeks.map((w, i) => ({ ...w, monday: `2026-11-${19 + i}`, friday: `2026-11-${19 + i}` }))];
  const repeatedPrices = new Map([...prices, ["2026-11-19", { mean: 100, days: 1 }], ["2026-11-20", { mean: 120, days: 1 }]]);
  assert.equal(gradeBranches(repeated, repeatedPrices, 120, new Map(), options).branches[0].list, "A");
  // Two wins plus one closed loss of 20% or more: excluded from A, counted as bigLoss.
  const loser = [...repeated, ...weeks.map((w, i) => ({ ...w, monday: `2026-11-${23 + i}`, friday: `2026-11-${23 + i}` }))];
  const loserPrices = new Map([...repeatedPrices, ["2026-11-23", { mean: 100, days: 1 }], ["2026-11-24", { mean: 79, days: 1 }]]);
  const graded = gradeBranches(loser, loserPrices, 120, new Map(), options);
  assert.equal(graded.branches.length, 0);
  assert.equal(graded.filteredReasons.bigLoss, 1);
});

test("daily minimum also applies to open holding winners", () => {
  const open = weeks.map((w) => ({ ...w, branches: w.branches.map((b) => ({ ...b, buy: 100, sell: 0, net: 100 })) }));
  assert.equal(gradeBranches(open, prices, 140, new Map()).branches.length, 0);
  assert.equal(gradeBranches(open, prices, 140, new Map(), { minObserved: MIN_OBSERVED_DAYS }).branches[0].list, "holding");
  assert.equal(gradeBranches(open.slice(0, 1), prices, 140, new Map(), { minObserved: MIN_OBSERVED_DAYS }).branches.length, 0);
});

test("daily CLI reuses raw days offline, uses closes and latest cached date, and writes separate outputs", () => {
  const root = mkdtempSync(join(tmpdir(), "winner-daily-"));
  const put = (path: string, value: unknown) => {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, JSON.stringify(value));
  };
  // Four days (two 100 -> 120 round trips) so the branch earns 2 wins and lands in A.
  const cliWeeks = [...weeks, ...weeks.map((w, i) => ({ ...w, monday: `2026-11-${19 + i}`, friday: `2026-11-${19 + i}` }))];
  const cliPrices = new Map([...prices, ["2026-11-19", { mean: 100, days: 1 }], ["2026-11-20", { mean: 120, days: 1 }]]);
  const lastDate = cliWeeks[3].monday;
  try {
    cliWeeks.forEach((week) => {
      put(`data/cache/close-${week.monday.replaceAll("-", "")}.json`, { "2330": cliPrices.get(week.monday)!.mean });
      put(`data/broker-scan/raw-daily/2330/${week.monday}.json`, week);
    });
    put("data/cache/close-20990101.json", { "2330": 999 });
    put("data/stock-futures-list.json", { stocks: {} });
    put("data/market-latest.json", { stockMap: { "2330": { name: "台積電" } } });
    const run = (extra: string[]) => spawnSync(process.execPath, ["--import", resolve("node_modules/tsx/dist/loader.mjs"), resolve("scripts/scan-winner-brokers.ts"), "--stocks", "2330", "--from", dates[0], "--daily", "--offline", ...extra], { cwd: root, encoding: "utf8" });
    const result = run([]);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(readFileSync(join(root, `data/broker-scan/winners-daily-${lastDate}.json`), "utf8"));
    assert.equal(output.to, lastDate);
    assert.deepEqual(output.thresholds, { MIN_FUT_VOLUME: 50, MIN_DIRECTIONALITY: 0.6, mode: "daily", minObserved: 2, winReturn: 0.15 });
    assert.equal(output.stocks[0].stockName, "台積電");
    assert.equal(output.stocks[0].A.length, 1);
    assert.equal(output.stocks[0].A[0].wins, 2);
    assert.equal(output.stocks[0].A[0].episodes[0].avgIn, 100);
    assert.equal(output.stocks[0].A[0].episodes[0].avgOut, 120);
    assert.equal("B" in output.stocks[0], false);
    assert.equal("holding" in output.stocks[0], false);
    assert.deepEqual(JSON.parse(readFileSync(join(root, `data/broker-scan/candidates-daily-${lastDate}.json`), "utf8")).map((c: { list: string }) => c.list), ["A"]);
    assert.deepEqual(output.stocks[0].latestClose, { date: lastDate, close: 120 });
    assert.match(result.stdout, /快取 4，新抓 0/);
    const custom = run(["--to", "2026-11-19", "--win-return", "0.25"]);
    assert.equal(custom.status, 0, custom.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "data/broker-scan/candidates-daily-2026-11-19.json"), "utf8")), []);
    for (const week of cliWeeks) assert.deepEqual(JSON.parse(readFileSync(join(root, `data/broker-scan/raw-daily/2330/${week.monday}.json`), "utf8")), week);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
