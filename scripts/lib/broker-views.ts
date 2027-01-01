/**
 * 券商觀點：解析「旺來台股情報站」整理的公開新聞索引（reports.csv）。
 *
 * 對方是依新聞整理的二手資料，不是券商原始報告，也沒有授權條款，所以只取事實欄位
 * （日期、券商、股票、評等、目標價、原新聞連結），不存也不轉載它寫的摘要文字。
 * 這是新聞引述，不是本站的買賣訊號，不進多空名單。
 */
import { renderSubpageNav } from "./nav";
import { yahooUrl } from "./stock-links";

export interface BrokerView {
  /** 日期｜券商｜代號｜同鍵第幾筆 */
  key: string;
  date: string;
  /** null＝新聞沒有寫是哪一家 */
  broker: string | null;
  /** 新聞對未具名來源的描述，例如「本土投顧」 */
  brokerHint: string;
  code: string;
  name: string;
  rating: string | null;
  action: "升評" | "降評" | "首次評等" | "維持" | null;
  target: number | null;
  prevTarget: number | null;
  links: { media: string; url: string }[];
}
export interface BrokerViewsLatest { generatedAt: string; source: string; through: string; skipped: number; items: BrokerView[] }

export const SINCE = "2026-11-01"; // 更早的資料多半沒有附原新聞連結，無法查證
const HEADER = "date,broker,type,stock,industry,rating,target_price,note";

/** RFC 4180：欄位可用雙引號包住，裡面可以有逗號、換行與 "" */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  const s = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (s[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.length > 1 || r[0]);
}

/** 同一家券商有很多寫法，統一成一個名字；長的關鍵字先比 */
const BROKERS: [RegExp, string][] = [
  [/高盛|goldman/i, "高盛"], [/摩根士丹利|大摩|morgan stanley/i, "摩根士丹利"], [/摩根大通|小摩|j\.?p\.? ?morgan/i, "摩根大通"],
  [/美銀|美國銀行|bofa/i, "美銀"], [/花旗|citi/i, "花旗"], [/瑞銀|ubs/i, "瑞銀"], [/大和|daiwa/i, "大和"], [/野村|nomura/i, "野村"],
  [/麥格理|macquarie/i, "麥格理"], [/[匯滙]豐|hsbc/i, "匯豐"], [/伯恩斯坦|bernstein/i, "伯恩斯坦"], [/傑富瑞|jefferies/i, "傑富瑞"],
  [/里昂|clsa/i, "里昂"], [/巴克萊|barclays/i, "巴克萊"], [/凱基/, "凱基"], [/富邦/, "富邦"], [/國泰/, "國泰"], [/國票/, "國票"],
  [/台新/, "台新"], [/統一/, "統一"], [/玉山/, "玉山"], [/元大/, "元大"], [/永豐/, "永豐"], [/群益/, "群益"], [/兆豐/, "兆豐"], [/中信/, "中信"],
];
function brokerOf(raw: string): { broker: string | null; brokerHint: string } {
  if (/未具名/.test(raw)) return { broker: null, brokerHint: raw.match(/[（(]([^（()）]+)[)）]/)?.[1] ?? "" };
  const hit = BROKERS.find(([re]) => re.test(raw));
  if (hit) return { broker: hit[1], brokerHint: "" };
  const plain = raw.replace(/★/g, "").trim();
  return /^(外資|內資|法人|投顧|券商|[美日歐亞港陸]系外資|本土(投顧|法人)|投顧法人)?$/.test(plain)
    ? { broker: null, brokerHint: plain } : { broker: plain.slice(0, 30), brokerHint: "" };
}

const RATING = /強力買進|買進|優於大盤|增加持股|加碼|正向|看好|中立|持有|減碼|劣於大盤|落後大盤|賣出/;
export function ratingOf(raw: string): Pick<BrokerView, "rating" | "action"> {
  // 目標價的升降由數字判斷，先拿掉，免得「買進（調升目標價）」被當成升評
  const s = raw.replace(/目標價(調升|調降|上調|下調|上修|下修)|(調升|調降|上調|下調|上修|下修)目標價/g, "").replace(/「|」/g, "");
  const action = /降評|由[^）)]*調降/.test(s) ? "降評" : /升評|升等|調升/.test(s) ? "升評"
    : /首次|首評|初評/.test(s) ? "首次評等" : /維持|重申/.test(s) ? "維持" : null;
  const moved = s.match(/→\s*([^）)、；]+)/)?.[1];
  return { rating: (moved?.match(RATING) ?? s.match(RATING))?.[0] ?? null, action };
}

const num = (s?: string) => { const v = Number(s?.replace(/,/g, "")); return v > 0 ? v : null; };
export function targetOf(raw: string): Pick<BrokerView, "target" | "prevTarget"> {
  const m = raw.match(/^\s*([\d,]+(?:\.\d+)?)\s*元(?:\s*[（(]前值\s*([\d,]+(?:\.\d+)?)\s*元)?/);
  return { target: num(m?.[1]), prevTarget: num(m?.[2]) };
}

function linksOf(note: string): BrokerView["links"] {
  const out: BrokerView["links"] = [];
  for (const m of note.matchAll(/https?:\/\/[^\s；，。、<>"']+/g)) {
    try {
      const u = new URL(m[0]);
      if (!out.some(x => x.url === u.href)) out.push({ media: mediaOf(u.hostname), url: u.href });
    } catch { /* 網址不完整就不收 */ }
  }
  return out.slice(0, 3);
}
const MEDIA: [string, string][] = [["udn.com", "經濟日報"], ["ctee.com.tw", "工商時報"], ["cnyes.com", "鉅亨網"], ["moneydj.com", "MoneyDJ"],
  ["setn.com", "三立"], ["yahoo.com", "Yahoo"], ["cna.com.tw", "中央社"], ["ltn.com.tw", "自由財經"], ["ettoday.net", "ETtoday"], ["chinatimes.com", "中時"]];
const mediaOf = (host: string) => MEDIA.find(([d]) => host === d || host.endsWith("." + d))?.[1] ?? host.replace(/^www\./, "");

/** 整份 CSV → 觀點。格式不對就丟錯，讓呼叫端沿用上次結果；單列壞掉只略過並計數。 */
export function parseBrokerViews(csv: string, today: string): { items: BrokerView[]; skipped: number } {
  const rows = parseCsv(csv);
  if (rows[0]?.join(",") !== HEADER) throw new Error("券商觀點 CSV 欄位和預期不同，來源可能改版");
  const seen = new Map<string, number>(), items: BrokerView[] = [];
  let skipped = 0;
  for (const r of rows.slice(1)) {
    if ((r[0] ?? "") < SINCE) continue;
    const stock = r[3]?.match(/^(.+?)\s*[（(](\d{4})[)）]$/);
    // 欄數不對通常是數字裡的逗號沒加引號，目標價會錯位，不能硬解析
    if (r.length !== 8 || !/^\d{4}-\d{2}-\d{2}$/.test(r[0]) || r[0] > today) { skipped++; continue; }
    if (!stock || /factset/i.test(r[1])) continue; // 產業、大盤列；FactSet 共識另有結構化來源
    const b = brokerOf(r[1]), base = `${r[0]}|${b.broker ?? "未具名" + b.brokerHint}|${stock[2]}`;
    const nth = (seen.get(base) ?? 0) + 1;
    seen.set(base, nth);
    items.push({ key: `${base}|${nth}`, date: r[0], ...b, code: stock[2], name: stock[1], ...ratingOf(r[5]), ...targetOf(r[6]), links: linksOf(r[7]) });
  }
  return { items, skipped };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const price = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: 2 });
const brokerLabel = (v: BrokerView) => v.broker ?? `未具名${v.brokerHint ? `（${v.brokerHint}）` : ""}`;
/** 純文字引述，不加顏色或徽章，避免看起來像本站的買賣訊號 */
export function viewText(v: BrokerView): string {
  const rating = v.rating ? `評等「${v.rating}」${v.action ? `（${v.action}）` : ""}` : v.action ? v.action : "新聞沒寫評等";
  const t = v.target, p = v.prevTarget;
  return rating + "，" + (t === null ? "沒寫目標價" : p === null ? `目標價 ${price(t)} 元`
    : t === p ? `目標價維持 ${price(t)} 元` : `目標價 ${price(p)} → ${price(t)} 元`);
}
const newestFirst = (items: BrokerView[]) => items.map((v, i) => ({ v, i }))
  .sort((a, b) => b.v.date.localeCompare(a.v.date) || b.i - a.i).map(x => x.v);

/** 首頁那一段：只放報告日前 7 天內的 5 則，避免來源停更時把舊觀點當成最新 */
export function renderRecentViews(d: BrokerViewsLatest | null, date: string): string {
  const rows = newestFirst(d?.items ?? []).filter(v => v.date <= date && Date.parse(date) - Date.parse(v.date) <= 7 * 86_400_000).slice(0, 5);
  return rows.length ? `<div class="fb-sec"><h2><i>03</i>券商觀點</h2><span>新聞引述，不是本站訊號</span></div><section class="fb-card">${rows.map(v =>
    `<div class="fb-view"><a href="broker-views.html?code=${v.code}"><b>${esc(v.name)} ${v.code}</b></a> <small>${v.date.slice(5).replace("-", "/")} ${esc(brokerLabel(v))}</small><br>${esc(viewText(v))}</div>`).join("")}</section>
    <a href="broker-views.html">查看全部券商觀點 →</a>` : "";
}

export function renderBrokerViewsPage(d: BrokerViewsLatest): string {
  const groups = new Map<string, BrokerView[]>();
  for (const v of newestFirst(d.items)) groups.set(v.code, [...(groups.get(v.code) ?? []), v]);
  const links = (v: BrokerView) => v.links.map(l => `<a href="${esc(l.url)}" target="_blank" rel="noopener nofollow">${esc(l.media)}</a>`).join("、") || "來源沒有附連結";
  const cards = [...groups].map(([code, vs]) => `<details class="stock" id="s${code}" data-key="${esc(`${code} ${vs[0].name} ${[...new Set(vs.map(brokerLabel))].join(" ")}`.toLowerCase())}">
<summary><span class="top"><b>${esc(vs[0].name)}</b> <span class="code">${code}</span><span class="n">${vs.length} 則</span></span>
<span class="last">${vs[0].date.slice(5).replace("-", "/")} ${esc(brokerLabel(vs[0]))}：${esc(viewText(vs[0]))}</span></summary>
<ol>${vs.map(v => `<li><p class="d">${v.date}　${esc(brokerLabel(v))}</p><p>${esc(viewText(v))}</p><p class="src">原新聞：${links(v)}</p></li>`).join("")}</ol>
<p class="more"><a href="${esc(yahooUrl(code))}" target="_blank" rel="noopener">看 ${esc(vs[0].name)} 股價</a></p></details>`).join("\n");
  return `<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>券商觀點</title><meta name="robots" content="noindex">
<style>
:root{--bg:#f7f8fa;--card:#fff;--fg:#1a202c;--muted:#64748b;--line:#e2e8f0;--accent:#2563eb;--chip:#eef2f7}
@media (prefers-color-scheme:dark){:root{--bg:#0f1420;--card:#171e2e;--fg:#e5eaf3;--muted:#8b98ad;--line:#28334a;--accent:#7aa2ff;--chip:#222c42}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.65 -apple-system,"PingFang TC","Noto Sans TC",sans-serif;padding:16px;overflow-wrap:anywhere}
.wrap{max-width:1060px;margin:0 auto}h1{font-size:22px;margin:4px 0}p{margin:2px 0}
.sub,.src,.code,.n,.count{color:var(--muted);font-size:13px}
a{color:var(--accent)}
input{width:100%;min-height:46px;font:inherit;font-size:16px;padding:9px 14px;margin:12px 0 4px;border:1px solid var(--line);border-radius:12px;background:var(--card);color:var(--fg)}
.list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;align-items:start}
.stock{background:var(--card);border:1px solid var(--line);border-radius:14px;min-width:0}.stock[open]{grid-column:1/-1;border-color:var(--accent)}
.stock summary{cursor:pointer;list-style:none;padding:11px 14px}.stock summary::-webkit-details-marker{display:none}
.top{display:flex;gap:8px;align-items:baseline}.top b{font-size:17px}.n{margin-left:auto}.last{display:block;font-size:14px}
ol{list-style:none;margin:0;padding:0 14px}li{border-top:1px solid var(--line);padding:9px 0}.d{font-weight:700}.more{padding:4px 14px 12px}
@media(max-width:720px){.list{grid-template-columns:minmax(0,1fr)}}
</style></head><body><div class="wrap">
${renderSubpageNav("broker-views.html")}
<h1>券商觀點</h1>
<p class="sub">資料到 ${d.through}，共 ${groups.size} 檔、${d.items.length} 則。點股票看歷來觀點。</p>
<p class="sub">這是新聞引述，不是本站的買賣訊號，也不影響多空名單。內容以原新聞和券商報告為準。</p>
<input type="search" aria-label="搜尋股票或券商" placeholder="輸入代號、股名或券商">
<p class="count" aria-live="polite"></p>
<div class="list">${cards}</div>
<p class="sub" style="margin-top:18px">線索來自<a href="https://daily-tw.up.railway.app/stocks.html" target="_blank" rel="noopener">旺來台股情報站</a>整理的公開新聞，本站只列日期、券商、評等、目標價和原新聞連結。</p>
</div><script>
(function(){
  var input=document.querySelector('input[type=search]'),cards=[].slice.call(document.querySelectorAll('.stock')),count=document.querySelector('.count');
  function run(){var q=input.value.trim().toLowerCase(),n=0;
    cards.forEach(function(c){c.hidden=c.dataset.key.indexOf(q)<0;if(!c.hidden)n++;});
    count.textContent=q?(n?'找到 '+n+' 檔':'沒有符合的股票，換個代號、股名或券商試試'):'';}
  input.addEventListener('input',run);
  var code=new URLSearchParams(location.search).get('code'),card=code&&document.getElementById('s'+code);
  if(code){input.value=code;run();if(card)card.open=true;}
})();
</script></body></html>`;
}
