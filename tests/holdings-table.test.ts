import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { reviewHtml, unrealized } from "../scripts/build-private-pages.ts";

test("持倉表：Yahoo 連結、買法、理由與停損各一欄，缺的寫清楚", () => {
  const html = reviewHtml({ date: "2026-12-29", holdings: [
    { name: "台積電", code: "2330", kind: "個股", side: "多", stop: "900", stopStatus: "已觸發", qty: 2, unit: "張", multiplier: 1000, avgPrice: 1000, price: 890, fx: 1, reason: "看好<先進>製程", note: "說明" },
    { name: "Intel", code: "INTC", kind: "個股期貨", side: "空", stop: "未設", stopStatus: "未設停損", reason: "", note: "說明" },
    { name: "未知公司", kind: "加碼方式待核", note: "說明" },
  ] }, null);
  const doc = new JSDOM(html).window.document;
  const rows = [...doc.querySelectorAll("table.holdings tbody tr")];
  const cells = rows.map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent));
  assert.deepEqual(cells, [
    ["台積電 2330", "現股多", "2 張", "1,000現價 890", "−220,000−11%", "900已觸發", "說明", "看好<先進>製程"],
    ["未知公司", "待確認—", "—", "—現價 —", "—", "未設", "說明", "未填"],
    ["Intel INTC", "個股期貨空", "—", "—現價 —", "—", "未設", "說明", "未填"],
  ]);
  assert.deepEqual(rows.map((r) => r.querySelector("a")?.getAttribute("href")),
    ["https://tw.stock.yahoo.com/quote/2330.TW", undefined, "https://tw.stock.yahoo.com/quote/INTC"]);
  assert.match(html, /−220,000 元<\/b>（2 筆缺資料，未計入）/);
});

test("損益：空單跌價賺錢，美股換台幣", () => {
  const short = unrealized({ name: "甲", side: "空", qty: 1, multiplier: 100, avgPrice: 585, price: 639, fx: 1, note: "" })!;
  assert.equal(short.twd, -5400);
  assert.equal(unrealized({ name: "乙", side: "多", qty: 10, multiplier: 1, avgPrice: 100, price: 110, fx: 33, note: "" })!.twd, 3300);
});

test("持倉分三區、預設收合：現股 → 期貨選擇權 → 美股，沒有的區塊不出現", () => {
  const groups = (holdings: { name: string; code?: string; kind?: string; note: string }[]) =>
    [...new JSDOM(reviewHtml({ date: "2026-12-29", holdings }, null)).window.document.querySelectorAll("details.hgroup")]
      .map((d) => [d.hasAttribute("open"), d.querySelector("summary b")?.textContent, [...d.querySelectorAll("td.nm a")].map((a) => a.textContent)]);
  const us = { name: "Intel", code: "INTC", kind: "個股", note: "" };
  const opt = { name: "台指", code: "TXO", kind: "選擇權", note: "" };
  const fut = { name: "台達電", code: "2308", kind: "個股期貨", note: "" };
  const margin = { name: "晟田", code: "4541", kind: "融資", note: "" };
  assert.deepEqual(groups([us, opt, fut, margin]), [
    [false, "現股（含融資）", ["晟田"]], [false, "期貨選擇權", ["台指", "台達電"]], [false, "美股", ["Intel"]],
  ]);
  assert.deepEqual(groups([us]).map((g) => g[1]), ["美股"]);
});
