import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONTRACTS, COT_CONTRACTS, COT_ZONES, WATCH_LEVEL_LABELS, type CotPosition, type Source, type WatchSnapshot } from "./hedge-fund-watch";
import { renderSubpageNav } from "./nav";

const FILE = "hedge-fund-watch.html";
const CRASH_LINK = "factor-lab.html#2026-11-22-crash-warning";
const COT_LINK = "factor-lab.html#2026-11-22-cot-leveraged-funds";
const MISSING = "<p>回測結果未找到</p>";
const UNAVAILABLE = "<p class='note'>今日未取得</p>";
const MARKETS = { TAIEX: "台灣加權指數", SPX: "標普 500", NDX: "那斯達克 100" };
const esc = (value: string) => String(value).replace(/[&<>"']/g, (ch) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const number = (value: number | null | undefined, digits = 1) =>
  Number.isFinite(value) ? value.toFixed(digits).replace("-", "−") : "—";
const pct = (value: number | null | undefined, digits = 1) =>
  Number.isFinite(value) ? `${number(value, digits)}%` : "—";
const fraction = (value: number | null | undefined) => Number.isFinite(value) ? pct(value * 100) : "—";
const rank = (value: number | null) => value === null ? "—" : `第 ${number(value)} 百分位`;

interface Metric { n: number; denominator: number; rate: number | null; randomMean: number | null }
interface CrashThreshold {
  metrics: { hit60: Metric; prePeak60: Metric; precision60: Metric };
  falseAlarmRate: number | null;
}
interface Episode {
  peak: string;
  trough: string;
  drawdownPct: number;
  countedCrossingsInWindow: Record<string, string[]>;
  alarms: Record<string, { beforePeak60: string[]; peakThroughTrough: string[] }>;
}
interface CrashMarket {
  unconditionalWithin60: Record<string, { days: number; crossingWithin60: number; rate: number }>;
  signals: Record<string, { periods: Record<string, { thresholds: Record<string, CrashThreshold> }> }>;
  episodes: Record<string, Episode>;
}
interface CrashResults {
  lastIndexClose: string;
  markets: Record<"TAIEX" | "SPX", CrashMarket>;
  multipleComparisons: { primaryTests: number; primaryTestsHolmPAtMost05: number };
}
interface CotTest {
  contract: keyof typeof COT_CONTRACTS;
  market: keyof typeof MARKETS;
  days: number;
  signal: keyof typeof COT_ZONES;
  periods: { full: { n: number; meanPct: number; baselineMeanPct: number; excessPp: number; excessCI95Pp: [number, number] } };
  bonferroniP: number;
  survives: boolean;
}
interface CotResults {
  asof: string;
  contracts: { ES: { netShortWeekPct: number; reports: number } };
  tables: CotTest[];
}

function readResults<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function stale<T extends { date: string }>(source: Source<T>): string {
  return source.stale && source.value
    ? `<p class="note">今日未取得最新資料，沿用 ${esc(source.value.date)} 的數值。</p>` : "";
}

function metric(value: Metric): string {
  return `${fraction(value.rate)}（${value.n}／${value.denominator} 次），隨機平均 ${fraction(value.randomMean)}`;
}

function crashMetrics(result: CrashThreshold, market?: CrashMarket) {
  const { hit60, prePeak60, precision60 } = result.metrics;
  const baseline = market?.unconditionalWithin60["10"];
  return `<ul>
<li>跌破前 60 個交易日內命中率 ${metric(hit60)}。</li>
<li>同一觀察窗且警報早於高點的命中率 ${metric(prePeak60)}。</li>
<li>警報後 60 個交易日內精確率 ${metric(precision60)}。假警報率 ${fraction(result.falseAlarmRate)}（${precision60.denominator - precision60.n}／${precision60.denominator} 次）。</li>
${baseline ? `<li>從任一可完整追蹤的交易日起算，接下來 60 個交易日內首次跌破 10% 的基準機率是 ${fraction(baseline.rate)}（${baseline.crossingWithin60}／${baseline.days.toLocaleString("en-US")} 個交易日）。</li>` : ""}
</ul>`;
}

function renderMomentumBacktest(crash: CrashResults | null) {
  if (!crash) return MISSING;
  const { primaryTests, primaryTestsHolmPAtMost05 } = crash.multipleComparisons;
  const tw = crash.markets.TAIEX.signals.MTUM.periods;
  const early = tw["2005–2015"].thresholds["10"].metrics.precision60;
  const late = tw["2016–ASOF"].thresholds["10"].metrics.precision60;
  return `<p>回測到 ${esc(crash.lastIndexClose)} 收盤。以下「跌破」指從該輪最高收盤起第一次回撤達 10%。隨機比較保留警報次數與最短間隔，在同一批可用日期重新抽取警報日。</p>
<div class="grid">${(["TAIEX", "SPX"] as const).map((name) => {
    const market = crash.markets[name];
    return `<section class="inset"><h4>${MARKETS[name]}</h4>${crashMetrics(market.signals.MTUM.periods.all.thresholds["10"], market)}</section>`;
  }).join("")}</div>
<p>全期 ${primaryTests} 項主要比較中，Holm 校正後 ${primaryTestsHolmPAtMost05} 項過關。把台股樣本分開看，2005–2015 年精確率 ${metric(early)}。2016 年到樣本結束為 ${metric(late)}。兩段相對隨機的表現不同，前段警報也少。<a href="${CRASH_LINK}">完整回測及比較方法</a></p>`;
}

function renderCases(crash: CrashResults | null) {
  if (!crash) return MISSING;
  const us = crash.markets.SPX.episodes;
  const tw = crash.markets.TAIEX.episodes;
  const drawdown = (episode: Episode) => `${esc(episode.peak)} 高點到 ${esc(episode.trough)} 低點的收盤跌幅為 ${pct(Math.abs(episode.drawdownPct))}`;
  const before = (episode: Episode, signal: string) => esc(episode.alarms[signal].beforePeak60.at(-1) ?? "—");
  const during = (episode: Episode, signal: string) => esc(episode.alarms[signal].peakThroughTrough[0] ?? "—");
  const cross = (episode: Episode, depth: string) => esc(episode.countedCrossingsInWindow[depth]?.[0] ?? "—");
  const july = "2024-07/08";
  const spring = "2025-02/04";
  const recent = "latestRunningPeak5";
  return `<ul>
<li><strong>2024 年 7–8 月。</strong>標普 500 從 ${drawdown(us[july])}，未達 10%。台股從 ${drawdown(tw[july])}，在 ${cross(tw[july], "10")} 首次跌破 10%。台股 MTUM／SPY 早在 ${before(tw[july], "MTUM")} 亮燈，UMD 5 日警報到高點後的 ${during(tw[july], "UMD5")} 才出現。</li>
<li><strong>2025 年 2–4 月。</strong>標普 500 從 ${drawdown(us[spring])}，在 ${cross(us[spring], "10")} 首次跌破 10%。NQ 極端偏空於 ${before(us[spring], "NQ_short")} 亮燈，早於高點。MTUM／SPY 與 UMD 5 日警報都在高點後的 ${during(us[spring], "MTUM")} 才出現。台股這段的波段跌幅為 ${pct(Math.abs(tw[spring].drawdownPct))}，仍屬 2024 年高點以來同一輪下跌，直到 ${cross(tw[spring], "20")} 才首次從該輪高點回撤達 20%。</li>
<li><strong>2026 年 10–11 月。</strong>兩市高點同為 ${esc(us[recent].peak)}。標普 500 至 ${cross(us[recent], "10")} 首次回撤達 10%，樣本末跌幅為 ${pct(Math.abs(us[recent].drawdownPct))}。在跌破前 60 個交易日內，MTUM／SPY 和 NQ 極端偏多分別在高點後的 ${during(us[recent], "MTUM")}、${during(us[recent], "NQ_long")} 才亮燈。台股在 ${cross(tw[recent], "10")} 首次跌破 10%，${cross(tw[recent], "20")} 首次跌破 20%，樣本末跌幅為 ${pct(Math.abs(tw[recent].drawdownPct))}。台股 MTUM／SPY 曾在高點前的 ${before(tw[recent], "MTUM")} 亮燈。台股後續從 ${drawdown(tw.latestLocalSwing5)}，這段波段內各訊號都沒有新警報。</li>
</ul>`;
}

function sparkline(position: CotPosition, contract: string) {
  const values = position.history;
  if (values.length < 2) return "";
  const first = Date.parse(values[0].date);
  const span = Date.parse(values.at(-1).date) - first;
  const points = values.map(({ date, percentile }) =>
    `${((Date.parse(date) - first) / span * 300).toFixed(1)},${(52 - percentile / 2).toFixed(1)}`).join(" ");
  return `<figure><svg viewBox="0 0 300 54" role="img" aria-label="${contract} 近三年淨部位百分位走勢，虛線為第 10 與第 90 百分位">
<path class="guides" d="M0 7H300 M0 47H300"></path><polyline points="${points}"></polyline></svg>
<figcaption><span>${esc(values[0].date)}</span><span>${esc(position.date)}</span></figcaption></figure>`;
}

function renderCotPositions(cot: WatchSnapshot["cot"]) {
  return `<div class="grid cot-grid">${CONTRACTS.map((contract) => {
    const source = cot[contract];
    const pos = source.value;
    const flag = pos?.zones.find((zone) => zone === "levelLow" || zone === "levelHigh");
    const change = pos?.zones.find((zone) => zone === "changeLow" || zone === "changeHigh");
    return `<section class="inset"><h4>${contract}${contract === "VIX" ? " 波動率期貨" : ` ${COT_CONTRACTS[contract].name}`}</h4>
${pos ? `<p class="muted">週報基準日 ${esc(pos.date)}<br>公布日 ${esc(pos.releaseDate)}（依回測日曆）<br>回測對應美股收盤日 ${esc(pos.effectiveDate)}</p>
${stale(source)}
<p><strong>${pct(pos.netPct, 2)}</strong> 淨部位 · ${rank(pos.percentile)}</p>
<p><span class="chip${flag ? " hot" : ""}">${flag ? COT_ZONES[flag] : "一般區"}${flag && pos.events.includes(flag) ? " · 本期進入" : ""}</span></p>
<p>四週變化 ${pos.changePp === null ? "—" : `${number(pos.changePp, 2)} 個百分點`}<br>四週變化 z 分數 ${pos.changeZ === null ? "—" : `${number(pos.changeZ, 2)} 個標準差`}${change ? `（${COT_ZONES[change]}${pos.events.includes(change) ? "，本期進入" : ""}）` : ""}</p>
${sparkline(pos, contract)}` : UNAVAILABLE}</section>`;
  }).join("")}</div>`;
}

function renderCotBacktest(cot: CotResults | null, crash: CrashResults | null) {
  const returnTests = cot ? `<p>部位回測到 ${esc(cot.asof)} 這份週報。全期 ${cot.tables.length} 組比較，經 Bonferroni 校正後 ${cot.tables.filter((item) => item.bonferroniP < .05).length} 組過關，同時通過分期檢查與校正的有 ${cot.tables.filter((item) => item.survives).length} 組。</p>
<p>下列為各訊號首次進入門檻後的台股 20 個交易日結果。基準是同合約所有可比較週的平均報酬，含事件週。超額是事件平均減基準，95% 信賴區間由重抽樣估計。</p>
<div class="grid cot-grid">${CONTRACTS.map((contract) =>
    `<section class="inset"><h4>${contract} 對台灣加權指數</h4><ul>${cot.tables.filter((r) => r.days === 20 && r.market === "TAIEX" && r.contract === contract).map((r) => {
      const result = r.periods.full;
      const [low, high] = result.excessCI95Pp ?? [null, null];
      return `<li><strong>${COT_ZONES[r.signal]}</strong>（${result.n} 次）。平均 ${pct(result.meanPct, 2)}，基準 ${pct(result.baselineMeanPct, 2)}。超額 ${number(result.excessPp, 2)} 個百分點，95% 區間 ${number(low, 2)} 至 ${number(high, 2)} 個百分點。</li>`;
    }).join("")}</ul></section>`).join("")}</div>` : MISSING;
  const warnings = [
    ["ES_long", "ES 極端偏多"], ["ES_short", "ES 極端偏空"],
    ["NQ_long", "NQ 極端偏多"], ["NQ_short", "NQ 極端偏空"], ["VIX_short", "VIX 極端偏空"],
  ];
  const crashTests = crash ? `<details><summary>查看 COT 預警回測的命中率、精確率與假警報率</summary>
<p>回測從公布後的下一個美股交易日收盤觀察部位。首次進入極端才發警報，須離開至少 5 個美股交易日才可再響。下列為 10% 回撤門檻的 60 個交易日結果。</p>
<div class="grid">${(["TAIEX", "SPX"] as const).map((market) =>
    `<section class="inset"><h4>${MARKETS[market]}</h4>${warnings.map(([id, label]) =>
      `<p><strong>${label}</strong></p>${crashMetrics(crash.markets[market].signals[id].periods.all.thresholds["10"])}`).join("")}
<p>任一交易日起算的基準機率為 ${fraction(crash.markets[market].unconditionalWithin60["10"].rate)}。</p></section>`).join("")}</div></details>` : MISSING;
  return `${returnTests}${crashTests}<p><a href="${COT_LINK}">完整部位回測</a> · <a href="${CRASH_LINK}">完整回撤預警回測</a></p>`;
}

export function buildHedgeFundWatchPage(snapshot: WatchSnapshot, backtestDir: string): string {
  const crash = readResults<CrashResults>(join(backtestDir, "crash-warning", "results.json"));
  const cot = readResults<CotResults>(join(backtestDir, "cot", "results.json"));
  const { momentum, finra, levelShares } = snapshot;
  const mtum = momentum.value;
  const volume = finra.value;
  const precision = crash ? `以 MTUM／SPY 為例，亮燈後 60 個交易日內首次跌破 10% 的精確率，台股為 ${fraction(crash.markets.TAIEX.signals.MTUM.periods.all.thresholds["10"].metrics.precision60.rate)}，標普 500 為 ${fraction(crash.markets.SPX.signals.MTUM.periods.all.thresholds["10"].metrics.precision60.rate)}。多數亮燈後沒有發生這種大跌。` : "回測結果未找到。";
  return `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>避險基金警示｜台股盤後報告</title><meta name="robots" content="noindex">
<style>
:root{--bg:#f7f8fa;--card:#fff;--fg:#1a202c;--muted:#54657a;--line:#e2e8f0;--accent:#2563eb;--up:#9a3412;--chip:#eef2f7;--red:#b91c1c;--red-bg:#fef2f2;--yellow:#92400e;--yellow-bg:#fffbeb;--green:#166534;--green-bg:#f0fdf4}
@media(prefers-color-scheme:dark){:root{--bg:#0f1420;--card:#171e2e;--fg:#e5eaf3;--muted:#a9b6c9;--line:#28334a;--accent:#9ab8ff;--up:#ff9a73;--chip:#222c42;--red:#fca5a5;--red-bg:#2a1922;--yellow:#fcd34d;--yellow-bg:#292315;--green:#86efac;--green-bg:#162820}}
*{box-sizing:border-box}body{margin:0;padding:16px;color:var(--fg);background:var(--bg);font:15px/1.65 -apple-system,"PingFang TC","Noto Sans TC",sans-serif}
.wrap{max-width:1100px;margin:auto;min-width:0}main{overflow-wrap:anywhere}a{color:var(--accent)}h1{font-size:24px;margin:0 0 8px}h2{font-size:19px;margin:0 0 8px}h3{font-size:16px;margin:16px 0 4px}h4{font-size:15px;margin:0 0 4px}p,ul{margin:6px 0 10px}ul{padding-left:1.4em}li+li{margin-top:5px}
.card,.inset{min-width:0;border:1px solid var(--line);border-radius:10px;padding:14px 16px}.card{margin:12px 0;background:var(--card)}.inset{background:var(--bg);padding:12px}
.hero{border-left:4px solid var(--level-color);background:var(--level-bg)}.hero h2{color:var(--level-color)}.hero.red{--level-color:var(--red);--level-bg:var(--red-bg)}.hero.yellow{--level-color:var(--yellow);--level-bg:var(--yellow-bg)}.hero.green{--level-color:var(--green);--level-bg:var(--green-bg)}
.eyebrow,.muted,figcaption{color:var(--muted);font-size:13px}.note,.hot{color:var(--up)}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.cot-grid{grid-template-columns:repeat(3,minmax(0,1fr))}
.chip{display:inline-block;background:var(--chip);border-radius:99px;padding:2px 9px;font-size:13px;font-weight:700}figure{margin:12px 0 0}svg{display:block;width:100%;color:var(--accent);overflow:visible}svg polyline,svg path{fill:none;stroke:currentColor;stroke-width:1.5;vector-effect:non-scaling-stroke}svg .guides{color:var(--muted);opacity:.6;stroke-width:1;stroke-dasharray:3 4}figcaption{display:flex;justify-content:space-between;gap:8px}details{margin:12px 0}summary{cursor:pointer;color:var(--accent);font-weight:700}dl{margin:0}dt{font-weight:700;margin-top:8px}dd{margin:0 0 4px}
@media(max-width:740px){.cot-grid{grid-template-columns:1fr}}@media(max-width:570px){body{padding:12px}.grid{grid-template-columns:1fr}.wrap .gnav .gnav-sub.on{flex-wrap:wrap;overflow:visible}}
</style></head><body><div class="wrap">${renderSubpageNav(FILE)}<main>
<h1>避險基金警示</h1>
<section class="card hero ${snapshot.level}"><p class="eyebrow">整體狀態 · 最新資料日 ${esc(snapshot.asOf)}</p>
<h2>${WATCH_LEVEL_LABELS[snapshot.level]} · ${snapshot.status}</h2><p>${snapshot.lit.length ? `亮燈項目為 ${snapshot.lit.map(esc).join("、")}。` : "目前可用資料中沒有亮燈項目。"}</p>
${snapshot.incomplete ? '<p class="note">警示資料不完整。舊資料與缺漏已在各項標示。</p>' : ""}
</section>
${levelShares
    ? `<p>過去兩年：紅燈 ${pct(levelShares.pct.red)}、黃燈 ${pct(levelShares.pct.yellow)}、綠燈 ${pct(levelShares.pct.green)} 的交易日${snapshot.incomplete ? `（統計截至 ${esc(levelShares.through)}）` : ""}</p>`
    : "<p>過去兩年燈號占比資料不足。</p>"}
<p>黃燈是常態提醒；紅燈才是要立刻檢查部位的時候。</p>
<section class="card"><h2>這頁怎麼用</h2>
<p>警示只是提醒你留意風險，無法預測大盤。它不改變原有的持股水位或燈號規則。${precision}</p>
<ul>
<li><strong>紅燈</strong> · 檢查停損、不加槓桿、不追高、減少新倉。</li>
<li><strong>黃燈</strong> · 不加槓桿、新倉縮小、確認每檔都有停損。</li>
<li><strong>綠燈</strong> · 照原規則。</li>
</ul></section>

<section class="card"><h2>MTUM／SPY 動能急跌</h2>
<h3>現在</h3>${mtum ? `${stale(momentum)}
<p><strong>${pct(mtum.returnPct, 2)}</strong> 的 5 個美股交易日相對對數報酬 · ${rank(mtum.percentile)}（${esc(mtum.date)} 美國收盤）。當日門檻為 ${pct(mtum.thresholdPct, 2)}，目前${mtum.inZone ? "在" : "已在"}觸發區${mtum.inZone ? "內" : "外"}。</p>
<p><span class="chip${mtum.active ? " hot" : ""}">${mtum.active ? "警戒中" : "警戒未開啟"}</span>
${mtum.lastAlarm ? `最近亮燈日 ${esc(mtum.lastAlarm)}，距資料日 ${mtum.daysSince} 個美股交易日。${mtum.active ? "警戒期預計至" : "上次警戒期至"} ${esc(mtum.through)} 收盤（含當日）。` : "可計算期間未觀察到亮燈。"}
</p><details open><summary>過去兩年亮燈日（美國收盤日，共 ${mtum.alarms.length} 次）</summary><p>${mtum.alarms.map(esc).join("、") || "無"}</p></details>` : UNAVAILABLE}
<h3>這是什麼</h3><p>MTUM 是持有美股強勢股的 ETF，SPY 跟蹤標普 500。用兩者含配息的調整收盤價，計算 MTUM ÷ SPY 的比值在 5 個美股交易日內的對數變化。負值表示強勢股相對大盤落後，正值表示相對領先。</p>
<h3>怎麼看</h3><p>把今天的變化跟前 3 年的同類變化相比，今天不放進門檻樣本。低於或等於歷史第 5 百分位門檻才進入觸發區。第一次從區外進入才亮燈，離開至少 5 個美股交易日後再進入才能重響。重新亮燈會重算 60 個美股交易日警戒期。</p>
<h3>歷史成績</h3>${renderMomentumBacktest(crash)}
<details open><summary>三段行情實例</summary>${renderCases(crash)}</details>
<h3>限制</h3><p>強勢股相對落後有時出現在大盤已跌之後，也可能只是資金輪動。台股回測把美股警報移到下一個台股交易日。這頁的亮燈與到期日期用美股交易日，未來到期日依交易所例行休市日估算。</p>
</section>

<section class="card"><h2>COT 槓桿基金部位</h2>
<h3>現在</h3>${renderCotPositions(snapshot.cot)}
<p class="muted">每條線顯示近 3 年的淨部位百分位。上、下虛線分別為第 90、10 百分位。</p>
<h3>這是什麼</h3><p>CFTC 的金融期貨純期貨週報（TFF）列出槓桿基金等交易者的期貨部位。涵蓋避險基金與管理期貨策略的交易者。ES 追蹤標普 500，NQ 追蹤那斯達克 100，VIX 期貨反映市場對未來波動率的定價。部位通常截至美東週二，週五公布，遇假日或補發可能延後。</p>
<h3>怎麼看</h3><p>當週淨部位放進最近 156 份週報一起排名。第 90 百分位以上（含 90）為極端偏多，第 10 百分位以下（含 10）為極端偏空。四週變化是當週淨部位減四個日曆週前的淨部位。把變化與同一窗口的平均比較，用樣本標準差衡量距離。達 +2 個標準差是驟升，達 −2 個標準差是驟降。四週變化只當背景，整體警示看已公布的部位百分位。</p>
<p>ES 槓桿基金長期多為淨空${cot ? `，回測的 ${cot.contracts.ES.reports.toLocaleString("en-US")} 個報告週中有 ${pct(cot.contracts.ES.netShortWeekPct)} 為淨空` : ""}。基差交易可解釋部分結構性淨空，例如買進一籃子現貨、同時放空期貨，賺取兩者價差收斂。即使淨部位是負數，仍可能處於歷史極端偏多區。</p>
<h3>歷史成績</h3>${renderCotBacktest(cot, crash)}
<h3>限制</h3><p>週報是較早某一日的部位快照，公布時部位可能已經改變。整體警示只要任一合約在兩端就會亮燈。回撤預警回測採首次觸發，且 VIX 只測極端偏空，所以這份回測無法估算整體警示或 VIX 極端偏多的精確率。COT 看得到期貨口數，無法從中還原現貨、選擇權和其他部位。<a href="https://www.cftc.gov/MarketReports/CommitmentsofTraders/index.htm">CFTC COT 週報</a> · <a href="https://www.cftc.gov/MarketReports/CommitmentsofTraders/ReleaseSchedule/index.htm">公布日程</a></p>
</section>

<section class="card"><h2>FINRA 每日放空成交比例</h2>
<h3>現在</h3>${volume ? `${stale(finra)}<p>美國交易日 ${esc(volume.date)}，放空成交占比 <strong>${pct(volume.ratioPct, 2)}</strong>。最近 20 筆交易日均值 ${pct(volume.avg20Pct, 2)}，在近 ${volume.days} 個有資料的交易日中居 ${rank(volume.percentile)}。</p>` : UNAVAILABLE}
<h3>這是什麼</h3><p>把 FINRA 合併檔中的所有股票放空成交股數加總，再除以這些股票的總成交股數。使用 ShortVolume 欄，分母使用 TotalVolume 欄。</p>
<h3>怎麼看</h3><p>比例愈高，表示這批成交中標記為放空的占比愈大。20 日均值用每日比率取平均。百分位和最多 30 個美股交易日的可用樣本比較。</p>
<h3>歷史成績</h3><p><strong>沒有回測過，只當背景。</strong>本項不參與亮燈。</p>
<h3>限制</h3><p>檔案涵蓋向 FINRA 回報並公開的場外成交。做市商、避險交易和當天就回補的交易也可能推高比例。盤後若檔案尚未更新，會標明最後取得的日期。<a href="https://www.finra.org/finra-data/browse-catalog/short-sale-volume-data">FINRA 放空成交量資料</a></p>
</section>

<section class="card"><h2>名詞解釋</h2><dl>
<dt>百分位</dt><dd>把數字放在一段歷史中比較高低。第 90 百分位約表示比九成的觀測值高。MTUM／SPY 用先前觀測排名，COT 和 FINRA 的窗口含當期。</dd>
<dt>淨部位</dt><dd>多單口數減空單口數。除以全市場該合約尚未結清的口數，就是這頁的淨部位百分比。</dd>
<dt>淨空</dt><dd>空單口數多於多單，淨部位為負。極端偏多或偏空描述的是相對歷史位置。</dd>
<dt>命中率</dt><dd>以回撤事件為分母，計算其中多少次在跌破門檻前的觀察窗內亮燈。高點前命中另要求亮燈日比那一輪高點早。</dd>
<dt>精確率</dt><dd>以有完整追蹤期的所有警報為分母，計算多少次警報之後才首次跌破門檻。亮燈當天已跌破不算。</dd>
<dt>假警報率</dt><dd>有完整追蹤的警報中，期限內沒有首次跌破門檻的比例，也就是 100% 減精確率。</dd>
<dt>警戒期</dt><dd>從 MTUM／SPY 亮燈日起到其後第 60 個美股交易日收盤（含）。COT 則在最新公布部位仍處於極端區時亮燈。</dd>
</dl></section>
<section class="card"><h2>沒有放進來的指標</h2><ul>
<li><strong>Kenneth French UMD。</strong>買入前期強勢股、放空前期弱勢股的報酬差。日資料按月更新，有發布落差。回測中多次在指數高點後才響。<a href="https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/data_library.html">Kenneth French 資料庫</a></li>
<li><strong>13F。</strong>大型機構每季申報部分證券持倉，最遲可在季末後 45 天才申報。看到的是季末快照。<a href="https://www.sec.gov/divisions/investment/13ffaq">SEC 13F 問答</a></li>
<li><strong>FINRA 放空餘額。</strong>每月兩次統計尚未回補的空頭部位，這頁尚未接入。日成交比率和放空餘額是兩種不同的統計。</li>
<li><strong>GS／MS Prime Book。</strong>高盛和摩根士丹利的主經紀商客戶部位報告通常需付費或限客戶。Hedgeweek、Investing.com 和 Yahoo Finance 可能有二手引述。閱讀時先核對統計口徑與日期，整體客戶帳簿與只看基本面多空股票基金會涵蓋不同部位。<a href="https://www.hedgeweek.com/?s=Goldman+prime">Hedgeweek 搜尋 Goldman prime</a></li>
</ul></section>
</main></div></body></html>`;
}
