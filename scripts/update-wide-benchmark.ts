/** 把 research/wide-market/benchmark-input.json 的加權指數與加權報酬指數補到最新（FinMind 公開 v4 API，免 token）。
 *  這個檔是全市場回測的交易日曆來源：它沒更新，fetch-wide-market-history.py 與所有 research-* 腳本就停在舊日期。
 *  用法：npx tsx scripts/update-wide-benchmark.ts，之後再跑 python3 scripts/fetch-wide-market-history.py 補每日行情。
 */
import { readFileSync, writeFileSync } from 'node:fs';

const PATH = 'research/wide-market/benchmark-input.json';
const doc = JSON.parse(readFileSync(PATH, 'utf8'));
const bt = doc.benchmarkTotalReturn as Record<string, { date: string }[]>;

for (const dataset of ['TaiwanStockPrice', 'TaiwanStockTotalReturnIndex']) {
  const rows = bt[dataset];
  const last = rows[rows.length - 1].date;
  const res = await fetch(`https://api.finmindtrade.com/api/v4/data?dataset=${dataset}&data_id=TAIEX&start_date=${last}`);
  const body = await res.json();
  if (body.status !== 200 || !Array.isArray(body.data)) throw new Error(`${dataset}: ${body.msg ?? res.status}`);
  const fresh = body.data.filter((r: { date: string }) => r.date > last);
  rows.push(...fresh);
  console.log(`${dataset}: +${fresh.length} 天 → ${rows[rows.length - 1].date}`);
}
writeFileSync(PATH, `${JSON.stringify(doc)}\n`);
