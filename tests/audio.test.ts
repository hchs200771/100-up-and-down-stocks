import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { JSDOM } from "jsdom";
import { splitScript, keepEpisodes, podcastRss, type Episode } from "../scripts/lib/audio.ts";

test("audio splitting preserves sentences, punctuation and content", () => {
  const script = "今天盤勢偏弱。資金轉向航空！接下來看風險？最後收尾。";
  const chunks = splitScript(script, 12);
  assert.equal(chunks.join(""), script);
  assert.ok(chunks.every((s) => s.length <= 12));
  assert.ok(chunks.slice(0, -1).every((s) => /[。！？]$/.test(s)));
  const long = "甲".repeat(1601) + "，" + "乙".repeat(1400) + "。\n";
  assert.equal(splitScript(long).join(""), long);
  assert.ok(splitScript(long).every((s) => s.length <= 1500));
  assert.deepEqual(splitScript(""), []);
});

test("podcast RSS is valid XML, escapes URLs, and retains seven unique episodes", () => {
  const episodes: Episode[] = Array.from({ length: 10 }, (_, i) => ({ date: `2026-11-${String(i + 1).padStart(2, "0")}`, url: `https://example.org/audio-${i}.mp3?x=1&y=2`, durationSec: 720, voice: "test", generatedAt: "2026-11-10T08:00:00Z", length: 4321000, type: "audio/mpeg" }));
  const duplicate = { ...episodes[9], url: "https://example.org/replaced.mp3" };
  const kept = keepEpisodes([...episodes, duplicate]);
  assert.equal(kept.length, 7);
  assert.equal(kept[0].url, duplicate.url);
  const dom = new JSDOM(podcastRss([...episodes, duplicate]), { contentType: "text/xml" });
  try {
    const doc = dom.window.document;
    assert.equal(doc.querySelector("parsererror"), null);
    assert.equal(doc.documentElement.getAttribute("version"), "2.0");
    assert.equal(doc.querySelectorAll("item").length, 7);
    assert.equal(doc.querySelector("channel > language")?.textContent, "zh-tw");
    assert.equal(doc.querySelectorAll("item")[1].querySelector("enclosure")?.getAttribute("url"), episodes[8].url);
    assert.equal(doc.querySelector("item > guid")?.textContent, "2026-11-10");
    assert.ok(Number.isFinite(Date.parse(doc.querySelector("pubDate")!.textContent!)));
  } finally {
    dom.window.close();
  }
});

function home() {
  const source = readFileSync(new URL("../scripts/send-report.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("send-report.ts", source, ts.ScriptTarget.Latest, true);
  const node = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === "renderHome")!;
  // renderHome 會讀模組層級的 CHART_LINKS（及其依賴的 YAHOO_QUOTE），一起抽出來才能單獨執行。
  const links = ast.statements.filter((n) => ts.isVariableStatement(n) && /^const (YAHOO_QUOTE|CHART_LINKS)\b/.test(n.getText(ast)));
  const summary = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === "renderSummaryParagraphs")!;
  const js = ts.transpileModule([...links, summary, node].map((n) => n.getText(ast)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const render = runInNewContext(`${js}\nrenderHome`, { escHtml: (s: string) => s, readDataJson: () => null, renderMarketRegime: () => "", renderHoldingLevel: () => "", renderRecentViews: () => "", refsOf: () => undefined, renderToday: (_b: unknown, c: { more?: string }, story = "") => story + (c.more ?? ""), decisionFlow: () => "", decisionRegime: () => "", renderMoneyFlow: () => "", renderFocus: () => "" });
  return render({ a: { date: "2026-11-03", summary: "摘要" }, tabs: [] });
}

test("rendered home includes top audio player, subscription and Media Session support", async () => {
  const html = home();
  const dom = new JSDOM(html);
  try {
    const audio = dom.window.document.querySelector("audio")!;
    assert.equal(audio.preload, "none");
    assert.equal(audio.controls, true);
    assert.equal(dom.window.document.querySelector("#daily-audio-feed")?.getAttribute("href"), "podcast.xml");
    assert.ok(html.indexOf('id="daily-audio"') < html.indexOf("今天的結論"));
    assert.ok(html.includes("mediaSession"));
  } finally {
    dom.window.close();
  }
});

test("home audio shows only matching date and hides the box when there is no audio today", async () => {
  for (const state of ["current", "old", "future", "failed"]) {
    const dom = new JSDOM(home(), { url: "https://example.org/", runScripts: "outside-only" });
    try {
      Object.assign(dom.window, { fetch: async () => {
        if (state === "failed") throw new Error("offline");
        return { ok: true, json: async () => ({ date: state === "old" ? "2026-11-02" : state === "future" ? "2026-11-04" : "2026-11-03", url: "https://example.org/market.mp3", durationSec: 720 }) };
      } });
      dom.window.eval(dom.window.document.querySelector("script")!.textContent!);
      await new Promise((r) => setTimeout(r, 0));
      const box = dom.window.document.querySelector<HTMLElement>("#daily-audio")!;
      if (state === "current") { assert.equal(box.hidden, false); assert.ok(box.textContent?.includes("約 12 分鐘")); }
      else assert.equal(box.hidden, true);
    } finally {
      dom.window.close();
    }
  }
});

test("market audio extracts keep dates, monthly HY comparison and exclude stale snapshots", async () => {
  const { marketExtracts } = await import("../scripts/build-audio-brief.ts");
  const date = "2026-11-09";
  const credit = Array.from({ length: 22 }, (_, i) => ({ date: i === 21 ? date : `2026-10-${String(i + 1).padStart(2, '0')}`, hyOas: 300 + i, sp500: 6000 }));
  const breadth = [{ date, pctAboveMa60: 13.7, pctAboveMa20: 9.8, n: 1729 }];
  const foreign = { tradingDate: date, stale: false, today: { spotYi: -900 }, position: { entryPrice: 123 } };
  const extracts = marketExtracts(date, breadth, credit, foreign);
  assert.deepEqual(extracts.breadth, { date, pctAboveMa60: 13.7, n: 1729 });
  assert.deepEqual(extracts.creditSpread, { date, hyOas: 321, monthAgo: { date: '2026-10-01', hyOas: 300 } });
  assert.deepEqual(extracts.foreignSpot, { date, today: { spotYi: -900 } });
  assert.deepEqual(marketExtracts('2026-11-10', breadth, credit, foreign), { breadth: null, creditSpread: null, foreignSpot: null });
  assert.equal(marketExtracts(date, null, null, { ...foreign, stale: true }).foreignSpot, null);
  assert.equal(marketExtracts(date, null, [credit.at(-1)], null).creditSpread?.monthAgo, undefined);
});
