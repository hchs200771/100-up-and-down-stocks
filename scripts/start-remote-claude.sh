#!/bin/zsh
# Start an always-on Claude Code session in tmux, reachable from the Claude
# mobile app (Remote Control) and Telegram (channel). caffeinate keeps the Mac
# awake for as long as the session runs.
#   attach: tmux attach -t claude-remote    stop: tmux kill-session -t claude-remote
set -euo pipefail

SESSION=claude-remote
DIR="$(cd "$(dirname "$0")/.." && pwd)"

if tmux has-session -t "$SESSION" 2>/dev/null; then
  echo "already running: tmux attach -t $SESSION"
  exit 0
fi

tmux new-session -d -s "$SESSION" -c "$DIR" \
  "caffeinate -dims claude --remote-control '股票專案' --chrome --permission-mode auto \
     --channels plugin:telegram@claude-plugins-official"
echo "started: tmux attach -t $SESSION"
