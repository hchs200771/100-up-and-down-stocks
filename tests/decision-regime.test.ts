import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderDecisionRegime } from "../scripts/lib/decision-regime.ts";

function withData(files: Record<string, unknown>, run: () => void) {
  const root = mkdtempSync(join(tmpdir(), "decision-regime-"));
  mkdirSync(join(root, "data"));
  for (const [name, value] of Object.entries(files)) writeFileSync(join(root, "data", name), JSON.stringify(value));
  const previous = process.cwd();
  process.chdir(root);
  try { run(); } finally { process.chdir(previous); rmSync(root, { recursive: true, force: true }); }
}
const trend = (overrides: Record<string, unknown> = {}) => ({ tradingDate: "2026-12-10", aboveMA20: true, ma20AboveMA60: true, ma20Rising: true, ma60Rising: true, level: 3, prevLevel: 2, chg5d: 2.1, chg20d: 4, ...overrides });

test("renders bullish trend, 20 day position, level change, breadth, and five-session returns as of exact date", () => withData({
  "market-history.json": Array.from({ length: 20 }, (_, i) => { const d = new Date(Date.UTC(2026, 10, 21 + i)).toISOString().slice(0, 10); return { date: d, taiexClose: 100 + i, tpexClose: 50 + i * 0.5 }; }),
  "taiex-trend-latest.json": trend(), "breadth-history.json": [{ date: "2026-12-10", pctAboveMa60: 62.5 }],
}, () => {
  const html = renderDecisionRegime("2026-12-10");
  assert.match(html, /偏多/); assert.match(html, /上升趨勢/); assert.match(html, /100%/);
  assert.match(html, /由 2\/4 改為 3\/4/); assert.match(html, /近五日加權 \+4\.4%/); assert.match(html, /櫃買 \+4\.4%/);
  assert.match(html, /啟發式/); assert.match(html, /不代表適合追空/);
}));

test("renders the exact 1/4 water level as 25%", () => withData({
  "taiex-trend-latest.json": trend({ level: 1, prevLevel: 1 }),
}, () => { assert.match(renderDecisionRegime("2026-12-10"), /抱股水位 1\/4（25%）/); }));

test("classifies a sharp fall distinctly and never tells readers to chase a short", () => withData({
  "taiex-trend-latest.json": trend({ aboveMA20: false, ma20AboveMA60: false, ma20Rising: false, chg5d: -8.2 }),
}, () => {
  const html = renderDecisionRegime("2026-12-10");
  assert.match(html, /偏空/); assert.match(html, /急跌/); assert.match(html, /不代表適合追空/);
}));

test("labels mixed conditions as sideways and does not invent a direction when trend fields are missing", () => withData({
  "taiex-trend-latest.json": trend({ aboveMA20: undefined, ma20AboveMA60: true, ma20Rising: undefined, chg5d: 0 }),
}, () => {
  const html = renderDecisionRegime("2026-12-10");
  assert.match(html, /多空方向：<\/b>資料不足/); assert.match(html, /震盪／待確認/); assert.match(html, /方向判準/); assert.match(html, /≤−7%/);
}));

test("strictly excludes future and mismatched date data; missing inputs are disclosed", () => withData({
  "market-history.json": [{ date: "2026-12-11", taiexClose: 100, tpexClose: 70 }],
  "taiex-trend-latest.json": trend({ tradingDate: "2026-12-11" }),
  "breadth-history.json": [{ date: "2026-12-11", pctAboveMa60: 70 }],
}, () => {
  const html = renderDecisionRegime("2026-12-10");
  assert.match(html, /資料不足/); assert.doesNotMatch(html, /櫃買 \+0\.0%/); assert.doesNotMatch(html, /多空方向：偏多/); assert.doesNotMatch(html, /近 20 個有效交易日區間位置/);
  assert.equal(renderDecisionRegime("2026-12-10x"), "");
}));
