import { renderSubpageNav } from "./nav.ts";
import { yahooUrl } from "./stock-links.ts";
import { fmtTw } from "./time.ts";
import type { DeepdiveItem, DeepdiveSnapshot } from "../run-pick-deepdive.ts";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const link = (url: string, label: string) => /^https?:\/\//i.test(url)
  ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>` : esc(label);
const list = (xs: string[]) => xs.length ? `<ul>${xs.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>` : '<p class="muted">無可核實項目</p>';
const block = (title: string, text: string) => `<section><h3>${title}</h3><p>${esc(text)}</p></section>`;

function card(item: DeepdiveItem): string {
  const { pick: p, analysis: a } = item;
  const header = `<header><h2>${link(yahooUrl(p.code), `${p.code} ${p.name}`)}</h2><span class="chip ${p.side}">${p.side === "long" ? "做多名單" : p.side === "bear" ? esc(String(p.bearType)) : "短線清單"}</span><span class="chip">${p.side === "bear" ? `避開訊號 ${p.score} 個` : `符合 ${p.score} 項`}</span><span class="chip">${a ? esc(a.horizonFit.kind) : item.status === "failed" ? "今天沒有資料" : "研究中"}</span></header>`;
  if (!a) return `<article>${header}<p class="muted">${item.status === "failed" ? "這一檔今天沒有完成研究。" : "背景研究進行中；稍後重新整理查看。"}</p></article>`;
  return `<article><details class="pick"><summary>${header}</summary><p class="muted">${esc(a.horizonFit.reason)}</p>
<h3>催化與來源</h3><div class="tablebox"><table><thead><tr><th>日期</th><th>事件</th><th>類型</th><th>來源</th></tr></thead><tbody>${a.catalysts.map((c) => `<tr><td>${esc(c.date || "日期不明")}</td><td>${esc(c.event)}</td><td>${esc(c.sourceType)}</td><td>${link(c.url, c.source)}</td></tr>`).join("")}</tbody></table></div>${a.catalysts.length ? "" : '<p class="muted">未找到可核實催化</p>'}
<div class="cols">${block("短期（1–4 週）", a.shortTerm)}${block("長期（1–4 季）", a.longTerm)}</div>
<div class="cols"><section><h3>已反映（研判）</h3>${list(a.pricedIn)}</section><section><h3>未反映（研判）</h3>${list(a.notPricedIn)}</section></div>
${block("約 20 交易日波動帶", a.expectedRange.band)}<p>${esc(a.expectedRange.basis)}</p><p>${a.expectedRange.urls.map((url, i) => link(url, `波動資料 ${i + 1}`)).join(" · ")}</p>
${block("方向與部位態度", a.positioning)}<h3>失效條件</h3>${list(a.invalidation)}${block("社群／YouTube 情緒", a.sentiment)}
<details><summary>來源涵蓋與限制</summary>${list(a.sourceCoverage.map((s) => `${s.sourceType}：${s.status} — ${s.note}`))}</details></details></article>`;
}

/**
 * 決定頁面要顯示哪一天：今天有任何一檔完成就用今天的；一檔都沒完成（還在跑或全部失敗）
 * 就沿用最近一次有結果的，不把錯誤訊息當成內容發佈。
 */
export function snapshotToShow(current: DeepdiveSnapshot, history: DeepdiveSnapshot[]): { data: DeepdiveSnapshot; notice: string } {
  const done = (s: DeepdiveSnapshot) => s.items.some((x) => x.status === "complete");
  if (!current.items.length || done(current)) return { data: current, notice: "" };
  const last = history.filter((s) => s.date < current.date && done(s)).sort((a, b) => b.date.localeCompare(a.date))[0];
  if (!last) return { data: current, notice: "" };
  const why = current.items.some((x) => x.status === "pending") ? "還在進行中" : "沒有完成";
  // 過去的交易日不會再更新，當時沒跑完的就是沒完成
  const data = { ...last, items: last.items.map((x) => x.status === "pending" ? { ...x, status: "failed" as const } : x) };
  return { data, notice: `${current.date} 的研究${why}，以下是 ${last.date} 的結果，請留意時效。` };
}

/** 做多與偏空分兩區；沒有偏空資料的舊日期只列一區。 */
function sections(data: DeepdiveSnapshot): string {
  const bear = data.items.filter((x) => x.pick.side === "bear");
  const rest = data.items.filter((x) => x.pick.side !== "bear");
  if (!data.items.length) return '<p class="muted">今天沒有資料</p>';
  if (!bear.length) return rest.map(card).join("");
  return `<h2>做多 ${rest.length} 檔</h2>${rest.map(card).join("") || '<p class="muted">今天沒有做多名單</p>'}
<h2>偏空 ${bear.length} 檔</h2><p class="muted">「財報短空」是財報墊底、公布隔天放空抱 5 個交易日的規則，只適合小量試單。「避險」是有避開訊號、有個股期貨，而且跌破月線與季線的股票，只適合搭配多單避險：單獨放空，扣成本後平均賠 1.8%（20 日）、4.1%（60 日）。</p>${bear.map(card).join("")}`;
}

export function renderPickDeepdivePage(data: DeepdiveSnapshot, notice = ""): string {
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>選股深挖 · ${esc(data.date)}</title><style>
:root{--bg:#f7f8fa;--card:#fff;--fg:#1a202c;--muted:#64748b;--line:#e2e8f0;--accent:#2563eb;--up:#c2410c;--down:#15803d;--chip:#eef2f7}
@media(prefers-color-scheme:dark){:root{--bg:#0f1420;--card:#171e2e;--fg:#e5eaf3;--muted:#8b98ad;--line:#28334a;--accent:#7aa2ff;--up:#ff8a5c;--down:#4ade80;--chip:#222c42}}
*{box-sizing:border-box}body{margin:0;padding:16px;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,"PingFang TC","Noto Sans TC",sans-serif}.wrap{max-width:960px;margin:auto}h1{font-size:20px}h2{font-size:17px;margin:0}h3{font-size:14px;margin:12px 0 4px}p{margin:6px 0;white-space:pre-wrap;overflow-wrap:anywhere}a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}.notice{background:var(--chip);border-left:3px solid var(--up);border-radius:6px;padding:8px 10px}.muted,footer{color:var(--muted);font-size:13px}article{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:14px 0}header{display:flex;flex-wrap:wrap;align-items:center;gap:8px}.chip{background:var(--chip);border-radius:99px;padding:1px 8px;font-size:12px}.cols{display:grid;grid-template-columns:1fr 1fr;gap:20px}.cols section{min-width:0}ul{padding-left:20px;overflow-wrap:anywhere}.tablebox{overflow-x:auto}table{border-collapse:collapse;width:100%;min-width:560px;font-size:13px}td,th{text-align:left;vertical-align:top;border-bottom:1px solid var(--line);padding:8px}td{overflow-wrap:anywhere}details{border-top:1px solid var(--line);padding-top:10px;margin-top:12px}summary{cursor:pointer;color:var(--muted)}.pick{border:0;padding:0;margin:0}.pick>summary{color:var(--fg);list-style:none}.pick>summary::-webkit-details-marker{display:none}.pick>summary>header::before{content:'▸';color:var(--muted)}.pick[open]>summary>header::before{content:'▾'}footer{margin:20px 0}@media(max-width:600px){.cols{grid-template-columns:1fr;gap:0}body{padding:10px}}
</style></head><body><main class="wrap">${renderSubpageNav("pick-deepdive.html")}<h1>選股深挖</h1><p class="muted">交易日 ${esc(data.date)} · 更新 ${esc(fmtTw(data.generatedAt))} · 完成 ${data.items.filter((x) => x.status === "complete").length}/${data.items.length}</p>${notice ? `<p class="notice">⚠️ ${esc(notice)}</p>` : ""}<p class="muted">依多空名單順序研究做多與偏空各前 5 檔。做多的符合項數包含進場與排序條件。背景研究逐檔更新。點開看內容，點股票名稱到 Yahoo 股市。</p>${sections(data)}<footer>整理他人觀點與公開資訊，不是投資建議</footer></main></body></html>`;
}
