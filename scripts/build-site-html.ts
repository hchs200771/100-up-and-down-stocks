/**
 * Wrap the shared report fragment (data/report-latest.html — also used as the
 * email body) into a full standalone HTML document for GitHub Pages, injecting
 * a browser-tab favicon and SEO / Open Graph metadata.
 *
 * The email body is intentionally left untouched: this wrapping happens only at
 * publish time so the tab icon + meta tags never leak into the email HTML.
 *
 * Usage: npx tsx scripts/build-site-html.ts <fragmentPath> <outPath>
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { HOME_LABEL, NAV_BLOCK_RE, SUBPAGES, navText, renderSiteNav } from "./lib/nav";
import { renderWorldMarketsPanel } from "./lib/world-markets-panel";
import { p1UiSnippet } from "./lib/p1-ui";

const SITE_URL = "https://hchs200771.github.io/100-up-and-down-stocks/";

const fragmentPath = process.argv[2] ?? "data/report-latest.html";
const outPath = process.argv[3] ?? "data/site/index.html";

// The fragment leads with a <meta viewport> (needed for the email body); drop it
// here so it doesn't end up as an invalid meta-in-body — the head already has one.
let fragment = readFileSync(resolve(process.cwd(), fragmentPath), "utf-8").replace(
  /^\s*<meta name="viewport"[^>]*>\s*/i,
  ""
);

// 族群輪動的互動圖：把 data/tw-rrg-embed.html 直接內嵌到報告的 <!--RRG_EMBED--> 佔位處，
// 讓網頁版在同一頁就能看完（不開 iframe、不留獨立子頁）。
// 沒跑過 RRG 就跳過——佔位符留白，該分頁的文字結論仍在。
const rrgEmbedPath = resolve(process.cwd(), "data/tw-rrg-embed.html");
if (fragment.includes("<!--RRG_EMBED-->")) {
  if (existsSync(rrgEmbedPath)) {
    const embed = readFileSync(rrgEmbedPath, "utf-8");
    // 用函式形式取代，避免片段裡的 $ 被當成 replace 的特殊樣式
    fragment = fragment.replace("<!--RRG_EMBED-->", () => embed);
    console.log(`[build-site] Inlined RRG (${(embed.length / 1024).toFixed(0)} KB)`);
  } else {
    console.warn("[build-site] data/tw-rrg-embed.html not found — RRG chart omitted.");
  }
}

// 首頁的各國股市專區展開後才請求旁邊的日 K 資料 JSON。
if (fragment.includes("<!--WORLD_MARKETS-->")) {
  const marketsPath = resolve("data/world-markets-latest.json");
  let panel = "";
  if (existsSync(marketsPath)) {
    try {
      const json = readFileSync(marketsPath, "utf-8");
      JSON.parse(json);
      panel = renderWorldMarketsPanel();
      const siteMarketsPath = resolve(dirname(outPath), "world-markets-latest.json");
      if (siteMarketsPath !== marketsPath) writeFileSync(siteMarketsPath, json, "utf-8");
    } catch {
      panel = "";
      console.warn("[warn] 各國股市日線無法加入首頁，略過圖表");
    }
  }
  fragment = fragment.replace("<!--WORLD_MARKETS-->", () => panel);
}

// 導覽列換成目前的版本：新增子頁或調整分組時，不用等重產報告就會出現在主頁上。
// 更早的片段（JS 產生的平鋪分頁列）沒有 <nav> 區塊，保留舊的子頁清單替換作為相容。
if (NAV_BLOCK_RE.test(fragment)) {
  fragment = fragment.replace(NAV_BLOCK_RE, () => renderSiteNav("index.html", HOME_LABEL));
} else {
  const pills = (pages: typeof SUBPAGES) => JSON.stringify(pages.map((page) => [page.file, `${navText(page.label)} ↗`]));
  const current = pills(SUBPAGES);
  for (let n = SUBPAGES.length - 1; n >= 2 && !fragment.includes(current); n--) {
    const previous = pills(SUBPAGES.slice(0, n));
    if (fragment.includes(previous)) fragment = fragment.replace(previous, current);
  }
}

// Pull timestamp + summary from the assembled analysis for dynamic title/description.
let timestamp = "";
let summary = "";
const analysisPath = resolve(process.cwd(), "data/analysis-latest.json");
if (existsSync(analysisPath)) {
  try {
    const a = JSON.parse(readFileSync(analysisPath, "utf-8"));
    timestamp = String(a.timestamp ?? a.date ?? "");
    summary = [a.marketSummary, a.summary].filter(Boolean).join("\n");
  } catch {
    // fall through to generic metadata
  }
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const title = timestamp
  ? `台股盤後資金流向與 AI 總結 (${timestamp})`
  : "台股盤後資金流向與 AI 總結";

// Description: first ~150 chars of the summary, newlines collapsed; generic fallback.
const rawDesc = summary
  ? summary.replace(/\s+/g, " ").trim().slice(0, 150)
  : "每日台股盤後：漲跌幅前 100 名個股的產業族群分類、資金流向、法人籌碼與 AI 盤後總結。";
const description = esc(rawDesc);

// Emoji favicon as an inline SVG data URI — self-contained, no binary asset needed.
const favicon =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text y=".9em" font-size="88">📈</text></svg>'
  );

const doc = `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${description}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="${SITE_URL}">
<link rel="icon" href="${favicon}">
<link rel="apple-touch-icon" href="${favicon}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="台股盤後資金流向">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${SITE_URL}">
<meta property="og:locale" content="zh_TW">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${description}">
</head>
<body>
${fragment}
${p1UiSnippet()}
</body>
</html>
`;

writeFileSync(resolve(process.cwd(), outPath), doc, "utf-8");
console.log(`[build-site] Wrote ${outPath} (title: ${title})`);
