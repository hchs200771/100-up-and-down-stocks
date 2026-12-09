#!/bin/bash
# Detached cache warmer. The fetcher owns the pid lock; never join the report's AUX_PIDS.
set -u
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR/.." || exit 1
mkdir -p data/logs
LOG="data/logs/kol-$(date +%Y-%m-%d_%H%M%S).log"
if command -v setsid >/dev/null 2>&1; then
  setsid nohup node --import tsx scripts/fetch-kol-feeds.ts > "$LOG" 2>&1 < /dev/null &
else
  nohup node --import tsx scripts/fetch-kol-feeds.ts > "$LOG" 2>&1 < /dev/null &
fi
echo "KOL cache fetch launched (pid $!), log: $LOG"
