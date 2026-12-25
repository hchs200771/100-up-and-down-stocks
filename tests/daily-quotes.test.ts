import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mergeQuotes, quoteDates, writeQuotes } from "../scripts/lib/daily-quotes.ts";

test("daily quotes fill in only the stocks the wide table lacks", () => {
  const dir = mkdtempSync(join(tmpdir(), "quotes-"));
  try {
    writeQuotes("2026-12-24", [
      { code: "1319", name: "東陽", close: 76, volume: 5_000_123 },
      { code: "2330", name: "台積電", close: 1000, volume: 1 },
      { code: "00878", name: "ETF", close: 20, volume: 9 },
    ], dir);
    assert.deepEqual(quoteDates(dir), ["2026-12-24"]);
    const wide = [{ code: "2330", name: "台積電", close: 1001, volume: 2 }];
    assert.deepEqual(mergeQuotes(wide, "2026-12-24", dir), [...wide, { code: "1319", name: "", close: 76, volume: 5_000_123 }]);
    assert.deepEqual(mergeQuotes(wide, "2026-12-23", dir), wide);
  } finally { rmSync(dir, { recursive: true }); }
});
