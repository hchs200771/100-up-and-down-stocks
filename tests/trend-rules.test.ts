import assert from "node:assert/strict";
import test from "node:test";
import { rsi, trend, type TrendId } from "../scripts/lib/trend-rules.ts";

const IDS: TrendId[] = ["supertrend", "ema", "channel", "ma60"];
function bars(close: number[]) {
  return { close, high: close.map(c => c * 1.002), low: close.map(c => c * 0.998), length: close.length };
}
const up = Array.from({ length: 150 }, (_, i) => 100 * 1.005 ** i);
const path = [...up, ...Array.from({ length: 150 }, (_, i) => up[149] * 0.994 ** (i + 1))];

test("先漲後跌時，四種定義都由上升轉為下降", () => {
  for (const id of IDS) {
    const { state } = trend(id, bars(path));
    assert.equal(state[149], 1, id);
    assert.equal(state[299], -1, id);
  }
});
test("未來的價格不會改變過去的判斷", () => {
  const wave = Array.from({ length: 400 }, (_, i) => 100 + 20 * Math.sin(i / 17) + 9 * Math.sin(i / 5));
  for (const id of IDS) {
    const full = trend(id, bars(wave)), cut = trend(id, bars(wave.slice(0, 260)));
    assert.deepEqual([...full.state.slice(0, 260)], [...cut.state], id);
  }
});
test("RSI 一路上漲是 100、一路下跌是 0", () => {
  assert.equal(rsi(up, 150)[149], 100);
  assert.equal(rsi([...up].reverse(), 150)[149], 0);
});
