# Daily report runbook

Read this in full before every `npm run report`. Standing rules (privacy, holdings, factor board) are in `AGENTS.md`.

## Before the run

- Before starting `npm run report`, sync the broker watchlist: query the Notion data source `collection://f5774c39-be43-426c-8b02-85657137f35e` (分點追蹤名單) through the interactive Notion connector for rows with 啟用 checked, and rewrite `data/broker-watch-config.json` with them (same item shape as the existing file; `pageId` is the row id, and use `""`/`null` for empty fields). `.env.local` has no `NOTION_TOKEN` by choice, so `scripts/fetch-broker-watch.ts` reads only this cache. Report how many pairs were synced. Read-only: never write trigger results (最近觸發日／最近買賣超張數) back to Notion.
- Before starting `npm run report`, use Chrome with the logged-in user session to open `https://x.com/QQ_Timmy` and `https://x.com/BillAckman` in separate new tabs. For each account, capture posts back to its last capture, or the past 7 days on its first capture. Transcribe key content from post screenshots into `images`, then write `data/kol/x-inbox/QQ_Timmy.json` and `data/kol/x-inbox/BillAckman.json` as `{handle:<account handle>,name:<account name>,capturedAt:<ISO>,posts:[{id,url:<status URL>,postedAt:<ISO>,text,images:<screenshot transcription string, or "">}]}`. Use `name: "駿哥"` for QQ_Timmy and `name: "Bill Ackman"` for BillAckman. Report the capture count for each account. If Chrome or X fails, warn and continue with the available sources. 股癌 Telegram needs no manual capture step.
- If Chrome or X capture fails, explicitly report the last capture time and that this run's capture is unconfirmed; never describe missing data as zero posts or update `capturedAt` without a successful capture. Check Chrome「顯示方式→開發人員（部分版本稱檢視）」並勾選包含 Apple 事件與 JavaScript 的選項when appropriate; do not change the user's setting.

## Running

- Run exactly `npm run report`. Use alternate or partial commands only to debug a failed run when requested.
- If a run fails partway, just run `npm run report` again: both runners (Codex and Claude) checkpoint each stage (`data/tmp/report-checkpoint`) and resumes the same trading date from the next unfinished stage (within 6 hours); a finalizer failure that published the skeleton resumes from finalize. Set `CODEX_REPORT_FRESH=1` (or `CLAUDE_REPORT_FRESH=1`) only when a full rerun is really needed.
- Monitor the process and report stage starts/completions, warnings or fallbacks, and a brief heartbeat at least every 60 seconds. Do not dump prompts or large JSON payloads.

### Background data

- Fetch starts these by itself; a failure only warns:
  - TX 1-minute bars: missed days are backfilled within the TAIFEX 30-day window.
  - OTC and TAIEX 1-minute closes from MIS: a missed day is lost, so report it.
  - Full-market daily data (`scripts/update-wide-market-daily.sh`): missed days are filled in on the next run.
  - Contract liabilities (`scripts/start-contract-liabilities.sh`): nothing to do by hand.
- A 級贏家分點 scan (`scripts/scan-winner-actions.ts`, run by `scripts/run-broker-watch.sh` before `fetch-broker-watch.ts`) covers both lists every run; a failure only warns. If a day is missing, backfill with `--date YYYY-MM-DD`, then rerun the scan for the trading date.
- KOL fetch/transcription runs detached with a pid lock; after finalize, snapshot ready items for the brief worker without stopping the fetch, mark only snapshot items seen, and fall back to the latest dated history brief when needed.
- The investor-conference subpage (`scripts/fetch-investor-conferences.ts`, started by `scripts/start-investor-conf.sh`) runs detached in the background and is never waited on; whatever it finished by `publish` goes out, and when it finishes it re-runs `scripts/publish-github-pages.sh` itself so the rest goes out the same day (unfinished sessions are picked up next run; 7-day window, `data/investor-conf-history/`). Report its status from the newest `data/logs/investor-conf-*.log` but do not wait for it.

### Investor conferences

- Investor conferences use 財報狗 first (the source of record), then 富果, and only then our own video transcription. 財報狗 pages sit behind an AWS WAF challenge, so never fetch them by script or bypass it: during the daily routine run `npx tsx scripts/list-statementdog-pending.ts`, open each listed URL in the user's Chrome, extract the page text (title + 法說重點 + 法人問答), and save it with `npx tsx scripts/save-statementdog.ts <json>` (`{url,title,text}`). `scripts/fetch-investor-conferences.ts` reads only that cache and re-analyzes sessions in the 7-day window when a 財報狗 cache appears.
  Open 財報狗 pages in batches of at most three new Chrome tabs. Close each tab opened for the run as soon as its cache is saved or the attempt ends, including on failure. Finish closing the current batch before opening the next one. Leave tabs that were already open alone.

## Trades and holdings

- When `npm run report` starts, record the day's futures trades alongside it: read that trading date's KGI 買賣報告書 email through the Gmail connector and book it with the `notion-trade-journal` skill (section「凱基買賣報告書」; `scripts/parse-kgi-statement.ts` reads the encrypted PDF). The report run never waits for this, but booking must be finished before the holdings health check reads positions and before the trade review is written. If the email has not arrived or cannot be opened, say so and write the review with futures trades marked unconfirmed; never treat it as "no trades". 口袋證券 trades come from the user's「今日成交」screenshot; if none was given, ask once and carry on.
- Once the trading date is known, run `$notion-holdings-health` through the interactive Notion connector; it may proceed alongside the shell pipeline. Include its checked count and attention items in the final result.
- After completing the holdings chip-flow and technical checks, run `node --import tsx scripts/prepare-holdings-review.ts` to prepare a concise summary for review only. Check the broker data dates against the trading date and revisit the review when late data arrives. Continue to follow the Notion write-back and private-page rules below.
- Report stops first: `prepare-holdings-review.ts` prints `mustExit` (stop triggered) and `noStop` at the top. In the chat result, list 今天必須出場 before anything else, then holdings whose Notion 條件單已掛 is unchecked, then holdings without a stop (names only). This is a warning, never a gate: the long/avoid lists always stay visible (user decision, 2026-12-28). Never put it on a public page.
- 條件單已掛 is a checkbox in the monthly Notion holdings table (since 2026-12; carry it into each new month's table). Copy it to `stopOrder` (true/false) on every site holding. Tick it only when the user says the stop order is placed at the broker, and untick it when the 停損價 changes afterwards.
- Write the daily trade and holdings review in two places, not in chat: the full version (with sizes, prices, P&L) as a dated section on the current month's Notion 持股健檢 page, and a site version in `data/trade-review-latest.json` (`date` = trading date; `summary`, `trades[]`, `holdings[]` with `name`/`kind`/`side`/`status`/`note`, plus `stop` (stop price, or `未設`), `stopStatus` (e.g. `已觸發`, `距 3.5%`, `未設停損`), and `ma20` (distance to the 20-day MA from `data/holdings-tech-latest.json` `ma20Pct`, e.g. `+3.2%`, `−5.8%`; use `—` for holdings without a Taiwan/US daily series) on every holding) before the `send` stage. That file is gitignored and published only as the password-encrypted `review.html` (`scripts/build-private-pages.ts`, `SITE_PASSWORD` in `.env.local`); the stop price is the only price allowed there — keep quantities, other prices, cost, and P&L out of it. In Notion holdings, keep the numeric 停損價 column in sync with 停損／失效條件.

## Wrap-up

- Report the trading date and whether the report was published to the site. The report is web-only; nothing is emailed.
- 公開盤後語音版暫停自動產生與發布，直到使用者明確要求恢復。

## Runners and models

`npm run report:opus` runs the same pipeline, prompts and schemas as the Codex (Astra) runner with Claude Opus 5.6 (`REPORT_OPUS_MODEL`) doing the Astra steps, report assembly and conference overview; it needs no Codex. The two share `data/tmp`, so a lock blocks running both at once, and each redoes everything after fetch instead of resuming the other's checkpoint. `npm run report:codex` and `npm run report:claude` select a runtime explicitly; both target fetch → classify → research → finalize → send → publish (`send` renders the site HTML; it no longer emails). Use `.claude/skills/daily-stock-report/SKILL.md` only when the user explicitly asks for the manual Claude skill path. For the Codex pipeline, reserve gpt-6.3-astra (medium) for two single-side classification calls and one combined market, sector and trade-focus summary after the factor board and KOL, before HTML rendering. Trade focus may only pick from the board's long and hedge lists. Claude Opus 5.5 assembles the report, industry themes and memory, and writes the conference overview. Sonnet handles group research, international news, individual conferences and pick research. Haiku handles KOL, public audio scripts, and the theme radar tagging (`scripts/lib/theme-tagger.ts`). These settings override the shared defaults above only in the Codex runner. Keep the standalone Claude runner separate. For requested Codex report code changes, Astra owns design and acceptance, Claude Code handles scoped implementation when delegated. Daily runs never modify source code. Model names go stale: before a run, compare these defaults against `~/.codex/models_cache.json` and propose upgrading any that a newer generation has replaced.

- Codex quota is tight: small prep tasks such as pre-data collation and format checks go to Claude first. Notion stays on the interactive connector; use `codex exec -m gpt-6.1-terra` only when an ad-hoc Codex call is truly needed (holdings health, bookkeeping).
