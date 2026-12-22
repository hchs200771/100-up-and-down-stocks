import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { buildKolBriefInput, compactTranscript } from "../scripts/lib/kol-brief-input.ts";

const day = "2026-12-17";
test("retains short text, posts, context and source offsets while removing unrelated sections", () => {
  const text = "閒聊".repeat(1800) + "投資台積電但不是沒有風險" + "上下文".repeat(100) + "生活".repeat(1800);
  const compact = compactTranscript(text);
  assert.equal(compact.compacted, true);
  assert.match(compact.text, /投資台積電但不是沒有風險/);
  assert.match(compact.text, /原文位置/);
  assert.equal(compactTranscript("短文").text, "短文");
  const input = buildKolBriefInput({ tradingDate: day, generatedAt: "now", items: [{ id: "p", basis: "posts", text }] }, { tradingDate: day, gainers: [{ code: "1", name: "股", pct: 2, extra: 5 }], losers: [] }, "/missing-history-dir");
  assert.equal(input.items[0].text, text);
  assert.deepEqual(input.market.gainers, [{ code: "1", name: "股", pct: 2 }]);
});

test("snapshot remains intact, stale compact is invalidated on disable and failure", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "kol-input-"));
  const script = resolve("scripts/snapshot-kol.ts"), tsx = resolve("node_modules/tsx/dist/loader.mjs");
  const write = (p: string, x: unknown) => writeFileSync(resolve(dir, p), JSON.stringify(x));
  const run = (extra = {}) => execFileSync(process.execPath, ["--import", tsx, script], { cwd: dir, env: { ...process.env, ...extra } });
  try {
    mkdirSync(resolve(dir, "data/tmp"), { recursive: true });
    write("data/market-latest.json", { tradingDate: day, gainers: [], losers: [] });
    write("data/tmp/kol-progress.json", { items: [{ id: "a", publishedAt: day, basis: "transcript", text: "原文" }] });
    run();
    const snapshot = JSON.parse(readFileSync(resolve(dir, "data/tmp/kol-items.json"), "utf8"));
    const compact = JSON.parse(readFileSync(resolve(dir, "data/tmp/kol-brief-input.json"), "utf8"));
    assert.equal(compact.snapshotGeneratedAt, snapshot.generatedAt);
    assert.equal(snapshot.items[0].text, "原文");
    run({ KOL_BRIEF_COMPACT: "0" });
    assert.equal(existsSync(resolve(dir, "data/tmp/kol-brief-input.json")), false);
    write("data/tmp/kol-brief-input.json", { stale: true });
    write("data/market-latest.json", { tradingDate: day });
    run();
    assert.equal(existsSync(resolve(dir, "data/tmp/kol-brief-input.json")), false);
    assert.equal(JSON.parse(readFileSync(resolve(dir, "data/tmp/kol-items.json"), "utf8")).items[0].text, "原文");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("dense transcripts have a budget, preserve endpoints and exact merged source ranges", () => {
  const blocks = Array.from({ length: 70 }, (_, i) => (`第${i}段台股需求成長但可能有風險。` + "內容".repeat(100)).slice(0, 200));
  const original = blocks.join("");
  const result = compactTranscript(original);
  assert.equal(result.compacted, true);
  assert.ok(result.text.length < original.length * 0.7);
  assert.match(result.text, /第0段/);
  assert.match(result.text, /第69段/);
  const ranges = [...result.text.matchAll(/\[原文位置 (\d+)-(\d+)\] ([\s\S]*?)(?=\n\[原文位置 |$)/g)];
  assert.ok(ranges.length > 1);
  for (const [, start, end, excerpt] of ranges) assert.equal(excerpt, original.slice(Number(start), Number(end)));
  for (let i = 1; i < ranges.length; i++) assert.ok(Number(ranges[i - 1][2]) < Number(ranges[i][1]));
});

test("keeps signal-free long text and short transcripts unchanged", () => {
  const noSignal = "日常閒聊與旅行趣事。".repeat(600);
  assert.deepEqual(compactTranscript(noSignal), { text: noSignal, compacted: false });
  const short = "台股需求可能成長但有風險。".repeat(20);
  assert.deepEqual(compactTranscript(short), { text: short, compacted: false });
});

test("retains adjacent negation and risk context around a selected viewpoint", () => {
  const text = "閒聊".repeat(1000) + "不是" + "台股需求成長".repeat(15) + "，但仍有風險" + "閒聊".repeat(1800);
  const result = compactTranscript(text);
  assert.equal(result.compacted, true);
  assert.match(result.text, /不是/);
  assert.match(result.text, /但仍有風險/);
});

test("recognizes English investment viewpoints", () => {
  const text = "ordinary conversation ".repeat(100) + "Stock market demand may increase, but risks remain. " + "ordinary conversation ".repeat(200);
  const result = compactTranscript(text);
  assert.equal(result.compacted, true);
  assert.match(result.text, /Stock market demand may increase, but risks remain/);
});
