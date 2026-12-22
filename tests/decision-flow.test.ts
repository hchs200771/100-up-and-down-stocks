import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { renderDecisionFlow } from "../scripts/lib/decision-flow.ts";

function fixture(root:string,date:string,opts:{missingTpex?:boolean;missingMember?:boolean}={}) {
  const data=resolve(root,"data"), daily=resolve(data,"backtest/wide/daily");
  mkdirSync(resolve(daily,"twse"),{recursive:true}); mkdirSync(resolve(daily,"tpex"),{recursive:true});
  const members=[ ["1111","甲股",".TW"], ["2222","乙股",".TWO"] ];
  writeFileSync(resolve(data,"tw-rrg-alerts.json"),JSON.stringify({asOf:date,sectorStrength:[{sector:"測試族群",short:"測試",members}]}));
  const prior=["2026-12-01","2026-12-02","2026-12-03","2026-12-04","2026-12-07"];
  writeFileSync(resolve(data,"market-history.json"),JSON.stringify([...prior,date].map(date=>({date}))));
  const dailyRows=(d:string,current:boolean)=> current
    ? [{code:"1111",name:"甲股",money:300,change:2},...(opts.missingMember?[]:[{code:"2222",name:"乙股",money:100,change:-1}])]
    : [{code:"1111",name:"甲股",money:100},{code:"2222",name:"乙股",money:100}];
  for(const d of [...prior,date]) {
    for(const market of ["twse","tpex"] as const) {
      if(opts.missingTpex&&d===date&&market==="tpex")continue;
      const rows=market==="twse"?dailyRows(d,d===date):[{code:"9999",name:"基準",money:600,change:0}];
      writeFileSync(resolve(daily,market,`${d}.json.gz`),gzipSync(JSON.stringify({requestedDate:d.replaceAll("-",""),rows})));
    }
  }
  writeFileSync(resolve(data,"market-latest.json"),JSON.stringify({tradingDate:date,stockMap:{"1111":{pct:"+2.00%",chips:{totalNet:3}},"2222":{pct:"-1.00%",chips:{totalNet:-2}}}}));
}

test("renders fixed-basket share changes, breadth, and top-name concentration",()=>{
  const root=mkdtempSync(resolve(tmpdir(),"decision-flow-"));
  const cwd=process.cwd();
  try {
    fixture(root,"2026-12-08");
    process.chdir(root);
    const html=renderDecisionFlow("2026-12-08");
    assert.match(html,/占比增加較多/); assert.match(html,/測試/); assert.match(html,/不是資金淨流入/);
    assert.match(html,/上漲 1\/2/); assert.match(html,/法人買超 1\/2/); assert.match(html,/甲股/);
    assert.match(html,/日期及固定成員覆蓋完整/);
  } finally { process.chdir(cwd); rmSync(root,{recursive:true,force:true}); }
});

test("labels missing market coverage instead of presenting a complete ranking",()=>{
  const root=mkdtempSync(resolve(tmpdir(),"decision-flow-"));
  const cwd=process.cwd();
  try {
    fixture(root,"2026-12-08",{missingTpex:true,missingMember:true}); process.chdir(root);
    const html=renderDecisionFlow("2026-12-08");
    assert.match(html,/資料日期或覆蓋不完整/); assert.match(html,/TPEx 行情檔缺漏/); assert.match(html,/行情列 1\/2/);
  } finally { process.chdir(cwd); rmSync(root,{recursive:true,force:true}); }
});
