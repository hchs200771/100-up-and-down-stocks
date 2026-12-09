import { canonicalTheme, type ThemeAliases, type ThemeTags } from "./theme-tagger";
import { snapshotEnd, type ThemeArticle, type ThemeSignal } from "./theme-radar";
import { renderSubpageNav } from "./nav";
import { stockName, yahooUrl } from "./stock-links";

interface Snapshot {
  date: string;
  generatedAt: string;
  articles: number;
  warnings: string[];
  signals: ThemeSignal[];
}

const esc = (value: string) => value.replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char] ?? char);
const DAY = 86_400_000;

function articleLink(article: ThemeArticle): string {
  const title = esc(article.title);
  try {
    const url = new URL(article.url);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return `<a href="${esc(url.toString())}" target="_blank" rel="noopener noreferrer">${title}</a>`;
    }
  } catch { /* 無有效 URL 時只顯示標題 */ }
  return title;
}

export function renderThemePage(snapshot: Snapshot, articles: ThemeArticle[], tags: ThemeTags, aliases: ThemeAliases = {}): string {
  const end = snapshotEnd(snapshot.date);
  const current = articles.filter((article) => {
    const time = Date.parse(article.publishedAt);
    return time >= end - 7 * DAY && time < end;
  }).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  const hot = (score: ThemeSignal) => score.status === "升溫" || score.status === "新出現";
  const scored = snapshot.signals.filter(hot);
  const taggedCount = articles.filter((article) => tags[article.id]?.themes.length).length;
  const rows = [...snapshot.signals].sort((a, b) => Number(hot(b)) - Number(hot(a)) || b.ratio - a.ratio || b.recentMentions - a.recentMentions)
    .slice(0, 20).map((score) => {
      const name = canonicalTheme(score.name, aliases);
      const included = Object.keys(aliases).filter((alias) => alias !== name && canonicalTheme(alias, aliases) === name);
      return `<tr>
    <td><strong>${esc(name)}</strong>${included.length ? `<small>含：${esc(included.join("、"))}</small>` : ""}</td>
    <td><span class="chip ${hot(score) ? "hot" : ""}">${esc(score.status ?? "持平")}</span></td>
    <td>${score.recentMentions}</td><td>${(score.priorWeekly ?? 0).toFixed(2)}</td>
    <td>${score.ratio.toFixed(1)} 倍</td>
    <td>${score.tickers.length ? score.tickers.map((code) => `<a href="${esc(yahooUrl(code))}" target="_blank" rel="noopener">${esc(stockName(code))}</a>`).join("、") : "—"}</td>
    <td>${(score.sampleArticles ?? []).slice(0, 2).map(articleLink).join("<br>") || "—"}</td>
  </tr>`;
    }).join("");
  const articleRows = current.filter((article) => tags[article.id]?.themes.length).slice(0, 40).map((article) =>
    `<tr><td>${esc(new Date(Date.parse(article.publishedAt) + 8 * 3_600_000).toISOString().slice(0, 10))}</td><td>${articleLink(article)}<small>${esc(article.source)}</small></td><td>${esc([...new Set(tags[article.id].themes.map((name) => canonicalTheme(name, aliases)))].join("、"))}</td></tr>`
  ).join("");
  return `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>題材雷達｜台股盤後報告</title><meta name="robots" content="noindex"><link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%20100%20100%22%3E%3Ctext%20y%3D%22.9em%22%20font-size%3D%2288%22%3E%F0%9F%93%A1%3C%2Ftext%3E%3C%2Fsvg%3E">
<style>
:root{--bg:#f7f8fa;--card:#fff;--fg:#1a202c;--muted:#64748b;--line:#e2e8f0;--accent:#2563eb;--up:#c2410c;--chip:#eef2f7}
@media (prefers-color-scheme:dark){:root{--bg:#0f1420;--card:#171e2e;--fg:#e5eaf3;--muted:#8b98ad;--line:#28334a;--accent:#7aa2ff;--up:#ff8a5c;--chip:#222c42}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,"PingFang TC","Noto Sans TC",sans-serif;padding:16px}.wrap{max-width:1200px;margin:0 auto}h1{font-size:20px;margin:4px 0 2px}h2{font-size:17px;margin:22px 0 8px}.sub{color:var(--muted);font-size:13px;margin:2px 0}.note{color:var(--up);font-size:13px}a{color:var(--accent);text-decoration:none}.nav{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}.nav a{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:7px 12px;font-size:13px;font-weight:700;background:var(--card);color:var(--fg)}.nav a:hover{border-color:var(--accent);color:var(--accent)}.nav a.here{background:var(--accent);border-color:var(--accent);color:#fff}
.cards{display:flex;flex-wrap:wrap;gap:10px;margin:12px 0}.card{flex:1 1 170px;display:flex;flex-direction:column;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px}.card .cname{font-size:14px;font-weight:700}.card .cdesc{color:var(--muted);font-size:11.5px;line-height:1.5;margin-top:2px;flex:1}.card b{font-size:17px;line-height:1.2;margin-top:6px}.card.total{border-color:var(--accent)}.card.total b{color:var(--accent)}.tablebox{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:10px}table{border-collapse:collapse;width:100%;min-width:800px;font-size:13px}th,td{padding:7px 10px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}th:first-child,td:first-child,th:nth-child(2),td:nth-child(2){text-align:left}th{background:var(--card);color:var(--muted);font-weight:600}tr:hover td{background:color-mix(in srgb,var(--accent) 6%,transparent)}.chip{display:inline-block;background:var(--chip);border-radius:99px;padding:0 8px;font-size:11px;color:var(--muted)}.chip.hot{background:var(--accent);color:#fff}small{display:block;color:var(--muted);margin-top:2px}
details.howto{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:12px 0;font-size:13px;color:var(--muted)}details.howto summary{cursor:pointer;list-style:none;padding:10px 16px;font-size:14px;font-weight:600;color:var(--fg);user-select:none}details.howto summary::-webkit-details-marker{display:none}details.howto summary::before{content:"▸";display:inline-block;margin-right:8px;color:var(--accent);transition:transform .15s}details.howto[open] summary::before{transform:rotate(90deg)}details.howto .body{padding:0 16px 12px;border-top:1px solid var(--line)}details.howto h4{margin:12px 0 4px;font-size:13px;color:var(--fg)}details.howto p{margin:4px 0}details.howto ul,details.howto ol{margin:4px 0;padding-left:20px}details.howto li{margin:3px 0}details.howto b{color:var(--fg)}
</style></head><body><div class="wrap">
${renderSubpageNav("themes.html")}
<h1>📡 題材雷達</h1><p class="sub">市場基準日 ${esc(snapshot.date)}｜產生於 ${esc(snapshot.generatedAt.replace("T", " ").slice(0, 16))}（台北時間）｜已保存 ${snapshot.articles} 篇 RSS 文章</p>
<div class="cards">
<div class="card total"><span class="cname">近 7 天文章數</span><span class="cdesc">截至基準日台北時間 24:00</span><b>${current.length}</b></div>
<div class="card"><span class="cname">已標題材文章數</span><span class="cdesc">保存文章中至少有一個 AI 題材標籤</span><b>${taggedCount}</b></div>
<div class="card"><span class="cname">升溫／新出現題材數</span><span class="cdesc">近 7 天至少 3 篇，熱度達門檻</span><b>${scored.length}</b></div>
</div>
${snapshot.warnings.length ? `<p class="note">資料警告：${esc(snapshot.warnings.join("；"))}。來源缺漏時不發加速訊號；標註失敗批次留待下次重試。</p>` : ""}
<details class="howto"><summary>📖 本頁怎麼看、資料與門檻怎麼算（點開）</summary><div class="body">
<h4>題材怎麼來</h4><p>AI 從公開 RSS 文章的標題與摘要自動標註台股供應鏈相關題材，以及直接相關或明確受惠的台灣上市櫃公司。AI 標註可能出錯，提到題材不代表利多、訂單或營收已確認。</p>
<h4>熱度怎麼算</h4><p>截至基準日台北時間 24:00，比較近 7 天篇數與前 28 天的每週平均篇數。熱度倍數＝（近 7 天篇數＋1）／（前 4 週週均＋1），加 1 避免分母為零。只列出近 35 天至少 2 篇的題材。</p>
<ul><li>新出現：近 7 天至少 3 篇，前 28 天沒有文章。</li><li>升溫：近 7 天至少 3 篇，熱度至少 2 倍。</li><li>降溫：熱度不超過 0.5 倍，且前 4 週週均至少 2 篇。</li><li>其餘為持平。來源警告時不發加速訊號。</li></ul>
<h4>關聯個股與用途</h4><p>關聯個股是該題材近 35 天文章中最常被標註的前 6 檔公司。題材訊號只作觀察，不參與選股分數或入選門檻。</p>
</div></details>
<h2>題材熱度</h2><div class="tablebox"><table><thead><tr><th>題材</th><th>狀態</th><th>近 7 天</th><th>前 4 週週均</th><th>熱度倍數</th><th>關聯個股</th><th>代表文章</th></tr></thead><tbody>${rows || '<tr><td colspan="7">目前沒有近 35 天至少 2 篇的題材。</td></tr>'}</tbody></table></div>
<h2>近 7 天文章</h2><div class="tablebox"><table><thead><tr><th>日期</th><th>文章與來源</th><th>題材</th></tr></thead><tbody>${articleRows || '<tr><td colspan="3">近 7 天尚無已標題材文章。</td></tr>'}</tbody></table></div>
<p class="sub" style="margin-top:10px">資料來源：公開 RSS；題材由 AI 自動標註，可能出錯。本頁不構成投資建議。</p>
</div></body></html>`;
}
