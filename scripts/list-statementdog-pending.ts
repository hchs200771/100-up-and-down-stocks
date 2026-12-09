/** 列出近期法說會尚待 Chrome 擷取的財報狗候選網址。場次日期須以頁面標題確認。 */
import { listRecentConferences } from "./fetch-investor-conferences";
import { fetchStatementdogSitemap, readStatementdogCache } from "./lib/investor-conf-statementdog";

async function main() {
  const [rows, sitemap] = await Promise.all([listRecentConferences(), fetchStatementdogSitemap()]);
  if (!sitemap.length) console.error("[statementdog] sitemap 未取得任何法說網址");
  const candidates = rows.flatMap(({ code, name, date }) => readStatementdogCache(code, date) ? [] :
    sitemap.filter((entry) => entry.code === code).map(({ url }) => ({ code, name, date, url })));
  console.log(JSON.stringify(candidates, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
