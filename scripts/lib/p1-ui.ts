/**
 * P1 小改共用 UI（2026-12-17，借鏡 guliu.tw 盤點報告）：
 * 1) 指標定義說明＋公式（表頭 ⓘ，手機點按顯示，桌機另有 title）
 * 2) 資料日／更新時間標示列（h1 下方統一位置，自動從頁面文字擷取）
 * 3) 訊號徽章篩選（只用頁面現有資料可判定的訊號，不假造）
 * 4) 篩選狀態寫入 URL query，載入時還原（分享連結同狀態）
 *
 * 各產生器在 </body> 前插入 p1UiSnippet()；已發布 HTML 用同一份 snippet 修補，
 * 保證正式機與下次 publish 行為一致。snippet 自足、冪等（marker 檢查）。
 */
export const P1_MARKER = "p1-ui-v1";

export function p1UiSnippet(): string {
  return `<!--${P1_MARKER}-->
<style>
.p1-databar{display:flex;flex-wrap:wrap;gap:4px 14px;align-items:center;margin:6px 0 10px;padding:6px 12px;border:1px solid #c7d2fe;background:#eef2ff;color:#3730a3;border-radius:8px;font-size:13px;font-weight:600}
@media(prefers-color-scheme:dark){.p1-databar{background:#1e2440;border-color:#39406b;color:#c7d2fe}}
.p1-def{display:inline-block;margin-left:3px;width:15px;height:15px;line-height:15px;text-align:center;border-radius:50%;border:1px solid currentColor;font-size:10px;font-weight:700;cursor:pointer;opacity:.65;vertical-align:middle;background:none;color:inherit;padding:0}
.p1-def:hover{opacity:1}
.p1-tip{position:fixed;left:12px;right:12px;bottom:12px;z-index:9999;max-width:560px;margin:0 auto;padding:10px 14px;background:#111827;color:#f9fafb;border-radius:10px;font-size:13px;line-height:1.6;box-shadow:0 8px 28px rgba(0,0,0,.35)}
.p1-tip b{color:#fbbf24}
.p1-sigbar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:8px 0}
.p1-sigbar .p1-siglabel{font-size:13px;font-weight:700;opacity:.75}
.p1-sig{border:1px solid #c7d2fe;background:transparent;color:inherit;border-radius:999px;padding:3px 12px;font-size:13px;cursor:pointer}
.p1-sig.on{background:#4338ca;border-color:#4338ca;color:#fff;font-weight:700}
.p1-badge{display:inline-block;background:#fef3c7;color:#92400e;border:1px solid #fcd34d;border-radius:99px;padding:0 8px;font-size:11px;font-weight:700;margin-left:6px;white-space:nowrap}
@media(prefers-color-scheme:dark){.p1-badge{background:#3a2f12;color:#fcd34d;border-color:#92600e}}
.p1-share{margin-left:auto;font-size:12px;font-weight:600}
</style>
<script>
(function(){
if(window.__p1Ui)return;window.__p1Ui=1;
var DEFS={
"20日線":"近 20 個交易日收盤平均（未還原，含當日）。乖離% = 收盤 ÷ 20日均 − 1；收盤高於為「上」、低於為「下」。",
"10日線":"近 10 個交易日收盤平均（未還原）。乖離% = 收盤 ÷ 10日均 − 1。",
"月線":"20 日均線（MA20）：近 20 個交易日收盤平均。收盤站上月線＝收盤 > MA20。",
"偏離%":"乖離率 = 收盤 ÷ MA20 − 1。正值在月線之上，負值在月線之下。",
"位置":"收盤相對 MA20 的位置（線上／線下）。",
"門檻":"觸發門檻（張）：最近 5 個交易日任一天買超／賣超依方向達到此張數才算觸發；雙向採絕對值，未設門檻不觸發。",
"最近觸發":"最近一次達到門檻的日期與當日淨買賣超（張，正為買超、負為賣超）。",
"近20日":"該分點近 20 個交易日買賣超加總（張）。看累計態度：正值偏多仍在場、負值偏空已出貨。",
"近 5 日":"最近 5 個交易日逐日淨買賣超（張，正為買超、負為賣超）。",
"今日":"報告交易日當日該分點淨買賣超（張，正為買超、負為賣超）。",
"等級":"贏家分點分級（名單維護於 Notion），依過去跟單勝率／績效分級。",
"地緣":"分點與公司所在地關係：地緣＝同縣市／同生活圈，常見地緣主力進出。",
"分點":"券商分點（總公司或營業據點）。分點不代表特定人，僅作籌碼參考。",
"期貨":"期交所個股期貨：級距＝保證金級距，%＝原始保證金率（級距1=13.5%、2=16.2%、3=20.25%）。標「小型」代表另有小型合約（100 股，標準型 2,000 股）。",
"YoY":"年增率 = 本月營收 ÷ 去年同月營收 − 1。",
"3月合計YoY":"最近 3 個月營收合計 ÷ 去年同期 3 個月合計 − 1。",
"YoY連續月":"連續幾個月 YoY 達名單條件（衰退名單：YoY ≤ −20%）。",
"MoM連續月":"連續幾個月營收比上個月減少（衰退名單）／增加（動能名單看 MoM 連續增加）。",
"前60日":"最近 60 個交易日股價報酬率，看利空是否已反映在股價。",
"毛利率年增減":"最新一季單季毛利率與去年同季差，單位 pp（百分點）。單季毛利率=(單季營收−單季成本)÷單季營收。",
"營收(億)":"當月營收，單位億元。",
"成交額(億)":"最近交易日成交金額，單位億元；流動性門檻參考。",
"收盤":"最近一個交易日收盤價（未還原）。",
"首次進榜":"這檔第一次進本月名單的日期（公司陸續公布營收）。",
"產業":"公開資訊觀測站產業分類。",
"看法":"法說判讀結論：轉強／持平／轉弱，依公司展望與問答內容判讀。",
"公司":"該產業本期法說公司清單（代號＋名稱）。",
"產業觀察":"跨公司彙總的產業趨勢觀察。",
"量比":"量比 = 當日成交量 ÷ 近 20 日平均成交量。>1 代表比平常熱絡。",
"外資連買":"外資連續 ≥3 日淨買（含今日，今日非淨買不顯示），吸籌訊號。",
"投信連買":"投信連續 ≥3 日淨買（含今日，今日非淨買不顯示），吸籌訊號。",
"小型期貨":"小型個股期貨合約 100 股（標準型 2,000 股），期交所掛牌。",
"核心":"營收核心標記：過 YoY 門檻＋連 3 月 YoY 為正＋單月營收創 24 個月新高。",
"動能":"營收動能標記：過 YoY 門檻＋連 3 個月 MoM 都在增加。",
"站上月線":"收盤 > MA20（近 20 日平均收盤）。",
"停損":"停損價：創新高＝突破當天 K 棒低點；回檔買進＝觸發日低點下 0.5%。盤中跌破出場（跳空以開盤價）。",
"停損距離":"(進場價 − 停損價) ÷ 進場價，距離越小風險越低。",
"每口風險":"一口期貨（2,000 股）從進場到停損的金額風險 = (進場−停損) × 2,000。",
"建議口數":"每筆最多虧帳戶 0.5%：口數 = 帳戶×0.5% ÷ 每口風險，單檔名目不超過帳戶 35%。",
"ADR":"近 20 日平均振幅（Average Daily Range）：每日 (高−低)÷收盤 的平均，≥3% 才掃。",
"期貨日均量":"近 20 日期貨平均成交量（口）。",
"保證金":"期交所原始保證金率；標「小型」另有小型合約（100 股）。",
"R":"報酬以風險為單位：R = 報酬 ÷ 初始風險（進場到停損距離）。+1R＝賺一個停損距離。",
"目前R":"紙上部位目前浮動報酬 ÷ 初始風險。",
"持有天數":"進場至今交易日數。",
"回檔":"收盤距近 10 日最高收盤的跌幅。",
"動能":"近 1／3／6 個月任一段漲幅（回檔掃描要求任一段 ≥30%）。",
"觸及支撐":"今天盤中碰到的支撐：前一日 EMA9、EMA21 或半年低點起算 AVWAP（1% 內）並收在其上。",
"進場價":"紙上部位進場收盤價。","出場價":"紙上部位出場價（停損／跌破均線／滿天數）。",
"創新高":"收盤 > 前 250 個交易日最高價（還原權值），且前高在 2～20 個交易日前；20 日均成交值 ≥3000 萬、排除收漲停。"
};
function txt(el){return (el.textContent||"").replace(/\\s+/g," ").trim();}
var tip=null;
function showTip(title,body){
  if(!tip){tip=document.createElement("div");tip.className="p1-tip";tip.setAttribute("role","tooltip");document.body.appendChild(tip);
    tip.addEventListener("click",function(){tip.hidden=true;});}
  tip.innerHTML="<b></b>：<span></span>（點此關閉）";
  tip.querySelector("b").textContent=title;tip.querySelector("span").textContent=body;tip.hidden=false;
}
/* 1) 表頭定義 ⓘ（已有 title 的表頭也補點按，手機可用） */
document.querySelectorAll("th").forEach(function(th){
  var label=txt(th).replace(/ⓘ/g,"").trim();
  var def=DEFS[label]||th.getAttribute("title")||"";
  if(!def||th.querySelector(".p1-def"))return;
  if(!th.getAttribute("title"))th.setAttribute("title",def);
  var b=document.createElement("button");b.type="button";b.className="p1-def";b.textContent="i";
  b.setAttribute("aria-label",label+" 定義說明");
  b.addEventListener("click",function(ev){ev.stopPropagation();ev.preventDefault();showTip(label,def);});
  th.appendChild(b);
});
/* 2) 資料日／更新時間標示列（只看頁首區，避免抓到內文日期） */
var h1=document.querySelector("h1");
var headText=(document.title||"")+" "+(h1?txt(h1):"");
if(h1){var sib=h1.nextElementSibling,n=0;while(sib&&n<3){headText+=" "+txt(sib).slice(0,300);sib=sib.nextElementSibling;n++;}}
function grab(re){var m=headText.match(re);return m?m[0]:null;}
var dateRe="20\\\\d\\\\d[-/]\\\\d{1,2}[-/]\\\\d{1,2}(?:\\\\s+\\\\d{1,2}:\\\\d{2})?";
var dataDay=grab(new RegExp("資料日[:：]?\\\\s*"+dateRe))||grab(new RegExp("交易日\\\\s*"+dateRe))||grab(new RegExp("\\\\("+dateRe+"\\\\)"))||grab(new RegExp("·\\\\s*20\\\\d\\\\d-\\\\d{2}(?!-)"));
var updated=grab(new RegExp("(?:更新|產生於)[:：]?\\\\s*"+dateRe));
if(h1&&!document.querySelector(".p1-databar")){
  var bar=document.createElement("div");bar.className="p1-databar";
  var parts=[];
  if(dataDay)parts.push("📅 "+dataDay.replace(/[()]/g,"").trim());
  if(updated)parts.push("🕒 "+updated);
  if(!parts.length)parts.push("📅 資料日見頁內標示");
  bar.textContent=parts.join("　");
  var share=document.createElement("a");share.className="p1-share";share.href="#";share.textContent="🔗 複製分享連結（含篩選）";
  share.addEventListener("click",function(ev){ev.preventDefault();
    var url=location.href;
    if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(url).then(function(){share.textContent="✅ 已複製";setTimeout(function(){share.textContent="🔗 複製分享連結（含篩選）";},2000);});}
    else{prompt("複製此連結",url);}});
  bar.appendChild(share);
  h1.insertAdjacentElement("afterend",bar);
}
/* 4) 篩選狀態 <-> URL（checkbox/select/search，含 data-k 群組） */
var params=new URLSearchParams(location.search);
function controls(){
  var list=[];
  document.querySelectorAll("input[type=checkbox][id],select[id],input[type=search][id]").forEach(function(el){list.push([el.id,el]);});
  document.querySelectorAll("input[type=checkbox][data-k]").forEach(function(el){list.push(["k_"+el.dataset.k,el]);});
  return list;
}
var restoring=false;
function syncUrl(){
  if(restoring)return;
  var p=new URLSearchParams(location.search);
  controls().forEach(function(pair){
    var key=pair[0],el=pair[1];
    if(el.type==="checkbox"){if(el.checked)p.set(key,"1");else p.delete(key);}
    else if(el.value)p.set(key,el.value);else p.delete(key);
  });
  if(activeSig)p.set("sig",activeSig);else p.delete("sig");
  var q=p.toString();
  history.replaceState(null,"",location.pathname+(q?"?"+q:"")+location.hash);
}
/* 3) 訊號徽章篩選：只用頁面現有文字/屬性判定 */
var SIGNALS=[
 {id:"ma20up",label:"20日線上",test:function(t){return /20日線上|站上月線/.test(t);}},
 {id:"small",label:"小型期貨",test:function(t,el){return /小型/.test(t)||el.dataset.small==="1";}},
 {id:"futures",label:"有個股期貨",test:function(t,el){return /個股期貨|期貨\\(/.test(t)||el.dataset.fut==="1";}},
 {id:"foreign",label:"外資連買",test:function(t){return /外資連買/.test(t);}},
 {id:"trust",label:"投信連買",test:function(t){return /投信連買/.test(t);}},
 {id:"geo",label:"地緣分點",test:function(t){return /地緣|同生活圈/.test(t);}},
 {id:"core",label:"營收核心",test:function(t){return /核心/.test(t);}},
 {id:"momentum",label:"營收動能",test:function(t){return /動能/.test(t);}},
 {id:"newhigh",label:"創新高",test:function(t){return /創新高/.test(t);}}
];
function items(){
  var groups=document.querySelectorAll(".stock-group");
  if(groups.length)return Array.prototype.slice.call(groups);
  return Array.prototype.slice.call(document.querySelectorAll("tbody tr")).filter(function(tr){return /\\d{4}/.test(txt(tr));});
}
var activeSig=params.get("sig")||"";
var sigItems=items();
var page=(location.pathname.split("/").pop()||"index.html");
var PAGE_SIG={"broker-watch.html":["ma20up","small","futures","geo"],"index.html":["foreign","trust","small"],"revenue.html":["core","momentum","small"],"revenue-decline.html":["small"],"strong-tracking.html":["newhigh","small"],"investor-conf.html":[]};
var allowed=PAGE_SIG[page]||[];
var avail=SIGNALS.filter(function(s){return allowed.indexOf(s.id)>=0;}).filter(function(s){
  return sigItems.some(function(el){return s.test(txt(el),el);});
});
function applySig(){
  sigItems.forEach(function(el){
    if(!activeSig){el.style.display="";return;}
    var s=SIGNALS.filter(function(x){return x.id===activeSig;})[0];
    el.style.display=(s&&s.test(txt(el),el))?"":"none";
  });
  document.querySelectorAll(".p1-sig").forEach(function(b){b.classList.toggle("on",b.dataset.sig===activeSig);});
}
if(avail.length&&h1){
  var sigbar=document.createElement("div");sigbar.className="p1-sigbar";
  var lab=document.createElement("span");lab.className="p1-siglabel";lab.textContent="訊號篩選：";sigbar.appendChild(lab);
  avail.forEach(function(s){
    var n=sigItems.filter(function(el){return s.test(txt(el),el);}).length;
    var b=document.createElement("button");b.type="button";b.className="p1-sig";b.dataset.sig=s.id;
    b.textContent=s.label+"（"+n+"）";b.title=DEFS[s.label]||s.label;
    b.addEventListener("click",function(){activeSig=(activeSig===s.id?"":s.id);applySig();syncUrl();});
    sigbar.appendChild(b);
  });
  var anchor=document.querySelector(".p1-databar")||h1;
  anchor.insertAdjacentElement("afterend",sigbar);
  /* 徽章：broker 卡片標出命中的訊號（其餘頁已有徽章文字不重複加） */
  if(document.querySelector(".stock-group")){
    sigItems.forEach(function(el){
      var head=el.querySelector(".stock-header")||el;
      avail.forEach(function(s){
        if(s.test(txt(el),el)&&!head.querySelector("[data-p1-badge='"+s.id+"']")){
          var bd=document.createElement("span");bd.className="p1-badge";bd.dataset.p1Badge=s.id;bd.textContent=s.label;bd.title=DEFS[s.label]||s.label;
          head.appendChild(bd);
        }
      });
    });
  }
}
/* 還原 URL 篩選（在頁面自身 JS 跑完後） */
restoring=true;
controls().forEach(function(pair){
  var key=pair[0],el=pair[1];
  if(!params.has(key))return;
  if(el.type==="checkbox")el.checked=params.get(key)==="1";
  else el.value=params.get(key);
  el.dispatchEvent(new Event("change",{bubbles:true}));
  el.dispatchEvent(new Event("input",{bubbles:true}));
});
restoring=false;
controls().forEach(function(pair){pair[1].addEventListener("change",syncUrl);pair[1].addEventListener("input",syncUrl);});
applySig();
/* 表格內容由頁面 JS 重繪時（營收頁篩選），重新套用訊號篩選 */
var tb=document.querySelector("tbody");
if(tb&&window.MutationObserver){
  var mo=new MutationObserver(function(){sigItems=items();applySig();});
  mo.observe(tb,{childList:true});
}
})();
</script>`;
}
