import assert from "node:assert/strict";
import test from "node:test";

import { P1_MARKER, p1UiSnippet } from "../scripts/lib/p1-ui.ts";

test("p1UiSnippet: 含四項功能與冪等 marker", () => {
  const s = p1UiSnippet();
  assert.ok(s.includes(P1_MARKER));
  assert.ok(s.includes("p1-databar")); // 資料日標示
  assert.ok(s.includes("p1-def")); // 指標定義
  assert.ok(s.includes("p1-sig")); // 訊號徽章篩選
  assert.ok(s.includes("URLSearchParams")); // URL 帶條件
  assert.ok(s.includes("20日線")); // 定義字典
  assert.ok(s.includes("小型期貨"));
});

test("p1UiSnippet: 不含未跳脫的 template placeholder", () => {
  assert.ok(!p1UiSnippet().includes("${"));
});

test("p1UiSnippet: 沒有個股期貨的卡片不被誤標（京鼎迴歸）", async () => {
  const { JSDOM } = await import("jsdom");
  const html = `<!DOCTYPE html><html><head><title>t</title></head><body>
<h1>贏家分點</h1>
<article class="stock-group" data-fut="0" data-small="0"><header class="stock-header"><h2>京鼎 3413</h2></header><p>備註：A 級贏家名單（沒有個股期貨）</p></article>
<article class="stock-group" data-fut="1" data-small="1"><header class="stock-header"><h2>台積電 2330</h2><span class="chip fut">個股期貨 · 小型</span></header><p>備註：A 級贏家名單（有個股期貨）</p></article>
</body></html>`;
  const dom = new JSDOM(html, { url: "https://example.com/broker-watch.html", runScripts: "dangerously" });
  const script = p1UiSnippet().match(/<script[^>]*>([\s\S]*)<\/script>/)[1];
  dom.window.eval(script);
  const doc = dom.window.document;
  const labels = [...doc.querySelectorAll(".p1-sig")].map((b) => b.textContent);
  assert.ok(labels.includes("有個股期貨（1）"), `labels: ${labels.join(",")}`);
  assert.ok(labels.includes("小型期貨（1）"), `labels: ${labels.join(",")}`);
  assert.equal(doc.querySelectorAll(".p1-badge").length, 0);
});
