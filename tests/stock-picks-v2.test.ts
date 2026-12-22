import assert from "node:assert/strict";
import test from "node:test";
import { selectV2, type V2Input } from "../scripts/lib/stock-picks-v2.ts";
import { usageRow } from "../scripts/lib/token-usage.mjs";

const f = (code: string, x: Partial<V2Input> = {}): V2Input => ({ code, name: code, close: 110, ma20: 100, aboveMa20: true, dayTrade: 10,
  flags: {}, rev: { core: true, marginQoq: 0.01 }, sector: "甲", chips: { foreignBuyStreak: 3 }, ...x });

test("v2 只看營收核心、月線、處置與當沖，因子僅記錄", () => {
  const rows = selectV2([f("2"), f("1", { sector: null, chips: null }), f("3", { aboveMa20: false }), f("4", { rev: { core: false, marginQoq: 1 } }),
    f("5", { flags: { disposition: true } }), f("6", { dayTrade: 46 }), f("7", { ma20: null, aboveMa20: null }), f("8", { rev: null })],
  new Map([["甲", { tier: "主流", streakDays: 15 }]]));
  assert.deepEqual(rows.map((r) => r.code), ["1", "2"]);
  assert.equal(rows[1].stop, 100);
  assert.deepEqual(rows[1].factors, { mainstream15: true, weakSector: false, marginUp: true, foreignStreak3: true });
  assert.deepEqual(rows[0].factors, { mainstream15: null, weakSector: null, marginUp: true, foreignStreak3: null });
});

test("token 用量從 claude JSON 取出，缺欄位記 0", () => {
  const row = usageRow('{"usage":{"input_tokens":5,"cache_read_input_tokens":7,"output_tokens":9},"num_turns":2}', "x", "sonnet", "t");
  assert.deepEqual(row, { at: "t", label: "x", model: "sonnet", input: 5, cacheWrite: 0, cacheRead: 7, output: 9, turns: 2, costUsd: 0 });
});
