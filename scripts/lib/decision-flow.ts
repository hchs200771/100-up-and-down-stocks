import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { resolve } from "node:path";

type MemberTuple = [string, string, string?];
interface Sector { sector: string; short?: string; members: MemberTuple[] }
interface DailyRow { code: string; name?: string; money?: number; close?: number; change?: number }
interface Snapshot { requestedDate?: string; rows?: DailyRow[] }
interface MarketStock { pct?: number | string; chips?: { totalNet?: number } }
interface Market { tradingDate?: string; stockMap?: Record<string, MarketStock>; gainers?: Array<{code:string;pct:number;chips?:{totalNet?:number}}> }
interface FlowRow { name:string; share:number; prior:number; delta:number; rising:number; risingCount:number; buy:number; chipCount:number; chipMissing:number; topName:string; topShare:number }

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const pct = (x:number) => `${(x * 100).toFixed(2)}%`;
const esc = (s:string) => s.replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));

function readJson<T>(path:string):T|null {
  try { return JSON.parse(readFileSync(path,"utf8")) as T; } catch { return null; }
}
function readDaily(date:string, market:"twse"|"tpex"):DailyRow[]|null {
  const path=resolve(process.cwd(),`data/backtest/wide/daily/${market}/${date}.json.gz`);
  try {
    const data=JSON.parse(gunzipSync(readFileSync(path)).toString("utf8")) as Snapshot;
    if (data.requestedDate !== date.replaceAll("-","")) return null;
    return Array.isArray(data.rows) && data.rows.length > 0 ? data.rows : null;
  } catch { return null; }
}

/** Render fixed-basket turnover-share changes and price/institutional breadth for the requested date. */
export function renderDecisionFlow(date:string):string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return `<section class="decision-flow"><h2>固定族群成交熱度</h2><p>日期格式錯誤，資料未顯示。</p></section>`;
  const rrg=readJson<{asOf?:string;sectorStrength?:Sector[]}>(resolve(process.cwd(),"data/tw-rrg-alerts.json"));
  const market=readJson<Market>(resolve(process.cwd(),"data/market-latest.json"));
  const alertsDate=rrg?.asOf;
  const marketDate=market?.tradingDate;
  const twse=readDaily(date,"twse"), tpex=readDaily(date,"tpex");
  const rows=[...(twse??[]),...(tpex??[])];
  const issues:string[]=[];
  if (!rrg?.sectorStrength?.length) issues.push("固定族群清單缺漏");
  if (alertsDate!==date) issues.push(`族群日期 ${alertsDate??"缺漏"}，應為 ${date}`);
  if (marketDate!==date) issues.push(`市場日期 ${marketDate??"缺漏"}，應為 ${date}`);
  if (!twse) issues.push("TWSE 行情檔缺漏或日期不符");
  if (!tpex) issues.push("TPEx 行情檔缺漏或日期不符");
  const sectors=rrg?.sectorStrength??[];
  const history=readJson<Array<{date:string}>>(resolve(process.cwd(),"data/market-history.json"));
  const tradingDates=(history??[]).map(x=>x.date).filter(x=>typeof x==="string").sort();
  const currentIndex=tradingDates.indexOf(date);
  const priorDates=currentIndex>=5?tradingDates.slice(currentIndex-5,currentIndex):[];
  const baskets=sectors.map(s=>new Set((s.members??[]).map(m=>m[0])));
  const total=rows.reduce((sum,r)=>sum+(finite(r.money)&&r.money>0?r.money:0),0);
  const rowByCode=new Map(rows.map(r=>[r.code,r]));
  if (!Number.isFinite(total)||total<=0) issues.push("當日兩市場成交額分母缺漏");
  const priorSnapshots:Array<{date:string;rows:DailyRow[]}>=[];
  for (const d of priorDates) {
    const a=readDaily(d,"twse"), b=readDaily(d,"tpex");
    if (!a||!b) { issues.push(`${d} 兩市場行情檔缺漏`); continue; }
    priorSnapshots.push({date:d,rows:[...a,...b]});
  }
  if (currentIndex<5||priorSnapshots.length!==5) issues.push(`前五個交易日基準缺漏（取得 ${priorSnapshots.length}/5 日）`);
  const stocks=market?.stockMap??{};
  const baselines = priorSnapshots.map(({ rows }) => ({
    total: rows.reduce((sum, row) => sum + (finite(row.money) && row.money > 0 ? row.money : 0), 0),
    byCode: new Map(rows.map(row => [row.code, row])),
  }));
  const flows:FlowRow[]=[];
  for (let si=0;si<sectors.length;si++) {
    const sector=sectors[si], codes=[...baskets[si]];
    const todayRows=codes.map(c=>rowByCode.get(c)).filter((r):r is DailyRow=>!!r&&finite(r.money));
    const missing=codes.length-todayRows.length;
    const currentShare=total>0&&missing===0?todayRows.reduce((s,r)=>s+(r.money??0),0)/total:null;
    let priorShare=0, validPrior=0;
    for (const { total: all, byCode: m } of baselines) {
      if (!(all > 0)) continue;
      const found=codes.map(c=>m.get(c)).filter((r):r is DailyRow=>!!r&&finite(r.money));
      if(found.length!==codes.length) continue;
      priorShare+=found.reduce((s,r)=>s+(r.money??0),0)/all; validPrior++;
    }
    priorShare=validPrior===5?priorShare/validPrior:null;
    const rising=todayRows.filter(r=>finite(r.change)?r.change>0:(parseFloat(String(stocks[r.code]?.pct??""))>0)).length;
    let buy=0,chipCount=0;
    for(const code of codes){ const c=stocks[code]?.chips?.totalNet; if(finite(c)){chipCount++;if(c>0)buy++;} }
    const top=todayRows.reduce((best,r)=> (r.money??0)>(best?.money??-1)?r:best,undefined as DailyRow|undefined);
    const topShare=(top?.money??0)>0?((top!.money!)/(todayRows.reduce((s,r)=>s+(r.money??0),0)||1)):0;
    if(missing) issues.push(`${sector.short??sector.sector} 行情列 ${todayRows.length}/${codes.length}`);
    if(validPrior!==5) issues.push(`${sector.short??sector.sector} 基準覆蓋 ${validPrior}/5 日`);
    const delta=currentShare!==null&&priorShare!==null?currentShare-priorShare:null;
    flows.push({name:sector.short??sector.sector,share:currentShare??0,prior:priorShare??0,delta:delta??0,rising,risingCount:todayRows.length,buy,chipCount,chipMissing:codes.length-chipCount,topName:top?.name??top?.code??"—",topShare});
  }
  const complete=issues.length===0;
  const ranked=complete?flows.filter(f=>f.delta!==0).sort((a,b)=>b.delta-a.delta):[];
  const increasing=ranked.filter(f=>f.delta>0).slice(0,4), decreasing=ranked.filter(f=>f.delta<0).slice(-4).reverse();
  const largest=complete?[...flows].sort((a,b)=>b.share-a.share)[0]:undefined;
  const pp=(x:number)=>`${x>=0?"+":""}${(x*100).toFixed(2)} 個百分點`;
  const line=(f:FlowRow)=>`<li><b>${esc(f.name)}</b> ${pct(f.prior)} → ${pct(f.share)}（${pp(f.delta)}）；上漲 ${f.rising}/${f.risingCount}、法人買超 ${f.buy}/${f.chipCount}${f.chipMissing?`，缺 ${f.chipMissing} 檔籌碼`:""}；最大個股 ${esc(f.topName)} 占組內成交 ${pct(f.topShare)}</li>`;
  const htmlList=(title:string,list:FlowRow[])=>`<h3>${title}</h3>${list.length?`<ol>${list.slice(0,2).map(line).join("")}</ol>${list.length>2?`<details><summary>查看其餘 ${list.length-2} 組</summary><ol start="3">${list.slice(2).map(line).join("")}</ol></details>`:""}`:"<p>無可比較資料</p>"}`;
  return `<section class="decision-flow"><style>.decision-flow{margin:1em 0;padding:.7em;border:1px solid #ddd;border-radius:10px;line-height:1.5}.decision-flow h2{font-size:1.1em;margin:.1em 0 .35em}.decision-flow h3{font-size:1em;margin:.6em 0 .15em}.decision-flow ol{padding-left:1.3em;margin:.15em 0}.decision-flow li{margin:.35em 0}.decision-flow .muted{color:#666;font-size:.88em}</style><h2>固定族群成交熱度｜${date}</h2><p>成交占比前五交易日平均 → 今日。固定籃子僅比較 ${sectors.length} 組；成交熱度變化<b>不是資金淨流入</b>。${complete?"":"資料日期或覆蓋不完整，不產生排名。"}</p><p>成交占比最大：${largest?`${esc(largest.name)} ${pct(largest.share)}`:"資料缺漏"}。上漲家數為價格廣度；法人買超家數為籌碼廣度，不代表淨買超金額。</p>${htmlList("占比增加較多",increasing)}${htmlList("占比減少較多",decreasing)}<p class="muted">資料提醒：${issues.length?issues.map(esc).join("；"):"日期及固定成員覆蓋完整"}。</p></section>`;
}

