/** 選股評分的規格表：每條規則一列，改權重或門檻時要一起改這裡。 */
import assert from "node:assert/strict";
import test from "node:test";
import { pctRank, priceFeatures, rankPicks, scoreLong, scoreShort, type Feat, type RevSig } from "../scripts/lib/stock-pick-score.ts";

const base: Feat = {
  code: "1101", name: "測試", close: 100, chips: null, flags: {}, dayTrade: null, futures: null, tdcc: null, cb: null, rev: null,
  sector: "產業", quadrant: null, group: null, r10: null, r20: null, rAll: null, ma10: null, ma20: null, ma60: null,
  high20: null, aboveMa20: null, distHigh: null, pctToday: 0,
};
const rev = (x: Partial<RevSig> = {}): RevSig => ({
  core: true, momentum: false, label: "核心", yoy: 0.3, ttmYoy: null, streak: 3, flags: [], month: "2026-11",
  marginQuarter: null, margin: null, marginQoq: null, marginHigh4: null, quiet: false, carried: false, ...x,
});
const group = (action: string, stage = "") => ({ category: "族群", stage, action });
const tdcc = (view: "diverge" | "converge", score = 3) => ({ view, score, dCum: 1, streak: 1, cutoff: "400張", aboveMa20: null });
const chips = (foreignBuyStreak: number, ...buys: string[]) => {
  const ch = (key: string) => ({ zScore: 3, capitalRatio: 1, significantBuy: buys.includes(key) });
  return { foreignBuyStreak, strength: { foreign: ch("foreign"), trust: ch("trust"), total: ch("total") } };
};

type Row = [name: string, feat: Partial<Feat>, score: number, sources: number];
const check = (score: (f: Feat) => { score: number; sources: number }, rows: Row[]) => {
  for (const [name, feat, points, sources] of rows) {
    const got = score({ ...base, ...feat });
    assert.deepEqual([got.score, got.sources], [points, sources], name);
  }
};

test("長線：每條規則的分數與獨立來源數", () => check(scoreLong, [
  ["空白", {}, 0, 0],
  ["集保背離，取分數", { tdcc: tdcc("diverge", 3) }, 3, 0],
  ["集保背離，下限 2", { tdcc: tdcc("diverge", 1) }, 2, 0],
  ["集保背離，上限 6", { tdcc: tdcc("diverge", 9) }, 6, 0],
  ["集保同向", { tdcc: tdcc("converge", 9) }, 2, 0],
  ["營收單一標記", { rev: rev() }, 22, 1],
  ["營收核心＋動能", { rev: rev({ momentum: true }) }, 26, 1],
  ["TTM 10%", { rev: rev({ ttmYoy: 0.1 }) }, 28, 1],
  ["TTM 9.9%", { rev: rev({ ttmYoy: 0.099 }) }, 25, 1],
  ["TTM 0", { rev: rev({ ttmYoy: 0 }) }, 18, 1],
  ["毛利率持平", { rev: rev({ marginQoq: 0 }) }, 27, 1],
  ["毛利率下滑", { rev: rev({ marginQoq: -0.001 }) }, 16, 1],
  ["毛利率四季新高", { rev: rev({ marginHigh4: true }) }, 26, 1],
  ["RRG 領先", { quadrant: "領先" }, 8, 1],
  ["RRG 改善", { quadrant: "改善" }, 6, 1],
  ["RRG 弱化", { quadrant: "弱化" }, -5, 0],
  ["族群核心加碼", { group: group("核心加碼") }, 9, 1],
  ["族群標準持有", { group: group("標準持有") }, 7, 1],
  ["族群不碰減碼", { group: group("不碰減碼") }, -10, 0],
  ["產業只取高分，不相加", { quadrant: "領先", group: group("標準持有") }, 8, 1],
  ["外資連 2", { chips: chips(2) }, 0, 0],
  ["外資連 3", { chips: chips(3) }, 5, 1],
  ["外資連 5", { chips: chips(5) }, 8, 1],
  ["單一法人顯著買超", { chips: chips(0, "trust") }, 8, 1],
  ["外資投信同買", { chips: chips(0, "foreign", "trust") }, 12, 1],
  ["站上月線", { aboveMa20: true }, 4, 0],
  ["月漲 -5% 不加分", { r20: -0.05 }, 0, 0],
  ["月漲 -4%", { r20: -0.04 }, 6, 0],
  ["月漲 24%", { r20: 0.24 }, 6, 0],
  ["月漲 25% 不加分", { r20: 0.25 }, 0, 0],
  ["月漲 40% 不扣分", { r20: 0.4 }, 0, 0],
  ["月漲 41%", { r20: 0.41 }, -8, 0],
  ["風險扣分有接上", { dayTrade: 50, pctToday: 9.5, flags: { lowLiquidity: true }, cb: { score: 0, flags: [], pledgeRatio: 50, vsConversionPct: null } }, -36, 0],
]));

test("短線：每條規則的分數與獨立來源數", () => check((f) => scoreShort(f, []), [
  ["空白", {}, 0, 0],
  ["外資連 2", { chips: chips(2) }, 0, 0],
  ["外資連 3", { chips: chips(3) }, 6, 1],
  ["外資連 5", { chips: chips(5) }, 10, 1],
  ["外資顯著買超", { chips: chips(0, "foreign") }, 12, 1],
  ["投信顯著買超", { chips: chips(0, "trust") }, 12, 1],
  ["只有合計顯著買超", { chips: chips(0, "total") }, 8, 1],
  ["外資投信同買", { chips: chips(0, "foreign", "trust") }, 16, 1],
  ["族群啟動", { group: group("核心加碼", "啟動") }, 14, 1],
  ["族群擴散", { group: group("標準持有", "擴散") }, 10, 1],
  ["族群其他階段", { group: group("標準持有", "末升") }, 7, 1],
  ["族群觀察不追不算來源", { group: group("觀察不追") }, 3, 0],
  ["族群不碰減碼", { group: group("不碰減碼") }, -12, 0],
  ["RRG 領先", { quadrant: "領先" }, 8, 1],
  ["RRG 改善", { quadrant: "改善" }, 6, 1],
  ["集保同向", { tdcc: tdcc("converge") }, 3, 0],
  ["集保背離", { tdcc: tdcc("diverge") }, 1, 0],
  ["營收", { rev: rev() }, 10, 1],
  ["站上月線", { aboveMa20: true }, 4, 0],
  ["MA10 高於 MA20", { ma10: 11, ma20: 10 }, 3, 0],
  ["MA10 等於 MA20", { ma10: 10, ma20: 10 }, 0, 0],
  ["缺 MA10", { ma20: -1 }, 0, 0],
  ["距高 3%", { distHigh: -0.03 }, 4, 0],
  ["距高 3.1%", { distHigh: -0.031 }, 0, 0],
  ["風險扣分有接上", { dayTrade: 50 }, -14, 0],
]));

test("短線動能：百分位加權，前 30% 才算一個來源", () => {
  const universe = Array.from({ length: 10 }, (_, i) => ({ r10: i, r20: i }));
  const at = (r10: number | null, r20: number | null) => { const x = scoreShort({ ...base, r10, r20 }, universe); return [+x.score.toFixed(6), x.sources]; };
  assert.deepEqual(at(9, null), [22, 1]);
  assert.deepEqual(at(null, 9), [14, 0]);
  assert.deepEqual(at(6, null), [15.4, 1]);
  assert.deepEqual(at(5, null), [13.2, 0]);
  assert.equal(pctRank([1, 2, 3, 4, 5, 6, 7, 8, 9], 9), null, "母體不足 10 檔不排名");
});

test("價格特徵：天數門檻與計算", () => {
  const seq = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  const f = priceFeatures(60, seq(60));
  assert.deepEqual([f.ma10, f.ma20, f.ma60, f.high20, f.aboveMa20, f.distHigh], [55.5, 50.5, 30.5, 60, true, 0]);
  assert.deepEqual([f.r10, f.r20, f.rAll], [60 / 50 - 1, 60 / 40 - 1, 59]);
  assert.equal(priceFeatures(1, seq(59)).ma60, null);
  assert.equal(priceFeatures(1, seq(19)).ma20, null);
  assert.equal(priceFeatures(1, seq(20)).r20, null, "20 日報酬要 21 筆");
  assert.equal(priceFeatures(1, seq(10)).r10, null);
  assert.equal(priceFeatures(1, seq(9)).high20, null);
  assert.equal(priceFeatures(1, seq(10)).high20, 10);
  assert.equal(priceFeatures(1, seq(14)).rAll, null);
  assert.equal(priceFeatures(1, seq(15)).rAll, 14);
  assert.equal(priceFeatures(1, [30, ...Array(20).fill(5)]).high20, 5, "只看最近 20 筆");
  assert.equal(priceFeatures(5, Array(20).fill(5)).aboveMa20, false, "等於月線不算站上");
});

test("上榜門檻：長線要營收、MA60 與兩個來源；短線要 MA20 與兩個來源", () => {
  const good: Feat = { ...base, rev: rev(), quadrant: "領先", ma20: 90, ma60: 80 };
  const count = (x: Partial<Feat>) => { const r = rankPicks([{ ...good, ...x }], []); return [r.long.length, r.short.length]; };
  assert.deepEqual(count({}), [1, 1]);
  assert.deepEqual(count({ rev: null }), [0, 0]);
  assert.deepEqual(count({ rev: null, chips: chips(3) }), [0, 1]);
  assert.deepEqual(count({ ma60: null }), [0, 1]);
  assert.deepEqual(count({ ma20: null }), [1, 0]);
  assert.deepEqual(count({ quadrant: null }), [0, 0]);
  // 來源夠，但長短線總分都是負的
  assert.deepEqual(count({ rev: rev({ ttmYoy: -1, marginQoq: -1 }), quadrant: "改善", flags: { disposition: true, lowLiquidity: true } }), [0, 0]);
  // 總分剛好 0 不上榜，1 分就上榜（長、短線分別湊）
  assert.equal(count({ rev: rev({ marginQoq: -1 }), quadrant: "改善", flags: { disposition: true, lowLiquidity: true } })[0], 0);
  assert.equal(count({ quadrant: "改善", flags: { disposition: true, lowLiquidity: true, attention: true } })[0], 1);
  assert.equal(count({ quadrant: "改善", flags: { disposition: true }, pctToday: 9.5 })[1], 0);
  assert.equal(count({ quadrant: "改善", flags: { lowLiquidity: true, attention: true } })[1], 1);
  const ranked = rankPicks([good, { ...good, code: "1102", aboveMa20: true }], []);
  assert.deepEqual(ranked.long.map((x) => x.feat.code), ["1102", "1101"]);
  assert.deepEqual(ranked.short.map((x) => x.feat.code), ["1102", "1101"]);
});
