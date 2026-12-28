#!/bin/bash
# 多空名單算好後啟動；完全脫離主流程，不加入 AUX_PIDS、不等待。
set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
LOG_DIR="$PROJECT_DIR/data/logs"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/pick-deepdive-$(date +%Y-%m-%d_%H%M%S).log"
cd "$PROJECT_DIR" || exit 1
# 75 表示重疊執行；不要對尚在更新的頁面另行發佈。
RUN='node --import tsx scripts/run-pick-deepdive.ts "$@"; rc=$?; if [ "$rc" -eq 0 ]; then echo "[pick-deepdive] 深挖結束，自動發佈"; bash scripts/publish-github-pages.sh; else echo "[pick-deepdive] 未發佈，exit $rc"; exit "$rc"; fi'
if command -v setsid >/dev/null 2>&1; then
  setsid nohup bash -c "$RUN" _ "$@" > "$LOG" 2>&1 < /dev/null &
else
  nohup bash -c "$RUN" _ "$@" > "$LOG" 2>&1 < /dev/null &
fi
echo "選股深挖已在背景啟動（pid $!），log: $LOG"
