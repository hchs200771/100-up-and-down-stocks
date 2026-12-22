import test from "node:test";
import assert from "node:assert/strict";
import { pool, assess, renderFocus } from "../scripts/lib/trade-focus.ts";
const date = "2026-12-11";
const stock = { name: "甲", pct: "+1%", amount: 6e7, chips: { totalNet: 5 } };
const market = {
  tradingDate: date,
  stockMap: {
    "1111": stock,
    "2222": { ...stock, name: "乙", pct: "-2%", chips: { totalNet: -5 }, futures: { level: "級距1" } },
  },
  closeMap: { "1111": 20, "2222": 30 },
};
const analysis = {
  date,
  playbook: "可現在介入：甲",
  gainers: [{ category: "電子", stocks: ["甲(1111)"], stage: "啟動", entryAction: "標準持有" }],
  losers: [],
};
const rev = { longs: [], shorts: [{ code: "2222", reason: "反轉" }] };
const rating = { code: "1111", side: "多", level: "優先評估", support: "強勢", risk: "<script>", confirm: "已確認" };
test("priority needs aligned regime, playbook and side", () => {
  const valid = pool(date, market, analysis, undefined, rev, "green", false);
  const focus = assess(date, "順勢", [rating], valid);
  assert.match(renderFocus(date, focus), /優先評估 · 多方 甲/);
  assert.doesNotMatch(renderFocus(date, focus), /<script>/);
  assert.equal(renderFocus("2026-12-10", focus), "");
  for (const wrong of [{ code: "9999" }, { side: "空" }, { level: "買進" }, { risk: "" }])
    assert.throws(() => assess(date, "理由", [{ ...rating, ...wrong }], valid));
  assert.throws(() => assess(date, "理由", [rating, rating], valid));
  assert.throws(() => assess(date, "理由", [rating], pool(date, market, analysis, undefined, rev, "red", true)));
  const bearish = pool(date, market, analysis, undefined, rev, "red", false);
  const short = assess(date, "反轉", [{ ...rating, code: "2222", side: "空" }], bearish);
  assert.match(renderFocus(date, short), /個股期\(級距1\)/);
  assert.match(renderFocus(date, assess(date, "急跌", [], valid)), /皆無優先/);
});
test("short horizon is bullish, stale snapshots excluded and no priority when playbook empty", () => {
  const empty = { ...analysis, playbook: "可現在介入：今日無" };
  const picks = { date, short: [{ code: "1111", reason: "外資買超" }], long: [] };
  const result = pool(date, market, empty, picks, rev, "green", false).find((x) => x.code === "1111");
  assert.equal(result?.side, "多");
  assert.equal(result?.canPrioritize, false);
  assert.equal(pool(date, market, empty, { ...picks, date: "2026-12-10" }, rev, "green", false).length, 1);
  assert.throws(() => pool(date, market, { ...empty, date: "2026-12-10" }, picks, rev, "green", false));
});

test("research stays collapsed with separate theses and HTTPS sources", () => {
  const candidates = pool(date, market, analysis, undefined, rev, "red", false);
  const f = assess(
    date,
    "觀察",
    [
      { ...rating, level: "等待確認" },
      { ...rating, side: "空", code: "2222" },
    ],
    candidates,
  );
  for (const item of f.items)
    item.research = {
      news: ["<script>"],
      thesis: "判斷",
      outlook: "產業",
      quarter: "第三季",
      metrics: [{ label: "毛利率", value: "10%" }],
      earnings: "財報",
      sources: [
        { label: "公告", url: "https://example.com/q3" },
        { label: "錯誤連結", url: "javascript:alert(1)" },
      ],
    };
  const html = renderFocus(date, f);
  assert.equal(html.match(/<details data-focus-code=/g)?.length, 2);
  assert.doesNotMatch(html, /<details[^>]* open|javascript:|<script>/);
  assert.match(html, /潛在催化劑/);
  assert.match(html, /看空原因/);
  assert.match(html, /https:\/\/example.com\/q3/);
});
