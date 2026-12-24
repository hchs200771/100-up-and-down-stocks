/**
 * 終極選股池 — 把所有版位的訊號統合成個股層級的兩張榜單。
 *
 * 讀（全部都是其他步驟的現成產出，本身不打任何 API）：
 *  - data/market-latest.json            全市場 stockMap（法人/當沖/期貨級距）+ closeMap + 當日榜單
 *  - data/analysis-latest.json          族群分類與 stage/call 判斷
 *  - data/tw-rrg-alerts.json            族群 RRG 象限 + regime 警告
 *  - data/sector-baskets.json           個股 → RRG 族群的對照
 *  - data/tdcc-divergence-latest.json   集保大戶背離/同向（週資料，含 z-score）
 *  - data/cb-pledge-latest.json         CB＋設質事件觀察池（CB 日頻、設質月頻，含 0-100 分）
 *  - data/revenue-momentum-latest.json  月營收與毛利率資料（長線榜的基本面門檻）
 *  - data/revenue-momentum-history/     上個月名單：還沒公布新月份的公司沿用（lib/revenue-carry.ts）
 *  - data/price-history/*.json          每日收盤序列 → MA10/MA20/20日高/動能
 *
 * 寫：data/stock-picks-latest.json ＋ data/stock-picks-history/<date>.json（供日後回測權重）
 *
 * 設計原則：
 *  1. 純規則、零 LLM——每天跑結果可重現，權重之後可以用歷史快照回測調整。
 *  2. 不把同一價格現象重複當成多份證據：個股動能、族群趨勢、法人、基本面分軸計算。
 *  3. 長短分開評：長線先過營運門檻，再看品質與產業確認；短線看價格、法人與催化。
 *     同一檔可以同時適合長期研究與短期交易，兩張榜不互斥。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import type { StockFutures } from "./lib/stock-futures";
import { resolve } from "node:path";
import { significantInstitutionalBuys, STRENGTH_DEFAULTS } from "./institutional-strength.ts";

import { twIso } from "./lib/time";
import {
  fmtPct, priceFeatures, rankPicks,
  type CbSig, type Feat, type GroupSig, type RevSig, type Scored, type Signal, type TdccSig,
} from "./lib/stock-pick-score";
import { themesByTicker, type ThemeSignal } from "./lib/theme-radar";
import { carryRevenueEntries, monthsApart } from "./lib/revenue-carry";
import { MIN_PRICE_DAYS } from "./lib/price-days";
import { selectV2, V2_RULE, type TierInfo } from "./lib/stock-picks-v2";
import { monthsBack } from "./fetch-monthly-revenue";
const ROOT = process.cwd();
const j = <T = any>(p: string): T | null => {
  const full = resolve(ROOT, p);
  if (!existsSync(full)) return null;
  try {
    return JSON.parse(readFileSync(full, "utf-8"));
  } catch {
    console.warn(`[warn] ${p} 解析失敗，該資料源略過`);
    return null;
  }
};

// ---------- 載入 ----------

const market = j<any>("data/market-latest.json");
if (!market) {
  console.error("data/market-latest.json 不存在，無法建立選股池");
  process.exit(1);
}
const analysis = j<any>("data/analysis-latest.json");
const rrgAlerts = j<any>("data/tw-rrg-alerts.json");
const baskets = j<any>("data/sector-baskets.json");
const tdcc = j<any>("data/tdcc-divergence-latest.json");
const cb = j<any>("data/cb-pledge-latest.json");
const rev = j<any>("data/revenue-momentum-latest.json");

const tradingDate: string = market.tradingDate;
const themeSnapshot = j<{ date: string; signals: ThemeSignal[]; warnings: string[] }>("data/theme-radar/latest.json");
// 只讀同一交易日的快照；舊資料不能替今天的選股背書。
const themeMap = themeSnapshot?.date === tradingDate
  ? themesByTicker(themeSnapshot.signals) : new Map<string, ThemeSignal[]>();

// 價格序列：每檔 code → 依日期排序的收盤陣列
const phDir = resolve(ROOT, "data/price-history");
const phFiles = existsSync(phDir) ? readdirSync(phDir).filter((f) => f.endsWith(".json")).sort() : [];
const series = new Map<string, number[]>();
for (const f of phFiles) {
  const day = j<Record<string, number>>(`data/price-history/${f}`);
  if (!day) continue;
  for (const [code, close] of Object.entries(day)) {
    if (typeof close !== "number" || !(close > 0)) continue;
    let arr = series.get(code);
    if (!arr) series.set(code, (arr = []));
    arr.push(close);
  }
}

// ---------- 各資料源整理成 code → 訊號 ----------

const names = new Map<string, string>();
const noteName = (code?: string, name?: string) => {
  if (code && name && !names.has(code)) names.set(code, name);
};

// 集保大戶：同一檔可能出現在多個門檻，取 z-score 最高的那筆
const tdccMap = new Map<string, TdccSig>();
for (const view of tdcc?.views ?? []) {
  for (const [cutKey, rows] of Object.entries<any>(view.byCutoff ?? {})) {
    for (const r of rows as any[]) {
      noteName(r.code, r.name);
      const prev = tdccMap.get(r.code);
      // 背離（籌碼先動、價還沒動）賠率較好，同分時優先留背離視角
      const better = !prev || r.score > prev.score || (r.score === prev.score && view.key === "diverge");
      if (better) {
        tdccMap.set(r.code, {
          view: view.key,
          score: r.score,
          dCum: r.dCum,
          streak: r.streak ?? 1,
          cutoff: `${cutKey}張`,
          aboveMa20: r.aboveMa20 ?? null,
        });
      }
    }
  }
}

// CB＋設質只作事件與風險註記；尚無足夠回測，不直接當長線正向來源。
const cbMap = new Map<string, CbSig>();
for (const c of cb?.candidates ?? []) {
  noteName(c.code, c.name);
  cbMap.set(c.code, {
    score: c.score ?? 0,
    flags: c.flags ?? [],
    pledgeRatio: c.pledgeRatio ?? 0,
    vsConversionPct: c.vsConversionPct ?? null,
  });
}

/**
 * 月營收篩選。這是六路訊號裡唯一的基本面軸，其他五路全是價量籌碼。
 *
 * 只收有標記的：**核心**（YoY≥20% + 連 3 月 YoY 成長 + 24 月營收新高）或**動能**
 * （YoY≥20% + 連 3 月 MoM 為正）。兩者是平行標記、可以同時中，65 個月回測分不出
 * 高下（配對相減 +0.78pp、t=1.66；保留樣本 t=0.61），所以**給同樣的分**。
 * 舊版收的「觀察」層（只要連 3 月 YoY 成長）已經廢除——它 263 檔裡放行 206 檔，
 * 相對不篩只有 +0.20pp，等於沒篩。細節見 lib/revenue-factors.ts 的 screen() 註解。
 *
 * **刻意沒有分數**——回測顯示門檻內部排名沒有資訊，所以這裡也只依標記給固定分。
 *
 * **陳舊保護**：月營收是月頻資料，離最近一次公布太久就不該再當「新訊號」用——
 * 超過 2 個月直接整份忽略，寧可少一軸也不要拿三個月前的營收替今天的價格背書。
 */
const revMap = new Map<string, RevSig>();
let carriedCount = 0;
{
  const latestMonth: string = rev?.month ?? "";
  const staleMonths = latestMonth ? monthsApart(tradingDate, latestMonth) : 99;
  if (latestMonth && staleMonths <= 2) {
    const prevMonth = monthsBack(latestMonth, 1);
    const previous = rev.partial && monthsApart(tradingDate, prevMonth) <= 2
      ? j<any>(`data/revenue-momentum-history/${prevMonth}.json`) : null;
    if (rev.partial && !previous) console.warn(`[warn] ${latestMonth} 還在公布中，但沒有 ${prevMonth} 名單可沿用，長線榜會偏少`);
    const published = new Set(Object.keys(j<any>(`data/revenue-history/${latestMonth}.json`)?.stocks ?? {}));
    for (const { entry: e, month, carried } of carryRevenueEntries<any>(rev, previous, published)) {
      const core = e.tier === "核心";
      const momentum = e.momentum === true;
      if (!core && !momentum) continue;
      if (carried) carriedCount++;
      noteName(e.code, e.name);
      revMap.set(e.code, {
        core,
        momentum,
        label: core && momentum ? "核心·動能" : core ? "核心" : "動能",
        yoy: e.yoy,
        ttmYoy: typeof e.ttmYoy === "number" ? e.ttmYoy : null,
        streak: e.streak ?? 0,
        flags: e.flags ?? [],
        month,
        marginQuarter: e.marginQuarter ?? null,
        margin: typeof e.margin === "number" ? e.margin : null,
        marginQoq: typeof e.marginQoq === "number" ? e.marginQoq : null,
        marginHigh4: typeof e.marginHigh4 === "boolean" ? e.marginHigh4 : null,
        // 營收達標、但股價還沒反映。**這不是加分項**——回測把門檻內的股票依進場前
        // 一個月漲幅分五桶，最弱那桶之後一個月超額 +1.75pp，最強那桶 +3.65pp，
        // 動能是延續的不是均值回歸。留這個欄位只為了在報告上標示狀態，不進分數。
        quiet: e.price?.aboveMa20 === false || (typeof e.price?.r20 === "number" && e.price.r20 < 0.05),
        carried,
      });
    }
  } else if (latestMonth) {
    console.warn(`[warn] 月營收名單是 ${latestMonth}（距今 ${staleMonths} 個月），太舊，本次不採用`);
  }
}

// 個股 → RRG 族群 → 當前象限
const sectorOf = new Map<string, string>();
for (const b of baskets?.baskets ?? []) {
  for (const [code, name] of b.members ?? []) {
    sectorOf.set(code, b.canonical);
    noteName(code, name);
  }
}
const quadrantOf = new Map<string, string>();
for (const [quad, sectors] of Object.entries<any>(rrgAlerts?.quadrants ?? {})) {
  for (const s of sectors as string[]) quadrantOf.set(s, quad);
}
// regime 警告：「大盤全面回檔」出現時，整體要更保守
const regimeNotes: string[] = (rrgAlerts?.regime ?? []).map((r: any) => `${r.kind}：${r.note}`);

// 當日族群分類。新版 finalizer 輸出 entryAction；call 僅供舊快照相容。
const groupOf = new Map<string, GroupSig>();
for (const g of analysis?.gainers ?? []) {
  for (const s of g.stocks ?? []) {
    const m = /^(.*?)\((\d{4,6}[A-Z]?)\)/.exec(s);
    if (!m) continue;
    noteName(m[2], m[1].replace(/\*$/, ""));
    const action = g.entryAction ?? (
      g.call === "順勢" ? "標準持有" : g.call === "反轉" ? "不碰減碼" : ""
    );
    groupOf.set(m[2], { category: g.category, stage: g.stage ?? "", action });
  }
}
// 弱勢榜的股票直接不碰（今天就在跌的東西，兩張榜單都不該出現）
const inLoserGroup = new Set<string>();
for (const g of analysis?.losers ?? []) {
  for (const s of g.stocks ?? []) {
    const m = /\((\d{4,6}[A-Z]?)\)/.exec(s);
    if (m) inLoserGroup.add(m[1]);
  }
}

// 當日漲跌前後 100 名只用來補名稱；風險旗標與漲跌幅一律讀完整 stockMap。
const todayMove = new Map<string, { pct: number }>();
for (const e of [...(market.gainers ?? []), ...(market.losers ?? [])]) {
  noteName(e.code, e.name);
  todayMove.set(e.code, { pct: e.pct ?? 0 });
}

// ---------- 每檔股票的原始特徵 ----------


// 候選宇宙：任一結構性訊號源出現過的股票 ＋ 當日強勢榜
const universe = new Set<string>([...tdccMap.keys(), ...cbMap.keys(), ...groupOf.keys(), ...revMap.keys()]);
for (const e of market.gainers ?? []) universe.add(e.code);

const closeMap: Record<string, number> = market.closeMap ?? {};
const stockMap: Record<string, any> = market.stockMap ?? {};

// 顯著買超也能成為候選入口，涵蓋尚未進漲幅前 100 的股票。
for (const [code, meta] of Object.entries(stockMap)) {
  if (significantInstitutionalBuys(meta.chips?.strength).length) {
    universe.add(code);
    noteName(code, meta.name);
  }
}

const feats: Feat[] = [];
for (const code of universe) {
  const close = closeMap[code];
  if (!(close > 8)) continue; // 低價股跳過，跟 TDCC 篩選一致
  const meta = stockMap[code] ?? {};
  const arr = series.get(code) ?? [];
  const prices = priceFeatures(close, arr);
  // 沿用上個月的營收名單時，附註裡的價格位置也是上個月的，改用今天的價格重算
  const revSig = revMap.get(code) ?? null;
  if (revSig?.carried) revSig.quiet = prices.aboveMa20 === false || (prices.r20 !== null && prices.r20 < 0.05);
  feats.push({
    code,
    name: names.get(code) ?? code,
    close,
    chips: meta.chips ?? null,
    flags: meta.flags ?? {},
    dayTrade: meta.dayTradeRatio ?? null,
    futures: meta.futures ?? null,
    tdcc: tdccMap.get(code) ?? null,
    cb: cbMap.get(code) ?? null,
    rev: revSig,
    sector: sectorOf.get(code) ?? null,
    quadrant: sectorOf.get(code) ? quadrantOf.get(sectorOf.get(code)!) ?? null : null,
    group: groupOf.get(code) ?? null,
    ...prices,
    pctToday: Number.parseFloat(meta.pct) || todayMove.get(code)?.pct || 0,
  });
}

// ---------- 選股 ----------

// 停損價要算得出來才上榜：長線看 MA60、短線看 MA20。價格歷史整體不足時（例如剛換機器），
// 均線與相對強度都不可信，直接不出榜，也不寫進 history 汙染之後的回測。
const priceDays = phFiles.length;
const blocked = priceDays < MIN_PRICE_DAYS
  ? `價格歷史只有 ${priceDays} 個交易日，至少需要 ${MIN_PRICE_DAYS} 天才算得出停損價，今天不出榜` : null;
if (blocked) console.warn(`[warn] ${blocked}；先跑 npx tsx scripts/backfill-price-history.ts --days 120`);
const eligible = blocked ? [] : feats.filter((f) => !inLoserGroup.has(f.code));
const { long: longAll, short: shortAll } = rankPicks(eligible, feats);
const longPicks = longAll.slice(0, 10);
const shortPicks = shortAll.slice(0, 10);

// ---------- 進出場建議 ----------

const px = (v: number | null) => (v === null ? "—" : v >= 500 ? v.toFixed(0) : v >= 50 ? v.toFixed(1) : v.toFixed(2));

interface PickOut {
  rank: number;
  code: string;
  name: string;
  close: number;
  score: number;
  type: string;
  sector: string | null;
  /** 有個股期貨才有值；margin 是保證金級距，與漲跌 100 名單同一來源 */
  futures: StockFutures | null;
  reason: string;
  signals: Signal[];
  /** 題材新聞觀察欄位；尚未驗證增益，不參與分數或候選資格。 */
  themeRadar: Array<{ id: string; name: string; ratio: number; z: number; recentMentions: number }>;
  plan: { entry: string; stop: string; exit: string };
  metrics: {
    r10: string; r20: string; ma10: string; ma20: string; ma60: string; high20: string;
    dayTrade: string; instNet: string; quadrant: string; tdcc: string; cb: string; revenue: string;
  };
}

function toPick(x: Scored, rank: number, horizon: "long" | "short"): PickOut {
  const f = x.feat;
  const isQuiet = (f.distHigh ?? 0) < -0.05 || f.rev?.quiet === true;
  const type = horizon === "long"
    ? isQuiet ? "營運先行·等待確認" : "營運成長·趨勢確認"
    : isQuiet ? "回檔觀察" : "動能順勢";
  const entry = horizon === "long"
    ? `分批布局：MA20（${px(f.ma20)}）附近先建 1/3，站穩 20 日高 ${px(f.high20)} 且營運趨勢未轉弱再加碼`
    : isQuiet
      ? `等站回 MA20（${px(f.ma20)}）且量價轉強再進，不預判落底`
      : `不追今日價：回測 MA10（${px(f.ma10)}）不破，或整理 3-5 日後過 ${px(f.high20)} 再進`;
  const stop = horizon === "long"
    ? `技術風控：跌破 MA60（${px(f.ma60)}）且兩日無法站回先減碼；建倉均價 -12% 仍須退出重評`
    : `收盤跌破 MA20（${px(f.ma20)}）或進場價 -8%，先到先出`;
  const exit = horizon === "long"
    ? "基本面論點失效才清倉：TTM營收轉負、毛利率連兩季惡化、產業需求或競爭假設被證偽；單週籌碼與單月門檻只作預警"
    : "MA10 移動停利；族群降級、法人連 3 日賣超，或預定催化未兌現即出";

  const pos = x.signals.filter((s) => s.tone === "pos");
  const neg = x.signals.filter((s) => s.tone === "neg");
  const reason =
    pos.map((s) => s.detail).join("；") + (neg.length ? `。注意：${neg.map((s) => s.label).join("、")}` : "");

  const c = f.chips;
  return {
    rank,
    code: f.code,
    name: f.name,
    close: f.close,
    score: Math.round(x.score),
    type,
    sector: f.sector,
    futures: f.futures,
    reason,
    signals: x.signals,
    themeRadar: (themeMap.get(f.code) ?? []).map((signal) => ({
      id: signal.id, name: signal.name, ratio: +signal.ratio.toFixed(2),
      z: +signal.z.toFixed(2), recentMentions: signal.recentMentions,
    })),
    plan: { entry, stop, exit },
    metrics: {
      r10: fmtPct(f.r10),
      r20: fmtPct(f.r20),
      ma10: px(f.ma10),
      ma20: px(f.ma20),
      ma60: px(f.ma60),
      high20: px(f.high20),
      dayTrade: f.dayTrade === null ? "—" : `${f.dayTrade.toFixed(0)}%`,
      instNet: c ? `${c.totalNet > 0 ? "+" : ""}${c.totalNet} 張（外資 ${c.foreignNet > 0 ? "+" : ""}${c.foreignNet}／投信 ${c.trustNet > 0 ? "+" : ""}${c.trustNet}）` : "—",
      quadrant: f.quadrant ? `${f.sector}（${f.quadrant}）` : "—",
      tdcc: f.tdcc ? `${f.tdcc.view === "diverge" ? "背離" : "同向"} ${f.tdcc.cutoff} 週增 ${fmtPct(f.tdcc.dCum / 100)} z=${f.tdcc.score.toFixed(1)}` : "—",
      cb: f.cb ? `事件觀察 ${f.cb.score} 分（設質 ${f.cb.pledgeRatio.toFixed(0)}%，不列正向因子）` : "—",
      revenue: f.rev
        ? `${f.rev.month} ${f.rev.label}：${f.rev.flags.join("、")}；TTM ${fmtPct(f.rev.ttmYoy)}；毛利率季變動 ${f.rev.marginQoq === null ? "—" : `${(f.rev.marginQoq * 100).toFixed(1)}pp`}`
        : "—",
    },
  };
}

const out = {
  generatedAt: twIso(),
  date: tradingDate,
  basis: {
    market: market.tradingDate,
    analysis: analysis?.date ?? null,
    tdccWeek: tdcc?.curWeek ?? null,
    cbWeek: cb?.isoWeek ?? null,
    cbAsOf: cb?.boardDate ?? cb?.generatedAt?.slice(0, 10) ?? null,
    revenueMonth: revMap.size ? rev?.month ?? null : null,
    /** 還沒公布新月份、沿用上個月營收的檔數 */
    revenueCarried: carriedCount,
    themeRadarAsOf: themeSnapshot?.date === tradingDate ? tradingDate : null,
    rrgAsOf: rrgAlerts?.asOf ?? null,
    priceHistoryDays: priceDays,
    institutionalStrength: { normalization: "daily-market-net-zscore", ...STRENGTH_DEFAULTS },
  },
  blocked,
  regimeNotes,
  themeRadar: themeSnapshot?.date === tradingDate ? {
    signals: themeSnapshot.signals.filter((signal) => signal.accelerating),
    warnings: themeSnapshot.warnings,
  } : null,
  long: longPicks.map((x, i) => toPick(x, i + 1, "long")),
  short: shortPicks.map((x, i) => toPick(x, i + 1, "short")),
};

writeFileSync(resolve(ROOT, "data/stock-picks-latest.json"), JSON.stringify(out, null, 2), "utf-8");
if (!blocked) {
  const histDir = resolve(ROOT, "data/stock-picks-history");
  mkdirSync(histDir, { recursive: true });
  writeFileSync(resolve(histDir, `${tradingDate}.json`), JSON.stringify(out, null, 2), "utf-8");

  // v2 影子版：只記錄供 backtest-stock-picks.ts 比較，不上網頁
  const tiers = new Map<string, TierInfo>(rrgAlerts?.asOf === tradingDate
    ? (rrgAlerts.sectorStrength ?? []).map((r: any) => [r.sector, r] as [string, TierInfo]) : []);
  const v2 = selectV2(eligible, tiers);
  const trend = j<any>("data/taiex-trend-latest.json");
  const holdingLevelPct = trend?.tradingDate === tradingDate && typeof trend.level === "number" ? trend.level * 25 : null;
  const v2Dir = resolve(ROOT, "data/stock-picks-v2-history");
  mkdirSync(v2Dir, { recursive: true });
  writeFileSync(resolve(v2Dir, `${tradingDate}.json`), JSON.stringify({
    date: tradingDate, rule: V2_RULE, holdingLevelPct,
    weightPct: holdingLevelPct !== null && v2.length ? Math.round(100 * holdingLevelPct / v2.length) / 100 : null, long: v2,
  }, null, 2), "utf-8");
  console.log(`v2 影子版：${v2.length} 檔`);
}

console.log(
  `終極選股池：候選 ${eligible.length} 檔（大戶 ${tdccMap.size}、CB ${cbMap.size}、族群 ${groupOf.size}、營收 ${revMap.size}${carriedCount ? `，其中 ${carriedCount} 檔沿用上月` : ""}）→ 長線 ${out.long.length} 檔、短線 ${out.short.length} 檔`,
);
console.log(`長線：${out.long.map((p) => `${p.name}(${p.code})${p.score}`).join("、")}`);
console.log(`短線：${out.short.map((p) => `${p.name}(${p.code})${p.score}`).join("、")}`);
