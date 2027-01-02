#!/bin/bash
set -u

# launchd 給的 PATH 很精簡，這裡補回 node / claude / codex 的常見安裝位置。
# 不寫死家目錄與 node 版本：換一台機器後路徑就不存在，整條流程會在第一步找不到 node。
# 最新 nvm 版本放最前面；其餘舊版 bin 接在最後當備援：codex 可能只裝在舊版底下
# （2026-11-23 起法說會判讀 spawn codex 全部 ENOENT），但不能蓋過 ~/.local/bin 的 claude。
_nvm_bin="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1 || true)"
_nvm_old_bins="$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -rV | tail -n +2 | paste -sd: - || true)"
export PATH="${_nvm_bin:+$_nvm_bin:}$HOME/.asdf/shims:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin${_nvm_old_bins:+:$_nvm_old_bins}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONTROLLER_PROMPT="$PROJECT_DIR/scripts/prompts/group-task-controller.md"
STRUCTURED_CONTROLLER_PROMPT="$PROJECT_DIR/scripts/prompts/group-task-controller-codex.md"
FINALIZER_PROMPT="$PROJECT_DIR/scripts/prompts/group-finalizer.md"
INTL_PROMPT="$PROJECT_DIR/scripts/prompts/intl-brief-worker.md"
WORKER_RUNNER="$PROJECT_DIR/scripts/run-codex-group-workers.sh"
CONTROLLER_SCHEMA="$PROJECT_DIR/scripts/schemas/codex-controller-groups.schema.json"
TMP_DIR="$PROJECT_DIR/data/tmp"
TASK_DIR="$TMP_DIR/group-tasks"
TASK_SNAPSHOT_DIR="$TMP_DIR/group-tasks-backup"
RESULT_DIR="$TMP_DIR/group-results"
START_STAGE="${CODEX_REPORT_START_STAGE:-fetch}"
# astra：分類與總結用 Codex Astra；opus：同樣的步驟改用 Claude Opus 5.6（run-daily-report-opus.sh）。
REPORT_BRAIN="${REPORT_BRAIN:-astra}"
case "$REPORT_BRAIN" in astra|opus) ;; *) echo "unknown REPORT_BRAIN=$REPORT_BRAIN (expect astra|opus)" >&2; exit 1 ;; esac
# 斷點續跑：每段完成就記「交易日 段名」，同一交易日的中斷執行會從下一段接著跑，
# 不重抓資料、不重跑已完成的 worker。CODEX_REPORT_FRESH=1 強制從頭。
CHECKPOINT_FILE="$TMP_DIR/report-checkpoint"
AUX_DONE_FILE="$TMP_DIR/report-aux-done"
RESUME_MAX_AGE_MINUTES="${CODEX_REPORT_RESUME_MAX_AGE_MINUTES:-360}"
REFINE_GROUP_TASKS="${CODEX_REFINE_GROUP_TASKS:-1}"
CONTROLLER_TIMEOUT_SECONDS="${CODEX_CONTROLLER_TIMEOUT_SECONDS:-900}"
# 族群研究 worker 的同時執行數。研究階段是「一個族群一個 codex 子行程」，
# 每個都在等 API、幾乎不吃本機 CPU，所以瓶頸是併發數不是機器。
# 6 → 10：族群數通常 20~30 個，10 條大約兩輪就跑完。
# 再往上要留意 codex 端的速率限制，真的被擋就調回 8。
GROUP_CONCURRENCY="${CODEX_GROUP_MAX_CONCURRENCY:-10}"
cd "$PROJECT_DIR" || exit 1

LOG_DIR="$PROJECT_DIR/data/logs"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/$(date +%Y-%m-%d_%H%M%S)-codex-parallel.log"
[ "$REPORT_BRAIN" = astra ] || LOG_FILE="${LOG_FILE%-codex-parallel.log}-$REPORT_BRAIN-parallel.log"

# Astra 版與 Opus 版共用 data/tmp，同時跑會互相覆寫。
RUN_LOCK="$TMP_DIR/report-run.pid"
mkdir -p "$TMP_DIR"
if [ -f "$RUN_LOCK" ] && ps -p "$(cat "$RUN_LOCK")" -o command= 2>/dev/null | grep -q run-daily-report; then
  echo "已有每日報告在執行（pid $(cat "$RUN_LOCK")），請等它結束" >&2
  exit 1
fi
echo "$$" > "$RUN_LOCK"

notify() {
  local title="$1"
  local msg="$2"
  osascript -e "display notification \"${msg//\"/\\\"}\" with title \"${title//\"/\\\"}\" sound name \"Basso\"" 2>/dev/null || true
}

log() {
  local line="[$(date '+%Y-%m-%d %H:%M:%S')] $*"
  echo "$line" | tee -a "$LOG_FILE"
}

# ── 階段計時 ────────────────────────────────────────────────────
# 每個步驟的耗時寫成一行 TSV，最後彙整成「最慢的在最上面」的表，
# 並存成 data/logs/timing-*.json 供跨日比較（要優化先看這張表，不要憑感覺猜）。
# 平行步驟由各自的子行程 append，單行寫入夠短，不會互相截斷。
RUN_T0="$(date +%s)"
TIMING_FILE="$TMP_DIR/timings.tsv"
mkdir -p "$TMP_DIR"
: > "$TIMING_FILE"

# timed <名稱> <指令...>：計時執行，回傳原本的 exit code。
# 加 & 就是背景平行版，計時一樣準（各自記錄自己的 wall-clock）。
timed() {
  local name="$1"; shift
  local t0 t1 rc
  t0="$(date +%s)"
  "$@"
  rc=$?
  t1="$(date +%s)"
  printf '%s\t%s\t%s\n' "$name" "$((t1 - t0))" "$rc" >> "$TIMING_FILE"
  # 變數一律用 ${} 包起來：後面接全形括號時，裸寫 $rc 會被 bash 連著 CJK 位元組
  # 一起當成變數名（實測 "rc）: unbound variable"）。
  log "⏱ ${name} 耗時 $((t1 - t0))s（rc=${rc}）"
  return $rc
}

# 輔助資料的背景 PID。這些步驟只依賴 market-latest.json，產出只有 send-report 要用，
# 中間的 controller 與 research 完全用不到，所以 fetch 後就放行、等到送信前才 wait，
# 整段（最慢的是 RRG 抓 245 檔，實測 ~6m30s）藏在 research 底下，不佔關鍵路徑。
# 用空白分隔字串而不是陣列：macOS 內建 bash 3.2 對空陣列 + set -u 會炸。
AUX_PIDS=""
RRG_PID=""
TREND_PID=""
WIDE_PID=""
DRAFT_PID=""
DRAFT_FILE=""
INTL_DATA_PIDS=""
INTL_PID=""
KOL_PID=""


kill_tree() {
  local _c
  for _c in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$_c"; done
  kill "$1" 2>/dev/null || true
}

# 國際與 KOL worker 提早在背景跑；主流程中途失敗時一併收掉，不留孤兒寫入下一次的暫存檔。
stop_brief_workers() {
  local _p
  for _p in $INTL_PID $KOL_PID; do kill_tree "$_p"; done
}
trap stop_brief_workers EXIT

timing_summary() {
  local total=$(( $(date +%s) - RUN_T0 ))
  log "──────── 階段耗時（由慢到快，wall-clock）────────"
  if [ -s "$TIMING_FILE" ]; then
    # 平行步驟的耗時相加會超過總時間，那是正常的（重疊執行）
    sort -t$'\t' -k2 -rn "$TIMING_FILE" | while IFS=$'\t' read -r name secs rc; do
      local mark=""
      [ "$rc" != "0" ] && mark=" ❌rc=$rc"
      printf '  %6ss  %s%s\n' "$secs" "$name" "$mark" | tee -a "$LOG_FILE"
    done
  fi
  log "總時間 ${total}s（$((total / 60))m$((total % 60))s）"
  node -e '
    const fs=require("fs");
    const [tsv,out,total,startedAt]=process.argv.slice(1);
    const rows=fs.existsSync(tsv)?fs.readFileSync(tsv,"utf8").trim().split("\n").filter(Boolean):[];
    const stages=rows.map(l=>{const [name,secs,rc]=l.split("\t");return{name,seconds:+secs,ok:rc==="0"};})
      .sort((a,b)=>b.seconds-a.seconds);
    fs.writeFileSync(out,JSON.stringify({startedAt,totalSeconds:+total,stages},null,1));
  ' "$TIMING_FILE" "$LOG_DIR/timing-$(date +%Y-%m-%d_%H%M%S).json" "$total" "$(date -r "$RUN_T0" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || echo unknown)" 2>/dev/null || true
}

market_trading_date() {
  node -e 'const fs = require("fs"); const p = "data/market-latest.json"; if (!fs.existsSync(p)) process.exit(0); const data = JSON.parse(fs.readFileSync(p, "utf8")); process.stdout.write(data.tradingDate || data.timestamp || "unknown");' 2>/dev/null
}

run_tsx() {
  node --import tsx "$@" >> "$LOG_FILE" 2>&1
}

run_broker_watch() {
  bash scripts/run-broker-watch.sh --from-report >> "$LOG_FILE" 2>&1
}

# 國際情勢 worker：只讀國際數字與信用利差，不讀分類，所以與分類平行跑。
# 等這兩份資料最多 120 秒（平常約 5 秒），資料源卡住也不拖住 worker。
run_intl_brief() {
  local waited=0 p prompt_file rc
  for p in $INTL_DATA_PIDS; do
    while kill -0 "$p" 2>/dev/null && [ "$waited" -lt 120 ]; do
      sleep 1
      waited=$((waited + 1))
    done
  done
  prompt_file="$(mktemp "$TMP_DIR/codex-intl-prompt-XXXXXX")" || return 1
  cp "$INTL_PROMPT" "$prompt_file" || return 1
  timed intl-brief run_claude_prompt_with_timeout "$INTL_MODEL" "$prompt_file" "$INTL_TIMEOUT_SECONDS"
  rc=$?
  rm -f "$prompt_file"
  return $rc
}

# KOL 摘要：只讀 KOL 快照、行情與歷史摘要，不讀定稿，所以與 finalizer 平行跑。
run_kol_brief() {
  local prompt_file
  log "KOL：快照目前已完成項目；背景轉錄繼續"
  rm -f "$TMP_DIR/kol-items.json" "$TMP_DIR/kol-brief.json"
  run_tsx scripts/snapshot-kol.ts || log "[warn] KOL snapshot failed; using history"
  [ -f "$TMP_DIR/kol-items.json" ] || return 0
  prompt_file="$(mktemp "$TMP_DIR/codex-kol-prompt-XXXXXX")" || return 1
  cp "$KOL_PROMPT" "$prompt_file" || return 1
  timed kol-brief run_claude_prompt_with_timeout "$KOL_MODEL" "$prompt_file" 600 \
    || { rm -f "$TMP_DIR/kol-brief.json"; log "[warn] KOL worker 失敗；沿用最近歷史摘要"; }
  rm -f "$prompt_file"
}

fallback_controller_side() {
  local direction="$1"
  local side codes
  [ "$direction" = "gainer" ] && side="gainers" || side="losers"
  codes="$(node -e 'const fs=require("fs"); const side=process.argv[1]; const market=JSON.parse(fs.readFileSync("data/market-latest.json","utf8")); process.stdout.write((market[side]||[]).map((stock)=>stock.code).join(","));' "$side")"
  if [ -z "$codes" ]; then
    log "[error] $direction fallback 找不到市場股票代號"
    return 1
  fi
  log "[warn] $direction controller 無法使用，改用 deterministic fallback 補齊該側"
  run_tsx scripts/generate-group-tasks-fallback.ts "$TASK_DIR" "$codes"
}

# 新版 Node 可能裝了較舊的 Codex，無法辨識 Astra。僅為本流程選取較新的 CLI。
CODEX_CLI="$(command -v codex || true)"
for candidate in "$HOME"/.nvm/versions/node/*/bin/codex; do
  [ -x "$candidate" ] && [ "$candidate" != "$CODEX_CLI" ] || continue
  current_version="$("$CODEX_CLI" --version 2>/dev/null | awk 'NR==1 {print $2}')"
  candidate_version="$("$candidate" --version 2>/dev/null | awk 'NR==1 {print $2}')"
  if [ -n "$candidate_version" ] && [ "$candidate_version" != "$current_version" ] &&
     [ "$(printf '%s\n' "$current_version" "$candidate_version" | sort -V | tail -1)" = "$candidate_version" ]; then
    CODEX_CLI="$candidate"
  fi
done

run_codex_prompt_with_timeout() {
  local model="$1"
  local prompt_file="$2"
  local timeout_seconds="$3"
  local pid started_at now

  local effort="${4:-$BRAIN_EFFORT}"
  "$CODEX_CLI" exec --approve-for-me -c "model_reasoning_effort=\"$effort\"" -m "$model" -C "$PROJECT_DIR" - < "$prompt_file" >> "$LOG_FILE" 2>&1 &
  pid="$!"
  started_at="$(date +%s)"

  while kill -0 "$pid" 2>/dev/null; do
    now="$(date +%s)"
    if [ "$((now - started_at))" -ge "$timeout_seconds" ]; then
      log "codex prompt timed out after ${timeout_seconds}s; killing pid $pid"
      pkill -TERM -P "$pid" 2>/dev/null || true
      kill "$pid" 2>/dev/null || true
      sleep 2
      pkill -KILL -P "$pid" 2>/dev/null || true
      kill -9 "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 124
    fi
    sleep 5
  done

  wait "$pid"
}

run_codex_structured_with_timeout() {
  local model="$1"
  local prompt_file="$2"
  local timeout_seconds="$3"
  local schema_file="$4"
  local output_file="$5"
  local pid started_at now work rc
  work="$(mktemp -d)" || return 1

  "$CODEX_CLI" exec --sandbox read-only --ephemeral --skip-git-repo-check --color never \
    -c "model_reasoning_effort=\"$BRAIN_EFFORT\"" --output-schema "$schema_file" -o "$output_file" \
    -m "$model" -C "$work" - < "$prompt_file" >> "$LOG_FILE" 2>&1 &
  pid="$!"
  started_at="$(date +%s)"

  while kill -0 "$pid" 2>/dev/null; do
    now="$(date +%s)"
    if [ "$((now - started_at))" -ge "$timeout_seconds" ]; then
      log "codex structured prompt timed out after ${timeout_seconds}s; killing pid $pid"
      pkill -TERM -P "$pid" 2>/dev/null || true
      kill "$pid" 2>/dev/null || true
      sleep 2
      pkill -KILL -P "$pid" 2>/dev/null || true
      kill -9 "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      rmdir "$work" 2>/dev/null || true
      return 124
    fi
    sleep 5
  done

  wait "$pid"
  rc=$?
  rmdir "$work" 2>/dev/null || true
  return "$rc"
}

run_claude_prompt_with_timeout() {
  local model_arg="$1"
  local prompt_file="$2"
  local timeout_seconds="$3"
  local pid elapsed out_file rc
  out_file="$(mktemp "$TMP_DIR/claude-json-XXXXXX")"

  claude -p \
    --strict-mcp-config --disable-slash-commands --tools 'Bash,Read,Write,Edit,WebSearch,WebFetch' \
    --model "$model_arg" \
    --output-format json \
    --allowedTools 'Bash(*)' 'Read(*)' 'Write(*)' 'Edit(*)' 'WebSearch(*)' 'WebFetch(*)' \
    < <(node "$PROJECT_DIR/scripts/lib/short-decimals.mjs" "$prompt_file" || cat "$prompt_file") > "$out_file" 2>>"$LOG_FILE" &
  pid="$!"
  elapsed=0

  while kill -0 "$pid" 2>/dev/null; do
    if [ "$elapsed" -ge "$timeout_seconds" ]; then
      log "claude prompt timed out after ${timeout_seconds}s; killing pid $pid"
      pkill -TERM -P "$pid" 2>/dev/null || true
      kill "$pid" 2>/dev/null || true
      sleep 2
      pkill -KILL -P "$pid" 2>/dev/null || true
      kill -9 "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      cat "$out_file" >> "$LOG_FILE" 2>/dev/null || true
      rm -f "$out_file"
      return 124
    fi
    sleep 5
    elapsed=$((elapsed + 5))
  done

  wait "$pid"
  rc=$?
  cat "$out_file" >> "$LOG_FILE" 2>/dev/null || true
  node "$PROJECT_DIR/scripts/lib/token-usage.mjs" "$(basename "$prompt_file")" "$model_arg" "$out_file" || true
  rm -f "$out_file"
  return $rc
}

run_claude_structured_with_timeout() {
  local model_arg="$1"
  local prompt_file="$2"
  local timeout_seconds="$3"
  local schema_file="$4"
  local output_file="$5"
  local pid elapsed rc raw_file schema_json work="$PROJECT_DIR"
  local system_prompt='你是台股盤後分類器。只讀指定輸入檔，嚴格依使用者 prompt 與 JSON Schema 回傳結果；不要搜尋、寫檔或延伸執行其他工作。'
  if [ -z "$CLAUDE_STRUCTURED_TOOLS" ]; then
    work="${TMPDIR:-/tmp}"   # 不載入專案指示
    system_prompt='你是台股盤後分析師。只根據使用者訊息內的資料，嚴格依 prompt 與 JSON Schema 回傳結果。'
  fi
  raw_file="$(mktemp "$TMP_DIR/claude-json-XXXXXX")"
  schema_json="$(cat "$schema_file")"

  cd "$work" || return 1
  claude -p \
    --strict-mcp-config \
    --model "$model_arg" \
    --effort "$CLAUDE_CONTROLLER_EFFORT" \
    --no-session-persistence \
    --disable-slash-commands \
    --system-prompt "$system_prompt" \
    --output-format json \
    --json-schema "$schema_json" \
    --tools "$CLAUDE_STRUCTURED_TOOLS" \
    ${CLAUDE_STRUCTURED_TOOLS:+--allowedTools "$CLAUDE_STRUCTURED_TOOLS"} \
    < <(node "$PROJECT_DIR/scripts/lib/short-decimals.mjs" "$prompt_file" || cat "$prompt_file") > "$raw_file" 2>>"$LOG_FILE" &
  pid="$!"
  cd "$PROJECT_DIR" || return 1
  elapsed=0

  while kill -0 "$pid" 2>/dev/null; do
    if [ "$elapsed" -ge "$timeout_seconds" ]; then
      log "claude structured prompt timed out after ${timeout_seconds}s; killing pid $pid"
      pkill -TERM -P "$pid" 2>/dev/null || true
      kill "$pid" 2>/dev/null || true
      sleep 2
      pkill -KILL -P "$pid" 2>/dev/null || true
      kill -9 "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      cat "$raw_file" >> "$LOG_FILE" 2>/dev/null || true
      rm -f "$raw_file"
      return 124
    fi
    sleep 5
    elapsed=$((elapsed + 5))
  done

  wait "$pid"
  rc=$?
  cat "$raw_file" >> "$LOG_FILE" 2>/dev/null || true
  node "$PROJECT_DIR/scripts/lib/token-usage.mjs" "$(basename "$output_file")" "$model_arg" "$raw_file" || true
  if [ "$rc" -eq 0 ]; then
    node -e '
      const fs = require("fs");
      const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      let value = raw.structured_output;
      if (!value && typeof raw.result === "string") value = JSON.parse(raw.result);
      if (!value) throw new Error("Claude structured output missing");
      fs.writeFileSync(process.argv[2], `${JSON.stringify(value, null, 2)}\n`);
    ' "$raw_file" "$output_file" >> "$LOG_FILE" 2>&1 || rc=$?
  fi
  rm -f "$raw_file"
  return $rc
}

count_json_files() {
  local target_dir="$1"
  if [ ! -d "$target_dir" ]; then
    echo 0
    return
  fi
  find "$target_dir" -type f -name '*.json' | wc -l | tr -d ' '
}

clear_dir_json() {
  local target_dir="$1"
  rm -rf "$target_dir"
  mkdir -p "$target_dir"
}

snapshot_tasks() {
  rm -rf "$TASK_SNAPSHOT_DIR"
  mkdir -p "$TASK_SNAPSHOT_DIR"
  if [ -d "$TASK_DIR" ]; then
    find "$TASK_DIR" -type f -name '*.json' -exec cp {} "$TASK_SNAPSHOT_DIR"/ \;
  fi
}

restore_task_snapshot() {
  if [ ! -d "$TASK_SNAPSHOT_DIR" ]; then
    return 1
  fi
  local snapshot_count
  snapshot_count="$(count_json_files "$TASK_SNAPSHOT_DIR")"
  if [ "$snapshot_count" -eq 0 ]; then
    return 1
  fi
  rm -rf "$TASK_DIR"
  mkdir -p "$TASK_DIR"
  find "$TASK_SNAPSHOT_DIR" -type f -name '*.json' -exec cp {} "$TASK_DIR"/ \;
}

ensure_tasks_available() {
  local live_count
  live_count="$(count_json_files "$TASK_DIR")"
  if [ "$live_count" -gt 0 ]; then
    return 0
  fi
  restore_task_snapshot
}

# 讀出 JSON 檔的 date 欄位（讀不到就回空字串）。給 finalizer 後的日期一致性檢查用。
read_json_date() {
  node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).date||""))}catch(e){}' "$1"
}

mark_stage_done() {
  printf '%s %s %s\n' "$(market_trading_date)" "$1" "$REPORT_BRAIN" > "$CHECKPOINT_FILE"
}

aux_done_today() {
  [ -f "$AUX_DONE_FILE" ] && [ "$(cat "$AUX_DONE_FILE")" = "$(market_trading_date)" ]
}

# 只在沒有手動指定 START_STAGE 時生效；斷點太舊（預設 6 小時）就當作新的一天重跑。
resume_from_checkpoint() {
  [ -z "${CODEX_REPORT_START_STAGE:-}" ] || return 0
  [ "${CODEX_REPORT_FRESH:-0}" = "1" ] && { rm -f "$CHECKPOINT_FILE"; return 0; }
  [ -f "$CHECKPOINT_FILE" ] && [ -f "$PROJECT_DIR/data/market-latest.json" ] || return 0
  [ -n "$(find "$CHECKPOINT_FILE" -mmin "-$RESUME_MAX_AGE_MINUTES" 2>/dev/null)" ] || return 0
  local cp_date cp_stage cp_brain next
  read -r cp_date cp_stage cp_brain < "$CHECKPOINT_FILE"
  [ "$cp_date" = "$(market_trading_date)" ] || return 0
  case "$cp_stage" in
    fetch) next=classify ;;
    classify) next=research ;;
    research) next=finalize ;;
    finalize) next=send ;;
    send) next=publish ;;
    *) return 0 ;;
  esac
  # 另一個版本留下的進度只沿用已抓的資料，分類之後全部自己重做。
  [ "${cp_brain:-astra}" = "$REPORT_BRAIN" ] || next=classify
  START_STAGE="$next"
  log "從上次中斷處續跑：$cp_date 已完成 ${cp_stage}，START_STAGE=${START_STAGE}（CODEX_REPORT_FRESH=1 可強制從頭）"
}

stage_enabled() {
  local stage_name="$1"
  case "$START_STAGE" in
    fetch)
      return 0
      ;;
    classify)
      [ "$stage_name" != "fetch" ]
      return
      ;;
    research)
      [ "$stage_name" = "research" ] || [ "$stage_name" = "finalize" ] || [ "$stage_name" = "send" ] || [ "$stage_name" = "publish" ]
      return
      ;;
    finalize)
      [ "$stage_name" = "finalize" ] || [ "$stage_name" = "send" ] || [ "$stage_name" = "publish" ]
      return
      ;;
    send)
      [ "$stage_name" = "send" ] || [ "$stage_name" = "publish" ]
      return
      ;;
    publish)
      [ "$stage_name" = "publish" ]
      return
      ;;
    *)
      return 0
      ;;
  esac
}

if [ -f "$PROJECT_DIR/.env.local" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$PROJECT_DIR/.env.local"
  set +a
fi

CONTROLLER_MODEL="${CODEX_CONTROLLER_MODEL:-gpt-6.3-astra}"
CONTROLLER_SPLIT="${CODEX_CONTROLLER_SPLIT:-1}"
SUMMARY_MODEL="${CODEX_SUMMARY_MODEL:-gpt-6.3-astra}"
FINALIZER_MODEL="${CODEX_FINALIZER_MODEL:-gpt-6-luna}"
CONTROLLER_ENGINE="${CODEX_CONTROLLER_ENGINE:-codex}"   # claude|codex
FINALIZER_ENGINE="${CODEX_FINALIZER_ENGINE:-claude}"
CLAUDE_CONTROLLER_MODEL="${CLAUDE_CONTROLLER_MODEL:-claude-opus-5-5}"
CLAUDE_FINALIZER_MODEL="${CLAUDE_FINALIZER_MODEL:-claude-opus-5-5}"
CLAUDE_CONTROLLER_EFFORT="${CLAUDE_CONTROLLER_EFFORT:-medium}"   # max 實測 887~904s，會撞 900s 逾時
# 國際情勢 worker：與族群 research 同級的輕量模型（搜尋＋短文）
export CODEX_GROUP_WORKER_MODEL="${CODEX_GROUP_WORKER_MODEL:-sonnet}"
export REPORT_CLAUDE_WORKERS=1
export INVESTOR_CONF_READ_MODEL=sonnet INVESTOR_CONF_MODEL=claude-opus-5-5 AUDIO_SCRIPT_MODEL=haiku
BRAIN_EFFORT="${CODEX_BRAIN_EFFORT:-medium}"
CLAUDE_STRUCTURED_TOOLS=Read
SUMMARY_RUNNER=run_codex_structured_with_timeout
if [ "$REPORT_BRAIN" = opus ]; then
  CONTROLLER_ENGINE=claude
  FINALIZER_ENGINE=claude
  OPUS_MODEL="${REPORT_OPUS_MODEL:-claude-opus-5-6}"
  CLAUDE_CONTROLLER_MODEL="$OPUS_MODEL"
  CLAUDE_FINALIZER_MODEL="$OPUS_MODEL"
  SUMMARY_MODEL="$OPUS_MODEL"
  export INVESTOR_CONF_MODEL="$OPUS_MODEL"
  CLAUDE_CONTROLLER_EFFORT="$BRAIN_EFFORT"
  CLAUDE_STRUCTURED_TOOLS=""   # 與 Astra 相同：資料全在 prompt 內，不給工具
  SUMMARY_RUNNER=run_claude_structured_with_timeout
fi
DRAFT_MODEL="${CODEX_CLAUDE_DRAFT_MODEL:-sonnet}"
INTL_MODEL="${CODEX_INTL_MODEL:-sonnet}"
INTL_TIMEOUT_SECONDS="${CODEX_INTL_TIMEOUT_SECONDS:-600}"
# KOL worker：讀逐字稿寫摘要，屬輕量工作，跟國際情勢 worker 用同級模型
KOL_PROMPT="$PROJECT_DIR/scripts/prompts/kol-brief-worker.md"
KOL_MODEL="${CODEX_KOL_MODEL:-haiku}"

log "run-daily-report-codex-parallel.sh start"
resume_from_checkpoint
log "START_STAGE=$START_STAGE"
if ! command -v claude >/dev/null 2>&1; then
  log "[error] 找不到 Claude，停止執行，避免將大量工作轉給 Astra"
  exit 1
fi
CONTROLLER_STRUCTURED_RUNNER=run_codex_structured_with_timeout
CONTROLLER_PROMPT_RUNNER=run_codex_prompt_with_timeout
FINALIZER_RUNNER=run_codex_prompt_with_timeout
if [ "$CONTROLLER_ENGINE" = "claude" ]; then
  CONTROLLER_MODEL="$CLAUDE_CONTROLLER_MODEL"
  CONTROLLER_STRUCTURED_RUNNER=run_claude_structured_with_timeout
  CONTROLLER_PROMPT_RUNNER=run_claude_prompt_with_timeout
  STRUCTURED_CONTROLLER_PROMPT="$PROJECT_DIR/scripts/prompts/group-task-controller-claude.md"
fi
if [ "$FINALIZER_ENGINE" = "claude" ]; then
  FINALIZER_MODEL="$CLAUDE_FINALIZER_MODEL"
  FINALIZER_RUNNER=run_claude_prompt_with_timeout
fi
log "CONTROLLER_ENGINE=$CONTROLLER_ENGINE CONTROLLER_MODEL=$CONTROLLER_MODEL FINALIZER_ENGINE=$FINALIZER_ENGINE FINALIZER_MODEL=$FINALIZER_MODEL BRAIN_EFFORT=$BRAIN_EFFORT CODEX_GROUP_WORKER_MODEL=$CODEX_GROUP_WORKER_MODEL SUMMARY_MODEL=$SUMMARY_MODEL INTL_MODEL=$INTL_MODEL KOL_MODEL=$KOL_MODEL CONTROLLER_SPLIT=$CONTROLLER_SPLIT"
log "CONTROLLER_TIMEOUT_SECONDS=$CONTROLLER_TIMEOUT_SECONDS GROUP_CONCURRENCY=$GROUP_CONCURRENCY"

if [ "$REPORT_BRAIN" = astra ] && ! command -v codex >/dev/null 2>&1; then
  log "codex command not found"
  notify "每日股市報告 ❌" "找不到 codex 指令，請先安裝並登入。Log: $LOG_FILE"
  exit 1
fi

if stage_enabled fetch; then
  [ "$REPORT_BRAIN" != astra ] || log "Codex CLI $CODEX_CLI $("$CODEX_CLI" --version)"
  log "進度 1/5：開始抓上市/上櫃市場資料"
  if ! timed fetch-market run_tsx scripts/fetch-market-data.ts; then
    log "fetch-market-data.ts exited non-zero"
    notify "每日股市報告 ❌" "抓市場資料失敗，請看 log: $LOG_FILE"
    exit 1
  fi
fi

if [ ! -f "$PROJECT_DIR/data/market-latest.json" ]; then
  log "data/market-latest.json missing after fetch"
  notify "每日股市報告 ❌" "市場資料檔沒有產出，請看 log: $LOG_FILE"
  exit 1
fi

log "進度 1/5：已經抓回上市/上櫃資料，交易日 $(market_trading_date)"

# 法說會判讀：簡報下載慢、影音轉文字有額度，可能跑上一小時，所以完全脫離主流程（不進 AUX_PIDS、
# 不等它）。只依賴 market-latest.json，所以抓完行情就立刻啟動，不等補漏資料。它每判讀完一場就更新 data/investor-conf.html，publish 當下跑到哪就發佈到哪，剩下的下次補。
if stage_enabled fetch; then
  bash "$PROJECT_DIR/scripts/start-investor-conf.sh" | tee -a "$LOG_FILE" \
    || log "[warn] 法說會判讀背景啟動失敗；法說會子頁沿用上次結果"
  # 合約負債一季抓一次，檔案大、官方伺服器慢，所以在背景抓、不等它
  bash "$PROJECT_DIR/scripts/start-contract-liabilities.sh" | tee -a "$LOG_FILE" \
    || log "[warn] 合約負債背景檢查啟動失敗；沿用上一季"
fi

# 漏跑的日子先補：收盤價、融資、市場情緒序列，並列出補不回來的選股池日期。
# 必須在任何用到均線/報酬的步驟之前，也必須在背景輔助資料之前同步跑完
# （fetch-margin-options 也會寫 margin-history.json）。已補過的日子有快取，平常幾乎不打 API。
if stage_enabled fetch; then
  timed missed-days run_tsx scripts/backfill-missed-days.ts \
    || log "[warn] backfill-missed-days.ts failed; 均線與報酬率可能因缺格而失真"
fi

if stage_enabled fetch; then
  rm -f "$AUX_DONE_FILE"
  mark_stage_done fetch
fi


# 輔助資料：全部只依賴 market-latest.json（或完全獨立的外部來源），彼此之間沒有相依，
# 所以整批背景平行丟出去，這裡不 wait，直接往下跑分類與 research（見 AUX_PIDS）。
# 每個都用 timed 包起來，事後看 timing 表就知道該優化誰。
# 失敗一律只 warn：這些是加值分頁，不該擋住主流程。
if stage_enabled fetch || ! aux_done_today; then
  log "進度 1.2/5：背景平行抓輔助資料（指數貢獻／融資選擇權／集保／國際／信用利差／RRG／設質+CB／KOL）"

  timed index-contribution run_tsx scripts/build-index-contribution.ts \
    || log "[warn] build-index-contribution.ts failed; 指數貢獻分頁略過，不影響其他區塊" &
  AUX_PIDS="$AUX_PIDS $!"
  timed taiex-trend run_tsx scripts/build-taiex-trend.ts \
    || log "[warn] build-taiex-trend.ts failed; 大盤趨勢區塊略過，不影響其他區塊" &
  TREND_PID=$!
  AUX_PIDS="$AUX_PIDS $!"
  timed margin-options run_tsx scripts/fetch-margin-options.ts \
    || log "[warn] fetch-margin-options.ts failed; 融資與外資選擇權區塊略過，不影響其他區塊" &
  AUX_PIDS="$AUX_PIDS $!"
  timed foreign-spot-signal run_tsx scripts/fetch-foreign-spot-signal.ts \
    || log "[warn] fetch-foreign-spot-signal.ts failed; 外資大買大賣訊號略過，不影響其他區塊" &
  AUX_PIDS="$AUX_PIDS $!"
  timed intl-market run_tsx scripts/fetch-intl-market.ts \
    || log "[warn] fetch-intl-market.ts failed; 國際數字略過，不影響台股報告" &
  AUX_PIDS="$AUX_PIDS $!"
  INTL_DATA_PIDS="$INTL_DATA_PIDS $!"
  timed world-markets run_tsx scripts/fetch-world-markets.ts \
    || log "[warn] fetch-world-markets.ts failed; 各國股市日線資料暫缺" &
  AUX_PIDS="$AUX_PIDS $!"
  # 全市場研究資料（加權／報酬指數、除權息參考價、上市櫃日行情）：只給 research-*／backtest-* 用，
  # 原本是一次性快照，停在 2026-09-30 沒人更新。每天增量補，失敗只 warn，隔天自動補齊。
  timed wide-market-daily bash "$PROJECT_DIR/scripts/update-wide-market-daily.sh" \
    || log "[warn] update-wide-market-daily.sh failed; 全市場研究資料今天沒更新，明天會補" &
  WIDE_PID=$!
  AUX_PIDS="$AUX_PIDS $!"
  # 板塊熱圖：每天都要跑，因為 ETF 淨流量是靠自己累積的股數快照跨日相減算出來的，
  # 漏跑一天就少一筆基準（fetch-sector-flows.ts）。
  timed sector-flows run_tsx scripts/fetch-sector-flows.ts \
    || log "[warn] fetch-sector-flows.ts failed; 美股板塊熱圖略過，不影響台股報告" &
  AUX_PIDS="$AUX_PIDS $!"
  timed tx-intraday run_tsx scripts/fetch-tx-intraday.ts \
    || log "[warn] 台指期分時收集失敗；不影響報告，30 天內補跑即可" &
  AUX_PIDS="$AUX_PIDS $!"
  timed otc-intraday run_tsx scripts/fetch-otc-intraday.ts \
    || log "[warn] 櫃買分時收集失敗；只能收當天，漏了就少一天，不影響報告" &
  AUX_PIDS="$AUX_PIDS $!"
  timed credit-spreads run_tsx scripts/fetch-credit-spreads.ts \
    || log "[warn] fetch-credit-spreads.ts failed; 信用利差略過，不影響台股報告" &
  AUX_PIDS="$AUX_PIDS $!"
  INTL_DATA_PIDS="$INTL_DATA_PIDS $!"
  timed theme-radar run_tsx scripts/build-theme-radar.ts \
    || log "[warn] build-theme-radar.ts failed; 題材觀察欄位略過，不影響選股分數" &
  AUX_PIDS="$AUX_PIDS $!"

  # 集保是週資料且抓取冪等（同一週已存過就跳過），但 divergence 依賴 holders 的產出，
  # 這兩步必須依序，所以包成同一個子行程、與其他步驟平行。
  (
    timed tdcc-holders run_tsx scripts/fetch-tdcc-holders.ts \
      || log "[warn] fetch-tdcc-holders.ts failed; 大戶籌碼分頁略過"
    timed tdcc-divergence run_tsx scripts/build-tdcc-divergence.ts \
      || log "[warn] build-tdcc-divergence.ts failed（快照可能不足兩份）; 大戶籌碼分頁略過"
  ) &
  AUX_PIDS="$AUX_PIDS $!"

  # RRG：抓 245 檔 Yahoo，是這批裡最慢的，排進平行區才不會拖長總時間。
  # render 依賴 build 的輸出，同樣包成一個子行程。
  (
    timed rrg-build run_tsx scripts/build-tw-rrg.ts \
      || log "[warn] build-tw-rrg.ts failed; 族群輪動分頁略過"
    timed rrg-render run_tsx scripts/render-tw-rrg.ts \
      || log "[warn] render-tw-rrg.ts failed; 族群輪動互動圖略過"
    timed rrg-alerts run_tsx scripts/build-rrg-alerts.ts \
      || log "[warn] build-rrg-alerts.ts failed; RRG 警示略過"
  ) &
  RRG_PID=$!
  AUX_PIDS="$AUX_PIDS $RRG_PID"

  # 設質+CB：CB 行情日更，同一台北日內冪等；設質快照仍依官方月頻資料比較。
  timed cb-pledge run_tsx scripts/screen-cb-pledge.ts \
    || log "[warn] screen-cb-pledge.ts failed; 設質+CB 子頁沿用上次結果" &
  AUX_PIDS="$AUX_PIDS $!"

  # 回檔買進掃描：個股期貨標的（期貨日均量 ≥ 50 口）收盤觸發＋紙上部位追蹤。
  # 約 200 檔 Yahoo 日線＋兩個期交所請求，十幾秒；紙上部位累積在 data/pullback-scan-positions.json。
  timed pullback-scan run_tsx scripts/build-pullback-scan.ts \
    || log "[warn] build-pullback-scan.ts failed; 回檔買進子頁沿用上次結果" &
  AUX_PIDS="$AUX_PIDS $!"

  # 創新高掃描：全上市櫃小拉回再創 250 日新高＋紙上部位追蹤。本地收盤快取初篩後約數百檔 Yahoo 日線。
  timed new-high-scan run_tsx scripts/build-new-high-scan.ts \
    || log "[warn] build-new-high-scan.ts failed; 創新高子頁沿用上次結果" &
  AUX_PIDS="$AUX_PIDS $!"

  # 贏家分點：名單在 Notion「分點追蹤名單」（讀不到就用 data/broker-watch-config.json），
  # 資料來自富邦 e01，約 45 日滾動窗，每天累積進 data/broker-watch-history/。
  # 流程（A 級名單掃描 → 分點頁）寫在 run-broker-watch.sh，單獨更新分點時也用同一支。
  timed broker-watch run_broker_watch \
    || log "[warn] run-broker-watch.sh failed; 贏家分點區塊略過" &
  AUX_PIDS="$AUX_PIDS $!"

  # 法人目標價：鉅亨 FactSet 共識速報＋個別券商新聞，算跟收盤的空間，每天累積進
  # data/target-price-history/。純規則、只打新聞列表 API，幾十個請求。
  timed target-price run_tsx scripts/fetch-target-prices.ts \
    || log "[warn] fetch-target-prices.ts failed; 目標價子頁沿用上次結果" &
  AUX_PIDS="$AUX_PIDS $!"

  # 券商觀點：公開新聞索引 CSV，取評等、目標價和原新聞連結，新增的論點用 Claude 改寫成短重點，每天累積進 data/broker-views-history/。
  timed broker-views run_tsx scripts/fetch-broker-views.ts \
    || log "[warn] fetch-broker-views.ts failed; 券商觀點子頁沿用上次結果" &
  AUX_PIDS="$AUX_PIDS $!"

  # 季報毛利率：季更，同一季抓過就 skip，平常這步是空轉。
  # 財報選股要等當季財報彙總抓完，所以接在後面跑（財報季外只更新紙上部位，幾秒）。
  { timed financials run_tsx scripts/fetch-quarterly-financials.ts \
      || log "[warn] fetch-quarterly-financials.ts failed; 毛利率欄位沿用上次結果"
    timed earnings-scan run_tsx scripts/build-earnings-scan.ts \
      || log "[warn] build-earnings-scan.ts failed; 財報選股子頁沿用上次結果"; } &
  AUX_PIDS="$AUX_PIDS $!"

  # 月營收：每天重抓最近 3 個月（公司陸續公布、也會更正），只有 6 個請求；與 Claude runner 一致。
  (
    timed revenue-fetch run_tsx scripts/fetch-monthly-revenue.ts \
      || log "[warn] fetch-monthly-revenue.ts failed; 月營收動能沿用上次結果"
    timed revenue-momentum run_tsx scripts/build-revenue-momentum.ts \
      || log "[warn] build-revenue-momentum.ts failed; 月營收動能沿用上次結果"
    timed revenue-decline run_tsx scripts/build-revenue-decline.ts \
      || log "[warn] build-revenue-decline.ts failed; 營收衰退名單沿用上次結果"
    # 季營收展望：每天用新的月營收對帳；法說會說法每 7 天才用 Claude 整理一次，只做新的場次。
    timed revenue-outlook run_tsx scripts/build-revenue-outlook.ts \
      || log "[warn] build-revenue-outlook.ts failed; 營收展望子頁沿用上次結果"
  ) &
  AUX_PIDS="$AUX_PIDS $!"

  # Fetch/transcription survives this runner; send takes a ready-items snapshot.
  bash "$PROJECT_DIR/scripts/start-kol.sh" | tee -a "$LOG_FILE" \
    || log "[warn] KOL fetch launcher failed; using cached progress"


fi

# 先刪舊檔：attach-intl 也會擋過期檔，但這裡刪掉才不會讓「worker 失敗」看起來像成功。
if stage_enabled research; then
  rm -f "$TMP_DIR/intl-brief.txt" "$TMP_DIR/intl-events.json"
  log "進度 1.5/5：背景平行啟動國際情勢 worker (model=$INTL_MODEL)"
  run_intl_brief &
  INTL_PID="$!"
fi

if stage_enabled classify; then
  log "進度 1.5/5：執行 score-report 快照與記分板更新"
  timed score-report run_tsx scripts/score-report.ts || log "[warn] score-report.ts failed; continuing"
  timed classify-input run_tsx scripts/build-codex-classify-input.ts || {
    log "build-codex-classify-input.ts exited non-zero"
    exit 1
  }
fi

if stage_enabled classify; then
  log "進度 2/5：開始做全部分類與族群 task"
  clear_dir_json "$TASK_DIR"
  clear_dir_json "$TASK_SNAPSHOT_DIR"
  clear_dir_json "$RESULT_DIR"

  log "進度 2/6：執行分類 controller (SPLIT=$CONTROLLER_SPLIT)"
  if [ "$CONTROLLER_SPLIT" = "1" ]; then
    GAINER_PROMPT="$(mktemp /tmp/controller-gainer-XXXXXX)"
    LOSER_PROMPT="$(mktemp /tmp/controller-loser-XXXXXX)"
    GAINER_OUTPUT="$TMP_DIR/controller-gainer.json"
    LOSER_OUTPUT="$TMP_DIR/controller-loser.json"
    rm -f "$GAINER_OUTPUT" "$LOSER_OUTPUT"
    if [ "$CONTROLLER_ENGINE" = codex ] || [ "$REPORT_BRAIN" = opus ]; then
      node --import tsx scripts/astra-summary.ts gainers > "$GAINER_PROMPT" || exit 1
      node --import tsx scripts/astra-summary.ts losers > "$LOSER_PROMPT" || exit 1
    else
      cat "$STRUCTURED_CONTROLLER_PROMPT" > "$GAINER_PROMPT"
      printf '\n\n本次只處理 direction=gainer，只使用輸入的 gainers；JSON 的 direction 固定為 gainer。\n' >> "$GAINER_PROMPT"
      cat "$STRUCTURED_CONTROLLER_PROMPT" > "$LOSER_PROMPT"
      printf '\n\n本次只處理 direction=loser，只使用輸入的 losers；JSON 的 direction 固定為 loser。\n' >> "$LOSER_PROMPT"
    fi

    timed controller-gainer "$CONTROLLER_STRUCTURED_RUNNER" "$CONTROLLER_MODEL" "$GAINER_PROMPT" "$CONTROLLER_TIMEOUT_SECONDS" "$CONTROLLER_SCHEMA" "$GAINER_OUTPUT" &
    GAINER_PID="$!"
    timed controller-loser "$CONTROLLER_STRUCTURED_RUNNER" "$CONTROLLER_MODEL" "$LOSER_PROMPT" "$CONTROLLER_TIMEOUT_SECONDS" "$CONTROLLER_SCHEMA" "$LOSER_OUTPUT" &
    LOSER_PID="$!"

    wait "$GAINER_PID" || log "gainer controller exited non-zero"
    wait "$LOSER_PID" || log "loser controller exited non-zero"

    rm -f "$GAINER_PROMPT" "$LOSER_PROMPT"
    if [ -f "$GAINER_OUTPUT" ]; then
      run_tsx scripts/split-codex-controller-output.ts "$GAINER_OUTPUT" "$TASK_DIR" gainer \
        || fallback_controller_side gainer \
        || { log "gainer controller 與 fallback 都失敗"; exit 1; }
    else
      fallback_controller_side gainer || { log "gainer controller 沒有輸出且 fallback 失敗"; exit 1; }
    fi
    if [ -f "$LOSER_OUTPUT" ]; then
      run_tsx scripts/split-codex-controller-output.ts "$LOSER_OUTPUT" "$TASK_DIR" loser \
        || fallback_controller_side loser \
        || { log "loser controller 與 fallback 都失敗"; exit 1; }
    else
      fallback_controller_side loser || { log "loser controller 沒有輸出且 fallback 失敗"; exit 1; }
    fi
  else
    if ! timed controller "$CONTROLLER_PROMPT_RUNNER" "$CONTROLLER_MODEL" "$CONTROLLER_PROMPT" "$CONTROLLER_TIMEOUT_SECONDS"; then
      log "task controller exited non-zero"
    fi
  fi

  TASK_COUNT="$(count_json_files "$TASK_DIR")"
  if [ "$TASK_COUNT" -eq 0 ]; then
    log "進度 2/5：controller 沒有產出 task，改用 deterministic fallback 產生分類"
    if ! run_tsx scripts/generate-group-tasks-fallback.ts "$TASK_DIR"; then
      log "generate-group-tasks-fallback.ts exited non-zero"
      notify "每日股市報告 ❌" "族群 fallback task 產生失敗，請看 log: $LOG_FILE"
      exit 1
    fi
  fi

  if [ "$REFINE_GROUP_TASKS" != "0" ]; then
    log "進度 2/5：套用 deterministic 分類修正"
    if ! timed refine-tasks run_tsx scripts/refine-group-tasks.ts "$TASK_DIR"; then
      log "refine-group-tasks.ts exited non-zero"
      notify "每日股市報告 ❌" "族群細分修正失敗，請看 log: $LOG_FILE"
      exit 1
    fi
  fi

  TASK_COUNT="$(count_json_files "$TASK_DIR")"
  if [ "$TASK_COUNT" -eq 0 ]; then
    notify "每日股市報告 ❌" "族群切 task 失敗，沒有產出 task 檔。Log: $LOG_FILE"
    exit 1
  fi
  snapshot_tasks
  SNAPSHOT_COUNT="$(count_json_files "$TASK_SNAPSHOT_DIR")"
  log "進度 2/5：已經做好全部分類，共 $TASK_COUNT 個族群 task；snapshot $SNAPSHOT_COUNT 個檔案"
  mark_stage_done classify
else
  if ! ensure_tasks_available; then
    log "No task files available for stage $START_STAGE"
    notify "每日股市報告 ❌" "找不到 task snapshot，無法從 $START_STAGE 接續。Log: $LOG_FILE"
    exit 1
  fi
fi

if stage_enabled research; then
  if ! ensure_tasks_available; then
    log "Task files unavailable before research"
    notify "每日股市報告 ❌" "research 前找不到 task snapshot。Log: $LOG_FILE"
    exit 1
  fi

  clear_dir_json "$RESULT_DIR"

  # 僅本次執行的底稿可供定稿使用。從 finalize 續跑時直接由骨架定稿。
  if [ "${CODEX_CLAUDE_DRAFT:-0}" = 1 ]; then
    if command -v claude >/dev/null 2>&1 && DRAFT_FILE="$(mktemp "$TMP_DIR/claude-draft-XXXXXX")"; then
      log "Claude 同步整理族群底稿（model=$DRAFT_MODEL，最多 90 秒）"
      timed claude-draft run_tsx scripts/codex-report-brief.ts draft "$DRAFT_FILE" "$DRAFT_MODEL" &
      DRAFT_PID=$!
    else
      log "[warn] Claude 底稿不可用，直接使用研究結果"
    fi
  fi

  log "進度 3/5：開始做各分類/族群的個別研究報告"
  if ! timed research-workers env CODEX_GROUP_TASK_DIR="$TASK_SNAPSHOT_DIR" CODEX_GROUP_RESULT_DIR="$RESULT_DIR" bash "$WORKER_RUNNER" "$GROUP_CONCURRENCY" > >(tee -a "$LOG_FILE") 2>&1; then
    log "parallel workers exited non-zero; continuing with fallback stories where needed"
  fi

  RESULT_COUNT="$(count_json_files "$RESULT_DIR")"
  log "進度 3/5：個別研究報告完成，產出 $RESULT_COUNT 個 result 檔"

  if ! wait "$INTL_PID"; then
    log "[warn] 國際情勢 worker 非零退出或逾時；attach-intl 會只放數字表"
  fi
  INTL_PID=""
  if [ -f "$TMP_DIR/intl-brief.txt" ]; then
    log "進度 3/5：國際情勢 worker 完成，已寫出 intl-brief.txt"
  else
    log "[warn] 國際情勢 worker 沒寫出 intl-brief.txt；報告國際區塊將只有數字表"
  fi
  [ -f "$TMP_DIR/intl-events.json" ] || log "[warn] 國際情勢 worker 沒寫出 intl-events.json；國際大事時間軸略過"
  mark_stage_done research
fi

if stage_enabled finalize; then
  # 僅依賴收盤價與除權息參考；finalize 續跑也要先更新，失敗仍可發布。
  timed breadth-history run_tsx scripts/build-breadth-history.ts \
    || log "[warn] build-breadth-history.ts failed; continuing"
  if ! restore_task_snapshot; then
    log "Task snapshot missing before finalizer"
    notify "每日股市報告 ❌" "finalizer 前找不到 task snapshot。Log: $LOG_FILE"
    exit 1
  fi

  # 先把 task + result 機械合併成單一骨架檔。finalizer prompt 已改成只讀這一份，
  # 不再逐一 Read 一百多個檔（每個 Read 都是一次 API round-trip）。骨架缺席的話
  # finalizer 會找不到任何族群資料，所以這裡直接當致命錯誤中止，不要放它產出半份報告。
  # 族群強弱分級（tw-rrg-alerts.json 的 sectorStrength）要進骨架給 finalizer 判讀中期相對強弱，
  # 所以 RRG 子行程必須在組骨架前結束。它通常早就藏在 research 底下跑完；從 finalize 斷點續跑時
  # 沒有 PID，就直接用現有檔案（skeleton 會檢查 asOf 是否為當日）。
  if [ -n "$RRG_PID" ]; then
    log "等待 RRG 族群強弱完成（finalizer 要用）"
    wait "$RRG_PID" 2>/dev/null || log "[warn] RRG 子行程非零結束；資金流向分級可能缺漏"
  fi
  # 多空名單先算一次給定稿用。等大盤趨勢與除權息更新好才算，否則除息會被當成跌破月線；送出前會再算一次。
  for _p in "$TREND_PID" "$WIDE_PID"; do
    [ -z "$_p" ] || wait "$_p" 2>/dev/null || log "[warn] 盤勢輔助資料缺漏"
  done
  timed factor-board run_tsx scripts/build-factor-board.ts || log "[warn] build-factor-board.ts failed; 定稿不附多空名單"
  log "進度 3.9/5：組 analysis skeleton"
  if ! timed skeleton run_tsx scripts/build-analysis-skeleton.ts "$TASK_DIR" "$RESULT_DIR"; then
    log "build-analysis-skeleton.ts exited non-zero"
    notify "每日股市報告 ❌" "analysis skeleton 沒產出，finalizer 無法進行。Log: $LOG_FILE"
    exit 1
  fi

  {
    if [ -n "$DRAFT_PID" ] && ! wait "$DRAFT_PID"; then
      log "[warn] Claude 底稿失敗，直接使用研究結果"
      rm -f "$DRAFT_FILE"
      DRAFT_FILE=""
    fi
    combined="$(mktemp "$TMP_DIR/codex-final-XXXXXX")" || exit 1
    if ! cat "$FINALIZER_PROMPT" > "$combined" ||
       ! node --import tsx scripts/codex-report-brief.ts final "$DRAFT_FILE" >> "$combined" 2>> "$LOG_FILE"; then
      log "[error] 定稿輸入組裝失敗，停止發布"
      rm -f "$combined"
      exit 1
    fi
    FINALIZER_PROMPT="$combined"
    if [ -n "$DRAFT_FILE" ]; then rm -f "$DRAFT_FILE"; fi
  }

  run_kol_brief &
  KOL_PID="$!"

  log "進度 4/5：開始 finalizer 組裝盤後分析"
  FINALIZER_OK=1
  if ! timed finalizer "$FINALIZER_RUNNER" "$FINALIZER_MODEL" "$FINALIZER_PROMPT" "$CONTROLLER_TIMEOUT_SECONDS"; then
    log "finalizer exited non-zero"
    FINALIZER_OK=0
  fi

  rm -f "$combined"
  if [ ! -f "$PROJECT_DIR/data/analysis-latest.json" ]; then
    log "analysis-latest.json missing after finalizer"
    notify "每日股市報告 ❌" "分析結果檔沒有產出，請看 log: $LOG_FILE"
    exit 1
  fi

  # finalizer 非零退出時，前一交易日的 analysis-latest.json 仍可能留在原地。
  # skeleton 是本次執行機械合併出的安全 fallback；日期不一致時改用它，避免送出舊報告。
  SKELETON_FILE="$PROJECT_DIR/data/tmp/analysis-skeleton.json"
  if [ -f "$SKELETON_FILE" ]; then
    SKELETON_DATE="$(read_json_date "$SKELETON_FILE" 2>/dev/null || true)"
    ANALYSIS_DATE="$(read_json_date "$PROJECT_DIR/data/analysis-latest.json" 2>/dev/null || true)"
    if [ -n "$SKELETON_DATE" ] && [ "$SKELETON_DATE" != "$ANALYSIS_DATE" ]; then
      log "[warn] analysis-latest.json 日期 $ANALYSIS_DATE 與 skeleton $SKELETON_DATE 不符；改用本次 skeleton，避免送出舊報告"
      cp "$SKELETON_FILE" "$PROJECT_DIR/data/analysis-latest.json"
      FINALIZER_OK=0
    fi
  fi
  if ! timed analysis-completeness run_tsx scripts/validate-analysis-completeness.ts \
    "$PROJECT_DIR/data/analysis-latest.json" "$SKELETON_FILE" "$PROJECT_DIR/data/market-latest.json"; then
    log "analysis completeness validation failed; refusing to generate or publish an incomplete report"
    notify "每日股市報告 ❌" "上漲／下跌族群資料不完整，已停止發布。Log: $LOG_FILE"
    exit 1
  fi
  log "進度 4/5：finalizer 已產出 data/analysis-latest.json"

  # 弱勢族群不得列為可介入：要在選股池與網站之前改，三處才會一致
  run_tsx scripts/enforce-sector-tier.ts || log "[warn] enforce-sector-tier.ts failed; 只影響內部比較用的族群分數"

  # finalizer 自己寫 analysis-latest.json、不帶 intl；與 Claude runner 一樣在這裡併入國際情勢
  # （數字表 + 若有 data/tmp/intl-brief.txt 則含判讀）。缺這步時國際情勢分頁會整個消失。
  run_tsx scripts/attach-intl.ts || log "[warn] attach-intl.ts failed; 報告將沒有國際區塊"
  # 用 skeleton 頂替的報告照樣發布，但不記 finalize 完成：下次執行會從 finalize 補跑完整版
  if [ "$FINALIZER_OK" = 1 ]; then
    mark_stage_done finalize
  else
    log "[warn] 本次發布的是 skeleton 版；重跑 npm run report 會自動從 finalize 補跑"
  fi
fi

if [ ! -f "$PROJECT_DIR/data/analysis-latest.json" ]; then
  log "analysis-latest.json missing before send stage"
  notify "每日股市報告 ❌" "寄信前找不到 analysis-latest.json。Log: $LOG_FILE"
  exit 1
fi

if stage_enabled send; then
  # 到這裡才收輔助資料。正常情況它們早在 research 那十幾分鐘裡跑完了，這個 wait 是零成本。
  if [ -n "$AUX_PIDS" ]; then
    log "進度 4.5/5：等背景輔助資料收尾"
    for _p in $AUX_PIDS; do wait "$_p" 2>/dev/null || true; done
    log "進度 4.5/5：輔助資料全部結束"
    market_trading_date > "$AUX_DONE_FILE"
  fi
  # 從 send 續跑時沒有背景 worker，當場補跑。
  if [ -n "$KOL_PID" ]; then
    wait "$KOL_PID" || log "[warn] KOL 背景步驟非零結束；沿用最近歷史摘要"
    KOL_PID=""
  else
    run_kol_brief || log "[warn] KOL 步驟失敗；沿用最近歷史摘要"
  fi
  run_tsx scripts/attach-kol.ts || log "[warn] attach-kol.ts failed"

  # 首頁與「多空名單」的唯一來源；輔助資料到齊後重算一次
  timed factor-board run_tsx scripts/build-factor-board.ts || log "[warn] build-factor-board.ts failed; 首頁名單今天沒有資料"
  # 舊選股池已從網站下架，只繼續記錄，供新舊規則比較
  timed stock-picks run_tsx scripts/build-stock-picks.ts || log "[warn] build-stock-picks.ts failed; 舊選股池今天沒記錄"
  # 等到 Opus 定稿、多空名單與當日 KOL 齊備，才做一次總結。
  if [ "${FINALIZER_OK:-1}" = 1 ]; then
    SUMMARY_FILE="$TMP_DIR/astra-summary.json"
    SUMMARY_PROMPT="$(mktemp "$TMP_DIR/astra-input-XXXXXX")" || exit 1
    rm -f "$SUMMARY_FILE"
    log "進度 4/5：市場、產業總結與多空交易判讀 ($SUMMARY_MODEL)"
    if ! node --import tsx scripts/astra-summary.ts prompt > "$SUMMARY_PROMPT" ||
       ! timed summary "$SUMMARY_RUNNER" "$SUMMARY_MODEL" "$SUMMARY_PROMPT" "$CONTROLLER_TIMEOUT_SECONDS" "$PROJECT_DIR/scripts/schemas/astra-summary.schema.json" "$SUMMARY_FILE" ||
       ! node --import tsx scripts/astra-summary.ts apply "$SUMMARY_FILE"; then
      log "[warn] Astra 總結失敗，保留 Opus 原稿，略過綜合交易名單"
      rm -f "$SUMMARY_FILE"
    fi
    rm -f "$SUMMARY_PROMPT"
  fi
  # 多空名單做多、偏空各前 5 檔深挖（新聞／公告／YouTube／社群）：背景跑、不等它，跑完自己重新發佈
  bash "$PROJECT_DIR/scripts/start-pick-deepdive.sh" --date "$(market_trading_date)" | tee -a "$LOG_FILE" \
    || log "[warn] pick-deepdive launcher failed"
  # 前 5 名前瞻追蹤（docs/wide-market-scan-conclusion.md）：只更新 data/stock-picks-backtest.json，失敗不影響報告
  timed picks-tracking run_tsx scripts/backtest-stock-picks.ts --quiet \
    || log "[warn] backtest-stock-picks.ts failed; 前 5 名追蹤略過"
  log "進度 5/5：開始產生 HTML（Codex 流程不寄信）"
  if ! timed send-report run_tsx scripts/send-report.ts data/analysis-latest.json --no-email; then
    log "send-report.ts --no-email exited non-zero"
    notify "每日股市報告 ❌" "報告分析成功，但 HTML 產出失敗。Log: $LOG_FILE"
    exit 1
  fi
  log "進度 5/5：HTML 已產生，未寄信"
  [ "${FINALIZER_OK:-1}" = 1 ] && mark_stage_done send
fi

if stage_enabled publish; then
  log "進度 6/6：部署到 GitHub Pages"
  if ! timed publish bash "$PROJECT_DIR/scripts/publish-github-pages.sh" > >(tee -a "$LOG_FILE") 2>&1; then
    log "[warn] publish-github-pages.sh 失敗（不中斷整體流程）"
  fi
  [ "${FINALIZER_OK:-1}" = 1 ] && mark_stage_done publish
fi

timing_summary
log "Done"
notify "每日股市報告 ✅" "Codex 平行 research 已完成並產出報告"
