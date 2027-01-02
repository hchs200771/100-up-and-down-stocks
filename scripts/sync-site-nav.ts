/** 重新發布舊的靜態子頁時，同步共用麵包屑與全站頁尾聲明；不重算各頁的金融資料。 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { NAV_BLOCK_RE, RETIRED_PAGES, SUBPAGES, renderSubpageNav } from "./lib/nav";
import { withSiteNotice } from "./lib/site-notice";

const siteDir = resolve(process.cwd(), process.argv[2] ?? "data/site");
for (const { file } of SUBPAGES) {
  const path = resolve(siteDir, file);
  if (!existsSync(path)) continue;
  const html = readFileSync(path, "utf8");
  if (!NAV_BLOCK_RE.test(html)) continue;
  const updated = html.replace(NAV_BLOCK_RE, () => renderSubpageNav(file));
  if (updated !== html) writeFileSync(path, updated);
}

for (const { file, title, why } of RETIRED_PAGES) {
  writeFileSync(resolve(siteDir, file), `<!doctype html><html lang="zh-Hant"><head>
<meta charset="utf-8"><meta name="color-scheme" content="light dark"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}已下架</title></head><body style="font:16px/1.7 system-ui;max-width:960px;margin:auto;padding:16px">
${renderSubpageNav(file)}<main><h1>${title}已下架</h1><p>${why}</p>
<a href="index.html#tab=🧭 多空名單">回多空名單</a></main></body></html>`);
}

for (const file of readdirSync(siteDir).filter(f => f.endsWith(".html"))) {
  const path = resolve(siteDir, file);
  const html = readFileSync(path, "utf8");
  const updated = withSiteNotice(html);
  if (updated !== html) writeFileSync(path, updated);
}
