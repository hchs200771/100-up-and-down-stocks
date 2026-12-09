import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { latestKolHistory, selectKolSnapshot, writeKolProgress, readKolProgress } from "../scripts/lib/kol-snapshot.ts";

const day = "2026-11-03";
test("snapshot includes ready unseen and same-day items, excludes old, deferred and prior seen", () => {
  const item = (id: string, extra = {}) => ({ id, publishedAt: day, ...extra });
  const ready = [item("new"), item("today"), item("seen"), item("pending", { deferred: true }),
    item("old", { publishedAt: "2026-10-01" }), item("posts", { postIds: ["p1", "p2"] }),
    item("read-posts", { postIds: ["p1"] })];
  assert.deepEqual(selectKolSnapshot(ready, { today: day, seen: "2026-11-02", p1: "2026-11-02" }, day).map((it) => it.id), ["new", "today", "posts"]);
});

test("history fallback skips malformed, empty and future files and derives legacy date from filename", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "kol-history-"));
  try {
    writeFileSync(resolve(dir, "2026-10-14.json"), JSON.stringify({ overview: "cached", items: [{ insight: "ready" }] }));
    writeFileSync(resolve(dir, "2026-11-01.json"), "broken");
    writeFileSync(resolve(dir, "2026-11-02.json"), JSON.stringify({ items: [] }));
    writeFileSync(resolve(dir, "2026-11-04.json"), JSON.stringify({ items: [{}] }));
    assert.equal(latestKolHistory(dir, day)?.date, "2026-10-14");
    const path = resolve(dir, "progress.json");
    writeKolProgress(path, [{ id: "ready", publishedAt: day }]);
    assert.equal(readKolProgress(path)[0].id, "ready");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("attach uses history on missing/empty/invalid worker output, and marks only snapshot items seen", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "kol-attach-"));
  const script = resolve("scripts/attach-kol.ts");
  const tsx = resolve("node_modules/tsx/dist/loader.mjs");
  try {
    mkdirSync(resolve(dir, "data/kol/history"), { recursive: true });
    mkdirSync(resolve(dir, "data/tmp"), { recursive: true });
    const write = (path: string, value: unknown) => writeFileSync(resolve(dir, path), JSON.stringify(value));
    const read = (path: string) => JSON.parse(readFileSync(resolve(dir, path), "utf8"));
    const attach = () => execFileSync(process.execPath, ["--import", tsx, script], { cwd: dir });
    write("data/analysis-latest.json", { date: day });
    write("data/kol/history/2026-10-14.json", { overview: "cached", items: [{ insight: "old" }] });
    attach();
    assert.equal(read("data/analysis-latest.json").kol.date, "2026-10-14");
    write("data/tmp/kol-items.json", { tradingDate: day, items: [] });
    write("data/tmp/kol-brief.json", { items: [] });
    attach();
    assert.equal(read("data/analysis-latest.json").kol.date, "2026-10-14");
    const ready = { id: "ready", source: "test", platform: "youtube", title: "ready", url: "https://example.com", publishedAt: day, basis: "transcript" };
    write("data/tmp/kol-items.json", { tradingDate: day, items: [ready] });
    write("data/tmp/kol-brief.json", { items: "invalid" });
    attach();
    assert.equal(read("data/analysis-latest.json").kol.date, "2026-10-14");
    write("data/tmp/kol-progress.json", { items: [ready, { ...ready, id: "finished-after-snapshot" }] });
    write("data/tmp/kol-brief.json", { overview: "fresh", items: [{ id: "ready", insight: "fresh" }, { id: "finished-after-snapshot", insight: "ignore" }] });
    attach();
    assert.equal(read("data/analysis-latest.json").kol.date, day);
    assert.equal(read("data/analysis-latest.json").kol.items.length, 1);
    assert.deepEqual(read("data/kol/seen.json"), { ready: day });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
