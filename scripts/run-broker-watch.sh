#!/bin/bash
# 贏家分點的完整流程：A 級名單掃描 → 分點頁（含股價線）。日報與單獨執行都走這一支，不要分開跑裡面的步驟。
#
#   npm run broker:watch                        單獨更新今天的分點頁（只在本機，不上線）
#   npm run broker:watch -- --publish           更新完只推分點相關檔案上線
#   npm run broker:watch -- --date 2026-12-29   指定交易日（例如過了午夜才跑）
#   scripts/run-broker-watch.sh --from-report   日報專用：交易日讀 market-latest.json，由日報統一發布
set -u
_nvm_bin="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1 || true)"
export PATH="${_nvm_bin:+$_nvm_bin:}$HOME/.asdf/shims:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
cd "$(dirname "$0")/.." || exit 1

say() { echo "[broker-run] $*"; }
die() { echo "[broker-run] ❌ $*" >&2; exit 1; }
tsx() { node --import tsx "$@"; }

DATE="" PUBLISH=0 FROM_REPORT=0
while [ $# -gt 0 ]; do
  case "$1" in
    --date) DATE="${2:-}"; [[ "$DATE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || die "--date 需為 YYYY-MM-DD"; shift ;;
    --publish) PUBLISH=1 ;;
    --from-report) FROM_REPORT=1 ;;
    *) die "不認得的參數：$1" ;;
  esac
  shift
done

if [ "$FROM_REPORT" = 1 ]; then
  # 日報裡任一步失敗只警告，不擋整份報告
  tsx scripts/scan-winner-actions.ts || say "[warn] A 級名單掃描失敗，這次不併入"
  tsx scripts/fetch-broker-watch.ts
  exit $?
fi

if [ "$PUBLISH" = 1 ]; then
  [ "$(git branch --show-current)" = main ] || die "--publish 只能在 main 執行"
  git fetch --quiet origin main || die "連不上 GitHub"
  git merge --ff-only --quiet origin/main || die "無法更新到最新版本，請先看 git status"
  [ "$(git rev-list --count origin/main..HEAD)" = 0 ] || die "本機有還沒推的提交，請先處理，避免一起被推上去"
fi

DATE="${DATE:-$(TZ=Asia/Taipei date +%F)}"
LATEST="$(node -p 'JSON.parse(require("fs").readFileSync("data/broker-watch-latest.json","utf8")).tradingDate' 2>/dev/null || true)"
[[ -n "$LATEST" && "$DATE" < "$LATEST" ]] && die "分點頁已經是 ${LATEST}，不能用 ${DATE} 蓋回舊的；只補掃描請跑 scan-winner-actions.ts --date $DATE"
# 有當天的收盤行情才算交易日；順便供門檻與股價線使用
python3 scripts/fetch-wide-market-history.py --delay 0.5 --dates "$DATE" || die "${DATE} 還沒有收盤行情或休市；要看前一個交易日請加 --date"

# 前幾天漏跑的 A 級掃描先補，近 5 日的觸發才完整
for day in $(DATE="$DATE" node -e '
  const fs = require("fs");
  const days = JSON.parse(fs.readFileSync("data/market-history.json", "utf8")).map((d) => d.date).filter((d) => d < process.env.DATE).sort().slice(-4);
  console.log(days.filter((d) => !fs.existsSync(`data/winner-actions-history/${d}.json`)).join(" "));'); do
  say "補跑 ${day} 的 A 級名單掃描"
  tsx scripts/scan-winner-actions.ts --date "$day" || say "[warn] $day 補跑失敗"
done
say "${DATE}：A 級名單掃描（約 5 分鐘）"
tsx scripts/scan-winner-actions.ts --date "$DATE" || die "A 級名單掃描失敗，分點頁沒有更新"
say "${DATE}：分點頁"
tsx scripts/fetch-broker-watch.ts --date "$DATE" || die "分點頁產生失敗"

# 平常約七成分點當天有交易；不到一半代表 e01 還沒更新完
node -e '
  const items = JSON.parse(require("fs").readFileSync("data/broker-watch-latest.json", "utf8")).items.filter((i) => i.pageId);
  const ok = items.filter((i) => i.status === "ok").length;
  console.log(`[broker-run] 追蹤名單 ${items.length} 組，${ok} 組有當天資料`);
  process.exit(ok * 2 < items.length ? 1 : 0);' || die "來源還沒更新完，晚點再跑（沒有上線）"

if [ "$PUBLISH" != 1 ]; then say "完成：data/broker-watch.html（只在本機；要上線請加 --publish）"; exit 0; fi

# 與日報共用發布鎖，避免兩邊同時 commit
LOCK=data/tmp/publish.lock
mkdir -p data/tmp
mkdir "$LOCK" 2>/dev/null || die "另一個發布正在進行，稍後再加 --publish 重跑"
echo "$$" > "$LOCK/pid"
trap 'rm -f "$LOCK/pid"; rmdir "$LOCK" 2>/dev/null' EXIT
mkdir -p data/site && cp data/broker-watch.html data/site/broker-watch.html
PATHS=(data/broker-watch.html data/site/broker-watch.html data/broker-watch-latest.json data/winner-actions-latest.json data/broker-watch-history data/winner-actions-history)
git add -- "${PATHS[@]}"
if git diff --cached --quiet -- "${PATHS[@]}"; then say "內容沒有變動，不用發布"; exit 0; fi
git commit -q -m "chore: update broker watch $DATE" -- "${PATHS[@]}" || die "git commit 失敗"
git push origin main || { git pull --rebase --autostash origin main && git push origin main; } || die "推送失敗，提交留在本機"
say "已上線：贏家分點 $DATE"
