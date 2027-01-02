import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { claudeBatches, madeUpNumbers } from "../scripts/lib/claude-batch";
import { hasGuidance, latestCalls, moved, outlookQuarter, outlookTrack, quarterMonths, renderRevenueOutlookPage, revenueOf, sinceOf, type OutlookItem } from "../scripts/lib/revenue-outlook";

const month = (m: string, rev: number, prevY: number) => ({ month: m, stocks: { "1234": { rev, prevY } } });
const item = (x: Partial<OutlookItem>): OutlookItem => ({ key: "k", code: "1234", name: "測試", date: "2026-12-01", industry: "IC設計", evidence: "僅簡報", fugle: null, of: "", seen: "2027-01-01",
  call: "up", driver: "漲價反映進來", claim: "說法", timing: "2027Q1 起", caveat: "公司沒有說明", ...x });

test("目標季在季末前 15 天換下一季，跨年正確", () => {
  assert.equal(outlookQuarter("2027-01-01"), "2027Q1");
  assert.equal(outlookQuarter("2026-12-16"), "2026Q4");
  assert.equal(outlookQuarter("2026-12-17"), "2027Q1");
  assert.deepEqual(quarterMonths("2027Q1", -1), ["2026-10", "2026-11", "2026-12"]);
  assert.equal(sinceOf("2027Q1"), "2026-11-01");
});
test("沒有展望的場次不送判讀", () => {
  const s = (guidance: string) => hasGuidance({ key: "", code: "", name: "", date: "", analysis: { industry: "", guidance, drivers: [], risks: [], qaHighlights: [], evidence: "" } });
  assert.equal(s("本次未提供明確展望。"), false);
  assert.equal(s("未提供財測。公司預期第一季出貨增加。"), true);
});
test("月營收對帳：和上一季月平均比", () => {
  const months = [month("2026-10", 100, 100), month("2026-11", 100, 100), month("2026-12", 100, 100), month("2027-01", 130, 100)];
  const r = revenueOf("1234", months, "2027Q1")!;
  assert.equal(r.posted.length, 1);
  assert.ok(Math.abs(r.posted[0].vsPrev! - 0.3) < 1e-9);
  assert.equal(moved(r), true);
  assert.equal(moved(revenueOf("1234", months.slice(0, 3), "2027Q1")), false, "年增 0% 不算反映");
  assert.equal(revenueOf("1234", months.slice(1), "2027Q1")!.posted[0].vsPrev, null, "上一季不完整就不比");
  assert.equal(revenueOf("9999", months, "2027Q1"), null);
});
test("後來沒提營收的場次不會蓋掉先前的說法", () => {
  assert.deepEqual(latestCalls([item({ call: "up" }), item({ date: "2026-12-20", call: "none" })]).map(i => i.call), ["up"]);
  assert.deepEqual(latestCalls([item({ call: "up" }), item({ date: "2026-12-20", call: "down" })]).map(i => i.call), ["down"]);
});
test("改寫多出來的數字不採用；整批失敗不中斷", async () => {
  assert.deepEqual(madeUpNumbers("2027 年第 1 季增 1,200 億、35%", "明年首季增1200億"), [35]);
  const warn = console.warn; console.warn = () => {};
  try {
    const out = await claudeBatches<{ id: string; t: string }>(["增 20%", "增 30%", "壞"], 2, {}, r => r.map(x => x.id).join(), "t",
      async p => { if (p === "3") throw new Error("x"); return [{ id: "1", t: "增 20%" }, { id: "2", t: "增 99%" }, { id: "3", t: "別批" }]; });
    assert.deepEqual([...out.keys()], [0]);
  } finally { console.warn = warn; }
});
test("股價成績從整理出說法的隔天算起，同一檔同一說法只算一次", () => {
  const days = Array.from({ length: 30 }, (_, i) => `2027-02-${String(i + 1).padStart(2, "0")}`), starts: number[] = [];
  const t = outlookTrack([item({ seen: "2027-02-03" }), item({ key: "b", seen: "2027-02-05" }), item({ code: "9", call: "down", seen: "2027-02-20" }), item({ code: "8", call: "none" })],
    days, (_c, s) => { starts.push(s); return 5; }, () => 2);
  assert.deepEqual(starts, [3]);
  assert.deepEqual(t, [{ call: "up", days: 20, n: 1, avgPct: 5, excessPct: 3 }]);
});
test("頁面：分類、原因與「還沒跟上」篩選", () => {
  const html = renderRevenueOutlookPage({ quarter: "2027Q1", classifiedAt: "2027-01-01T00:00:00+08:00", items: [
    item({ claim: "<b>壞</b>" }), item({ code: "5678", call: "down", driver: "其他" }), item({ code: "4321", driver: "新產能開出" })] },
  [month("2026-11", 100, 50)], 3);
  assert.doesNotMatch(html, /<b>壞|2027Q1/);
  const dom = new JSDOM(html, { runScripts: "dangerously" }), doc = dom.window.document;
  const shown = () => [...doc.querySelectorAll<HTMLElement>(".card")].filter(c => !c.hidden).map(c => c.dataset.key!.slice(0, 4));
  const click = (s: string) => doc.querySelector<HTMLElement>(s)!.click();
  assert.deepEqual(shown(), ["1234", "4321"]);
  click('[data-d="新產能開出"]'); assert.deepEqual(shown(), ["4321"]);
  click('[data-d="新產能開出"]'); click("input[type=checkbox]"); assert.deepEqual(shown(), ["4321"]);
  click('[data-f="down"]'); assert.deepEqual(shown(), ["5678"]);
  dom.window.close();
});
