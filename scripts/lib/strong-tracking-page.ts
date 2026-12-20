import { fmtTw } from "./time";
import { renderSubpageNav } from "./nav";
import { p1UiSnippet } from "./p1-ui";

const STYLE = `<style>
:root{--bg:#f7f8fa;--card:#fff;--fg:#1a202c;--muted:#64748b;--line:#e2e8f0;--accent:#2563eb;--up:#c2410c;--down:#15803d;--chip:#eef2f7}
@media (prefers-color-scheme:dark){:root{--bg:#0f1420;--card:#171e2e;--fg:#e5eaf3;--muted:#8b98ad;--line:#28334a;--accent:#7aa2ff;--up:#ff8a5c;--down:#4ade80;--chip:#222c42}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,"PingFang TC","Noto Sans TC",sans-serif;padding:16px}
.wrap{max-width:1200px;margin:0 auto}
h1{font-size:20px;margin:4px 0 2px}
h2{font-size:16px;margin:20px 0 6px}
.sub,.note{color:var(--muted);font-size:13px;margin:2px 0}
.note{color:var(--up)}
.regime{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin:12px 0;font-size:13px}
.regime.ok{border-color:var(--down)}.regime.bad{border-color:var(--up)}
.cards{display:flex;flex-wrap:wrap;gap:10px;margin:12px 0}
.card{flex:1 1 150px;display:flex;flex-direction:column;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px}
.card .cname{font-size:14px;font-weight:700}
.card .cdesc{color:var(--muted);font-size:11.5px;line-height:1.5;margin-top:2px;flex:1}
.card b{font-size:17px;line-height:1.2;margin-top:6px}
.card.total{border-color:var(--accent)}.card.total .cname,.card.total b{color:var(--accent)}
.acct{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin:12px 0;font-size:13px}
.acct input{width:130px;background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:3px 6px;font:inherit}
.tablebox{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:10px}
table{border-collapse:collapse;width:100%;min-width:860px;font-size:13px}
th,td{padding:6px 10px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
th:nth-child(-n+2),td:nth-child(-n+2){text-align:left}
th{background:var(--card);color:var(--muted);font-weight:600}
tr:hover td{background:color-mix(in srgb,var(--accent) 6%,transparent)}
a{color:var(--accent);text-decoration:none}
.chip{display:inline-block;background:var(--chip);border-radius:99px;padding:0 8px;font-size:11px;color:var(--muted);margin-right:3px}
.pos{color:var(--up)}.neg{color:var(--down)}.none{color:var(--muted)}
.empty{padding:14px;color:var(--muted);font-size:13px}
details.howto{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:12px 0;font-size:13px;color:var(--muted)}
details.howto summary{cursor:pointer;padding:10px 16px;font-size:14px;font-weight:600;color:var(--fg)}
details.howto .body{padding:0 16px 12px;border-top:1px solid var(--line)}
details.howto p{margin:6px 0}
details.howto b{color:var(--fg)}
</style>`;

const esc = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function renderPullbackHtml(r: any): string {
  const data = JSON.stringify({ signals: r.signals, watch: r.watch, open: r.positions.open, closed: r.positions.closed }).replace(/</g, "\\u003c");
  const reg = r.regime;
  const regText = !reg ? "⚠️ 今天無法判斷盤勢" : reg.ok ? `加權指數 ${reg.close.toLocaleString()} 在 EMA50（${reg.ema50.toLocaleString()}）之上：<b>盤勢濾網通過</b>` : `加權指數 ${reg.close.toLocaleString()} 在 EMA50（${reg.ema50.toLocaleString()}）之下：<b>盤勢濾網未通過</b>，回測在這種時候不進場，今天的訊號只列出、不列入紙上部位`;
  const st = r.positions.stats;
  return `<div class="wrap">
<h1>🪃 回檔買進掃描</h1>
<p class="sub">Martin Luk 式：領漲股回檔碰到 EMA9／EMA21／AVWAP 支撐、收盤重新轉強。只掃個股期貨標的、近 20 日期貨平均成交量 ≥ ${r.universe.minFutVolume} 口。<b>目前是前瞻追蹤，不是下單訊號。</b>資料日：${esc(r.tradingDate)}，更新：${esc(fmtTw(r.generatedAt))}</p>
${r.warnings.map((w: string) => `<p class="note">⚠️ ${esc(w)}</p>`).join("")}
<div class="regime ${reg ? (reg.ok ? "ok" : "bad") : ""}">${regText}</div>
<div class="cards">
<div class="card total"><span class="cname">今日觸發</span><span class="cdesc">收盤符合全部條件</span><b>${r.signals.length}</b></div>
<div class="card"><span class="cname">明日觀察</span><span class="cdesc">領漲股已回檔，收盤離支撐 ≤ 3%</span><b>${r.watch.length}</b></div>
<div class="card"><span class="cname">掃描母體</span><span class="cdesc">期貨標的 ${r.universe.listed} 檔 → 成交量 ≥ ${r.universe.minFutVolume} 口</span><b>${r.universe.liquid}</b></div>
<div class="card"><span class="cname">紙上部位</span><span class="cdesc">持有中／已出場</span><b>${r.positions.open.length}／${st?.n ?? 0}</b></div>
<div class="card"><span class="cname">已出場平均</span><span class="cdesc">回測 +0.49R、勝率約 21%</span><b>${st ? `${st.avgR > 0 ? "+" : ""}${st.avgR}R・${st.win}%` : "—"}</b></div>
</div>
<details class="howto"><summary>規則、回測結果與限制</summary><div class="body">
<p><b>觸發條件（收盤判斷）</b>：近 20 日平均振幅（ADR）≥ 3%；EMA9 > EMA21 > EMA50 且 EMA21 上升；1、3、6 個月任一段漲 ≥ 30%；近 10 日最高收盤比今天高 ≥ 5%（先有回檔）；今天盤中碰到前一日 EMA9、EMA21 或半年低點起算的 AVWAP（1% 內）並收在它之上；紅 K 收在當日上半部；沒收漲停；停損（今天低點下 0.5%）距離 1%～5%。同一檔 5 天內只算一次。</p>
<p><b>出場</b>：盤中跌破停損就出（跳空就以開盤價）；收盤跌破 EMA21 就以收盤價出場；最多抱 60 個交易日。</p>
<p><b>部位</b>：每筆最多虧帳戶 0.5%。口數 = 帳戶 × 0.5% ÷ 每口風險，單檔名目金額不超過帳戶 35%。一口 = 2,000 股；標「小型」的有小型個股期貨（100 股），可用 1/20 口數來做。</p>
<p><b>回測（2019-07～2026-09，個股期貨標的，單邊成本 0.08%）</b>：1,170 筆，勝率 20.9%，平均 +0.49R，8 年中 7 年為正，2022 年 −0.78R。帳戶模擬（每筆 0.5%、加盤勢濾網）年化 15.8%、最大回撤 26%；同期加權報酬指數 27.1%、最大回撤 29%。<b>單獨操作沒贏大盤</b>，所以先追蹤。</p>
<p><b>限制</b>：期貨標的用現在的名單回測，有倖存者偏誤；回測沒有期貨成交量門檻；個股期貨實際滑價可能更大；他本人用 5 分鐘線抓盤中進場、停損更緊，這裡只能用日線。</p>
<p>原始規則來源：Martin Luk 在 X（@martinlukkt）與訪談。這不是投資建議。</p>
</div></details>
<div class="acct"><label>帳戶權益（元）<input id="eq" type="number" min="0" step="10000" placeholder="例如 1000000"></label><span class="sub">輸入後自動算每筆 0.5% 風險的口數，只存在這個瀏覽器</span></div>
<h2>今日觸發</h2>
<div class="tablebox" id="sig"></div>
<h2>明日觀察（盤中可設警示價）</h2>
<div class="tablebox" id="watch"></div>
<h2>紙上部位：持有中</h2>
<div class="tablebox" id="open"></div>
<h2>紙上部位：最近出場</h2>
<div class="tablebox" id="closed"></div>
</div>
<script>
const D=${data};
const $=id=>document.getElementById(id);
const yi=(r,t)=>'<a href="https://tw.stock.yahoo.com/quote/'+r.code+(r.market==='twse'?'.TW':'.TWO')+'" target="_blank" rel="noopener">'+t+'</a>';
const rr=v=>v==null?'<span class="none">—</span>':'<span class="'+(v<0?'neg':'pos')+'">'+(v>0?'+':'')+v.toFixed(2)+'R</span>';
const tbl=(head,rows)=>rows.length?'<table><thead><tr>'+head.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+rows.join('')+'</tbody></table>':'<div class="empty">沒有</div>';
const REASON={stop:'停損',ema21:'跌破EMA21',max:'滿60日'};
let eq=0;try{eq=+localStorage.getItem('pbEq')||0}catch(e){}
$('eq').value=eq||'';
function lots(r){if(!eq)return '<span class="none">—</span>';const n=Math.floor(eq*0.005/r.riskPerContract),cap=Math.floor(eq*0.35/(r.close*2000));const v=Math.min(n,cap);return v>0?v+' 口':'<span class="none">不到 1 口</span>';}
function render(){
  $('sig').innerHTML=tbl(['代號','名稱','收盤','停損','停損距離','每口風險','建議口數','觸及支撐','動能','ADR','期貨日均量','保證金'],D.signals.map(r=>'<tr><td>'+yi(r,r.code)+'</td><td>'+yi(r,r.name)+(r.small?' <span class="chip">小型</span>':'')+(r.dup?' <span class="chip">5日內重複</span>':'')+'</td><td>'+r.close+'</td><td>'+r.stop+'</td><td>'+r.risk+'%</td><td>'+r.riskPerContract.toLocaleString()+'</td><td>'+lots(r)+'</td><td>'+r.supports.map(s=>'<span class="chip">'+s+'</span>').join('')+'</td><td>+'+r.mom+'%</td><td>'+r.adr+'%</td><td>'+r.futVol.toLocaleString()+'</td><td>'+(r.margin??'—')+(r.small?' · 小型':'')+'</td></tr>'));
  $('watch').innerHTML=tbl(['代號','名稱','收盤','回檔','下方支撐（價位／距離）','動能','ADR','期貨日均量'],D.watch.map(r=>'<tr><td>'+yi(r,r.code)+'</td><td>'+yi(r,r.name)+(r.small?' <span class="chip">小型</span>':'')+'</td><td>'+r.close+'</td><td>−'+r.pullback+'%</td><td>'+r.near.map(n=>'<span class="chip">'+n.name+' '+n.price+'（−'+n.dist+'%）</span>').join('')+'</td><td>+'+r.mom+'%</td><td>'+r.adr+'%</td><td>'+r.futVol.toLocaleString()+'</td></tr>'));
  $('open').innerHTML=tbl(['代號','名稱','進場日','進場價','停損','最新收盤','目前 R','持有天數'],D.open.map(p=>'<tr><td>'+yi(p,p.code)+'</td><td>'+yi(p,p.name)+'</td><td>'+p.date+'</td><td>'+p.entry+'</td><td>'+p.stop+'</td><td>'+(p.lastClose??'—')+'</td><td>'+rr(p.r)+'</td><td>'+(p.held??0)+'</td></tr>'));
  $('closed').innerHTML=tbl(['代號','名稱','進場日','進場價','出場日','出場價','原因','R','持有天數'],D.closed.map(p=>'<tr><td>'+yi(p,p.code)+'</td><td>'+yi(p,p.name)+'</td><td>'+p.date+'</td><td>'+p.entry+'</td><td>'+p.exitDate+'</td><td>'+p.exit+'</td><td>'+REASON[p.exitReason]+'</td><td>'+rr(p.r)+'</td><td>'+p.held+'</td></tr>'));
}
$('eq').addEventListener('input',()=>{eq=+$('eq').value||0;try{localStorage.setItem('pbEq',String(eq))}catch(e){}render();});
render();
</script>
`;
}

function renderNewHighHtml(r: any): string {
  const data = JSON.stringify({ signals: r.signals, others: r.others, open: r.positions.open, closed: r.positions.closed }).replace(/</g, "\\u003c");
  const st = r.positions.stats;
  const statText = (s: any) => s ? `${s.avg > 0 ? "+" : ""}${s.avg}%・勝 ${s.win}%` : "—";
  return `<div class="wrap">
<h1>🚀 創新高掃描</h1>
<p class="sub">剛創過一年新高、小拉回後收盤再創 250 日新高（前高在 2～20 個交易日前）。全上市櫃、20 日均成交值 ≥ 3000 萬、排除收漲停。<b>目前是前瞻追蹤，不是下單訊號。</b>資料日：${esc(r.tradingDate)}，更新：${esc(fmtTw(r.generatedAt))}</p>
${r.warnings.map((w: string) => `<p class="note">⚠️ ${esc(w)}</p>`).join("")}
<div class="cards">
<div class="card total"><span class="cname">今日觸發</span><span class="cdesc">收盤符合全部條件</span><b>${r.signals.length}</b></div>
<div class="card"><span class="cname">其他新高</span><span class="cdesc">前高 ≥ 20 日前或收漲停，只列參考</span><b>${r.others.length}</b></div>
<div class="card"><span class="cname">紙上部位</span><span class="cdesc">持有中／累計筆數</span><b>${r.positions.open.length}／${r.positions.total}</b></div>
<div class="card"><span class="cname">MA20 出場</span><span class="cdesc">已出場平均（回測 +1.72%、勝率 25%）</span><b>${statText(st.ma20)}</b></div>
<div class="card"><span class="cname">抱滿 60 日</span><span class="cdesc">已出場平均（回測 +2.85%、勝率 20%）</span><b>${statText(st.d60)}</b></div>
</div>
<details class="howto"><summary>規則、回測結果與限制</summary><div class="body">
<p><b>觸發條件（收盤判斷，還原權值）</b>：收盤 &gt; 前 250 個交易日的最高價；那個最高點在 2～20 個交易日前（剛創過高、拉回後再創高）；沒收漲停；收盤 ≥ 10 元；20 日均成交值 ≥ 3000 萬。同一檔 20 個交易日內只算一次。</p>
<p><b>停損與出場</b>：停損 = 突破當天 K 棒低點；盤中跌破就出（跳空則以開盤價）。紙上部位同時記兩種出場：① 收盤跌破 MA20 出場（最多 120 日）；② 不看均線、抱滿 60 個交易日。報酬已扣來回成本 0.6%。</p>
<p><b>回測（全上市櫃，近 5 年 2021-10～2026-09，2454 筆）</b>：① MA20 出場：勝率 24.9%、平均賺 20.2%／賠 4.4%（盈虧比 4.6）、每筆 +1.72%、扣等權大盤 +1.06%，7 年中 6 年贏大盤（2022 年 −2.5%）。② 抱滿 60 日：勝率 19.6%、盈虧比 7.1、每筆 +2.85%、扣大盤 +1.75%，7/7 年贏大盤。</p>
<p><b>比較過但較差的</b>：很久沒創高的第一根（前高 120～250 日前）每筆只有 +0.5%；停損守前高 −1% 盈虧比更高但每筆更少；第一根黑 K 出場每筆 −0.3%；跌破 MA10 出場 +0.3～0.6%；要求族群同步創高沒有穩定加分。美股 S&amp;P 500 同規則幾乎沒有超額。</p>
<p><b>限制</b>：勝率只有 2 成上下，連續停損 5～10 次很正常，每筆風險要小；收盤進場要用最後一盤；回測沒限制同時持有檔數；這是機械規則，沒看基本面與新聞。這不是投資建議。</p>
</div></details>
<h2>今日觸發（依停損距離排序）</h2>
<div class="tablebox" id="sig"></div>
<h2>其他新高（參考，不列入紙上部位）</h2>
<div class="tablebox" id="others"></div>
<h2>紙上部位：持有中</h2>
<div class="tablebox" id="open"></div>
<h2>紙上部位：兩種出場都結束</h2>
<div class="tablebox" id="closed"></div>
</div>
<script>
const D=${data};
const $=id=>document.getElementById(id);
const yi=(r,t)=>'<a href="https://tw.stock.yahoo.com/quote/'+r.code+(r.market==='twse'?'.TW':'.TWO')+'" target="_blank" rel="noopener">'+t+'</a>';
const pc=v=>v==null?'<span class="none">—</span>':'<span class="'+(v<0?'neg':'pos')+'">'+(v>0?'+':'')+v.toFixed(2)+'%</span>';
const tbl=(head,rows)=>rows.length?'<table><thead><tr>'+head.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+rows.join('')+'</tbody></table>':'<div class="empty">沒有</div>';
const REASON={stop:'停損',ma20:'跌破MA20',d60:'滿60日',max:'滿120日'};
const leg=l=>l.status==='open'?'<span class="none">持有中</span>':pc(l.ret)+' <span class="chip">'+REASON[l.reason]+' '+l.exitDate+'</span>';
const hrow=r=>'<td>'+yi(r,r.code)+'</td><td>'+yi(r,r.name)+(r.dup?' <span class="chip">20日內重複</span>':'')+(r.limitUp?' <span class="chip">收漲停</span>':'')+'</td><td>'+r.close+'</td><td>'+pc(r.chg)+'</td><td>'+r.prevHigh+'</td><td>'+r.prevHighDate+'（'+r.gap+' 日前）</td><td>'+r.stop+'</td><td>'+r.risk+'%</td><td>'+r.ma20+'</td><td>'+r.money20.toLocaleString()+'</td>';
const H=['代號','名稱','收盤','漲跌','前高','前高日期','停損（K棒低）','停損距離','MA20','20日均額（百萬）'];
$('sig').innerHTML=tbl(H,D.signals.map(r=>'<tr>'+hrow(r)+'</tr>'));
$('others').innerHTML=tbl(H,D.others.map(r=>'<tr>'+hrow(r)+'</tr>'));
$('open').innerHTML=tbl(['代號','名稱','進場日','進場價','停損','最新收盤','目前報酬','持有天數','MA20 出場','抱滿 60 日'],D.open.map(p=>'<tr><td>'+yi(p,p.code)+'</td><td>'+yi(p,p.name)+'</td><td>'+p.date+'</td><td>'+p.entry+'</td><td>'+p.stop+'</td><td>'+(p.lastClose??'—')+'</td><td>'+pc(p.ret)+'</td><td>'+(p.held??0)+'</td><td>'+leg(p.ma20)+'</td><td>'+leg(p.d60)+'</td></tr>'));
$('closed').innerHTML=tbl(['代號','名稱','進場日','進場價','停損','MA20 出場','抱滿 60 日'],D.closed.map(p=>'<tr><td>'+yi(p,p.code)+'</td><td>'+yi(p,p.name)+'</td><td>'+p.date+'</td><td>'+p.entry+'</td><td>'+p.stop+'</td><td>'+leg(p.ma20)+'</td><td>'+leg(p.d60)+'</td></tr>'));
</script>
`;
}

/** 從原有 renderer 保留內容，隔離表格 ID 與腳本變數，避免兩策略互相覆蓋。 */
export function renderStrongTracking(newHigh: any, pullback: any, newHighPositions: any[], pullbackPositions: any[]): string {
  const section = (id: string, html: string) => {
    const body = html
      .replace(/id="([^"]+)"/g, (_, key) => `id="${id}-${key}"`)
      .replace("document.getElementById(id)", `document.getElementById('${id}-'+id)`)
      .replace(/<script>/g, "<script>(function(){").replace(/<\/script>/g, "})();</script>");
    return `<section id="${id}">${body}</section>`;
  };
  const summary = (name: string, positions: any[], leg?: "ma20" | "d60") => {
    const closed = positions.map((p) => leg ? p[leg] : p).filter((p) => p.status === "closed");
    const results = closed.map((p) => leg ? p.ret : p.r).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const avg = results.length ? (results.reduce((a, b) => a + b, 0) / results.length).toFixed(2) + (leg ? "%" : "R") : "—";
    return `<span>${name}：部位 ${positions.length}、已平倉 ${closed.length}、勝 ${results.filter((v) => v > 0).length}、已平倉平均 ${avg}</span>`;
  };
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>強勢追蹤</title>${STYLE}</head><body><div class="wrap">
${renderSubpageNav("strong-tracking.html")}<h1>💪 強勢追蹤</h1>
<div class="cards" aria-label="策略摘要">${summary("創新高 MA20", newHighPositions, "ma20")} · ${summary("創新高 60 日", newHighPositions, "d60")} · ${summary("回檔買進", pullbackPositions)}</div>
<p class="sub">累計部位按進場計算；創新高兩種出場分開統計，平均僅計已平倉且有結果者。<a href="#new-high">創新高</a> · <a href="#pullback">回檔買進</a></p>
${newHigh ? section("new-high", renderNewHighHtml(newHigh)) : '<section id="new-high"><h2>創新高</h2><p>尚無掃描資料</p></section>'}
${pullback ? section("pullback", renderPullbackHtml(pullback)) : '<section id="pullback"><h2>回檔買進</h2><p>尚無掃描資料</p></section>'}
</div>${p1UiSnippet()}
</body></html>`;
}

export function renderStrategyRedirect(anchor: "new-high" | "pullback"): string {
  const target = `strong-tracking.html#${anchor}`;
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${target}"><title>強勢追蹤</title></head><body><a href="${target}">前往強勢追蹤</a></body></html>`;
}
