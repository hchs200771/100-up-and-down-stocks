import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { parseBrokerViews, parseCsv, ratingOf, renderBrokerViewsPage, renderRecentViews, targetOf, viewText } from "../scripts/lib/broker-views";

const head = "date,broker,type,stock,industry,rating,target_price,note\n";
const good = '2026-12-30,大和資本 Daiwa,外資,致茂(2360),設備,買進（初評）,"1,735 元（前值 無，首評）","說明 https://money.udn.com/money/story/1 結尾"\n';

test("CSV 引號、逗號、換行與跳脫", () => {
  assert.deepEqual(parseCsv('\uFEFFa,"b,1","c""d\ne"\r\n\r\nx,y,z'), [["a", "b,1", 'c"d\ne'], ["x", "y", "z"]]);
});
test("評等與目標價的升降分開看", () => {
  assert.deepEqual(ratingOf("買進（調升目標價）"), { rating: "買進", action: null });
  assert.deepEqual(ratingOf("買進（維持）；目標價調降"), { rating: "買進", action: "維持" });
  assert.deepEqual(ratingOf("降評（加碼→中立）、調降目標價"), { rating: "中立", action: "降評" });
  assert.deepEqual(ratingOf("優於大盤（由買進調降）、調升目標價"), { rating: "優於大盤", action: "降評" });
  assert.deepEqual(ratingOf("★未載（調升目標價）"), { rating: null, action: null });
  assert.deepEqual(targetOf("3,500 元（前值 3,300 元）"), { target: 3500, prevTarget: 3300 });
  assert.deepEqual(targetOf("待確認"), { target: null, prevTarget: null });
});
test("錯位、未來日期、非個股不收；改版就停", () => {
  const r = parseBrokerViews(head + good
    + "2026-12-07,★未具名（本土投顧）,內資,欣興(3037),載板,買進,980 元（前值 1,820 元）,x\n"
    + "2099-01-01,高盛,外資,台積電(2330),半導體,買進,1 元,x\n"
    + "2026-12-08,高盛,外資,半導體產業,半導體,買進,未載,x\n"
    + "2026-10-01,高盛,外資,台積電(2330),半導體,買進,1 元,x\n", "2027-01-01");
  assert.equal(r.skipped, 2);
  assert.deepEqual(r.items.map(v => [v.broker, v.code, v.target, v.links[0].media]), [["大和", "2360", 1735, "經濟日報"]]);
  assert.throws(() => parseBrokerViews("date,x\n1,2", "2027-01-01"), /改版/);
});
test("頁面逸出外部文字、不放摘要，搜尋與 ?code= 可用", () => {
  const { items, notes } = parseBrokerViews(head + good + "2026-12-31,★未具名（本土投顧）,內資,<b>壞</b>(1234),x,未載,未載,javascript:alert(1)\n", "2027-01-01");
  assert.match(notes.get(items[0].key)!, /說明/);
  items[0].digest = { of: "x", points: ["訂單<i>增加"], risk: "", eps: [{ year: 2027, value: 69.4 }], pe: 25 };
  const html = renderBrokerViewsPage({ generatedAt: "", source: "", through: "2026-12-31", skipped: 0, items }, { 2360: 867.5 }, "2026-12-31");
  assert.match(html, /訂單&lt;i&gt;增加/);
  assert.match(html, /\+100%<small>比收盤 867\.5/);
  assert.doesNotMatch(html, /<b>壞|javascript:alert|說明|結尾/);
  const dom = new JSDOM(html, { url: "https://example.org/broker-views.html?code=2360", runScripts: "dangerously" });
  const doc = dom.window.document, input = doc.querySelector("input")!;
  assert.equal(doc.querySelector<HTMLDetailsElement>("#s2360")!.open, true);
  assert.equal(doc.querySelector<HTMLElement>("#s1234")!.hidden, true);
  input.value = "大和"; input.dispatchEvent(new dom.window.Event("input"));
  assert.match(doc.querySelector(".count")!.textContent!, /找到 1 檔/);
  input.value = ""; input.dispatchEvent(new dom.window.Event("input"));
  const hidden = () => ["#s2360", "#s1234"].map(s => doc.querySelector<HTMLElement>(s)!.hidden);
  assert.deepEqual(hidden(), [false, true], "預設只看有目標價的");
  doc.querySelector<HTMLElement>('[data-f="rating"]')!.click();
  assert.deepEqual(hidden(), [true, false]);
  dom.window.close();
  assert.equal(viewText(items[0]), "評等「買進」（首次評等），目標價 1,735 元");
});
test("首頁只放 7 天內的觀點，來源停更就不顯示", () => {
  const { items } = parseBrokerViews(head + good, "2027-01-20");
  const d = { generatedAt: "", source: "", through: "", skipped: 0, items };
  assert.match(renderRecentViews(d, "2026-12-31"), /致茂 2360/);
  assert.equal(renderRecentViews(d, "2027-01-20"), "");
  assert.equal(renderRecentViews(d, "2026-12-29"), "");
  assert.equal(renderRecentViews(null, "2026-12-31"), "");
});
