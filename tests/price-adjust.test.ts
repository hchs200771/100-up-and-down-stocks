import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { adjustedSeries, calculateAdjustments } from "../scripts/lib/price-adjust";

const day = (date: string, close: number, changeLabel = "", change = 0) => ({ date, rows: [{ code: "1101", close, changeLabel, change }] });

test("官方除息價優先，還原後收盤不會跌破月線", () => {
  const days = Array.from({ length: 20 }, (_, i) => day(String(10 + i), i === 19 ? 95 : 100));
  const events = calculateAdjustments(days, { "29": { "1101": 95 } }).stocks["1101"];
  const a = adjustedSeries(days.map(d => d.date), days.map(d => d.rows[0].close), events);
  assert.equal(a.reduce((s, p) => s + p) / 20, 95);
  assert.deepEqual(events, [["29", .95]]);
});

test("停牌中除息、復牌不比價、連續成交不比價與未來斷點", () => {
  const days = [day("1", 100), day("2", 0), day("3", 91, "Ｘ"), day("4", 92, "X")];
  const events = calculateAdjustments(days, { "2": { "1101": 90 } }).stocks["1101"];
  assert.deepEqual(events, [["3", .9], ["4", null]]);
  const dates = days.map(d => d.date), raw = [100, 0, 91, 92];
  assert.deepEqual(adjustedSeries(dates, raw, events, 2), [90, 90, 91]);
  assert.equal(adjustedSeries(dates, raw, events)[2], undefined);
});

test("第六個報價日超限斷點，續補與一次建立一致", () => {
  const days = Array.from({ length: 6 }, (_, i) => day(String(i), 120, "", 20));
  const seed = days.slice(0, 5), old = calculateAdjustments(seed, {});
  const all = calculateAdjustments(days, {});
  assert.deepEqual(all.stocks["1101"].at(-1), ["5", null]);
  assert.deepEqual(calculateAdjustments([...seed.map(d => ({ ...d, seed: true })), days[5]], {}, old), all);
});

test("每日續算照交易日曆走：缺一天就停在前一天，補齊後才往後，不會漏掉除權息", () => {
  const root = mkdtempSync(join(tmpdir(), "adjust-")), script = resolve("scripts/export-daily-quotes.ts");
  const put = (path: string, value: unknown) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), JSON.stringify(value)); };
  const wide = (date: string, close: number, change: number) => { for (const m of ["twse", "tpex"]) {
    mkdirSync(join(root, "data/backtest/wide/daily", m), { recursive: true });
    writeFileSync(join(root, "data/backtest/wide/daily", m, `${date}.json.gz`), gzipSync(JSON.stringify({ rows: m === "twse" ? [{ code: "1101", close, change, volume: 1 }] : [] })));
  } };
  const run = () => { const r = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), script], { cwd: root, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return JSON.parse(readFileSync(join(root, "data/price-adjustments.json"), "utf8")); };
  try {
    put("research/wide-market/benchmark-input.json", { benchmarkTotalReturn: { TaiwanStockPrice: ["2026-12-30", "2026-12-31", "2027-01-04", "2027-01-05"].map((date) => ({ date })) } });
    put("data/price-history/2026-12-30.json", { "1101": 100 });
    put("data/price-adjustments.json", { from: "2026-12-30", through: "2026-12-30", stocks: {} });
    put("data/backtest/wide/actions/twse-ex-references.json", { rows: [{ code: "1101", date: "2027-01-04", reference: 90 }] });
    wide("2026-12-31", 100, 0); wide("2027-01-05", 91, 1);
    assert.equal(run().through, "2026-12-31");
    wide("2027-01-04", 90, 0);
    assert.deepEqual(run(), { from: "2026-12-30", through: "2027-01-05", stocks: { "1101": [["2027-01-04", 0.9]] } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("行情抓取的交易日曆沒有年份上限", () => {
  const root = mkdtempSync(join(tmpdir(), "calendar-")), file = join(root, "calendar.json");
  try {
    writeFileSync(file, JSON.stringify({ benchmarkTotalReturn: { TaiwanStockPrice: [{ date: "2026-12-31" }, { date: "2027-01-04" }, { date: "2031-01-02" }] } }));
    const code = "import importlib.util,pathlib,sys;s=importlib.util.spec_from_file_location('w',sys.argv[1]);m=importlib.util.module_from_spec(s);sys.modules['w']=m;s.loader.exec_module(m);print(*m.load_calendar(pathlib.Path(sys.argv[2])))";
    assert.equal(execFileSync("python3", ["-c", code, resolve("scripts/fetch-wide-market-history.py"), file], { encoding: "utf8" }).trim(), "20261231 20270104 20310102");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
