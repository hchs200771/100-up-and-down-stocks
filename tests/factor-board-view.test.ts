import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { renderToday, renderBoardPage, stopPrice } from "../scripts/lib/factor-board-view";
import { stockRefs } from "../scripts/lib/stock-refs";
import type { OutlookItem } from "../scripts/lib/revenue-outlook";
import type { BoardRow, FactorBoard } from "../scripts/lib/factor-registry";
import { RETIRED_PAGES, SUBPAGES, TAB_ALIASES, renderSiteNav } from "../scripts/lib/nav";
import { renderFactorLabPage } from "../scripts/lib/factor-lab-page";

const date = "2026-12-24";
const row: BoardRow = {code:"2049", name:'上銀<script>"', industry:"機械", close:394.5,
  ma20:320, ma60:null, fromHigh:null, money20:1e8, days:7, futures:null,
  reasons:[{id:"rev_core",text:"年增 <30%"}], confirms:["near_high"], brokers:[], events:[], alerts:[]};
const board: FactorBoard = {date, prevDate:"2026-12-23",generatedAt:date,level:1,maxPositions:2,
  long:[row,row,row],avoid:[{...row,reasons:[{id:"rev_drop",text:"衰退"}]}],hedge:[],eventShort:[],
  changes:{longIn:[],longOut:[],avoidIn:[],avoidOut:[]},calendar:[],track:null,warnings:["private error"],
  basis:{revenueMonth:"2026-11",revenueCarried:0,earningsQuarter:null,contractQuarter:null,priceDays:0,adjustedThrough:null,quotesThrough:null,universe:0}};
test("各檔水位用當天持有上限",()=>{
  for(const level of [null,0,1,2,3,4]) {
    const maxPositions = level == null ? null : Math.floor(level*2.5);
    const html = renderToday({...board,level,maxPositions},{date});
    assert.ok(html.includes(level == null ? "今天大盤資料不完整，先不開新倉" : level===0 ? "水位 0%，今天不開新倉" :
      `水位 ${level*25}%，最多抱 ${maxPositions} 檔`));
  }
});
test("缺檔與過期仍能產生首頁數字，沒有舊名單",()=>{
  for(const b of [null,undefined,{...board,date:"2026-12-23"}]){
    const html=renderToday(b,{date,market:{breadth:{up:123,down:456}}});
    assert.match(html,/今天沒有名單資料/);
    assert.match(html,/456/);
    assert.doesNotMatch(html,/上銀/);
  }
});
test("停損往上取，不會多跳一檔",()=>{
  assert.deepEqual([9.99,12.15,56.5,111.5,394.5,400,600,1205].map(stopPrice),[9,10.95,50.9,100.5,355.5,360,540,1085]);
});
test("第三檔提醒、逸出內容與搜尋",()=>{
  for(const html of [renderToday(board,{date}),renderBoardPage(board)]){
    assert.equal(html.match(/同產業已有 2 檔，先不加/g)?.length,1);
    assert.match(html,/上銀&lt;script&gt;&quot;/);
    assert.match(html,/<summary><b><a href="https:\/\/tw\.stock\.yahoo\.com\/quote\/2049\.TW"/);
    assert.doesNotMatch(html,/上銀<script>|private error|near_high/);
  }
  const dom = new JSDOM(renderBoardPage(board),{runScripts:"dangerously"});
  const input = dom.window.document.querySelector("input")!;
  const group = dom.window.document.querySelector("details[data-group]")!;
  for(const q of ["9999","2049","上銀",""]) {
    input.value=q;
    input.dispatchEvent(new dom.window.Event("input"));
    assert.equal(group.hidden,q==="9999");
    assert.equal(group.open,q==="2049" || q==="上銀");
  }
  dom.window.close();
});
test("參考資訊只補充說明，不改名單與順序；方向相反才提醒",()=>{
  const item=(code:string,call:OutlookItem["call"])=>({key:code,code,name:code,date:"2026-12-10",industry:"",evidence:"",fugle:null,of:"",seen:"",call,driver:"其他",claim:"<i>說法",timing:"",caveat:""}) as OutlookItem;
  const view=(code:string,d:string)=>({key:"",date:d,broker:"高盛",brokerHint:"",code,name:"",rating:"買進",action:null,target:500,prevTarget:450,links:[]});
  const refs=stockRefs({quarter:"2027Q1",classifiedAt:"",items:[item("2049","down"),item("1111","up"),item("3333","up")]},
    {generatedAt:"",source:"",through:"",skipped:0,items:[view("2049","2026-12-20"),view("1111","2026-10-01"),view("3333","2026-12-31")]},date);
  const b={...board,long:[row,{...row,code:"2222",name:"乙",confirms:[]}],avoid:[{...row,code:"1111",name:"丙",confirms:[]}]};
  const order=(h:string)=>[...h.matchAll(/data-stock="([^ "]+)/g)].map(m=>m[1]);
  for(const [a,z] of [[renderToday(b,{date}),renderToday(b,{date,refs})],[renderBoardPage(b),renderBoardPage(b,refs)]]){
    assert.deepEqual(order(z),order(a));
    assert.match(z,/公司說會變差/); assert.match(z,/公司說會變好/); assert.match(z,/參考，不影響排名/);
    assert.match(z,/高盛 12\/20，評等「買進」，目標價 450 → 500 元/); assert.match(z,/&lt;i&gt;說法/);
    assert.equal(z.match(/券商觀點：/g)?.length,1,"超過 30 天與未來的觀點不放");
    assert.doesNotMatch(a,/參考，不影響排名/);
  }
  assert.match(renderToday(b,{date,refs}),/2 家公司說第 1 季有動能<\/a>，其中 0 檔/);
  assert.deepEqual(stockRefs({quarter:"2026Q4",classifiedAt:"",items:[item("2049","up")]},null,date).byCode,{},"過期的季不放");
  const dom=new JSDOM(renderBoardPage(b,refs),{runScripts:"dangerously"}), doc=dom.window.document, button=doc.querySelector<HTMLElement>(".fb-near")!;
  const hidden=()=>[...doc.querySelectorAll<HTMLElement>("[data-stock]")].map(x=>x.hidden);
  button.click(); assert.deepEqual(hidden(),[false,true,false],"只篩做多名單");
  button.click(); assert.deepEqual(hidden(),[false,false,false]);
  dom.window.close();
});
test("下架頁不在導覽，舊分頁轉入多空名單",()=>{
  for(const {file} of RETIRED_PAGES){
    assert.ok(!SUBPAGES.some(p=>p.file===file));
    assert.ok(!renderSiteNav("index.html").includes(file));
  }
  for(const key of ["👀 觀察名單","🏦 大戶籌碼","🏆 終極選股池"]) assert.equal(TAB_ALIASES[key],"🧭 多空名單");
  const lab=renderFactorLabPage([{title:"淘汰的實驗",verdict:"不成立",date,id:"removed",question:"問題",verdictNote:"結果",summary:"摘要",method:"方法",source:{}}],{});
  assert.doesNotMatch(lab,/淘汰的實驗/);
  assert.match(lab,/另有 1 個驗證後/);
});

test("完整報告沒有名單或日期錯置時，保留市場區塊與唯一國際行情位置", () => {
  const cwd = mkdtempSync(join(tmpdir(), "board-home-"));
  try {
    mkdirSync(join(cwd, "data"));
    writeFileSync(join(cwd, "data/analysis-latest.json"), JSON.stringify({
      date, timestamp:date, summary:"測試摘要", gainers:[], losers:[],
    }));
    for (const stale of [false,true]) {
      if (stale) writeFileSync(join(cwd, "data/factor-board-latest.json"), JSON.stringify({...board,date:"2026-12-23"}));
      execFileSync(process.execPath, ["--import",import.meta.resolve("tsx"),resolve("scripts/send-report.ts"),"--no-email"], {cwd});
      const html = readFileSync(join(cwd, "data/report-latest.html"),"utf8");
      assert.match(html,/今天沒有名單資料/);
      assert.match(html,/測試摘要/);
      assert.equal(html.split("<!--WORLD_MARKETS-->").length,2);
      assert.doesNotMatch(html,/上銀|觀察名單|大戶籌碼|設質|回檔買進|避險基金/);
    }
  } finally {
    rmSync(cwd,{recursive:true,force:true});
  }
});

test("財報短空、個股期市值、近期日期和成績用實際資料", () => {
  const b = {...board,
    long:[{...row, futures:{level:"級距3",margin:"20.25%",lot:789000,lotSmall:39450},
      events:[{date:"2026-12-30",label:"法說會"}]}],
    eventShort:[{...row,day:1,exit:"2026-12-31"}],
    calendar:[{date:"2027-01-09",label:"超過兩週"},{date:"2026-12-25",label:"休市"}],
    track:{since:date,top10:[],avoid:[],long:[{days:5 as const,lists:3,avgPct:1.4,excessPct:0.5,winPct:60}]},
  };
  const home = renderToday(b,{date});
  assert.ok(home.indexOf("休市") < home.lastIndexOf("法說會"));
  assert.doesNotMatch(home,/超過兩週|現在沒有財報短空標的/);
  assert.match(home,/回補 2026-12-31/);
  assert.match(home,/資金至少要 789 萬/);
  assert.match(home,/資金至少要 39.45 萬/);
  assert.match(renderBoardPage(b),/3 份名單，5 日平均報酬 1.4%/);
});
