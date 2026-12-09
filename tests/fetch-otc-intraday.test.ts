import assert from "node:assert/strict";
import test from "node:test";
import { parseAndMergeMis } from "../scripts/fetch-otc-intraday.ts";

const otc = {
  staticObj: { key: "otc_20261113" },
  ohlcArray: [
    { ts: "133000", c: "346.20", s: "001234" },
    { ts: "090200", c: "345.50", s: "12000" },
    { ts: "090100", c: "345.47", s: "11978" },
  ],
};
const tse = {
  staticObj: { key: "tse_20261113" },
  ohlcArray: [
    { ts: "090300", c: "28002.00", s: "4321" },
    { ts: "133000", c: "28100.20", s: "98765" },
    { ts: "090100", c: "28000.10", s: "12345" },
  ],
};

test("merges shared MIS minutes in order, uses source date and preserves raw values without filling gaps", () => {
  assert.deepEqual(parseAndMergeMis(otc, tse), {
    date: "2026-11-13",
    bars: [
      { time: "09:01", otc: "345.47", otc_volume: "11978", taiex: "28000.10", taiex_volume: "12345" },
      { time: "13:30", otc: "346.20", otc_volume: "001234", taiex: "28100.20", taiex_volume: "98765" },
    ],
  });
});

test("returns null on mismatched trading dates and rejects malformed source data", () => {
  assert.equal(parseAndMergeMis(otc, { ...tse, staticObj: { key: "tse_20261112" } }), null);
  assert.throws(() => parseAndMergeMis({ ...otc, staticObj: { key: "bad" } }, tse), /date key/);
  assert.throws(() => parseAndMergeMis({ ...otc, ohlcArray: [{ ts: "096100", c: "345", s: "1" }] }, tse), /time/);
  assert.throws(() => parseAndMergeMis({ ...otc, ohlcArray: [{ ts: "090100", c: "-", s: "1" }] }, tse), /close\/volume/);
});
