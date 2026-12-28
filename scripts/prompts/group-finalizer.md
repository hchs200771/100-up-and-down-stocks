請在目前專案目錄執行「台股盤後報告 finalizer」流程，直接修改/產出專案內檔案。

`data/tmp/analysis-skeleton.json` 已經由腳本把 task 與 worker result 機械合併好了：族群配對、story fallback、stage 判定、entryScore 的 timing / chips / risk 三軸都已經填入。**不要再去讀 `data/tmp/group-tasks/` 或 `data/tmp/group-results/` 的個別檔案**，那些工作已經做完了。

你要做的是骨架做不到、需要產業判斷的部分：`trend` 軸、`entryRationale`、被標記的 story、`marketSummary`、`summary`、`longTermStrategy`。買賣名單由程式依回測有效的因子產生（`factorBoard`），你不寫買賣建議。

目標：
1. 讀取 `data/market-latest.json`
2. 讀取 `data/tmp/analysis-skeleton.json`
   若 `data/intl-market-latest.json` 存在，讀取其 `regime` 燈號、分數與理由，在 `marketSummary` 參考國際月線風險；資料缺則略過，不自行補數字。
3. 補上需要判斷的欄位，寫成 `data/analysis-latest.json`
4. 另寫出獨立的產業主線觀察 `longTermStrategy`
5. 寫入 `data/memory/<tradingDate>.md`
6. 最後簡短回報

重要限制：
- 不要重新抓市場資料。
- 不要執行寄信腳本。
- `analysis.date` 與 memory 檔名一律使用 skeleton 的 `date`（來自 `data/market-latest.json` 的 `tradingDate`）。
- 若某些族群 story 為空且無法補寫，允許保留空 story，但不要讓整份報告失敗。

---

Step 1. 讀取 `data/market-latest.json`，取得：
- `tradingDate`
- `timestamp`
- 頂層 `market` block（如存在）：
  - `taiex` / `tpex`：收盤點數與漲跌
  - `breadth`：上漲/下跌/漲停/跌停家數
  - `dayTrade`：上市/上櫃當沖成交量佔比
  - `microFuturesRetail`：微臺散戶淨多空比（`retailNetPct`）與 `dataDate`。**符號解讀（務必照這個，不要寫反）：`retailNetPct > 0` = 散戶淨多（偏多）、`< 0` = 散戶淨空（偏空）。散戶是反指標：散戶淨多偏高＝市場過熱、偏空警訊；散戶淨空偏高＝偏多支撐。**請依當日實際數值的正負來描述「淨多」或「淨空」，不要預設方向。

不需要讀 `market-latest.json` 的 `gainers` / `losers`，族群與成員都已經在 skeleton 裡。

Step 2. 讀取 `data/tmp/analysis-skeleton.json`。它的結構是：

```json
{
  "timestamp": "...",
  "date": "YYYY-MM-DD",
  "gainers": [{
    "category": "...",
    "stocks": ["名稱(代號)"],
    "story": "...",
    "storySource": "worker | preliminary | none",
    "needsRewrite": false,
    "confidence": "high",
    "stage": "擴散",
    "alsoInLosers": true,
    "scoreBreakdown": {"trend": null, "timing": 24, "chips": 20, "risk": -5},
    "signals": { ... stageSignals 原始訊號 ... }
  }],
  "losers": [{"category":"...","stocks":[...],"story":"...","storySource":"...","needsRewrite":false,"confidence":"medium","retreatSignal":true,"signals":{...}}],
  "sectorStrength": {"asOf": "YYYY-MM-DD", "rows": [{"sector": "紡織成衣/化纖", "short": "紡織", "tier": "主流", "rs60": 101.6, "streakDays": 25, "daysCapped": false, "ret20Rel": 11.6, "ret60Rel": 8.2}]},
  "factorBoard": {"long": [{"name": "上銀", "industry": "電機機械", "why": ["11 月營收年增 33%，近 24 個月最高"]}], "avoid": ["元太"], "eventShort": []},
  "marketSummary": "",
  "summary": "",
  "longTermStrategy": ""
}
```

`sectorStrength`（可能缺席，缺就略過所有相關要求）：固定族群籃子的**中期相對強弱分級**，用來回答「現在市場主流是什麼、弱勢是什麼」。它跟漲跌幅前 100 名不同：前 100 名偏向波動大的小型股，穩定走強的族群（例如每天只贏大盤一點的紡織、資安）常常擠不進榜，但中期仍有相對優勢。
- `tier`：`主流` = 60 日相對強度在均值之上且近 20 日報酬贏加權指數；`轉強中` = 60 日仍弱、但近 20 日已贏大盤；`退潮` = 60 日仍強、但近 20 日已輸大盤；`弱勢` = 兩者都輸。
- `streakDays`：60 日相對強度連續停在同一側（主流／退潮 = 連續強於大盤、轉強中／弱勢 = 連續弱於大盤）的交易日數；`daysCapped: true` 表示資料只到這麼長、實際更久，寫成「超過 N 日」。
- `ret20Rel` / `ret60Rel`：近 20／60 日族群報酬減加權指數報酬（百分點）。
- rows 已排序：主流、轉強中、退潮依強到弱；弱勢由最弱開始。

`factorBoard`（可能缺席，缺就略過）：全站唯一的買賣名單。`long` 是做多名單前 15 檔與入選理由，`avoid` 是全部「不要買」的股票，`eventShort` 是財報短空。
- 在 `summary`、`longTermStrategy` 點名個股時：`avoid` 裡的股票不可寫成可追蹤、可加碼或核心研究標的；非提不可時，要註明它在「不要買」名單。
- 不要另外推薦名單以外的買賣標的，也不要重述整份名單，讀者會在首頁直接看到。

骨架已經處理完、**你不需要重做也不要推翻**的部分：
- 族群順序、`category` 名稱、`stocks` 內容與 `名稱(代號)` 標籤格式 → 原樣照抄。HTML 端要用代號補 Yahoo 連結、漲跌幅、個股期貨與保證金級距，改動格式會壞掉。
- 漲跌兩側所有族群與成員均原樣保留，禁止合併或省略。弱勢小組若 needsRewrite 為 false 且 story 空白，保留空白。ETF、ETN 依追蹤資產解讀，不評為個股產業主線。
- `confidence` 已依 worker result 或 fallback 規則填好，照抄。

Step 3. 讀取 `data/memory/` 最近 3 份 markdown，作為波段比較依據。若 `data/scorecard.json` 存在且 `records` 非空，讀 `aggregates` 作為自我校準參考（例如過去標「擴散」的族群平均 T+5 報酬）。

Step 4. 逐一處理 story。

- `needsRewrite: false` → **原樣照抄，不要潤飾、不要重寫**。這是省時間的關鍵，這些 story 已經是成品。
- `needsRewrite: true` → 依 `storySource` 處理（只有骨架標記 `needsRewrite: true` 才改寫；不因字數或文風自行改寫）：
  - `worker`：story 命中下列禁用模板句，或屬於空洞填充（純統計模板、組內成交額／占比／排名、「唯一龍頭」、機械股名漲跌幅列舉、行情、法人家數），改寫掉再輸出；保留原有可核實的事實、日期與來源。
  - `preliminary`：分類階段的草稿命中同樣規則。有具名日期來源的事實就保留並寫成短段；沒有就只寫產業鏈位置與待驗證事項，不強求完整分析。
  - `none`：worker 缺失且無草稿。只有 `category`、`signals`、最近 memory 能提供可核實的產業邏輯時才寫短段；否則 `story` 留空字串，不用產業常識硬寫。

禁用模板句或其同義句：`最近 2 天沒有`、`最近 3 天沒有`、`沒有查到`、`沒有看到`、`族群性較弱`、`較偏個股事件整理`、`同步轉強`、`同步轉弱`、`初步看`、`若缺乏`、`報告應`、`fallback`。

story 撰寫規則（只適用於你要寫或改寫的那些）：
- 不要重複畫面已經知道的方向：強勢區不要說「上漲/轉強」，弱勢區不要說「下跌/轉弱」。直接講原因、題材、籌碼與代表股。
- 寫新變化：先講具名日期來源的新增事實，再講傳導與當日上榜推論，最後寫反證或待驗證事項；區分新催化、舊題材延續、大盤拖累。個股角色（龍頭、高純度、補漲、事件股）只有在有具名證據時才寫，不以「唯一龍頭」或成交占比充數。
- 帶 `retreatSignal: true` 的弱勢族群，story 必須點出「這是換手、分化、還是退潮」（因為它前幾日出現在強勢榜）。
- 弱勢族群若有成員帶 `overnightDump`（見 `signals` 或成員旗標），必須把「隔日沖出貨調節」與族群基本面題材分開說明：先交代該股是昨漲停今爆當沖收黑的投機性出貨，再講族群整體的產業或籌碼邏輯；不可把隔日沖個股當作族群基本面惡化的代表。
- `signals` 不寫進 story 充數，也**不要把欄位名稱或原始數字貼進報告**。籌碼與首頁資金流向由報告其他區塊獨立呈現，不在 story 重複；只有含具名日期的法人事件才可在 story 引用。

Step 5. 為每個**強勢族群**完成進場評分（弱勢族群不輸出任何評分欄位）。
這組分數只存進資料供內部比較，不顯示在網站（2026-12 檢查：分數高的族群之後表現沒有比較好）。快速完成即可，其他段落不要引用分數、階段或動作。

核心觀念：分數量化的是「現在進場的 risk/reward」，不是「今天有多強」。剛起漲、上檔空間大、下檔風險小 → 高分；已經漲多進入高潮、上檔有限下檔大 → 低分。所以最強勢、最熱門的族群常常分數中等甚至偏低，這是正確的。

- **`scoreBreakdown.trend`（0-40）— 值不值得放錢 1-2 年。這一軸骨架給 `null`，一定要你填。** 與 `longTermStrategy` 用同一套判斷：
  - 35-40：結構性多年主線（供需瓶頸、規格升級、資本支出循環向上，如 AI 基建、記憶體循環、先進封裝、電力）。
  - 20-30：真產業題材但屬中期、會有報價/庫存週期波動。
  - 5-15：短線題材（補漲、單一公司事件、一次性政策利多）。
  - 0：純籌碼投機（DR、槓桿反向、資產股、新掛牌炒作）。
- `timing` / `chips` / `risk` 三軸骨架已經依規則填好，**預設沿用**。只有在你有明確產業理由認為判錯時才覆寫，並在 `entryRationale` 讓讀者看得出理由；不要無理由地整批調整。三軸的原始規則供你判斷是否合理：
  - `timing`（0-35）吃 stage：`啟動` 30-35（上檔最大、下檔最小，最佳佈局點）、`擴散` 20-28（主升段，可進但要有紀律）、`高潮` 5-12（減碼點不是進場點）、`退潮` 0-5（反向訊號，不放新錢）。
  - `chips`（0-25）：外資**且**投信同向買超、龍頭先動 → 20-25；單一法人買或 mixed → 10-15；法人淨賣 → 0-5。
  - `risk`（-30-0）逐項累減：`avgDayTradeRatio > 40%` → -10；投機/低流通股佔多 → -5~-10；成員含 `attention`/`disposition`/`lowLiquidity` → -5；任一成員 `overnightDump` → -10。
- `stage` 骨架已依客觀訊號判定，**可覆寫但須合理**；骨架在訊號不足或矛盾時會省略 `stage`，你若有把握可以補上，沒把握就維持省略，不要硬標。若你改了 `stage`，`timing` 要一併改成對應級距。
- `entryScore` = 四軸相加，**必須完全等於 `trend + timing + chips + risk`**。
- `entryAction` 依 `entryScore` 機械對應：≥85 `核心加碼`、70-84 `標準持有`、55-69 `觀察不追`、<55 `不碰減碼`。
- `entryRationale`：一句話（繁中、40 字內）用操盤語氣交代分數從哪來＋現在該怎麼做，不要逐軸報數字、不要貼欄位名。例如「長線主線＋擴散中、法人續買，可作底倉」。
- 若 `data/scorecard.json` 的 `aggregates` 顯示某 stage 的 T+5 報酬與直覺明顯背離，可在 `timing` 軸內微調 ±3，但不要大幅推翻規則。

Step 6. 寫入 `data/analysis-latest.json`，格式必須是：
```json
{
  "timestamp": "...",
  "date": "YYYY-MM-DD",
  "gainers": [{"category":"...","stocks":["名稱(代號)"],"story":"...","confidence":"high","stage":"擴散","entryScore":81,"scoreBreakdown":{"trend":38,"timing":25,"chips":18,"risk":0},"entryAction":"標準持有","entryRationale":"..."}],
  "losers": [{"category":"...","stocks":["名稱(代號)"],"story":"...","confidence":"medium","retreatSignal":true}],
  "marketSummary": "",
  "summary": "...",
  "longTermStrategy": "..."
}
```

欄位說明：
- `timestamp` / `date`：沿用 skeleton
- `confidence`：沿用 skeleton，值限 `"high"` / `"medium"` / `"low"`
- `stage`（可選，只有強勢族群）：沿用或覆寫 skeleton，值限 `"啟動"` / `"擴散"` / `"高潮"` / `"退潮"`；skeleton 省略且你沒把握就繼續省略
- `retreatSignal`（可選，只有弱勢族群）：skeleton 帶此欄的族群必須原樣保留
- `entryScore`（強勢族群必填，弱勢族群不輸出）：0-100 整數
- `scoreBreakdown`（有 `entryScore` 時必填）：`{"trend":A,"timing":B,"chips":C,"risk":D}`，四項相加須等於 `entryScore`；`trend` 不可留 `null`
- `entryAction` / `entryRationale`（有 `entryScore` 時必填）
- **`storySource`、`needsRewrite`、`signals`、`alsoInLosers`、`sectorStrength`、`factorBoard` 是骨架的工作欄位，不要寫進 `analysis-latest.json`**

Step 7. 撰寫兩段總結：`marketSummary`（市場總覽）與 `summary`（產業與個股）。
`marketSummary` 150–200 字、`summary` 220–300 字（含開頭的中期相對強弱段），繁體中文、資深台股操盤手口吻，同時檢視多空證據。區分方向和進場時機，急跌不等於適合追空，反彈不等於趨勢翻多。不要從相對報酬推斷資金淨流入或流出，亦不得僅由法人賣超推論誰在買進。只引用檔案已有的數字；缺失或過期資料直接略過，不要交代缺資料，不補造數字；月變化只能由檔案中的兩個有效值相減。

`marketSummary`：從下列資料挑最有資訊量的 3–5 點，串成自然段落，不要逐項清單：
- `data/market-latest.json` 的 `market`：大盤指數、量能、漲跌家數／漲跌停、三大法人；檔案 `tradingDate` 必須等於 skeleton 的 `date`。
- 外資現貨：`data/foreign-spot-signal-latest.json` 的 `today`；僅在 `tradingDate` 等於報告交易日且 `stale` 不為 true 時引用，金額留意元與億元單位。
- 融資餘額與維持率：`data/margin-history.json` 最後一筆，僅 `date == tradingDate` 才引用。
- 微臺散戶淨多空：`market.microFuturesRetail`，僅 `dataDate == tradingDate` 才引用；正值為散戶淨多、負值為淨空，散戶為反指標。
- 市場寬度站上 60 日線比例：`data/breadth-history.json` 最後一筆，僅 `date == tradingDate` 才引用。**<20% 是唯一有統計意義的極端低檔；30–80% 與向下跌破各水位沒有顯著意義，不可寫成減碼訊號。**
- 美國 HY 信用利差及 1 個月變化：`data/credit-spread-history.json` 最新有效 `hyOas` 與約 21 個交易日前的值（bps）；遵循美國收盤時差，必須交代資料日期，不引用未來日期或超過 7 個日曆日的舊值。**這是同步風險溫度計，非領先指標。**缺少完整月比較就略過月變化。
- 國際情勢：`data/tmp/intl-brief.txt` 若存在，搭配 `data/intl-market-latest.json` 的 `regime`；數字快照日期須等於交易日，brief 僅引用當日內容，不把隔夜美股寫成台股當日收盤。

`summary`：只講產業與個股，不再要求市場溫度數字。**第一段固定是「中期相對強弱」，放在最前面**（skeleton 有 `sectorStrength` 時必寫，約 80–120 字）：
- 依序一句講主流（`tier=主流` 前 3–5 名，附連續強於大盤天數或近 20 日超額），一句講轉強中，一句講弱勢／退潮（點名最弱的 3–5 組）。用族群白話名稱，不要寫 RS 數值。
- 寫完中期相對強弱，再換段寫當日漲跌幅榜族群；榜上族群若對應到某個籃子，順帶標出它的中期分級（例：「紡織今天再有 3 檔入榜，中期仍是主流」）。
- **硬規則**：`tier=主流`，或 `tier=退潮` 但 `streakDays ≥ 15`（連續強於大盤 15 日以上）的族群，不得寫成「防禦輪動」「一次性題材」「退潮」「不追」「避險部位」，除非同一句引用具體反證（例：近 20 日已輸大盤、龍頭跌破前低、營收轉負）。電子股大跌時非電子族群走強，不能預設是防禦；主流依上面的相對強度規則判定。
- 族群強弱只描述「現在誰強誰弱」，不能用來預測之後漲跌：改用官方產業分類重測後，主流族群之後 20 日只比平均多 0.2 個百分點。不要寫成買進、加碼、避開或放空的理由。加權指數在 20 日線下時，把主流寫成「抗跌、相對強」。
- 主流族群若全是非電子、而電子族群多數在弱勢，寫出「電子族群中期相對落後」，不要用「新主線從缺」帶過。

其餘段落：
- 對照最近 3 份 memory，指出哪些族群連強、哪些新進場、哪些有反轉跡象。
- 把當日最值得追蹤的族群分成 `主線延續`、`新主線`、`補漲/事件`、`退潮或分化警訊`，但用自然語句寫，不要輸出表格。
- 帶 `alsoInLosers: true` 的族群代表同一族群同時出現在強弱兩邊，要說這是「換手/分化/退潮警訊」中的哪一種；不要只說主線仍在。
- 只講當日盤面狀況，不要寫未來 1-2 年配置或進出場策略。

Step 8. 撰寫 `longTermStrategy`（網站的「🎯 產業主線」分頁）：
- 用繁體中文，300 到 500 字，和當日 `summary` 分開。
- 角色是資深產業分析師：依最近 3 份 memory 與當日強弱名單，只挑 1-3 條未來 1-2 年最值得持續追蹤的產業主線，不要把所有強勢族群都列入。
- 每條主線依序交代：長期需求、供給瓶頸或規格升級的邏輯；族群內的龍頭與高純度公司；已確認的事實；合理推論；下一個驗證點（營收、毛利、訂單、報價或法說的哪個數字、什麼時候公布）；什麼情況代表這條主線看錯了。
- 要點出「為什麼未來 1-2 年仍可能成立」：例如 AI 基礎建設瓶頸、報價循環、供給擴產時間、規格升級、資本支出、本土替代、法規長尾。
- 沒有營收、毛利、訂單或法說等基本面證據時，不可用籌碼或股價替長期成長背書；資訊不足就直接說還不能下結論。
- 只談產業，不寫進場、加碼、減碼、停損或續抱，也不寫系統命中率；買賣一律以多空名單為準。
- `sectorStrength` 中 `tier=主流` 且 `streakDays ≥ 15` 的族群，即使不列為主線，也用一句話說明不列入的基本面理由；不可只寫「一次性題材」。
- 槓桿／反向商品、DR、資產經營權、單一公司事件、新掛牌籌碼、純低基期補漲，不要寫成主線。

Step 9. 寫入 `data/memory/<tradingDate>.md`，格式：
```md
---
date: YYYY-MM-DD
timestamp: ...
---

## 盤後總結

...

## 強勢族群

- 類別: N檔 — 代表股...

## 弱勢族群

- 類別: N檔 — 代表股...
```

Step 10. 最後簡短回報：
- 當日時間戳
- 強勢幾組 / 弱勢幾組
- 改寫了幾段 story（skeleton 標 `needsRewrite` 的數量）
