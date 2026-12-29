import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { NAV_BLOCK_RE, renderSiteNav, renderSubpageNav } from "../scripts/lib/nav";

test("個股導覽可連到研究快照，發布時能替換導覽且保留七家追蹤事項", () => {
  assert.match(renderSiteNav("index.html"), /href="focus.html"[^>]*>重點關注個股</);
  const source = readFileSync("research/focus.html", "utf8");
  const page = source.replace(NAV_BLOCK_RE, () => renderSubpageNav("focus.html"));
  assert.match(page, /gnav-subitem on" href="focus.html"/);
  assert.match(page, /2026\/12\/29/);
  assert.match(page, /1,942 家到 89 家、20 家、7 家/);
  const ids = [...page.matchAll(/<article id="s(\d+)">([\s\S]+?)<\/article>/g)];
  assert.equal(ids.length, 7);
  assert.equal(new Set(ids.map(m => m[1])).size, 7);
  for (const [, code, card] of ids) {
    assert.ok(page.includes(`href="#s${code}"`));
    assert.match(card, /關注原因/);
    assert.match(card, /下一步/);
  }
});
