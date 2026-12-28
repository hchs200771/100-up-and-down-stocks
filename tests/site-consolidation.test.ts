import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { READ_ORDER, SUBPAGES, TAB_ALIASES, renderSiteNav } from "../scripts/lib/nav";
import { renderStrategyRedirect, renderStrongTracking } from "../scripts/lib/strong-tracking-page";

const base = {
  tradingDate: "2026-11-09", generatedAt: "2026-11-09T08:00:00Z", warnings: [], signals: [],
  universe: { minFutVolume: 100, listed: 200, liquid: 150 },
  positions: { open: [], closed: [], total: 0, stats: { ma20: null, d60: null } },
};

test("合併頁保留兩份追蹤表，腳本與 ID 不互相覆寫，摘要按已平倉統計", () => {
  const html = renderStrongTracking({ ...base, others: [] }, {
    ...base, regime: null, watch: [], positions: { ...base.positions, stats: null },
  }, [
    { ma20: { status: "closed", ret: 4 }, d60: { status: "open" } },
    { ma20: { status: "closed", ret: -2 }, d60: { status: "closed", ret: 6 } },
  ], [{ status: "closed", r: 2 }, { status: "closed", r: -1 }, { status: "open", r: 20 }]);
  const dom = new JSDOM(html, { url: "https://example.org/", runScripts: "outside-only" });
  try {
    const doc = dom.window.document;
    for (const script of doc.querySelectorAll("script")) dom.window.eval(script.textContent!);
    const sections = [...doc.querySelectorAll("section[id]")].map((s) => s.id);
    assert.deepEqual(sections, ["new-high", "pullback"]);
    assert.equal(doc.querySelectorAll("nav").length, 1);
    const ids = [...doc.querySelectorAll("[id]")].map((s) => s.id);
    assert.equal(ids.length, new Set(ids).size);
    for (const id of ["new-high-open", "new-high-closed", "pullback-open", "pullback-closed"])
      assert.equal(doc.getElementById(id)?.textContent, "沒有");
    assert.ok(doc.querySelector('[aria-label="策略摘要"]')!.textContent!.includes("創新高 MA20：部位 2、已平倉 2、勝 1、已平倉平均 1.00%"));
    assert.ok(html.includes("回檔買進：部位 3、已平倉 2、勝 1、已平倉平均 0.50R"));
    const input = doc.getElementById("pullback-eq") as HTMLInputElement;
    input.value = "1000000";
    input.dispatchEvent(new dom.window.Event("input"));
    assert.equal(dom.window.localStorage.getItem("pbEq"), "1000000");
  } finally { dom.window.close(); }
});

test("無快取仍保留兩節；舊掃描網址導向正確段落", () => {
  const html = renderStrongTracking(null, null, [], []);
  assert.ok(html.includes('id="new-high"'));
  assert.ok(html.includes('id="pullback"'));
  assert.ok(!html.includes("NaN"));
  for (const anchor of ["new-high", "pullback"] as const) {
    const doc = new JSDOM(renderStrategyRedirect(anchor)).window.document;
    assert.equal(doc.querySelector("a")?.getAttribute("href"), `strong-tracking.html#${anchor}`);
    assert.equal(doc.querySelector("meta[http-equiv]")?.getAttribute("content"), `0;url=strong-tracking.html#${anchor}`);
  }
});

test("導覽移除營收舊頁並保留選股池 hash 別名", () => {
  const html = renderSiteNav("index.html");
  assert.equal(TAB_ALIASES["🏆 終極選股池"], "🧭 多空名單");
  assert.ok(READ_ORDER.includes("🧭 多空名單"));
  assert.ok(!SUBPAGES.some((p) => p.file === "strong-tracking.html"));
  assert.ok(!/revenue-picks\.html|revenue-industry\.html|pullback-scan\.html|new-high-scan\.html/.test(html));
  assert.ok(html.includes('href="revenue.html"'));
  assert.ok(html.includes('href="revenue-decline.html"'));
});
