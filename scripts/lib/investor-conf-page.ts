/**
 * /investor-conf.html — 法說會判讀子頁。資料由 scripts/fetch-investor-conferences.ts 準備好，這裡只負責排版。
 * 必看場次完整顯示，其餘收合；樣式沿用 target-price-page.ts 的 CSS 變數。
 * 網站公開：只放判讀摘要，不放簡報全文與逐字稿。
 */
import { INDUSTRY_GROUPS } from "./investor-conf-industries";
import { fmtTw } from "./time";
import { renderSubpageNav } from "./nav";
import { p1UiSnippet } from "./p1-ui";
import { yahooUrl } from "./stock-links";
import {
  ARTICLE_WAIT_STATUS, LEGACY_ARTICLE_WAIT_STATUS, STATEMENTDOG_DESCRIPTION, isArticleWaitStatus,
} from "./investor-conf-statementdog";
import type { ConfResult, InvestorConfLatest } from "../fetch-investor-conferences";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const industryGroups = new Set<string>(INDUSTRY_GROUPS);
const industryGroup = (x: ConfResult) => industryGroups.has(x.analysis?.industry ?? "") ? x.analysis!.industry! : "未分類";
const industryLabel = (x: ConfResult) => [industryGroup(x), x.analysis?.subIndustry].filter(Boolean).join(" · ");
// 影音沒轉完或失敗時，網頁只寫固定文字；原始原因留在 videoStatus 與 log，不公開
const VIDEO_SHOWN = new Set(["處理中", "影音在公司網頁，未轉"]);
const videoText = (status: string) => VIDEO_SHOWN.has(status) ? status : "今天有遇到狀況無法完成";
const publicNote = (note: string) => note.replaceAll(LEGACY_ARTICLE_WAIT_STATUS, ARTICLE_WAIT_STATUS)
  .replace(/影音：([^；]*)/g, (_, s: string) => isArticleWaitStatus(s) ? ARTICLE_WAIT_STATUS : `影音：${videoText(s)}`);
const MARKET: Record<string, string> = { sii: "上市", otc: "上櫃", rotc: "興櫃" };
const WEEKDAY = "日一二三四五六";
const mmdd = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}（${WEEKDAY[new Date(`${d}T00:00:00Z`).getUTCDay()]}）`;
const stockLink = (code: string, text: string) => `<a href="${yahooUrl(code)}" target="_blank" rel="noopener">${esc(text)}</a>`;
/** 產業總覽的公司是「2367 燿華」這種字串；開頭不是代號就只顯示文字。 */
const companyLink = (text: string) => {
  const code = text.match(/^\d{4,6}[A-Z]?(?=\s)/)?.[0];
  return code ? stockLink(code, text) : esc(text);
};
const list = (title: string, xs: string[], cls = "") =>
  xs.length ? `<div class="blk ${cls}"><div class="bt">${title}</div><ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : "";

/** 訊號只由規則衍生，舊資料先從理由補方向。 */
export function confSignal(x: ConfResult): string {
  const a = x.analysis;
  if (!a) return "待判讀";
  const direction = a.direction ?? (a.reason.includes("利空") ? "利空" : a.reason.includes("利多") ? "利多" : "中性");
  if (direction === "利多" && a.score >= 4 && a.tone === "轉佳") return "優先研究";
  if ((direction === "利空" && a.score >= 4) || (a.tone === "轉差" && a.score >= 3)) return "利空警訊";
  if (direction === "利多" && a.score >= 4) return "利多留意";
  return "一般";
}
const badge = (x: ConfResult) => `<span class="signal ${confSignal(x) === "利空警訊" ? "bear" : ["優先研究", "利多留意"].includes(confSignal(x)) ? "bull" : ""}">${confSignal(x)}</span>`;
const safeUrl = (url: string) => /^https?:\/\//i.test(url) ? esc(url) : "";

function card(x: ConfResult, isNew: boolean): string {
  const a = x.analysis;
  const score = a?.score ?? 0;
  const source = x.transcript?.source;
  const article = source === "statementdog" ? "財報狗整理" : source === "fugle" ? "富果整理" : "";
  const articleUrl = x.transcript?.url ? safeUrl(x.transcript.url) : "";
  const sources = [
    x.deck ? `簡報 ${x.deck.pages} 頁${x.deck.imageHeavy ? "（多為圖片）" : ""}` : x.deckStatus === "尚未上傳" ? "簡報尚未上傳" : "無簡報",
    article || x.videoStatus === "無影片" || isArticleWaitStatus(x.videoStatus) ? "" :
      x.transcript ? `影音 ${x.transcript.minutes} 分鐘` : `影音：${videoText(x.videoStatus)}`,
  ].filter(Boolean);
  const sourceHtml = sources.map((s) => `<span class="chip">${esc(s)}</span>`).join(" ") +
    (article ? ` <span class="chip"${source === "statementdog" ? ` title="${STATEMENTDOG_DESCRIPTION}"` : ""}>${articleUrl ? `<a href="${articleUrl}" target="_blank" rel="noopener noreferrer">${article}</a>` : article}</span>` : "");
  const head = `<div class="ch">
<span class="score s${score}">${a ? score : "–"}</span>
<div class="who"><div class="nm">${stockLink(x.code, `${x.code} ${x.name}`)}${badge(x)} <span class="chip">${esc(industryLabel(x))}</span>${isNew ? ' <span class="new">新</span>' : ""} <span class="chip">${MARKET[x.market]}</span>${a ? ` <span class="verdict v${score}">${esc(a.verdict)}</span>` : ""}${a && a.tone !== "無法判斷" ? ` <span class="chip tone-${a.tone}">語氣${esc(a.tone)}</span>` : ""}</div>
<div class="meta">${mmdd(x.date)} ${esc(x.time)} · ${esc(x.place)}</div></div></div>`;
  if (!a) {
    return `<article class="conf" data-s="0" data-m="${x.market}" data-d="${x.date}" data-n="${isNew ? 1 : 0}" data-st="pending">${head}
<p class="hl none">${esc(publicNote(x.pendingNote || "尚未判讀"))}，下次更新會補上</p>
<p class="sum">${esc(x.summary)}</p><div class="src">${sourceHtml}</div></article>`;
  }
  const nums = a.keyNumbers.length
    ? `<div class="nums">${a.keyNumbers.map((n) => `<span class="num"><span class="nl">${esc(n.label)}</span><b>${esc(n.value)}</b></span>`).join("")}</div>`
    : "";
  return `<article class="conf" data-s="${score}" data-m="${x.market}" data-d="${x.date}" data-n="${isNew ? 1 : 0}" data-st="${x.state ?? "done"}">${head}
<p class="hl">${esc(a.headline)}</p>
<p class="reason">${esc(a.reason)}</p>
${nums}
${x.external ? `<div class="external"><b>外部評論 · ${esc(x.external.vsExpectation)}</b><p>${esc(x.external.summary)}</p>${list("市場反應", x.external.reactions)}<div class="src">${x.external.sources.filter((s) => safeUrl(s.url)).map((s) => `<a href="${safeUrl(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title)}${s.date ? `（${esc(s.date)}）` : ""}</a>`).join(" · ")}</div><p class="note">搜尋：${esc(fmtTw(x.external.searchedAt))}</p></div>` : x.externalError ? '<p class="note">外部評論暫未取得</p>' : ""}
<details${score >= 4 ? " open" : ""}><summary>展望、動能與風險</summary>
<div class="blk"><div class="bt">展望</div><p>${esc(a.guidance)}</p></div>
${list("成長動能", a.drivers, "up")}${list("風險／警訊", a.risks, "dn")}${list("問答與口頭補充", a.qaHighlights)}
<div class="blk"><div class="bt">公告擇要訊息</div><p class="sum">${esc(x.summary)}</p></div>
${x.context.revenue || x.context.move ? `<div class="blk"><div class="bt">市場脈絡</div><p class="sum">${[x.context.revenue, x.context.move].filter(Boolean).map((s) => esc(s!)).join("<br>")}</p></div>` : ""}
</details>
<div class="src">${sourceHtml}${x.state === "partial" && x.pendingNote ? ` <span class="chip warnc">待補：${esc(publicNote(x.pendingNote))}，補上後會重新判讀</span>` : ""}</div>
</article>`;
}

export function renderInvestorConfPage(r: InvestorConfLatest): string {
  const pageDays = r.pageDays ?? 90;
  const items = [...new Map([...r.items, ...(r.archive ?? [])].map((x) => [x.key, x])).values()]
    .sort((a, b) => b.date.localeCompare(a.date) || (b.analysis?.score ?? 0) - (a.analysis?.score ?? 0) || a.code.localeCompare(b.code));
  const dates = [...new Set(items.map((x) => x.date))].sort().reverse();
  const industryCounts = new Map<string, number>();
  for (const x of items) {
    const group = industryGroup(x);
    industryCounts.set(group, (industryCounts.get(group) ?? 0) + 1);
  }
  const industries = [...INDUSTRY_GROUPS, "未分類"].filter((group) => industryCounts.has(group));
  const newSet = new Set(r.run?.newKeys ?? []);
  const overviews = [...(r.overviews ?? []), ...(r.overview ? [r.overview] : [])];
  const overviewDates = [...new Map(overviews.map((x) => [x.date, x])).values()].sort((a, b) => b.date.localeCompare(a.date));
  const overviewHtml = overviewDates.map((o, i) => `<div class="overview-day" data-date="${esc(o.date)}"${i ? " hidden" : ""}>
<p class="conclusion">${esc(o.conclusion)}</p><p class="note">${esc(o.from)} ～ ${esc(o.date)} · ${esc(fmtTw(o.generatedAt))}</p>
<div class="tablebox"><table><thead><tr><th>產業</th><th>看法</th><th>公司</th><th>產業觀察</th></tr></thead><tbody>${o.industries.map((x) => `<tr><td class="nw">${esc(x.industry)}</td><td class="nw ${x.view === "轉強" ? "tone-轉佳" : x.view === "轉弱" ? "tone-轉差" : ""}">${esc(x.view)}</td><td>${x.companies.map(companyLink).join("、")}</td><td>${esc(x.insight)}</td></tr>`).join("")}</tbody></table></div></div>`).join("");
  const entry = (x: ConfResult) => {
    const signal = confSignal(x);
    const attrs = `class="entry" data-s="${x.analysis?.score ?? 0}" data-m="${x.market}" data-d="${esc(x.date)}" data-tone="${esc(x.analysis?.tone ?? "")}" data-signal="${signal}" data-industry="${esc(industryGroup(x))}" data-search="${esc(`${x.code} ${x.name}`.toLowerCase())}"`;
    const content = card(x, newSet.has(x.key));
    return ["優先研究", "利多留意", "利空警訊"].includes(signal) ? `<div ${attrs}>${content}</div>` :
      `<details ${attrs}><summary class="compact"><span class="chip">${x.analysis?.score ?? "–"} 分</span><span class="tone-${esc(x.analysis?.tone ?? "")}">${esc(x.analysis?.tone ?? "待判讀")}</span><b>${stockLink(x.code, `${x.code} ${x.name}`)}</b><span class="chip">${esc(industryLabel(x))}</span><span class="compact-hl">${esc(x.analysis?.headline || publicNote(x.pendingNote || "") || "尚未判讀")}</span></summary>${content}</details>`;
  };
  const hot = items.filter((x) => ["優先研究", "利多留意", "利空警訊"].includes(confSignal(x)));
  const other = items.filter((x) => !hot.includes(x));
  return `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>法說會判讀</title><style>
:root{--bg:#f7f8fa;--card:#fff;--fg:#1a202c;--muted:#64748b;--line:#e2e8f0;--accent:#2563eb;--up:#c2410c;--down:#15803d;--chip:#eef2f7;--warn:#b45309}
@media (prefers-color-scheme:dark){:root{--bg:#0f1420;--card:#171e2e;--fg:#e5eaf3;--muted:#8b98ad;--line:#28334a;--accent:#7aa2ff;--up:#ff8a5c;--down:#4ade80;--chip:#222c42;--warn:#fbbf24}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,"PingFang TC","Noto Sans TC",sans-serif;padding:16px}
.wrap{max-width:960px;margin:0 auto}
h1{font-size:20px;margin:4px 0 2px}
h2{font-size:16px;margin:24px 0 8px}
.sub,.note{color:var(--muted);font-size:13px;margin:2px 0}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.cards{display:flex;flex-wrap:wrap;gap:10px;margin:12px 0}
.card{flex:1 1 140px;display:flex;flex-direction:column;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px}
.card .cname{font-size:14px;font-weight:700}
.card .cdesc{color:var(--muted);font-size:11.5px;line-height:1.5;margin-top:2px;flex:1}
.card b{font-size:17px;line-height:1.2;margin-top:6px}
.card.total{border-color:var(--accent)}.card.total .cname,.card.total b{color:var(--accent)}
.filters{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin:12px 0;font-size:13px}
.filters label{display:flex;align-items:center;gap:5px;cursor:pointer;white-space:nowrap}
.filters .fl{font-weight:700;color:color-mix(in srgb,var(--accent) 78%,var(--muted))}
.filters select{background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:3px 6px;font:inherit;font-size:13px}
.count{margin:8px 2px;color:var(--muted);font-size:13px}
.chip{display:inline-block;background:var(--chip);border-radius:99px;padding:0 8px;font-size:11px;color:var(--muted);white-space:nowrap}
.none{color:var(--muted)}
article.conf{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin:10px 0}
article.conf[data-s="5"]{border-color:var(--up);box-shadow:inset 4px 0 0 var(--up)}
article.conf[data-s="4"]{box-shadow:inset 4px 0 0 var(--warn)}
.ch{display:flex;gap:12px;align-items:flex-start}
.score{flex:none;width:38px;height:38px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:19px;font-weight:800;background:var(--chip);color:var(--muted)}
.score.s5{background:var(--up);color:#fff}.score.s4{background:var(--warn);color:#fff}.score.s3{color:var(--fg)}
.who{min-width:0}
.nm{font-size:15px;font-weight:700;display:flex;flex-wrap:wrap;gap:4px 6px;align-items:center}
.meta{color:var(--muted);font-size:12.5px;margin-top:1px}
.verdict{font-size:12px;font-weight:700;border-radius:6px;padding:0 6px;background:var(--chip)}
.verdict.v5{color:var(--up)}.verdict.v4{color:var(--warn)}
.tone-轉佳{color:var(--up)}.tone-轉差{color:var(--down)}
.hl{font-size:15px;font-weight:700;margin:10px 0 2px}
.reason{margin:2px 0 8px;color:var(--fg)}
.nums{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}
.num{display:inline-flex;flex-direction:column;background:var(--chip);border-radius:8px;padding:4px 10px;font-size:12px;line-height:1.35}
.num .nl{color:var(--muted)}
.num b{font-size:13.5px}
details{margin-top:6px;border-top:1px solid var(--line);padding-top:6px}
details summary{cursor:pointer;font-size:13px;color:var(--muted);font-weight:600}
.blk{margin:8px 0}
.blk .bt{font-size:12px;font-weight:700;color:var(--muted);margin-bottom:2px}
.blk p{margin:0}
.blk ul{margin:0;padding-left:20px}
.blk.up .bt{color:var(--up)}.blk.dn .bt{color:var(--down)}
.sum{color:var(--muted);font-size:13px;white-space:pre-line}
.src{margin-top:8px;display:flex;flex-wrap:wrap;gap:4px}
details.howto{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:12px 0;padding:0;font-size:13px;color:var(--muted)}
details.howto summary{padding:10px 16px;font-size:14px;color:var(--fg)}
details.howto .body{padding:0 16px 12px;border-top:1px solid var(--line)}
details.howto p{margin:6px 0}
details.howto b{color:var(--fg)}
.tablebox{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:10px}
table{border-collapse:collapse;width:100%;min-width:640px;font-size:13px}
th,td{padding:6px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
th{color:var(--muted);font-weight:600;white-space:nowrap}
td.nw{white-space:nowrap}
td.s{color:var(--muted)}
.new{display:inline-block;background:var(--up);color:#fff;border-radius:99px;padding:0 6px;font-size:10px;font-weight:700}
.chip.warnc{color:var(--warn)}
article.conf[data-st="pending"]{opacity:.75}
.run{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 16px;margin:12px 0;font-size:13.5px}
.run.live{border-color:var(--warn)}
.run .rt{font-weight:700;font-size:14px;margin-bottom:4px}
.run .rtime{color:var(--muted);font-weight:400;font-size:12.5px}
.run p{margin:3px 0}
@media (max-width:640px){body{padding:12px}article.conf{padding:12px}}
[hidden]{display:none!important}
.wrap{min-width:0}body{overflow-wrap:anywhere}.filters{position:sticky;top:0;z-index:5;margin-top:20px;padding:10px;box-shadow:0 2px 8px #0001}.filters input,.filters select{max-width:100%;min-width:0}.filters input[type=search]{background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:5px;font:inherit;width:160px}.tones{display:flex;flex-wrap:wrap;gap:4px}.tones button{border:1px solid var(--line);background:var(--chip);color:var(--fg);border-radius:99px;padding:4px 9px;cursor:pointer}.tones button[aria-pressed=true]{background:var(--accent);color:var(--card)}
.signal{border-radius:5px;padding:1px 7px;font-size:12px;background:var(--chip)}.signal.bull{background:var(--up);color:var(--bg);font-weight:700}.signal.bear{background:var(--down);color:var(--bg);font-weight:700}.conclusion{font-size:16px;font-weight:600;background:var(--card);border-left:4px solid var(--accent);padding:14px;margin:8px 0}.external{border-left:3px solid var(--accent);background:var(--chip);padding:10px;margin:10px 0}.external p{margin:4px 0}.entry{min-width:0}.entry>article{margin:8px 0}.entry>summary.compact{display:flex;align-items:center;gap:8px;list-style:revert;padding:10px;color:var(--fg);font-weight:400}.entry>summary.compact::before{content:'▸';color:var(--muted)}.entry[open]>summary.compact::before{content:'▾'}.entry>summary.compact b{flex:none}.compact-hl{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;min-width:0}.entry:is(details){background:var(--card);border:1px solid var(--line);border-radius:8px;margin:6px 0;padding:0}.entry>article{border:0}.run{font-size:12px;color:var(--muted);padding:8px 12px}.count{flex-basis:100%;margin:0}.tablebox{max-width:100%}.src a{overflow-wrap:anywhere}
@media(max-width:640px){.filters{gap:6px;font-size:12px}.filters label{max-width:100%}.entry>summary.compact{flex-wrap:wrap;gap:4px 6px}.compact-hl{flex-basis:100%}.tablebox{width:100%}.signal{white-space:nowrap}}
</style></head><body><div class="wrap">
${renderSubpageNav("investor-conf.html")}
<h1>🎤 法說會判讀</h1><p class="sub">保留 ${pageDays} 天，從個股法說看產業現況，以訊號挑出值得深入研究的場次。更新：${esc(fmtTw(r.generatedAt))}</p>
<h2>產業總覽</h2><div id="overviews">${overviewHtml || '<p class="note">尚無產業總覽；完成判讀後產生。</p>'}</div>
<div class="filters">
<label>日期 <select id="fD">${dates.map((d) => `<option value="${d}">${mmdd(d)}（${items.filter((x) => x.date === d).length} 場）</option>`).join("")}<option value="week">最近 7 天</option><option value="">全部 ${pageDays} 天</option></select></label>
<div class="tones" aria-label="語氣">${["全部", "轉佳", "持平", "轉差"].map((v, i) => `<button type="button" data-tone="${i ? v : ""}" aria-pressed="${!i}">${v}</button>`).join("")}</div>
<label>訊號 <select id="fSignal"><option value="">全部</option>${["優先研究", "利多留意", "利空警訊"].map((x) => `<option>${x}</option>`).join("")}</select></label>
<label>分數 <select id="fS"><option value="0">全部</option><option value="3">≥3</option><option value="4">≥4</option></select></label>
<label>產業 <select id="fI"><option value="">全部</option>${industries.map((x) => `<option value="${esc(x)}">${esc(x)}（${industryCounts.get(x)} 場）</option>`).join("")}</select></label>
<label>市場 <select id="fM"><option value="">全部</option><option value="sii">上市</option><option value="otc">上櫃</option><option value="rotc">興櫃</option></select></label>
<label>搜尋 <input type="search" id="fQ" placeholder="代號或名稱"></label><div class="count" id="count" role="status"></div></div>
<h2>今日必看</h2><div id="hot">${hot.map(entry).join("\n")}</div><p id="hotEmpty" class="note" hidden>目前篩選範圍內沒有必看場次。</p>
<h2>其他場次</h2><div id="other">${other.map(entry).join("\n")}</div><p id="otherEmpty" class="note" hidden>目前篩選範圍內沒有其他場次。</p>
<h2>接下來 7 天</h2>${r.upcoming.length ? `<div class="tablebox"><table><thead><tr><th>日期／時間</th><th>公司</th><th>市場</th><th>上一場 日期／分數／語氣</th><th>擇要訊息</th></tr></thead><tbody>${r.upcoming.map((u) => `<tr><td class="nw">${mmdd(u.date)} ${esc(u.time)}</td><td class="nw">${u.attention ? '<span class="chip warnc">注意</span> ' : ""}${u.futuresSmall ? '<span class="chip">小型期貨</span> ' : ""}${stockLink(u.code, `${u.code} ${u.name}`)}</td><td>${MARKET[u.market]}</td><td>${u.previous ? `${esc(u.previous.date)}／${u.previous.score} 分／${esc(u.previous.tone)}` : "無"}</td><td>${esc(u.summary)}</td></tr>`).join("")}</tbody></table></div>` : '<p class="note">目前還沒有公告。</p>'}
<details class="howto"><summary>資料、訊號規則與限制</summary><div class="body">
<p>AI（${esc(r.model)}）判讀公開資訊觀測站的法說會簡報，法說內容依序採用財報狗整理、富果整理或影音逐字稿。處理窗口維持 7 天，頁面保留 ${pageDays} 天。分數衡量新資訊的重要程度，利空也可能高分。</p>
<p>優先研究：利多、≥4 分且語氣轉佳。利多留意：其餘利多且≥4 分。利空警訊：利空且≥4 分，或語氣轉差且≥3 分；訊號重疊時優先列為利空警訊。其餘為一般或待判讀。紅漲綠跌；研究訊號不代表進場建議。</p>
<p>重要場次另外搜尋法說後新聞、法人評論與市場反應；外部評論列出實際來源，無資料就不推測市場預期。產業總覽彙整最近 7 天已判讀場次，切換日期時優先顯示該日，沒有就沿用最近一天。</p>
<p>「注意」代表有個股期貨或上一場≥4 分；「小型期貨」代表另有小型個股期貨（100 股）。圖像簡報可能抽不到數字，語音辨識可能出錯；新資料補齊後重新判讀。請核對原始資料，這不是投資建議。</p>
</div></details>
<div class="run">${r.run?.finishedAt ? "本次處理已結束" : "背景處理中"} · 近期 ${r.items.length} 場／封存 ${r.archive?.length ?? 0} 場 · 近期待補 ${r.items.filter((x) => x.state !== "done").length} 場</div>
</div><script>
const $=id=>document.getElementById(id);
let tone='';
const weekFrom=${JSON.stringify(new Date(Date.parse(`${r.date}T00:00:00Z`) - 6 * 86400000).toISOString().slice(0, 10))};
function apply(){
 const d=$('fD').value,s=+$('fS').value,m=$('fM').value,i=$('fI').value,signal=$('fSignal').value,q=$('fQ').value.trim().toLowerCase();
 let n=0,hot=0,other=0;const tones={'轉佳':0,'持平':0,'轉差':0};const all=document.querySelectorAll('.entry');
 all.forEach(a=>{const x=a.dataset;const ok=+x.s>=s&&(!m||x.m===m)&&(!i||x.industry===i)&&(!signal||x.signal===signal)&&(!tone||x.tone===tone)&&(!q||x.search.includes(q))&&(!d||(d==='week'?x.d>=weekFrom:x.d===d));a.hidden=!ok;if(ok){n++;if(x.tone in tones)tones[x.tone]++;if(a.parentElement.id==='hot')hot++;else other++;}});
 $('count').textContent='顯示 '+n+' / '+all.length+' 場 · 轉佳 '+tones['轉佳']+'、持平 '+tones['持平']+'、轉差 '+tones['轉差'];
 $('hotEmpty').hidden=hot>0;$('otherEmpty').hidden=other>0;
 const views=[...document.querySelectorAll('.overview-day')];const chosen=views.find(v=>v.dataset.date===d)||views[0];views.forEach(v=>v.hidden=v!==chosen);
}
['fS','fD','fM','fI','fSignal'].forEach(id=>$(id).addEventListener('change',apply));$('fQ').addEventListener('input',apply);
document.querySelectorAll('.tones button').forEach(b=>b.addEventListener('click',()=>{tone=b.dataset.tone;document.querySelectorAll('.tones button').forEach(x=>x.setAttribute('aria-pressed',String(x===b)));apply();}));apply();
</script>${p1UiSnippet()}
</body></html>`;
}
