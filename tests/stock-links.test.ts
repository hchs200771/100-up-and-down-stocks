import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { linkifyStocks, stockCode, stockName, yahooUrl } from "../scripts/lib/stock-links.ts";
import { renderThemePage } from "../scripts/lib/theme-page.ts";

test("stock names use the latest snapshot and theme links escape names and preserve unknown codes", () => {
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "stock-links-"));
  try {
    const dir = join(root, "data/revenue-history");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "2026-09.json"), JSON.stringify({ stocks: {
      "3081": { n: "舊名稱", m: "tpex" },
      "2330": { n: "台積電", m: "twse" },
      "6452": { n: "康友-KY", m: "twse" },
    } }));
    writeFileSync(join(dir, "2026-10.json"), JSON.stringify({ stocks: {
      "3081": { n: "聯亞", m: "tpex" },
      "3105": { n: "穩懋", m: "tpex" },
      "9998": { n: `測試&<>"'`, m: "twse" },
    } }));
    process.chdir(root);

    assert.equal(stockName("3081"), "聯亞");
    assert.equal(stockName("2330"), "台積電");
    assert.equal(stockName("9999"), "9999");
    assert.equal(yahooUrl("3081"), "https://tw.stock.yahoo.com/quote/3081.TWO");
    assert.equal(yahooUrl("2330", "technical-analysis"), "https://tw.stock.yahoo.com/quote/2330.TW/technical-analysis");
    assert.equal(yahooUrl("9999"), "https://tw.stock.yahoo.com/quote/9999.TW");
    assert.ok(linkifyStocks("舊名稱、聯亞").includes('rel="noopener">舊名稱</a>'));

    // 券商分點與一般用詞不連；名稱後面接漲跌幅仍要連
    assert.ok(!linkifyStocks("聯亞-中壢大買").includes("<a"));
    assert.ok(linkifyStocks("聯亞-1.2%").includes(">聯亞</a>"));

    assert.equal(stockCode("康友"), "6452");
    assert.equal(stockCode("不存在公司"), undefined);
    const theme = { id: "cpo", name: "光學", recentShare: 0, baselineShare: 0, ratio: 1, z: 0, recentMentions: 0, accelerating: false, tickers: ["3081", "3105", "9998", "9999"] };
    const html = renderThemePage({ date: "2026-10-20", generatedAt: "2026-10-20T18:00:00+08:00", articles: 0, warnings: [], signals: [theme, { ...theme, id: "empty", tickers: [] }] }, [], {});
    assert.ok(html.includes('<a href="https://tw.stock.yahoo.com/quote/3081.TWO" target="_blank" rel="noopener">聯亞</a>、<a href="https://tw.stock.yahoo.com/quote/3105.TWO" target="_blank" rel="noopener">穩懋</a>'));
    assert.ok(html.includes('rel="noopener">測試&amp;&lt;&gt;&quot;&#39;</a>、<a href="https://tw.stock.yahoo.com/quote/9999.TW" target="_blank" rel="noopener">9999</a>'));
    assert.ok(html.includes("<td>—</td>"));
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
});
