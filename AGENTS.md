# Agent Instructions

Node/TypeScript automation flow for Taiwan stock-market reports.

## Commands

- Type check: `npm run lint`
- Type check + tests (run before every code commit): `npm run check`
- Daily report: `npm run report`
- New machine or broken environment: `npm run doctor` (read-only check of tools, logins and data)
- Rebuild today's long/avoid lists only: `npm run report:board`
- Winner-broker page only (「先看分點」, without the daily report): `npm run broker:watch`, plus `-- --publish` when the user wants it online. Never run `fetch-broker-watch.ts` or `scan-winner-actions.ts` on their own for this, and do not commit its files by hand: skipping the scan drops every A 級名單 hit from the page.

## Factor board (long / avoid lists)

- `scripts/lib/factor-registry.ts` is the only place that says which signals may appear on the site: `FACTORS` (rule, role, backtest numbers), `PLAN` (entry, sizing, exits), `RETIRED` (signals that failed and why). `scripts/lib/factor-board.ts` computes the lists, `scripts/build-factor-board.ts` writes `data/factor-board-latest.json` and `data/factor-board-history/`, and `scripts/lib/factor-board-view.ts` renders the homepage and the 多空名單 tab.
- Company statements and broker targets on the lists (`scripts/lib/stock-refs.ts`) are reference text labelled 「參考，不影響排名」; they never change selection or order, and may become a factor only after a backtest.
- Never show a buy/sell signal, score or badge that is not in `FACTORS`. A new factor needs a backtest and a factor-lab entry first; when a validation changes a verdict, update the registry in the same change. Factor-lab entries with verdict 不成立 stay in `experiments.json` but are hidden from the site.
- AI text (summary, group stories, 產業主線) explains why sectors moved. It must not give entry, sizing or exit advice.
- Retired pages keep their URL and show a short explanation (`RETIRED_PAGES` in `scripts/lib/nav.ts`): 設質與可轉債, 強勢追蹤, 回檔買進, 創新高, 避險基金警示. The pullback and new-high builders still run in the background to finish their paper tracking; `build-stock-picks.ts` (v1 and v2) still records history. None of them feed the site.
- Earnings filings are recognised only by `scripts/lib/report-filings.ts` (titles without 通過／承認 count; 「預計召開董事會」 notices and subsidiaries' filings do not). Do not add another title regex elsewhere.

## Running on another machine

- The repo is public and holds the complete public state: histories, `*-latest.json` and pages are tracked and pushed by publish. Only the three groups in `.gitignore` stay local: private holdings, caches, and files rebuilt on every run. Never track a private file.
- A new data file or folder under `data/` must go into `HISTORY_PATHS` in `scripts/publish-github-pages.sh` or into `.gitignore`; `tests/portability.test.ts` fails otherwise.
- On `main`, `npm run report` first fast-forwards to `origin/main` and installs packages if needed. If local uncommitted changes block the update it stops on purpose; show the user `git status` instead of skipping the sync. Refill commands are in README「補資料」.

## Daily report

- Before running the daily report or any of its steps (broker watchlist sync, X capture, 財報狗, bookkeeping, holdings health, trade review), read `docs/daily-report.md` in full and follow it. It also holds the runner and model split; read it before changing report code.
- In Notion holdings, change a position's status or trade details only when the user explicitly mentions that position's change. Unmentioned positions remain held as recorded, but still receive fresh health reviews.
- Never write trigger results (最近觸發日／最近買賣超張數) back to the Notion 分點追蹤名單.
- Holdings and trades never go on a public page: the site version lives in the gitignored `data/trade-review-latest.json` and is published only as the password-encrypted `review.html`. There, quantity, cost, current price and P&L may appear only through the numeric `holdings[]` fields (user approved 2026-12-29); `summary`, `trades[]`, `note` and `reason` text stays free of them, and the stop price is the only price besides those fields.
- Every prompt sent to Claude goes through `scripts/lib/short-decimals.mjs` (at most 4 decimals): long decimals trip the user's sensitive-data hook as card numbers. New `claude` calls must use it too.
- `build-stock-picks.ts` also records a shadow long list (`data/stock-picks-v2-history/`, rules frozen in `scripts/lib/stock-picks-v2.ts`). Neither list is shown on the site. Compare it with v1 through `v2Tracking` in `data/stock-picks-backtest.json` after at least 60 entry dates.

## Task routing

- Classification, worker search, finalizer, or report-prompt changes: use `.claude/skills/stock-report-maintenance/SKILL.md`; start in `scripts/prompts/`, `scripts/refine-group-tasks.ts`, and `scripts/run-daily-report-codex-parallel.sh`. Validate through `npm run report`.
- Factor or idea validation (user's new strategy idea): write a research script `scripts/research-<topic>.ts` (reuse the wide-market loader from `scripts/research-new-low-short.ts`), then add an entry at the top of `research/factor-lab/experiments.json` with SVG charts in `research/factor-lab/charts/<id>/`; `scripts/build-factor-lab.ts` renders `factor-lab.html` at publish time. Write every entry for a first-time reader in plain Traditional Chinese: define each group and threshold (e.g. 平開 = 開盤相對昨收 ±0.5% 以內), give every number its unit and say what it is (機率、平均報酬、天數), explain n／區間 in words, and avoid unexplained jargon. Fold a follow-up on the same question into the existing entry instead of adding a near-duplicate.
- Analysis schema or report HTML: start with `scripts/send-report.ts`; treat `data/analysis-latest.json` as example input and `data/report-latest.html` as generated output. Preserve the analysis contract unless migration is requested.

## Repository constraints

- Preserve unrelated worktree changes.
- Do not edit generated files under `data/` unless the task concerns report output or data generation.
- Prefer the smallest change that satisfies the request and match nearby conventions.
