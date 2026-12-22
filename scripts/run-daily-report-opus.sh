#!/bin/bash
# Opus 版每日流程：步驟、提示詞與 schema 都和 Astra 版相同，只把 Astra 的分類與總結換成 Opus 5.6。
# 共用同一支 pipeline，修正一次兩邊都生效；不需要 codex。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
export REPORT_BRAIN=opus
exec bash "$SCRIPT_DIR/run-daily-report-codex-parallel.sh" "$@"
