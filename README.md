# 台股漲跌 100 盤後報告

每天收盤後抓全市場資料，用回測驗證過的因子產生「可以買／不要買」名單，
再由 AI 把漲跌幅前 100 名分族群、找原因、寫成盤後總結，發佈到 GitHub Pages。

網頁版：<https://hchs200771.github.io/100-up-and-down-stocks/>

## 網站內容

| 分類 | 頁面 |
| --- | --- |
| 今日 | 大盤水位與最多可抱檔數、可以買前 5、不要買前 5、放空、跟昨天比、14 天內的事件 |
| 大盤 | 市場總覽、指數貢獻、KOL 觀點 |
| 族群 | 上漲族群、下跌族群、族群輪動、題材雷達 |
| 個股 | **多空名單**、重點關注個股、選股深挖、贏家分點、目標價、法說會、財報選股、月營收、營收衰退 |
| 策略 | 產業主線、交易檢討（加密）、因子驗證 |

## 換一台電腦

需要：Node.js 20 以上、Python 3、Git、已登入的 [Claude Code](https://claude.com/claude-code)。macOS 測過；Linux 用到的指令都相容，但還沒有實際跑過。
[Codex CLI](https://github.com/openai/codex) 有登入就會用，沒有也能跑。

```bash
git clone git@github.com:hchs200771/100-up-and-down-stocks.git
cd 100-up-and-down-stocks
npm run doctor    # 檢查環境與資料，只看不改
npm run report    # 自動安裝套件、同步最新資料，再跑完整流程
```

第一次下載約 400 MB，其中 260 MB 是研究用的盤中分鐘線（`data/backtest/intraday-pattern/`）。

跑報告需要的歷史資料都在專案裡，拉下來就有。只有下面這些**不在專案裡，要自己搬**：

| 要搬的東西 | 位置 | 沒搬會怎樣 |
| --- | --- | --- |
| 環境變數 | `.env.local` | `SITE_PASSWORD` 沒設：交易檢討頁沿用上一版。`GROQ_API_KEY` 沒設：沒有字幕的 Podcast、法說會影音不會轉成文字。`KGI_FUT_PDF_PASSWORD` 沒設：讀不到凱基買賣報告書，期貨成交要手動記 |
| 私人持倉與檢討 | `data/trade-discipline.json`、`data/trade-review-latest.json`、`data/holdings-*-latest.json`、`data/position-analysis.json`、`data/audio-private/` | 交易檢討頁不會更新，其他頁面不受影響 |
| 代理的個人 skill 與記憶 | `~/.claude/skills/`、`~/.codex/skills/`、`~/.claude/projects/<專案>/memory/`（`<專案>` 是專案路徑把 `/` 換成 `-`，換路徑要改名） | 持股健檢、記帳等對話流程不記得你的規則 |
| 登入狀態 | Claude Code、Codex、GitHub SSH 金鑰、`gh`、Notion connector、Chrome 的 X 與財報狗 | `npm run doctor` 會檢查前四項 |

### 兩台電腦輪流跑

- 開跑時會先把 GitHub 上的新版本拉下來。連不上網路就用現有資料繼續。
- 如果 GitHub 有新版本，但這台有還沒提交的修改擋住，會停下來並說明怎麼處理，不會拿舊資料蓋掉新資料。
  確定要用現有資料跑：`DAILY_REPORT_SKIP_SYNC=1 npm run report`。
- 同一天在一台跑就好。兩台都跑時，後發佈的會蓋掉先發佈的同名檔案，各自新增的檔案都會保留。

## 多空名單怎麼來

唯一的因子清單在 `scripts/lib/factor-registry.ts`：每個因子的規則、回測數字、下架原因都寫在那裡，網站與報告都讀同一份。
`scripts/lib/factor-board.ts` 用它每天產生名單，`scripts/build-factor-board.ts` 存到 `data/factor-board-latest.json` 與 `data/factor-board-history/`。

- **做多**：股價在月線上、沒有任何「不要買」訊號，而且符合營收核心、營收連三月增、財報驚喜剛公布（5 個交易日內）其中一項。
- **不要買**：營收年減 20% 以上、財報獲利退步最差 20%、合約負債減少最多 20%，中一項就算。
- **操作**：隔天開盤買，單檔最多占資金 10%，同產業最多 2 檔，總檔數受大盤水位限制。收盤跌破成本 10%、出現不要買訊號或抱滿 60 個交易日就賣。

要加新因子：先照 `AGENTS.md` 寫回測並記到因子驗證頁，通過後才改 `factor-registry.ts`。

## 每日流程

`npm run report` 會自動選引擎：本機有登入 `codex` 就用 Codex，沒有就用 Claude Code。
要指定時用 `npm run report:codex`、`npm run report:opus`（同一套流程，Codex 的步驟改由 Claude Opus 做）或 `npm run report:claude`（獨立的 Claude 流程）。

1. **fetch**：抓市場資料，寫入 `data/market-latest.json`。同時平行抓國際行情、信用利差、融資與選擇權、指數貢獻、集保、月營收、財報公告、分點、族群輪動等。
2. **classify**：把漲跌股切成族群任務，`refine-group-tasks.ts` 再用固定規則修正容易誤分的股票。
3. **research**：多個 worker 平行搜尋各族群最近的新聞，寫出族群故事。
4. **finalize**：`build-analysis-skeleton.ts` 先機械合併結果，finalizer 補上產業判斷與盤後總結，寫入 `data/analysis-latest.json` 和 `data/memory/`。
5. **send**：重算多空名單，產生網頁 HTML（不寄信）。
6. **publish**：`publish-github-pages.sh` 組成網站，連同當天的歷史資料一起提交並推上 GitHub。

輔助步驟失敗只會記 warning、略過對應區塊，不會中斷整份報告。

### 中途失敗

直接再跑一次 `npm run report`，會從還沒完成的階段接著跑（6 小時內）。要從指定階段開始：

```bash
CODEX_REPORT_START_STAGE=research npm run report:codex   # Claude 版用 CLAUDE_REPORT_START_STAGE
```

可用的值依序是 `fetch`、`classify`、`research`、`finalize`、`send`、`publish`。要整份重來設 `CODEX_REPORT_FRESH=1`（或 `CLAUDE_REPORT_FRESH=1`）。

### 模型與並行數

| 變數 | 預設值 | 用途 |
| --- | --- | --- |
| `CODEX_CONTROLLER_MODEL`、`CODEX_SUMMARY_MODEL` | `gpt-6.3-astra` | 分類與兩段總結 |
| `CODEX_BRAIN_EFFORT` | `medium` | 分類及總結推理用量 |
| `CLAUDE_FINALIZER_MODEL` | `claude-opus-5-5` | 報告組裝與記憶 |
| `CODEX_GROUP_WORKER_MODEL`、`CODEX_INTL_MODEL`、`CODEX_KOL_MODEL` | `sonnet`、`sonnet`、`haiku` | 族群研究、國際與 KOL 摘要 |
| `REPORT_OPUS_MODEL` | `claude-opus-5-6` | `report:opus` 取代 Codex 的步驟 |
| `CODEX_GROUP_MAX_CONCURRENCY` | `10` | 同時跑幾個 worker |
| `CLAUDE_CONTROLLER_MODEL`、`CLAUDE_GROUP_WORKER_MODEL` | `opus`、`haiku` | 獨立 Claude 流程的分類與族群研究 |

若 Codex 分類失敗，該側沿用規則分類；總結失敗則保留 finalizer 原稿並略過交易重點，log 會標明。

## 常用指令

```bash
npm run doctor           # 檢查環境與資料
npm run report:board     # 只重算多空名單
npm run report:send      # 用現有分析重產網頁 HTML
bash scripts/publish-github-pages.sh   # 組成網站並推上 GitHub
npm run positions        # 分析凱基期貨持倉（見下方）
```

## 執行方式：手動限定

目前不使用 launchd 或其他排程。請在互動式工作階段要求代理「執行每日任務」；代理會執行 `npm run report`、持續顯示各階段 log，並用 Notion connector 完成未出場部位（持有中與待補資料）的最新健檢。
舊的 launchd plist 留在 `scripts/launchd/` 僅供參考。執行 log 在 `data/logs/`。

## 資料檔

這個 repo 是公開的，規則很簡單：公開市場資料全部進版控，私人資料絕不進版控。

| 類別 | 內容 | 換電腦 |
| --- | --- | --- |
| 歷史資料、`*-latest.json`、網站 | 下表列出的資料夾，以及 `data/site/` | 拉下來就有，發佈時自動提交 |
| 私人資料 | 持倉、部位、交易檢討原文、私人語音 | 自己搬，見上面的表 |
| 暫存與快取 | `data/tmp/`、`data/logs/`、`data/cache/`、`data/kol/` | 不用搬，會自動重抓 |
| 研究用原始行情 | `data/backtest/`（約 1.7 GB） | 每日報告用不到，要做回測再重建 |

### 補資料

漏跑幾天時，下次 `npm run report` 會自動補回「官方查得到歷史」的部分。要手動補：

| 資料夾（`data/` 底下） | 內容 | 怎麼補 |
| --- | --- | --- |
| `price-history` | 全市場每日收盤價 | `npm run report:prices`（預設 120 天，`-- --days 400` 補更久） |
| `daily-quotes`、`price-adjustments.json` | 收盤價與成交量、除權息調整 | `bash scripts/update-wide-market-daily.sh`（從上次算到的日子補到今天，至少近 21 天） |
| `revenue-history` | 月營收 | `npx tsx scripts/fetch-monthly-revenue.ts --months 36` |
| `financials-history` | 季報損益 | `npm run report:financials` |
| `contract-liabilities-history` | 季報合約負債 | `python3 scripts/fetch-contract-liabilities.py --due` |
| `margin-history.json`、`market-history.json` | 融資、市場情緒 | `npx tsx scripts/backfill-missed-days.ts` |
| `winner-actions-history` | 贏家分點動作 | `npx tsx scripts/scan-winner-actions.ts --date YYYY-MM-DD` |
| `factor-board-history` | 每日多空名單 | `npm run report:board -- --backfill 20`（補算的不計入上線後成績） |
| `tx-intraday-history` | 台指期 1 分 K | 官方只留 30 天，超過就沒有 |
| `tdcc-history`、`cb-pledge-history` | 集保大戶、董監設質 | 官方只給最新一期，**錯過補不回來** |
| `otc-intraday-history` | 櫃買與加權 1 分鐘走勢 | 官方只給當天，**錯過補不回來** |
| `analysis-history`、`memory`、`theme-radar` | 每日 AI 分析與題材 | **錯過補不回來** |

### 研究資料

只有回測腳本（`scripts/research-*`、`scripts/backtest-*`）需要，依序執行：

```bash
npm run backtest:wide:fetch       # 全市場每日行情
npm run backtest:wide:actions     # 除權息、減資參考價
python3 scripts/fetch-chip-history.py --start 2019-01-01 --end $(date +%F)   # 三大法人與融資
uv run --with numpy python scripts/research-factor-panel.py                 # 整理成研究用面板
```

證交所會限制連續請求，第一次重建很慢；從舊電腦複製 `data/backtest/` 比較快。

## 持倉分析（選用）

凱基官方套件只支援 Windows／Linux，且限台灣 IP、平日 10:00–22:00 連線，所以分成兩段：

1. 在台灣的 Windows／Linux 主機執行 `scripts/kgi/fetch_kgi_positions.py`，產出 `data/kgi-positions.json`（安裝方式與環境變數見檔案開頭說明）。
2. 把檔案放到 Mac 的 `data/` 下，執行 `npm run positions`。

## 選股研究與回測

研究結果包含未改善策略、暫不採用與資料不足的實驗，供後續研究者查閱，避免重複測試或只保留成功案例。

| 研究 | 結論與範圍 | 紀錄 |
| --- | --- | --- |
| 全台股因子掃描（2026-10-03） | 17條固定規則；原研究沒有可靠打敗基準的新條件 | [結論](docs/wide-market-scan-conclusion.md)／[數字](docs/factor-experiments-wide-results.md) |
| 新因子研究（2026-10-05，10-07 補齊行情重跑） | 日間動能、隔夜反轉、組合與大盤殘差代理，持有2／5／20日；補齊行情後配對增益都接近零，不加入正式選股。毛利／總資產尚未測 | [研究判讀](docs/novel-factor-backtest-review.md)／[完整結果](docs/novel-factor-backtest-results.md)／[固定規則](docs/novel-factor-backtest-config.json) |
| 營收衰退放空（2026-10-07） | 單月 YoY ≤ −20% 下月平均跑輸母體 1.22%（t −5.6），前後段與 50M 門檻皆成立；加 MoM 連 3 月衰退更強；股價跌深後大致仍未反映；毛利率單獨很弱。已接入每日流程：子頁 `/revenue-decline.html`（附個股期貨），另有 `/revenue-industry.html` 看產業族群性 | [結論](docs/revenue-short-backtest.md) |
| 法人目標價（2026-10-07） | FactSet 共識空間 ≥ 20% 下月沒有超額（−0.66%，t −1.6，前後段方向相反）；共識下修後 60 日約跑輸 3%（t −2.9），上修不顯著。已接入每日流程：子頁 `/target-price.html`（共識＋個別券商新聞標題），以下修為警訊、不當買進訊號 | [結論](docs/target-price-backtest.md) |
| 週三價平合風險溫度計（2026-10-05，10-07 前瞻檢查） | 2023–2025 高檔訊號有增量，但加盤中振幅控制後不顯著；2026 前瞻幾乎無增量；同星期價平合偏高 2026 仍有 +15pp。最大 OI 區間的位置 2026 反而比同寬置中差 13pp。只當觀察，不用來減碼 | [研究判讀](docs/weekly-straddle-risk-review.md)／[2026 前瞻](docs/weekly-straddle-forward-results.md)／[OI 區間](docs/option-range-review.md)（[2026 前瞻](docs/option-range-forward-results.md)） |
| 選擇權未平倉 P/C 比與外資選擇權部位（2026-10-07） | 主要和當天及過去漲跌同步，2019–2022 沒有預測力；2023 起 P/C 比偏高後 20 日較強（t +3.3），但方向與前期相反且集中在 2024–2025。外資淨部位樣本外失效。只當行情溫度計 | [研究判讀](docs/option-pc-ratio-review.md)／[回測數字](docs/option-pc-ratio-results.md) |

新因子的精簡數字快照保存在 [research/novel-factors/](research/novel-factors/)（依執行日期命名，10-05 為有行情缺口的首輪），隨專案提供；逐期持倉與原始行情在被忽略的 `data/backtest/`，換機後需另外準備。重跑方式與資料需求見研究判讀。「暫不採用」代表本次規格沒有足夠支持，並不代表所有版本都已被證明無效；尚未回測的項目另列資料缺口。

## 開發

```bash
npm test         # 單元測試（node:test）
npm run lint     # TypeScript 型別檢查
```

提交前檢查金鑰：先安裝 [gitleaks](https://github.com/gitleaks/gitleaks)，再於每台電腦執行一次下面的指令。之後每次提交（包含每日報告的自動發布）都會先掃描，發現疑似金鑰就擋下。

```bash
git config core.hooksPath .githooks
```

相關文件：

- `AGENTS.md`：給 AI 代理的任務對照（改分類、改 prompt、改報告格式要先看哪些檔）
- `docs/multifactor-roadmap.md`：多因子選股的回測與改版路線圖
- `scripts/prompts/`：controller、worker、finalizer 的 prompt
- `.claude/skills/`：Claude Code 手動流程（`daily-stock-report`）與維護說明（`stock-report-maintenance`）
- `docs/wide-market-scan-conclusion.md`：全台股因子掃描的結論（17 條規則、81 個窗口）
- [新因子研究判讀](docs/novel-factor-backtest-review.md)：包含沒有改善的結果、限制、尚未測的項目與重跑方式

## 版權與聯絡

本站與本專案原創之文字、圖表與編排，未經同意禁止轉載、公開傳輸，歡迎分享連結。引用之新聞標題、公司公告及第三方觀點，權利屬原權利人所有。權利人如有疑慮，請來信 maxdoit@muse.ai，將儘速處理。內容僅供參考，不構成投資建議。

網站頁尾的同一段聲明在 `scripts/lib/site-notice.ts`，發布時自動放進每一頁。
