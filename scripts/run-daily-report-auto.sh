#!/bin/bash
# 每日報告的統一進入點（launchd 與 npm run report 都走這裡）。
# 有裝 codex 就用 codex 流程，沒有就退回 Claude 流程，讓換機器 / 沒登入 OpenAI 時排程照樣跑得完。
set -u

# launchd 給的 PATH 很精簡，這裡補回 node / claude / codex 的常見安裝位置。
# 不寫死家目錄與 node 版本：換一台機器後路徑就不存在，整條流程會在第一步找不到 node。
_nvm_bin="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1 || true)"
export PATH="${_nvm_bin:+$_nvm_bin:}$HOME/.asdf/shims:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# 先拿別台電腦推上來的程式與資料再跑：用舊資料跑完再發布，會把別台累積的歷史蓋掉。
# 只做快轉，不會動到本機的修改。DAILY_REPORT_SKIP_SYNC=1 可略過。
sync_repo() {
  local branch behind ssh
  if [ "${DAILY_REPORT_SKIP_SYNC:-0}" = 1 ]; then echo "[sync] 已指定略過同步"; return 0; fi
  branch="$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
  if [ "$branch" != main ]; then echo "[sync] 目前不在 main 分支，略過同步"; return 0; fi
  ssh="${GIT_SSH_COMMAND:-$(git config core.sshCommand || echo ssh)}"
  if ! GIT_SSH_COMMAND="$ssh -o ConnectTimeout=15" git fetch --quiet origin main; then
    echo "[sync] ⚠️ 連不上 GitHub，先用這台電腦現有的資料跑" >&2
    return 0
  fi
  behind="$(git rev-list --count HEAD..origin/main)"
  if [ "$behind" = 0 ]; then echo "[sync] 已經是最新版本"; return 0; fi
  if git merge --ff-only --quiet origin/main; then echo "[sync] 已更新到最新版本（$behind 個提交）"; return 0; fi
  echo "[sync] ❌ GitHub 上有 $behind 個新提交，但這台電腦有未發布的修改擋住更新，先停下來避免蓋掉資料。" >&2
  echo "[sync] 用 git status 查看：不要的修改請還原，要保留的請先提交，再重跑。確定要用現有資料跑：DAILY_REPORT_SKIP_SYNC=1 npm run report" >&2
  return 1
}

# npm 裝完會寫 node_modules/.package-lock.json；沒有或比 package-lock.json 舊，就是沒裝或版本有更新。
ensure_packages() {
  local installed=node_modules/.package-lock.json
  if [ -f "$installed" ] && [ ! package-lock.json -nt "$installed" ]; then return 0; fi
  echo "[setup] 安裝套件（npm ci）"
  npm ci --no-audit --no-fund
}

# 包成函式：bash 邊讀邊執行，同步時這支檔案可能被換掉。
main() {
  cd "$SCRIPT_DIR/.." || exit 1
  sync_repo || exit 1
  ensure_packages || { echo "[setup] 套件安裝失敗，請執行 npm run doctor 檢查環境" >&2; exit 1; }

  # DAILY_REPORT_ENGINE=codex|opus|claude 可強制指定，預設 auto。
  local engine="${DAILY_REPORT_ENGINE:-auto}" runner
  if [ "$engine" = "auto" ]; then
    if command -v codex >/dev/null 2>&1 && codex login status >/dev/null 2>&1; then
      engine="codex"
    else
      engine="claude"
    fi
  fi

  case "$engine" in
    codex)  runner="$SCRIPT_DIR/run-daily-report-codex.sh" ;;
    opus)   runner="$SCRIPT_DIR/run-daily-report-opus.sh" ;;
    claude) runner="$SCRIPT_DIR/run-daily-report-claude.sh" ;;
    *) echo "unknown DAILY_REPORT_ENGINE=$engine (expect codex|opus|claude|auto)" >&2; exit 1 ;;
  esac

  echo "[$(date '+%Y-%m-%d %H:%M:%S')] engine=$engine runner=$(basename "$runner")"
  exec bash "$runner" "$@"
}
main "$@"; exit
