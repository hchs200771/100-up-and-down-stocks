#!/bin/bash
# 合約負債（客戶先付的訂金）一季只要抓一次：申報期限過了、手上還沒有那一季時，在背景抓。
# 一季約 100MB、官方伺服器很慢，可能要十幾分鐘，所以每日報告不等它；沒抓到隔天會再試。
set -u
cd "$(dirname "$0")/.." || exit 1
mkdir -p data/logs
if pgrep -f fetch-contract-liabilities.py >/dev/null 2>&1; then echo "合約負債還在抓，略過"; exit 0; fi
LOG="data/logs/contract-liabilities.log"
nohup python3 scripts/fetch-contract-liabilities.py --due >> "$LOG" 2>&1 < /dev/null &
echo "合約負債檢查已在背景啟動（pid $!），log: $LOG"
