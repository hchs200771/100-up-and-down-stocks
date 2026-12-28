#!/bin/bash
# 全市場回測資料的每日增量更新（research-* / backtest-* 用，與每日報告內容無關）。
# 1. 加權指數＋加權報酬指數（交易日曆來源）  2. 除權息／減資／面額變更參考價（今年重抓）
# 3. 上市櫃每日行情：從上次算到的日子接著抓，至少涵蓋近 21 天（已快取的日期會跳過）
# 4. 收盤價與成交量存成 data/daily-quotes/，隨網站推上 GitHub，另一台電腦算 A 級分點門檻用
# 任一步失敗只影響研究資料，不擋每日報告；隔天再跑會補齊。
set -u
cd "$(dirname "$0")/.." || exit 1
npx tsx scripts/update-wide-benchmark.ts || { echo "[wide] benchmark 更新失敗"; exit 1; }
python3 scripts/fetch-wide-action-references.py >/dev/null || echo "[wide] 除權息參考價更新失敗（續跑日行情）"
# 停跑很久或剛換電腦時，中間每一天都要補到，否則那段期間的除權息會漏掉
START=$(python3 -c '
import datetime, json
day = (datetime.date.today() - datetime.timedelta(21)).isoformat()
try: day = min(day, json.load(open("data/price-adjustments.json"))["through"])
except (OSError, KeyError, ValueError): pass
print(day)')
rc=0
python3 scripts/fetch-wide-market-history.py --start "$START" --delay 0.5 >/dev/null || { echo "[wide] 日行情有部分沒抓到，先存已抓到的，下次再補"; rc=1; }
npx tsx scripts/export-daily-quotes.ts || { echo "[wide] 精簡行情存檔失敗"; rc=1; }
echo "[wide] 全市場研究資料已更新到 $(ls data/backtest/wide/daily/twse | tail -1 | cut -d. -f1)"
exit $rc
