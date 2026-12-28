import test from "node:test";
import assert from "node:assert/strict";
import { parseStockFuturesMargining, futuresLabel } from "../scripts/lib/stock-futures.ts";
import { renderHtml, withFutures, type BrokerReport } from "../scripts/fetch-broker-watch.ts";

const rows = [
  { Contract: "CDF", UnderlyingSecurityCode: "2330", ContractName: "台積電期貨", GroupLevel: "級距1", InitialMarginRate: "13.50%" },
  { Contract: "QFF", UnderlyingSecurityCode: "2330", ContractName: "小型台積電期貨", GroupLevel: "級距1", InitialMarginRate: "13.50%" },
  { Contract: "DIF", UnderlyingSecurityCode: "3702", ContractName: "大聯大期貨", GroupLevel: "級距2", InitialMarginRate: "16.20%" },
];

test("margining 解析合併標準＋小型，不互相覆寫", () => {
  const map = parseStockFuturesMargining(rows);
  assert.deepEqual(map["2330"], { level: "級距1", margin: "13.50%", small: true });
  assert.deepEqual(map["3702"], { level: "級距2", margin: "16.20%" });
  // 小型列在前也一樣
  const reversed = parseStockFuturesMargining([...rows].reverse());
  assert.equal(reversed["2330"].small, true);
  assert.equal(reversed["2330"].level, "級距1");
  assert.deepEqual(parseStockFuturesMargining(null), {});
  assert.deepEqual(parseStockFuturesMargining([{ ContractName: "x" }]), {});
});

test("徽章文字有小型才標小型", () => {
  assert.equal(futuresLabel({ level: "級距1", margin: "13.50%", small: true }), "級距1 13.50% · 小型");
  assert.equal(futuresLabel({ level: "級距2", margin: "16.20%" }), "級距2 16.20%");
});

test("贏家分點頁標籤與篩選帶小型", async () => {
  const item = (stockCode: string, stockName: string) => ({
    pageId: stockCode, title: stockName, stockCode, stockName, broker: "兆豐證券", brokerCode: "7000",
    threshold: 100, direction: "雙向" as const, grade: "A", note: "", lastTriggerDate: "", lastTriggerNet: null,
    status: "ok" as const, net: 200, triggered: true, triggered5: true,
    recent5: [{ date: "2026-12-14", net: 200 }], lastTrigger: { date: "2026-12-14", close: 100, net: 200 },
  });
  const report: BrokerReport = { tradingDate: "2026-12-14", notion: true, items: [item("2330", "台積電"), item("3702", "大聯大")] };
  const withFut = await withFutures(report, async () => parseStockFuturesMargining(rows));
  const html = renderHtml(withFut);
  assert.match(html, /個股期貨 · 小型/);
  assert.match(html, /data-small="1"/);
  assert.match(html, /data-small="0"/);
  assert.match(html, /只看有個股期貨/);
  assert.match(html, /只看有小型期貨/);
  assert.match(html, /顯示全部分點/);
  assert.match(html, /data-ma="0"/); // 無 MA20 資料時預設不顯示，勾顯示全部才看
  assert.match(html, /20日線\s*資料不足/);
  // 抓不到期貨清單時不中斷、不標籤
  const fallback = await withFutures(report, async () => { throw new Error("down"); });
  assert.equal(fallback.items[0].futures, undefined);
});
