import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { missingBarDates, parseBranchAmounts, parseDailyLots, rangePosition, toFill, vwap } from "../scripts/lib/broker-fills.ts";
import { renderHtml, type ReportItem } from "../scripts/fetch-broker-watch.ts";

const bar = { open: 100, high: 110, low: 90, close: 105, volume: 1_000_000, money: 101_000_000 };

test("分點均價 = 日榜金額（千元）÷ 明細張數；沒進榜就是 null", () => {
  const lots = parseDailyLots('<TD class="t4n0">2026/12/28</TD>\n<TD class="t3n1">1,200</TD>\n<TD class="t3n1">20</TD>');
  assert.deepEqual(lots.get("2026-12-28"), [1200, 20]);
  const html = `資料日期：20261228<SCRIPT>GenLink2stk('AS2317','鴻海');\n//-->\n</SCRIPT>\n\n</td>\n<td class="t3n1" nowrap>120,600</td>\n<td class="t3n1" nowrap>2,000</td>`;
  const amounts = parseBranchAmounts(html, "2026-12-28")!;
  assert.deepEqual(amounts, { 2317: [120600, 2000] });
  assert.deepEqual(toFill([1200, 20], amounts["2317"] as [number, number]), { buy: 1200, sell: 20, buyAvg: 100.5, sellAvg: 100 });
  assert.equal(toFill([1200, 20], undefined).buyAvg, null);
  assert.equal(parseBranchAmounts(html, "2026-12-24"), null); // 日期不符不可當成當天
});

test("均價位置：0 為最低、100 為最高；張數太少不判斷", () => {
  assert.equal(vwap([bar]), 101);
  assert.equal(rangePosition(95, 500, bar), 25);
  assert.equal(rangePosition(95, 5, bar), null);
});

test("同一天觸發時，佔當日成交比例大的排前面，並畫出股價線與倍數", () => {
  const item = (code: string, net: number): ReportItem => ({
    pageId: code, title: code, stockCode: code, stockName: code, broker: "測試-分點", brokerCode: "1234", brokerHq: "1000",
    threshold: 100, direction: "雙向", grade: "", note: "", lastTriggerDate: "", lastTriggerNet: null, status: "ok", net, triggered5: true,
    recent5: [{ date: "2026-12-28", net }], recent10: [{ date: "2026-12-28", net }],
  });
  const doc = new JSDOM(renderHtml({
    tradingDate: "2026-12-28", notion: false, items: [item("big", 500), item("strong", 200)],
    bars: { big: { "2026-12-28": { ...bar, volume: 50_000_000, money: 5_050_000_000 } }, strong: { "2026-12-28": bar } },
    fills: { "strong-1234": { "2026-12-28": { buy: 200, sell: 0, buyAvg: 95, sellAvg: null } } },
  })).window.document;
  const groups = [...doc.querySelectorAll(".stock-group")];
  assert.match(groups[0].querySelector("h2")!.textContent!, /strong/); // 20% 排在 1% 前面，雖然張數較少
  assert.match(groups[0].querySelector(".power")!.textContent!, /門檻的 2\.0 倍 · 佔當日成交 20%/);
  assert.match(groups[0].querySelector(".fills")!.textContent!, /買 200 張，均價 95（比當日均價低 5\.9%，在當日低檔）/);
  assert.equal(groups[0].querySelectorAll(".price-line").length, 1);
  assert.equal(groups[0].querySelectorAll(".candle, .day-avg, .fill-buy, .fill-sell").length, 0);
  assert.equal(groups[0].querySelector("[data-tip]")!.getAttribute("data-tip"), "12/28 買超 200 張\n佔當日成交 20%\n分點買進均價 95\n收盤 105");
  assert.equal(groups[0].querySelector(".price-tag text")!.textContent, "105"); // 右側股價軸標出最新收盤
  assert.match(groups[0].querySelector(".fills")!.textContent!, /近 10 日股價 90–110，最新收盤 105 在區間 75%（高檔）/);
});

test("上市櫃任一邊缺行情檔就列為要補抓", () => {
  const dir = mkdtempSync(join(tmpdir(), "bars-"));
  try {
    for (const market of ["twse", "tpex"]) mkdirSync(join(dir, market));
    for (const path of ["twse/2026-12-28", "tpex/2026-12-28", "twse/2026-12-29"]) writeFileSync(join(dir, `${path}.json.gz`), "");
    assert.deepEqual(missingBarDates(["2026-12-28", "2026-12-29"], dir), ["2026-12-29"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
