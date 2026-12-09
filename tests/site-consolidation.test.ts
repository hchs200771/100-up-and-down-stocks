import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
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
  assert.equal(TAB_ALIASES["🏆 終極選股池"], "👀 觀察名單");
  assert.ok(READ_ORDER.includes("👀 觀察名單"));
  assert.ok(SUBPAGES.some((p) => p.file === "strong-tracking.html"));
  assert.ok(!/revenue-picks\.html|revenue-industry\.html|pullback-scan\.html|new-high-scan\.html/.test(html));
  assert.ok(html.includes('href="revenue.html"'));
  assert.ok(html.includes('href="revenue-decline.html"'));
});

// 執行實際 renderPicks，避免把腳本入口的檔案寫入副作用帶進測試。
function picksRenderer(tracking: unknown) {
  const source = readFileSync(new URL("../scripts/send-report.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("send-report.ts", source, ts.ScriptTarget.Latest, true);
  const wanted = new Set(["renderPicks", "renderPickFutures", "escHtml"]);
  const nodes = ast.statements.filter((n) => ts.isFunctionDeclaration(n) && wanted.has(n.name?.text ?? ""));
  const js = ts.transpileModule(nodes.map((n) => n.getText(ast)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  return runInNewContext(`${js}\nrenderPicks`, { readDataJson: () => tracking });
}

test("觀察名單依獨立來源與代號排序，不修改原資料；分數僅次要呈現並讀取追蹤數據", () => {
  const entry = (code: string, labels: string[], score: number) => ({
    rank: 99, code, name: `測試${code}`, close: 20, score, type: "等待確認", sector: "電子", futures: null,
    reason: "原因", signals: labels.map((label) => ({ label, detail: "訊號細節", tone: "pos" })),
    plan: { entry: "進場", stop: "停損", exit: "出場" }, metrics: { quadrant: "領先" },
  });
  const picks = { date: "2026-11-09", basis: {}, regimeNotes: [], short: [], long: [
    entry("3000", ["動能強"], 100),
    entry("2000", ["外資連買", "外資顯著買超", "投信顯著買超"], 90),
    entry("4000", ["營收核心", "族群趨勢"], 10),
  ] };
  const before = structuredClone(picks);
  const tracking = { byHorizon: Object.fromEntries(["long", "short"].flatMap((kind) => [5, 20].map((d) => [`${kind}:T+${d}`, { avgExcessPct: -d / 10, entryDates: d + 2 }]))) };
  const html = picksRenderer(tracking)(picks);
  const dom = new JSDOM(html);
  try {
    const doc = dom.window.document;
    assert.deepEqual([...doc.querySelectorAll("table tr td:first-child")].map((td) => td.textContent!.trim()), ["測試4000 4000", "測試2000 2000", "測試3000 3000"]);
    assert.equal([...doc.querySelectorAll("th")].filter((th) => th.textContent === "分數（未驗證）").length, 1);
    assert.ok(!/Top 10|99\.|終極選股池/.test(html));
    assert.ok(html.includes("T+5 超額 -0.50%（7 個進場日）"));
    assert.ok(html.includes("T+20 超額 -2.00%（22 個進場日）"));
    assert.deepEqual(picks, before);
    assert.ok(picksRenderer(null)(picks).includes("T+5 尚無追蹤數據"));
  } finally { dom.window.close(); }
});
