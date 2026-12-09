/**
 * Martin Luk 式回檔買進的訊號規則（日線、收盤觸發）。回測 scripts/backtest-martin-luk.ts
 * 與每日掃描 scripts/build-pullback-scan.ts 共用，兩邊的規則不會走鐘。
 *
 * 價格陣列一律用「還原」開高低收，同一段連續資料；rawClose 只用來擋 10 元以下的股票。
 */
type Arr = ArrayLike<number>;

export interface Bars {
  open: Arr; high: Arr; low: Arr; close: Arr; volume: Arr; money: Arr; rawClose: Arr;
  e9: Float64Array; e21: Float64Array; e50: Float64Array; adr: Float64Array; money20: Float64Array;
}

export interface SignalOpts { minAdr: number; maxRisk: number; confluence: boolean; minMoney: number }
export const SCAN_OPTS: SignalOpts = { minAdr: 0.03, maxRisk: 0.05, confluence: false, minMoney: 3e7 };

export interface Signal { stop: number; risk: number; mom: number; supports: string[] }

export function ema(a: Arr, n: number): Float64Array {
  const out = new Float64Array(a.length).fill(NaN), k = 2 / (n + 1); let v = NaN;
  for (let i = 0; i < a.length; i++) { if (!(a[i] > 0)) { out[i] = v; continue; } v = Number.isNaN(v) ? a[i] : a[i] * k + v * (1 - k); out[i] = v; }
  return out;
}
export function sma(a: Arr, n: number): Float64Array {
  const out = new Float64Array(a.length).fill(NaN); let sum = 0;
  for (let i = 0; i < a.length; i++) { sum += a[i]; if (i >= n) sum -= a[i - n]; if (i >= n - 1) out[i] = sum / n; }
  return out;
}

export function prepareBars(b: Omit<Bars, 'e9' | 'e21' | 'e50' | 'adr' | 'money20'>): Bars {
  const range = new Float64Array(b.close.length);
  for (let i = 0; i < range.length; i++) range[i] = b.low[i] > 0 ? b.high[i] / b.low[i] - 1 : 0;
  return { ...b, e9: ema(b.close, 9), e21: ema(b.close, 21), e50: ema(b.close, 50), adr: sma(range, 20), money20: sma(b.money, 20) };
}

/** 從前 lookback 日最低點錨定的 AVWAP（典型價 × 成交量） */
export function avwapFromLow(b: Bars, t: number, lookback: number): number {
  let a = t, lo = Infinity;
  for (let i = t - lookback; i < t; i++) if (b.low[i] < lo) { lo = b.low[i]; a = i; }
  let pv = 0, v = 0;
  for (let i = a; i <= t; i++) { pv += (b.high[i] + b.low[i] + b.close[i]) / 3 * b.volume[i]; v += b.volume[i]; }
  return v > 0 ? pv / v : NaN;
}

/** 趨勢與動能條件（不含當日觸發）：流動性、ADR、EMA 9>21>50 且 21 上升、1/3/6 月任一漲 ≥30%。需要 t ≥ 127 */
export function leaderAt(b: Bars, t: number, o: SignalOpts): { mom: number } | null {
  if (t < 127 || !(b.money20[t] >= o.minMoney) || !(b.rawClose[t] >= 10) || !(b.adr[t] >= o.minAdr)) return null;
  if (!(b.e9[t] > b.e21[t] && b.e21[t] > b.e50[t] && b.e21[t] > b.e21[t - 5])) return null;
  const c = b.close[t];
  const mom = Math.max(c / b.close[t - 21], c / b.close[t - 63], c / b.close[t - 126]) - 1;
  return mom >= 0.3 ? { mom } : null;
}

/** 支撐：前一日 EMA9、EMA21，與近 126 日低點起算的 AVWAP */
export function supportsAt(b: Bars, t: number): [string, number][] {
  return [['EMA9', b.e9[t - 1]], ['EMA21', b.e21[t - 1]], ['AVWAP', avwapFromLow(b, t, 126)]];
}

/** t 日收盤是否觸發：領漲股、先回檔 ≥5%、盤中碰支撐並收回、紅K收上半部、非漲停、停損(當日低)距離 1%~maxRisk */
export function pullbackSignal(b: Bars, t: number, o: SignalOpts): Signal | null {
  const lead = leaderAt(b, t, o); if (!lead) return null;
  const c = b.close[t], lo = b.low[t], hi = b.high[t];
  let hc = 0; for (let i = t - 10; i < t; i++) hc = Math.max(hc, b.close[i]);
  if (hc < c * 1.05) return null;
  const touched = supportsAt(b, t).filter(([, v]) => lo <= v * 1.01 && c > v).map(([k]) => k);
  if (touched.length < (o.confluence ? 2 : 1)) return null;
  if (!(c > b.open[t] && c - lo >= 0.5 * (hi - lo))) return null;
  if (c / b.close[t - 1] - 1 >= 0.095) return null;
  const stop = lo * 0.995, risk = 1 - stop / c;
  if (risk > o.maxRisk || risk < 0.01) return null;
  return { stop, risk, mom: lead.mom, supports: touched };
}
