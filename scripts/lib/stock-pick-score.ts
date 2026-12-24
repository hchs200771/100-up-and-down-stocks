/** 選股池的評分與排序。純函式：不讀檔、不看時間，權重改動由 tests/stock-pick-score.test.ts 與 golden test 把關。 */
import { significantInstitutionalBuys } from "../institutional-strength.ts";
import type { StockFutures } from "./stock-futures";
import { computeStockPickRisk } from "./stock-pick-risk";

export type TdccSig = { view: "diverge" | "converge"; score: number; dCum: number; streak: number; cutoff: string; aboveMa20: boolean | null };

export type CbSig = { score: number; flags: string[]; pledgeRatio: number; vsConversionPct: number | null };

export type RevSig = {
  core: boolean;
  momentum: boolean;
  label: string;
  yoy: number;
  ttmYoy: number | null;
  streak: number;
  flags: string[];
  month: string;
  marginQuarter: string | null;
  margin: number | null;
  marginQoq: number | null;
  marginHigh4: boolean | null;
  quiet: boolean;
  /** 新月份還沒公布，沿用上個月的結果 */
  carried: boolean;
};

export type GroupSig = { category: string; stage: string; action: string };

export interface Feat {
  code: string;
  name: string;
  close: number;
  chips: any | null;
  flags: { attention?: boolean; disposition?: boolean; lowLiquidity?: boolean };
  dayTrade: number | null;
  futures: StockFutures | null;
  tdcc: TdccSig | null;
  cb: CbSig | null;
  rev: RevSig | null;
  sector: string | null;
  quadrant: string | null;
  group: GroupSig | null;
  r10: number | null; // 近 10 交易日報酬（約兩週）
  r20: number | null; // 近 20 交易日（約一個月）
  rAll: number | null; // 價史全長（目前約一個半月，之後會自然長到三個月）
  ma10: number | null;
  ma20: number | null;
  ma60: number | null;
  high20: number | null;
  aboveMa20: boolean | null;
  distHigh: number | null; // 收盤距 20 日高，負值 = 還在下面
  pctToday: number;
}

/** 收盤序列 → 均線、報酬與距高點；序列依日期排序，最後一筆是今天。 */
export function priceFeatures(close: number, arr: number[]) {
  const last = arr.length ? arr[arr.length - 1] : close;
  const ret = (k: number) => (arr.length > k ? last / arr[arr.length - 1 - k] - 1 : null);
  const maN = (n: number) => (arr.length >= n ? arr.slice(-n).reduce((a, b) => a + b, 0) / n : null);
  const win20 = arr.slice(-20);
  const high20 = win20.length >= 10 ? Math.max(...win20) : null;
  const ma20 = maN(20);
  return {
    r10: ret(10),
    r20: ret(20),
    rAll: arr.length >= 15 ? last / arr[0] - 1 : null,
    ma10: maN(10),
    ma20,
    ma60: maN(60),
    high20,
    aboveMa20: ma20 !== null ? close > ma20 : null,
    distHigh: high20 !== null ? close / high20 - 1 : null,
  };
}

// 相對強度用百分位而不是絕對報酬：大盤齊漲時 +10% 可能只是中位數
export const pctRank = (vals: (number | null)[], v: number | null): number | null => {
  if (v === null) return null;
  const xs = vals.filter((x): x is number => x !== null);
  if (xs.length < 10) return null;
  return xs.filter((x) => x <= v).length / xs.length;
};

// ---------- 評分 ----------

export interface Signal { label: string; detail: string; tone: "pos" | "neg" }
export interface Scored {
  feat: Feat;
  score: number;
  signals: Signal[];
  sources: number; // 幾個獨立資料源給了正訊號（共振門檻用）
}

export const fmtPct = (v: number | null) => (v === null ? "—" : `${v > 0 ? "+" : ""}${(v * 100).toFixed(1)}%`);

/** 兩張榜單共用的風險扣分：投機假象與流動性問題，長短線都致命 */
function riskDeduct(f: Feat, sig: Signal[]): number {
  const risk = computeStockPickRisk({
    dayTrade: f.dayTrade,
    pctToday: f.pctToday,
    flags: f.flags,
    pledgeRatio: f.cb?.pledgeRatio,
  });
  sig.push(...risk.signals);
  return risk.deduction;
}

/** 長線（3 個月～1 年）：營運改善是門票，品質、產業與法人只負責確認。 */
export function scoreLong(f: Feat): Scored {
  const sig: Signal[] = [];
  let s = 0;
  let src = 0;

  if (f.tdcc) {
    const t = f.tdcc;
    // 現有 46 週回測找不到穩健預測力，因此只作小幅佐證，也不計入「獨立來源」門檻。
    s += t.view === "diverge" ? Math.min(6, Math.max(2, t.score)) : 2;
    sig.push({
      label: t.view === "diverge" ? "集保背離觀察" : "集保同向觀察",
      detail: `${t.cutoff}大戶週增 ${fmtPct(t.dCum / 100)}（z=${t.score.toFixed(1)}${t.streak >= 2 ? `、連${t.streak}週` : ""}）${t.view === "diverge" ? "，價格還沒反映" : ""}`,
      tone: "pos",
    });
  }
  if (f.rev) {
    const r = f.rev;
    s += r.core && r.momentum ? 26 : 22;
    if (r.ttmYoy !== null) s += r.ttmYoy >= 0.1 ? 6 : r.ttmYoy > 0 ? 3 : -4;
    if (r.marginQoq !== null) s += r.marginQoq >= 0 ? 5 : -6;
    if (r.marginHigh4) s += 4;
    src++;
    const quality = [
      r.ttmYoy === null ? null : `TTM營收 ${fmtPct(r.ttmYoy)}`,
      r.marginQoq === null ? null : `毛利率季變動 ${(r.marginQoq * 100).toFixed(1)}pp`,
    ].filter(Boolean).join("、");
    sig.push({
      label: `營運${r.label}`,
      detail: `${r.month} ${r.flags.join("、")}${quality ? `；${quality}` : ""}${r.quiet ? "（價格尚未確認）" : ""}`,
      tone: "pos",
    });
  }

  let sectorPts = 0;
  let sectorDetail = "";
  if (f.quadrant === "領先" || f.quadrant === "改善") {
    sectorPts = f.quadrant === "領先" ? 8 : 6;
    sectorDetail = `族群「${f.sector}」在${f.quadrant}象限`;
  } else if (f.quadrant === "弱化") {
    s -= 5;
    sig.push({ label: "RRG 弱化", detail: `族群「${f.sector}」中期相對動能轉弱`, tone: "neg" });
  }
  if (f.group?.action === "核心加碼" || f.group?.action === "標準持有") {
    const pts = f.group.action === "核心加碼" ? 9 : 7;
    if (pts > sectorPts) {
      sectorPts = pts;
      sectorDetail = `「${f.group.category}」${f.group.stage || "當日"}，報告判斷${f.group.action}`;
    }
  } else if (f.group?.action === "不碰減碼") {
    s -= 10;
    sig.push({ label: "族群降級", detail: `「${f.group.category}」判斷不碰減碼`, tone: "neg" });
  }
  if (sectorPts > 0) {
    s += sectorPts;
    src++;
    sig.push({ label: "產業趨勢確認", detail: sectorDetail, tone: "pos" });
  }
  const c = f.chips;
  if (c) {
    const fStreak = c.foreignBuyStreak ?? 0;
    const buys = significantInstitutionalBuys(c.strength);
    if (fStreak >= 3) {
      s += fStreak >= 5 ? 8 : 5;
      sig.push({ label: "外資連買", detail: `外資連 ${fStreak} 日買超`, tone: "pos" });
    }
    if (buys.length) {
      s += 8;
      for (const buy of buys) sig.push({ ...buy, tone: "pos" });
    }
    // 連買與力度來自同一份法人資料，只計一個共振來源。
    if (fStreak >= 3 || buys.length) src++;
    if (c.strength?.foreign.significantBuy && c.strength?.trust.significantBuy) s += 4;
  }
  if (f.aboveMa20) s += 4;
  if (f.r20 !== null && f.r20 > -0.05 && f.r20 < 0.25) s += 6; // 沒噴出，長線還有位置
  if (f.r20 !== null && f.r20 > 0.4) {
    s -= 8;
    sig.push({ label: "漲幅已大", detail: `近一月已漲 ${fmtPct(f.r20)}，長線進場點不佳`, tone: "neg" });
  }
  s += riskDeduct(f, sig);
  return { feat: f, score: s, signals: sig, sources: src };
}

/** 波段（2 週～3 個月）：價格確認、法人、產業與營運催化分軸評分。 */
export function scoreShort(f: Feat, universe: Pick<Feat, "r10" | "r20">[]): Scored {
  const sig: Signal[] = [];
  let s = 0;
  let src = 0;

  const p10 = pctRank(universe.map((x) => x.r10), f.r10);
  const p20 = pctRank(universe.map((x) => x.r20), f.r20);
  if (p10 !== null) s += p10 * 22;
  if (p20 !== null) s += p20 * 14;
  if (p10 !== null && p10 >= 0.7) {
    src++;
    sig.push({ label: "動能強", detail: `兩週 ${fmtPct(f.r10)}、一月 ${fmtPct(f.r20)}（相對強度前 ${(100 - p10 * 100).toFixed(0)}%）`, tone: "pos" });
  }
  const c = f.chips;
  if (c) {
    const buys = significantInstitutionalBuys(c.strength);
    let instPts = buys.length ? (c.strength.foreign.significantBuy || c.strength.trust.significantBuy ? 12 : 8) : 0;
    if (c.strength?.foreign.significantBuy && c.strength?.trust.significantBuy) instPts += 4;
    const fStreak = c.foreignBuyStreak ?? 0;
    if (fStreak >= 3) {
      instPts += fStreak >= 5 ? 10 : 6;
      sig.push({ label: "外資連買", detail: `外資連 ${fStreak} 日買超`, tone: "pos" });
    }
    for (const buy of buys) sig.push({ ...buy, tone: "pos" });
    if (buys.length || fStreak >= 3) src++;
    s += instPts;
  }
  let sectorPts = 0;
  let sectorDetail = "";
  if (f.group?.action === "核心加碼" || f.group?.action === "標準持有") {
    sectorPts = f.group.stage === "啟動" ? 14 : f.group.stage === "擴散" ? 10 : 7;
    sectorDetail = `「${f.group.category}」${f.group.stage || "當日"}、${f.group.action}`;
  } else if (f.group?.action === "觀察不追") {
    sectorPts = 3;
  } else if (f.group?.action === "不碰減碼") {
    s -= 12;
    sig.push({ label: "族群降級", detail: `「${f.group.category}」判斷不碰減碼`, tone: "neg" });
  }
  if (f.quadrant === "領先" || f.quadrant === "改善") {
    const pts = f.quadrant === "領先" ? 8 : 6;
    if (pts > sectorPts) {
      sectorPts = pts;
      sectorDetail = `族群「${f.sector}」${f.quadrant}象限`;
    }
  }
  if (sectorPts >= 6) {
    s += sectorPts;
    src++;
    sig.push({ label: "族群趨勢", detail: sectorDetail, tone: "pos" });
  } else {
    s += sectorPts;
  }
  if (f.tdcc) {
    s += f.tdcc.view === "converge" ? 3 : 1;
    sig.push({ label: "集保觀察", detail: `${f.tdcc.cutoff}大戶週增 ${fmtPct(f.tdcc.dCum / 100)}，僅作佐證`, tone: "pos" });
  }
  // 短線認核心或動能：月頻資料本來就不是短線訊號，有價值的是營收公布後的漂移
  // （post-announcement drift），所以權重壓在長線的一半。
  if (f.rev) {
    s += 10;
    src++;
    sig.push({ label: `營收${f.rev.label}`, detail: `${f.rev.month} ${f.rev.flags.join("、")}`, tone: "pos" });
  }
  if (f.aboveMa20) s += 4;
  if (f.ma10 !== null && f.ma20 !== null && f.ma10 > f.ma20) s += 3;
  if (f.distHigh !== null && f.distHigh >= -0.03) s += 4; // 貼著 20 日高＝沒套牢賣壓
  s += riskDeduct(f, sig);
  return { feat: f, score: s, signals: sig, sources: src };
}

/** 過門檻並依分數排序。eligible 是能上榜的股票；universe 是算相對強度的母體，含弱勢榜。 */
export function rankPicks(eligible: Feat[], universe: Feat[]): { long: Scored[]; short: Scored[] } {
  const byScore = (a: Scored, b: Scored) => b.score - a.score;
  return {
    // 長線必須有基本面門票；集保與 CB 不計入兩個獨立確認來源。
    long: eligible.map(scoreLong).filter((x) => x.feat.rev && x.feat.ma60 !== null && x.sources >= 2 && x.score > 0).sort(byScore),
    short: eligible.map((f) => scoreShort(f, universe)).filter((x) => x.feat.ma20 !== null && x.sources >= 2 && x.score > 0).sort(byScore),
  };
}
