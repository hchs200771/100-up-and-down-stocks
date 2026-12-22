import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { renderDecisionCandidates } from "../scripts/lib/decision-candidates.ts";

test("decision candidates use same-day data, require reversal context and explain triggers", () => {
  const root = mkdtempSync(resolve(tmpdir(), "decision-candidates-"));
  const cwd = process.cwd();
  try {
    process.chdir(root);
    mkdirSync("data/price-history", { recursive: true });
    const dates = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"];
    for (const [i, date] of dates.entries()) writeFileSync(`data/price-history/${date}.json`, JSON.stringify({ "1111": [100, 98, 96, 97, 97][i], "2222": [100, 102, 104, 103, 103][i], "3333": 100 }));
    writeFileSync("data/market-history.json", JSON.stringify(dates.map((date, i) => ({ date, taiexClose: 20000 + i * 10 }))));
    writeFileSync("data/market-latest.json", JSON.stringify({ tradingDate: "2026-12-07", closeMap: { "1111": 98, "2222": 102 },
      stockMap: { "1111": { futures: { level: "級距1", margin: "13.50%" } }, "2222": { futures: { level: "", margin: "22.95%" } } },
      gainers: [{ code: "1111", name: "回測股", pct: 1, close: 98, amount: 50_000_000 }],
      losers: [{ code: "2222", name: "反彈股", pct: -1, close: 102, amount: 60_000_000 }, { code: "3333", name: "單日跌", pct: -2, close: 98, amount: 80_000_000 }] }));
    const html = renderDecisionCandidates("2026-12-07");
    assert.match(html, /回測股/);
    assert.match(html, /反彈股/);
    assert.match(html, /回測股[^<]*<\/b><span[^>]*>個股期\(級距1 13\.50%\)/);
    assert.match(html, /反彈股[^<]*<\/b><span[^>]*>個股期\(22\.95%\)/);
    assert.doesNotMatch(html, /單日跌/);
    assert.match(html, /等待：/);
    assert.match(html, /失效：/);
    assert.match(html, /券源未核實/);
    assert.doesNotMatch(renderDecisionCandidates("2026-12-08"), /回測股|反彈股/);
    assert.match(renderDecisionCandidates("2026-02-30"), /日期格式錯誤/);
  } finally { process.chdir(cwd); rmSync(root, { recursive: true, force: true }); }
});

test("insufficient trading history suppresses screening", () => {
  const root = mkdtempSync(resolve(tmpdir(), "decision-candidates-empty-"));
  const cwd = process.cwd();
  try {
    process.chdir(root);
    mkdirSync("data/price-history", { recursive: true });
    for (const date of ["2026-12-01", "2026-12-02", "2026-12-03"]) writeFileSync(`data/price-history/${date}.json`, JSON.stringify({ "1111": 100 }));
    writeFileSync("data/market-latest.json", JSON.stringify({ tradingDate: "2026-12-03", closeMap: { "1111": 120 }, gainers: [{ code: "1111", pct: 10, close: 120, amount: 100_000_000 }], losers: [] }));
    writeFileSync("data/market-history.json", "[]");
    assert.equal(renderDecisionCandidates("2026-12-03"), "");
  } finally { process.chdir(cwd); rmSync(root, { recursive: true, force: true }); }
});
