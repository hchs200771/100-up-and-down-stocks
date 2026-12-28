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
import type { FactorBoard } from "../scripts/lib/factor-registry";
const row = {code:"1111",reasons:[{id:"rev_core",text:"營收成長"}],confirms:["near_high"],alerts:["提醒"]};
const shortRow = {...row,code:"2222",day:1};
const board = {date,level:2,long:[row],eventShort:[shortRow],hedge:[],avoid:[shortRow]} as unknown as FactorBoard;
const rating = { code: "1111", side: "多", level: "優先評估", support: "強勢", risk: "<script>", confirm: "已確認" };
test("priority needs sufficient level and near high or fresh event", () => {
  const valid = pool(date, market, board);
  const focus = assess(date, "順勢", [rating], valid);
  assert.match(renderFocus(date, focus), /優先評估 · 多方 甲/);
  assert.doesNotMatch(renderFocus(date, focus), /<script>/);
  assert.equal(renderFocus("2026-12-10", focus), "");
  for (const wrong of [{ code: "9999" }, { side: "空" }, { level: "買進" }, { risk: "" }])
    assert.throws(() => assess(date, "理由", [{ ...rating, ...wrong }], valid));
  assert.throws(() => assess(date, "理由", [rating, rating], valid));
  assert.throws(() => assess(date, "理由", [rating], pool(date, market, {...board,level:1})));
  const bearish = pool(date, market, board);
  const short = assess(date, "反轉", [{ ...rating, code: "2222", side: "空" }], bearish);
  assert.match(renderFocus(date, short), /個股期\(級距1\)/);
  assert.match(renderFocus(date, assess(date, "急跌", [], valid)), /皆無優先/);
});
test("only current board rows qualify, hedge is never priority", () => {
  assert.deepEqual(pool(date,market,{...board,date:"2026-12-10"}),[]);
  assert.equal(pool(date,market,{...board,eventShort:[{...board.eventShort[0],day:2}]})[1].canPrioritize,false);
  const hedge = pool(date,market,{...board,eventShort:[],hedge:["2222"]})[1];
  assert.equal(hedge.canPrioritize,false);
  assert.match(hedge.basis,/只能搭配多單避險/);
  assert.match(pool(date,market,board)[0].basis,/營收成長；接近一年高點；提醒/);
  for (const extra of [{pct:"-8%"},{pct:"+8%"},{amount:1},{flags:{attention:true}},{flags:{disposition:true}},{flags:{lowLiquidity:true}}])
    assert.deepEqual(pool(date,{...market,stockMap:{"1111":{...stock,...extra}}},board),[]);
});

test("research stays collapsed with separate theses and HTTPS sources", () => {
  const candidates = pool(date, market, board);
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
