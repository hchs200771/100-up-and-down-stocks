import { FACTORS, PLAN, factorById, type BoardRow, type FactorBoard } from "./factor-registry";
import { yahooUrl } from "./stock-links";
import type { StockRefs } from "./stock-refs";

type Index = { close: number; change: number };
interface Context {
  date: string;
  market?: {
    taiex?: Index; tpex?: Index;
    breadth?: { up: number; down: number };
    institutional?: { totalNet: number } | null;
  } | null;
  taiexTrend?: {
    tradingDate: string; aboveMA20: boolean; ma20AboveMA60: boolean;
    ma60Rising: boolean; strongSeason: boolean;
  } | null;
  /** 融資維持率（%） */
  maintenance?: number | null;
  sox?: Index;
  /** 首頁後段：券商觀點與收合的細節 */
  views?: string;
  /** 公司說法與券商目標價，只當參考、不影響名單 */
  refs?: StockRefs;
  more?: string;
}

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const stockLink = (code: string, text: string) => `<a href="${esc(yahooUrl(code))}" target="_blank" rel="noopener">${esc(text)}</a>`;
const signed = (n: number) => (n > 0 ? "+" : "") + n;
const missing = "今天沒有名單資料";
const style = `<style>
.fb-wrap,.fb-fold{font-size:15px;line-height:1.6;overflow-wrap:anywhere;color:#26231c}
.fb-wrap h2,.fb-wrap h3,.fb-wrap p{margin:4px 0}
.fb-wrap h2{font-size:19px}.fb-wrap h3{font-size:16px}
.fb-card,.fb-fold{background:#fffefb;border:1px solid #e6dfcd;border-radius:14px;padding:12px 16px;margin:10px 0;min-width:0}
.fb-sec{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 10px;margin:28px 0 8px}
.fb-wrap .fb-sec h2{font-size:20px;margin:0}.fb-sec i{font-style:normal;font-weight:800;color:#855f0d;margin-right:8px}
.fb-sec span{font-size:13px;color:#6d6656}
.fb-view{border-top:1px solid #ece5d4;padding:8px 0}.fb-view:first-child{border-top:0}.fb-view small{color:#6d6656;font-size:13px}
.fb-wrap summary,.fb-fold>summary{cursor:pointer;min-height:40px;box-sizing:border-box;padding:9px 0}
.fb-fold>summary{font-size:16px;font-weight:700}.fb-fold>summary span{font-size:14px;font-weight:400;color:#6d6656;margin-left:10px}
.fb-wrap summary:hover,.fb-fold>summary:hover{background:#f8f2e3}
.fb-wrap a{color:#7a560a}.fb-wrap>a{display:inline-flex;align-items:center;min-height:40px}
.fb-hero{background:#f6ecd0;border-color:#dcc78f}.fb-hero strong{font-size:clamp(20px,6vw,27px);line-height:1.35;color:#3d2c05}
.fb-grid,.fb-numbers{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.fb-grid>.fb-card{margin:0}.fb-numbers{grid-template-columns:repeat(6,minmax(0,1fr));margin:10px 0}
.fb-numbers>div{background:#fffefb;border:1px solid #e6dfcd;border-left:3px solid #b9ad92;padding:8px 9px;border-radius:11px;font-size:12px;color:#6d6656;min-width:0}
.fb-numbers>.up{border-left-color:#bc2537}.fb-numbers>.down{border-left-color:#08704d}
.fb-numbers b{display:block;font-size:18px;color:#26231c;white-space:nowrap}.fb-up{color:#bc2537}.fb-down{color:#08704d}
.fb-row{border-top:1px solid #ece5d4}.fb-row summary{line-height:1.45;font-size:13px;padding:6px 0}
.fb-row b{font-size:15px}.fb-row summary a{display:inline-block;padding:5px 8px 5px 2px}.fb-row small,.fb-numbers small{font-size:12px}
.fb-mark{background:#f4edda;border-radius:5px;padding:2px 4px;font-size:12px;color:#6b4c09}
.fb-against{border:1px dashed #b9ad92;border-radius:5px;padding:1px 5px;font-size:12px;color:#6d6656}
.fb-near{min-height:44px;padding:0 14px;font:inherit;font-size:14px;border:1px solid #cdbf9c;border-radius:22px;background:#fffefb;color:#6b4c09;cursor:pointer}.fb-near[aria-pressed=true]{background:#855f0d;border-color:#855f0d;color:#fff;font-weight:700}
.fb-tags{display:flex;gap:5px;justify-content:space-between;font-size:13px;color:#6d6656}
.fb-tags span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fb-tags strong{white-space:nowrap;color:#824012}
.fb-info{padding:8px;background:#faf5e8;border-radius:8px;margin-bottom:8px}
.fb-wrap input{width:100%;min-height:42px;font:inherit;border:1px solid #cdbf9c;border-radius:8px;padding:8px;box-sizing:border-box;margin:8px 0}
.fb-scroll{overflow-x:auto}.fb-scroll table{min-width:820px;border-collapse:collapse;font-size:13px}
.fb-scroll th,.fb-scroll td{padding:8px;text-align:left;border-bottom:1px solid #dce4ed;vertical-align:top}
.fb-scroll th{white-space:nowrap;background:#f4edda}
@media(max-width:720px){.fb-grid{grid-template-columns:minmax(0,1fr)}.fb-numbers{grid-template-columns:repeat(3,minmax(0,1fr));gap:7px}.fb-card,.fb-fold{padding:10px 12px}.fb-numbers b{font-size:16px}}
@media(max-width:359px){.fb-numbers{grid-template-columns:repeat(2,minmax(0,1fr))}}
</style>`;

// 先用整數分計價，避免浮點誤差把剛好落在跳動單位上的價格多推一檔。
export function stopPrice(close: number) {
  const raw = Math.round(close * 100) * (100 - PLAN.stopPct);
  const price = raw / 10_000;
  const tick = price < 10 ? 1 : price < 50 ? 5 : price < 100 ? 10 :
    price < 500 ? 50 : price < 1000 ? 100 : 500;
  return Math.ceil(raw / (100 * tick)) * tick / 100;
}

const rules = [
  `隔天開盤買，開盤漲停就放棄。`,
  `單檔最多占總資金 ${PLAN.positionPct}%，預計最多承擔總資金 ${PLAN.riskPct}% 的風險。`,
  `收盤跌破成本 ${PLAN.stopPct}% 就停損。表中停損用今天收盤估算，買進後按成本重算。`,
  `最多抱 ${PLAN.holdDays} 個交易日。出現任何避開訊號就提早賣。`,
  `跌破月線不必賣，名單股票跌破月線後 60 日平均仍比市場多 2.1 個百分點。`,
  `同產業最多 ${PLAN.perIndustry} 檔。`,
];

function futures(f: BoardRow["futures"]) {
  // 一口市值除以單檔比例，換算成萬元並向上取到小數第二位。
  const lot = (label: string, value: number) =>
    `<p>${label}一口市值 ${value.toLocaleString("zh-TW")} 元。資金至少要 ${Math.ceil(value / PLAN.positionPct) / 100} 萬，一口才不超過 ${PLAN.positionPct}%。</p>`;
  return f ? lot("個股期", f.lot) + (f.lotSmall ? lot("小型個股期", f.lotSmall) : "") : "";
}

/** 公司說法和名單方向相反時才提醒，方向一致不加註，免得看起來像加分 */
const conflict = (call: string | undefined, long: boolean) => long && call === "down" ? { mark: "公司說會變差", note: "公司的說法和入選理由相反，買之前多看一眼。" }
  : !long && call === "up" ? { mark: "公司說會變好", note: "公司的說法和避開訊號相反，可能是轉機，也可能只是公司樂觀。不會因此移出名單。" } : null;

function row(r: BoardRow, long = false, capped = false, refs?: StockRefs) {
  const ref = refs?.byCode[r.code], against = conflict(ref?.call, long);
  const tags = [...r.reasons.map(x => x.id), ...r.confirms].map(id => factorById(id)?.name).filter(Boolean).join(" · ");
  const shortTags = tags.split(" · ").slice(0, 3).join(" · ");
  const brokers = r.brokers.map(x => `${x.date} ${x.broker}${x.side} ${Math.abs(x.net)} 張`);
  return `<details class="fb-row" data-stock="${esc(r.code + " " + r.name)}"${r.confirms.includes("near_high") ? " data-near" : ""}>
    <summary><b>${stockLink(r.code, `${r.name} ${r.code}`)}</b> · ${esc(r.industry)} · 收 ${r.close}
    ${r.futures ? '<span class="fb-mark">個股期</span>' : ""}
    ${against ? `<span class="fb-against">${against.mark}</span>` : ""}
    <span class="fb-tags"><span>${esc(shortTags)}</span>${long ? `<strong>停損 ${stopPrice(r.close)}</strong>` : ""}</span>
    ${capped ? `<strong>同產業已有 ${PLAN.perIndustry} 檔，先不加</strong>` : ""}</summary>
    <div class="fb-info"><b>${long ? "為什麼入選" : "避開訊號"}</b>
    ${r.reasons.map(x => `<p>${esc(x.text)}</p>`).join("")}
    ${long ? `<p>${esc(tags)}</p><p><b>怎麼買</b> ${rules.join("")}</p>${futures(r.futures)}` : "<p>手上有就檢查要不要出場。</p>"}
    ${r.alerts.map(x => `<p>提醒 · ${esc(x)}</p>`).join("")}
    ${ref ? `<p><b>參考，不影響排名</b></p>${ref.html.map(x => `<p>${x}</p>`).join("")}${against ? `<p>${against.note}</p>` : ""}` : ""}
    ${brokers.length ? `<p>你的分點規則，未驗證、不計分</p>${brokers.map(x => `<p>${esc(x)}</p>`).join("")}` : ""}
    ${r.events.map(x => `<p>${esc(x.date)} · ${esc(x.label)}</p>`).join("")}
    <p>連續在榜 ${r.days} 個交易日</p></div></details>`;
}

function longs(rows: BoardRow[], refs?: StockRefs) {
  const counts = new Map<string, number>();
  return rows.map(r => {
    const n = counts.get(r.industry) ?? 0;
    counts.set(r.industry, n + 1);
    return row(r, true, n >= PLAN.perIndustry, refs);
  });
}

function changes(b: FactorBoard, limit = Infinity) {
  const labels = {longIn:"做多新進",longOut:"做多移出",avoidIn:"避開新進",avoidOut:"避開移出"};
  return `<section class="fb-card"><h3>跟昨天比</h3>${!b.prevDate ? "今天沒有資料" :
    (Object.keys(labels) as (keyof typeof labels)[]).map(k => {
      const rows = b.changes[k];
      return `<p><b>${labels[k]}</b>　${rows.slice(0, limit).map(r => stockLink(r.code, `${r.name} ${r.code}`) + esc(`（${r.why}）`)).join("、") || "無"}
      ${rows.length > limit ? `另有 ${rows.length-limit} 檔` : ""}</p>`;
    }).join("") + "<p>移出代表不再新買，不是賣出訊號。手上有的照原本的停損與出場規則。</p>"}</section>`;
}

function shorts(b: FactorBoard, full = false) {
  return `<section class="fb-card"><h3>放空</h3>
    ${b.eventShort.length ? `<p>${factorById("short_earn5")!.rule}</p>` + b.eventShort.map(r =>
      `<p>${stockLink(r.code, `${r.name} ${r.code}`)} · 第 ${r.day} 天 · 回補 ${esc(r.exit)} · ${esc(r.reasons.map(x => x.text).join("、"))}</p>`).join("") : "現在沒有財報短空標的"}
    <p>長期放空「不要買」名單歷史上是賠錢的，只能搭配多單避險。</p>
    ${full ? `<p>單獨放空這些股票，扣成本後平均賠 1.8%（20 日）、4.1%（60 日）。以下股票有個股期，且跌破月線與季線。</p>
    <details><summary>可避險名單 · ${b.hedge.length} 檔</summary>${b.avoid.filter(r => b.hedge.includes(r.code)).map(r => row(r)).join("") || "無"}</details>` : ""}</section>`;
}

const section = (no: string, title: string, note: string) =>
  `<div class="fb-sec"><h2><i>${no}</i>${title}</h2><span>${esc(note)}</span></div>`;

/** 六格市場脈動：紅漲綠跌，第三行寫漲跌或怎麼判讀 */
function numbers(ctx: Context) {
  const m = ctx.market;
  const tile = (label: string, value: string, note: string, sign = 0) =>
    `<div class="${sign > 0 ? "up" : sign < 0 ? "down" : ""}">${label}<b>${value}</b><small class="${sign > 0 ? "fb-up" : sign < 0 ? "fb-down" : ""}">${note}</small></div>`;
  const index = (label: string, x?: Index) => {
    if (!x || !(x.close - x.change)) return tile(label, "—", "沒有資料");
    const pct = +(100 * x.change / (x.close - x.change)).toFixed(2);
    return tile(label, x.close.toLocaleString("zh-TW", { maximumFractionDigits: x.close < 1000 ? 2 : 0 }), `${pct > 0 ? "▲" : pct < 0 ? "▼" : ""} ${Math.abs(pct)}%`, pct);
  };
  const net = m?.institutional?.totalNet, w = m?.breadth, keep = ctx.maintenance;
  return `<div class="fb-numbers">${index("加權指數", m?.taiex)}${index("櫃買指數", m?.tpex)}
    ${w ? tile("上漲家數", String(w.up), `下跌 ${w.down} 家`, w.up - w.down) : tile("上漲家數", "—", "沒有資料")}
    ${net == null ? tile("三大法人", "—", "沒有資料") : tile("三大法人", `${Math.abs(net).toFixed(0)} 億`, net > 0 ? "▲ 買超，上市" : net < 0 ? "▼ 賣超，上市" : "持平", net)}
    ${tile("融資維持率", keep == null ? "—" : `${keep.toFixed(0)}%`, keep == null ? "沒有資料" : "130% 是追繳線")}
    ${index("費城半導體", ctx.sox)}</div>`;
}

function conclusion(b: FactorBoard) {
  if (b.level == null) return "今天大盤資料不完整，先不開新倉";
  if (b.level === 0) return "水位 0%，今天不開新倉";
  return `水位 ${b.level * 25}%，最多抱 ${b.maxPositions} 檔`;
}

function outlookLine(b: FactorBoard, refs?: StockRefs) {
  if (!refs?.up.length) return "";
  const both = b.long.filter(r => refs.up.includes(r.code));
  return `<p class="fb-outlook"><a href="revenue-outlook.html">${refs.up.length} 家公司說${refs.short}有動能</a>，其中 ${both.length} 檔也在做多名單${both.length ? `：${both.map(r => esc(r.name)).join("、")}` : ""}。這是公司說法，不影響排名。</p>`;
}

/** `story` 是放在指數下面的收合區塊（盤後總結、資金往哪走） */
export function renderToday(b: FactorBoard | null | undefined, ctx: Context, story = "") {
  const start = style + '<div class="fb-wrap">';
  if (!b || b.date !== ctx.date) return start + section("01", "今天重點", `${ctx.date} 收盤`) + missing + numbers(ctx) + story + (ctx.views ?? "") + (ctx.more ? section("03", "更多資料", "點標題展開") + ctx.more : "") + "</div>";
  const t = ctx.taiexTrend;
  const title = conclusion(b);
  const lights = t && t.tradingDate === b.date && b.level != null ?
    `亮 ${b.level} 燈。指數${t.aboveMA20 ? "站上" : "跌破"}月線，月線${t.ma20AboveMA60 ? "高於" : "低於"}季線，季線向${t.ma60Rising ? "上" : "下"}，目前${t.strongSeason ? "是" : "非"}旺季。` : "";
  const events = [...b.calendar, ...b.long.slice(0,10).flatMap(r => r.events.map(e => ({date:e.date,label:r.name+" "+e.label})))]
    .filter(e => e.date >= b.date && Date.parse(e.date)-Date.parse(b.date) <= 14*86400000)
    .sort((a,b) => a.date.localeCompare(b.date));
  return `${start}${section("01", "今天重點", `${ctx.date} 收盤`)}<section class="fb-card fb-hero"><strong>${title}</strong><p>水位是上限，不是目標。${lights}</p>
    做多候選 ${b.long.length} 檔${b.prevDate ? `，比昨天新增 ${b.changes.longIn.length} 檔、移出 ${b.changes.longOut.length} 檔` : ""}。</section>
    ${numbers(ctx)}${story}${section("02", "名單", "依營收、財報規則篩選，點股票看理由")}<div class="fb-grid"><section class="fb-card"><h3>可以買 · 做多前 5</h3>${longs(b.long.slice(0,5), ctx.refs).join("") || "無"}</section>
    <section class="fb-card"><h3>不要買 · 避開前 5</h3>${b.avoid.slice(0,5).map(r => row(r, false, false, ctx.refs)).join("") || "無"}</section></div>
    <a href="#tab=🧭 多空名單">查看完整多空名單 →</a>${outlookLine(b, ctx.refs)}${shorts(b)}${changes(b,6)}${ctx.views ?? ""}
    ${section(ctx.views ? "04" : "03", "接下來", "14 天內的重要日期")}<section class="fb-card">${events.map(e => `<p>${esc(e.date)}　${esc(e.label)}</p>`).join("") || "沒有已知行程"}</section>
    ${ctx.more ? section(ctx.views ? "05" : "04", "更多資料", "點標題展開") + ctx.more : ""}</div>`;
}

function avoid(rows: BoardRow[], refs?: StockRefs) {
  const groups = new Map<string, BoardRow[]>([["至少兩個訊號", []]]);
  for (const r of rows) {
    const name = r.reasons.length >= 2 ? "至少兩個訊號" : factorById(r.reasons[0]?.id)?.name ?? "其他";
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(r);
  }
  if (!groups.get("至少兩個訊號")!.length) groups.delete("至少兩個訊號");
  return `<section class="fb-card"><h2>不要買 · ${rows.length} 檔</h2>
    <input type="search" aria-label="搜尋不要買名單" placeholder="輸入代號或名稱">
    ${Array.from(groups, ([name, list]) => `<details data-group ${name === "至少兩個訊號" ? "open data-default" : ""}><summary>${esc(name)} · ${list.length} 檔</summary>${list.map(r => row(r, false, false, refs)).join("")}</details>`).join("")}
    <p data-empty hidden>沒有符合的股票</p>
    <script>
    (function(root){
      root.querySelector('input').addEventListener('input',function(){
        const q=this.value.trim().toLowerCase();
        let found=false;
        root.querySelectorAll('[data-group]').forEach(function(group){
          let hit=false;
          group.querySelectorAll('[data-stock]').forEach(function(item){
            item.hidden=!item.dataset.stock.toLowerCase().includes(q);
            if(!item.hidden) hit=found=true;
          });
          group.hidden=!hit;
          group.open=q ? hit : group.hasAttribute('data-default');
        });
        root.querySelector('[data-empty]').hidden=found;
      });
    })(document.currentScript.parentElement);
    </script></section>`;
}

function track(t: FactorBoard["track"]) {
  if (!t) return "上線滿 5 個交易日後開始統計";
  const names = {long:"做多",top10:"前 10 檔",avoid:"不要買"};
  return `自 ${esc(t.since)} 起` + (Object.keys(names) as (keyof typeof names)[]).map(k =>
    t[k].map(x => `<p>${names[k]} · ${x.lists} 份名單，${x.days} 日平均報酬 ${x.avgPct}%，與市場相差 ${signed(x.excessPct)} 個百分點，勝率 ${x.winPct}%。</p>`).join("")).join("");
}

/** 只藏不排序：名單順序和同產業提醒都照完整名單算 */
const nearButton = (n: number) => !n ? "" : `<button type="button" class="fb-near" aria-pressed="false">只看接近一年高點（${n} 檔）</button>
    <script>
    (function(button){
      button.addEventListener('click',function(){
        const on=button.getAttribute('aria-pressed')!=='true', box=button.parentElement, rest=box.querySelector('[data-rest]');
        button.setAttribute('aria-pressed',String(on));
        box.querySelectorAll('[data-stock]').forEach(function(item){ item.hidden=on && !item.hasAttribute('data-near'); });
        if(rest){ rest.hidden=on && !rest.querySelector('[data-near]'); rest.open=on; rest.firstElementChild.style.display=on ? 'none' : ''; }
      });
    })(document.currentScript.previousElementSibling);
    </script>`;

export function renderBoardPage(b?: FactorBoard | null, refs?: StockRefs) {
  if (!b) return missing;
  const list = longs(b.long, refs);
  const diff = (n: number | null) => n == null ? "—" : (n < 0 ? "少 " : "多 ") + Math.abs(n);
  return `<div class="fb-wrap"><section class="fb-card"><h2>多空名單 · ${esc(b.date)}</h2>
    <p>從近 20 日平均成交至少 ${PLAN.minMoney / 10000} 萬元的股票中，找營收成長或近 ${PLAN.freshDays} 個交易日公布好財報的公司。</p>
    <p>排除有避開訊號的股票。接近一年高點的排前面，其次比符合的排序條件數，最後比成交金額。</p>
    <p>點開個股看理由。「不要買」不能直接當成放空建議。</p></section>
    <section class="fb-card"><h3>操作規則</h3><p><b>${conclusion(b)}</b>。水位是上限，不是目標。</p>${rules.map(x => `<p>${x}</p>`).join("")}</section>
    <section class="fb-card"><h2>做多 · ${list.length} 檔</h2>${nearButton(b.long.filter(r => r.confirms.includes("near_high")).length)}${list.slice(0,10).join("")}
    ${list.length > 10 ? `<details data-rest><summary>其餘 ${list.length-10} 檔</summary>${list.slice(10).join("")}</details>` : ""}</section>
    ${avoid(b.avoid, refs)}${shorts(b,true)}${changes(b)}
    <section class="fb-card"><h2>上線後成績</h2>${track(b.track)}</section>
    <section class="fb-card"><h2>歷史參考</h2><p>2014 年 6 月到 2026 年 11 月，每個交易日都算一次：做多名單之後 20 日平均比全市場多 1.7 個百分點、60 日多 4.5 個百分點；「不要買」少 0.6 與 1.4 個百分點。</p>
    <p>排前 10 檔扣掉買賣成本後，60 日平均贏加權指數 4.9 個百分點，100 個月份約有 67 個贏。</p>
    <p>照規則操作大約 10 筆賺 4 筆，賺的平均是賠的 2～3 倍多。整套組合每年平均報酬 2014～2020 約 13%、2021 年後約 34%；同期直接買 0050 約 14% 與 29%。中途最多回落 25%～29%，0050 是 28%～34%。</p>
    <p>優勢沒有大到能取代 0050，適合當輔助。因子是看過這段資料才挑的，實際成績通常會比較差，請看上面的上線後成績。</p></section>
    <section class="fb-card"><h2>用了哪些因子</h2><p>之後 20／60 個交易日，平均比全市場多或少幾個百分點。未扣成本，— 表示沒有對應數字。</p>
    <div class="fb-scroll"><table><thead><tr><th>因子</th><th>用途</th><th>怎麼算</th><th>20 日</th><th>60 日</th><th>結果與限制</th></tr></thead>
    <tbody>${FACTORS.map(f => `<tr><th>${esc(f.name)}</th><td>${f.role}</td><td>${esc(f.rule)}</td><td>${diff(f.excess20)}</td><td>${diff(f.excess60)}</td><td>${f.status} · ${esc(f.evidence)}</td></tr>`).join("")}</tbody></table></div></section></div>`;
}
