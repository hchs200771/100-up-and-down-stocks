import assert from "node:assert/strict";
import test from "node:test";
import { carryRevenueEntries, monthsApart } from "../scripts/lib/revenue-carry.ts";

const previous = { month: "2026-10", entries: [{ code: "1101" }, { code: "2330" }, { code: "2454" }] };

test("month start: unpublished companies keep last month, published ones only use the new month", () => {
  const latest = { month: "2026-11", entries: [{ code: "2330" }] };
  // 2454 已公布新月份但沒過門檻，不可拿上個月的成績補
  const rows = carryRevenueEntries(latest, previous, new Set(["2330", "2454"]));
  assert.deepEqual(rows.map((r) => [r.entry.code, r.month, r.carried]), [["2330", "2026-11", false], ["1101", "2026-10", true]]);
});

test("full month or missing previous list leaves the latest list unchanged", () => {
  const latest = { month: "2026-11", entries: [{ code: "2330" }] };
  assert.equal(carryRevenueEntries(latest, null, new Set()).length, 1);
  assert.equal(carryRevenueEntries(latest, { ...previous, month: "2026-11" }, new Set()).length, 1);
});

test("monthsApart crosses the year boundary", () => {
  assert.equal(monthsApart("2027-01-04", "2026-11"), 2);
  assert.equal(monthsApart("2026-12-21", "2026-12"), 0);
});
