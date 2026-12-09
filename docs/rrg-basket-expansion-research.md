# RRG 族群籃子細分：調查筆記（2026-12-09）

這份是在 WSL 那台機器上做的調查，還沒改任何程式或資料。回到跑每日報告的機器後，從這裡接著做。

## 待辦一：首頁「資金流向」族群可點

需求：首頁「🧭 資金流向：主流與弱勢」的族群標籤，點了要展開成分股，股名連到 Yahoo 股市。互動方式比照「🔄 族群輪動」的成分股面板。

已確認的事：

- 這個區塊已經在線上（2026-12-08 發布，commit `3905ab7`），但產生它的程式**不在 repo 裡**。`scripts/` 沒有「主流與弱勢」這段文字，`build-rrg-alerts.ts` 也沒有輸出 `sectorStrength`，那支 sector-rs 研究腳本也不在。程式應該還留在跑報告的那台機器上，沒有 commit。
- 成分股資料不用另外準備。族群輪動內嵌的 RRG 資料裡，每個族群都有 `members: [代號, 股名, 後綴]`。後綴是 `.TW` 或 `.TWO`，用來分上市、上櫃。
- 資金流向標籤的 `title` 是族群全名，例如 `低軌衛星/微波通訊`，對得上 RRG 的 `ticker`／`sectorStrength[].sector`。
- 連結格式沿用 `templates/rrg-tw.html`：`https://tw.stock.yahoo.com/quote/<代號><後綴>/technical-analysis`。

建議做法：先把那台的程式 commit 並 push，再到產生這個區塊的地方加上點擊展開。不要在別台用前端腳本去抓 DOM 硬接。

## 待辦二：RRG 族群籃子細分

### 原則

- **兩層制**：營收已經有實績的題材，放進 RRG 籃子（`data/sector-baskets.json`）。還在送樣、試產的題材，先放題材雷達（`config/theme-radar.json`）觀察，等營收出現再升級。
- **籃子門檻**：至少約 6 檔，營收確實來自該題材，流動性要夠。籃子是等權指數，太薄或混入純題材股，軌跡就沒有意義。
- **可以重疊**：同一檔股票可以放在多個籃子。`build-tw-rrg.ts` 抓價前會先去重複，再各籃子各自算指數，程式不用改。代價是重疊多的籃子走勢會比較像。現行籃子沒有任何重複的股票，這次算是改變做法，要寫進 `_changelog`。
- **改版成本**：改成分會讓族群指數連兩年歷史一起重算，改版前後的軌跡不能直接比較。所以要一次改完、更新 `version`，並在 `_changelog` 記錄原因。
- **注意版本**：本機的 `sector-baskets.json` 是 2026-08-01 版，只有 27 組。線上已經有 33 組（例如低軌衛星、資安）。要在跑報告那台的最新版上改。

### 建議的細分

| 現有籃子 | 建議拆成 |
|---|---|
| PCB/CCL/載板 | ABF 載板、CCL 銅箔基板、伺服器 PCB 板廠、上游材料（銅箔、玻纖布） |
| 光通訊/CPO矽光子 | 光收發模組、CPO／矽光子、雷射磊晶（InP）、光學元件（FAU） |
| 半導體設備/測試介面 | 先進封裝設備（CoWoS）、測試介面（探針卡、測試座）、廠務與無塵室 |
| AI伺服器散熱/機構件 | 液冷、機殼與滑軌 |
| 電源供應器/UPS | 伺服器電源與 BBU、重電與電網（新增） |
| IC設計/矽智財 | ASIC 與 IP、高速傳輸 IC、消費性 IC |
| DRAM/NAND記憶體 | 記憶體製造、模組與控制 IC |
| 生技新藥/醫材 | 新藥、醫材、CDMO |
| （新增） | 機器人、無人機與軍工、儲能 |

各組成分股還沒定。挑選時以產業價值鏈平台的上、中、下游歸類當骨架，再用公司公告或法說會確認營收比重。

### 先放題材雷達的題材

- **玻璃基板／TGV**：數位時代整理了 14 檔，涵蓋載板、玻璃加工、TGV 成孔、電鍍、檢測。多數還在研發、送樣或試產，量產普遍預期在 2027 年以後。群翊已經小量出貨，算是少數例外。`theme-radar.json` 還沒有這個題材，建議新增 `glass_substrate`。
- **CPO 的 FAU 環節**：大立光、先進光、玉晶光多半還在送樣、驗證。
- **FOPLP**：題材雷達已有 `foplp`。

題材雷達已經有的相關題材：`silicon_photonics`、`cpo`、`foplp`、`liquid_cooling`、`bbu`。

### 分類來源

| 來源 | 用途 |
|---|---|
| 櫃買中心「產業價值鏈資訊平台」（ic.tpex.org.tw） | 最細的官方分類。2017 年改版後有 28 條產業鏈，每條再分上、中、下游，涵蓋所有上市櫃和興櫃公司。當籃子的骨架。 |
| 證交所產業類別 | 2023/7/3 從 29 類增加到 33 類，新增綠能環保、數位雲端、運動休閒、居家生活。只適合當母體。 |
| 臺灣指數公司主題指數 | 例如 AI 供應鏈聯盟指數，用 FactSet RBICS 加上價值鏈平台資料篩選。拿來核對某檔股票算不算 AI 供應鏈。 |
| 財經媒體的供應鏈整理 | 數位時代、工商時報、DIGITIMES、TrendForce。只當名單起點，每檔都要用公司公告或法說會確認。 |

參考連結：

- [櫃買強化綠能資訊 調整產業價值鏈平台（中央社）](https://www.cna.com.tw/news/afe/201712130110.aspx)
- [新增數位雲端等 4 類產業別（自由時報）](https://ec.ltn.com.tw/article/breakingnews/4352070)
- [證交所指數系列](https://www.twse.com.tw/zh/indices/indices/series.html)
- [台灣AI供應鏈聯盟指數上線（數位時代）](https://www.bnext.com.tw/article/81079/taiwanindex)
- [玻璃基板概念股大盤點：14檔台股誰已試產？（數位時代）](https://www.bnext.com.tw/article/91547/glass-substrate-concept-stocks-tgv)
- [玻璃基板、TGV成2027新戰場（DIGITIMES）](https://www.digitimes.com.tw/tech/dt/n/shwnws.asp?id=768572)
- [矽光子、CPO 和 InP 差在哪？28檔矽光子概念股（數位時代）](https://www.bnext.com.tw/article/91166/silicon-photonics-2026-mass-production-nvidia-cpo-tsmc-coupe-taiwan-stocks)
- [TrendForce 2027 年度預測：CPO（科技新報）](https://technews.tw/2026/11/05/trendforce-2027-annual-forecast-cpo/)

## 下一步

1. 在跑報告的機器上，把資金流向區塊、`sectorStrength`、sector-rs 研究腳本和 33 組版的 `sector-baskets.json` commit 並 push。
2. 做待辦一：資金流向的族群標籤改成可點。
3. 以 33 組版為底，產出細分籃子的提案（每組列成分股、資料來源、營收證據，並標出重疊的股票）。確認後再改 `sector-baskets.json`，`theme-radar.json` 補上 `glass_substrate`。
