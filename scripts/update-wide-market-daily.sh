#!/bin/bash
# 全市場回測資料的每日增量更新（research-* / backtest-* 用，與每日報告內容無關）。
# 1. 加權指數＋加權報酬指數（交易日曆來源）  2. 除權息／減資／面額變更參考價（今年重抓）
# 3. 近 14 天的上市櫃每日行情（已快取的日期會跳過，漏跑幾天也會自動補上）
# 4. 收盤價與成交量存成 data/daily-quotes/，隨網站推上 GitHub，另一台電腦算 A 級分點門檻用
# 任一步失敗只影響研究資料，不擋每日報告；隔天再跑會補齊。
set -u
cd "$(dirname "$0")/.." || exit 1
npx tsx scripts/update-wide-benchmark.ts || { echo "[wide] benchmark 更新失敗"; exit 1; }
python3 scripts/fetch-wide-action-references.py >/dev/null || echo "[wide] 除權息參考價更新失敗（續跑日行情）"
START=$(date -v-14d +%Y-%m-%d 2>/dev/null || date -d '14 days ago' +%Y-%m-%d)
python3 scripts/fetch-wide-market-history.py --start "$START" --delay 0.5 >/dev/null || { echo "[wide] 日行情補抓失敗"; exit 1; }
npx tsx scripts/export-daily-quotes.ts || echo "[wide] 精簡行情存檔失敗"
echo "[wide] 全市場研究資料已更新到 $(ls data/backtest/wide/daily/twse | tail -1 | cut -d. -f1)"
