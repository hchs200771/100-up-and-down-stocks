/** 趨勢狀態的四種常見定義。只用當天（含）以前的資料；1＝上升、-1＝下降、0＝還不能判斷。 */
export interface Bars { high: ArrayLike<number>; low: ArrayLike<number>; close: ArrayLike<number>; length: number }
/** flip＝收盤越過這個價位，趨勢就會改變（近似值，用來算「離轉折多遠」） */
export interface Trend { state: Int8Array; flip: Float64Array }
export type TrendId = "supertrend" | "ema" | "channel" | "ma60";

export function ema(close: ArrayLike<number>, n: number, len: number): Float64Array {
  const out = new Float64Array(n).fill(NaN), k = 2 / (len + 1);
  let e = 0;
  for (let i = 0; i < n; i++) {
    e = i < len ? e + close[i] / len : e + k * (close[i] - e);
    if (i >= len - 1) out[i] = e;
  }
  return out;
}
export function sma(a: ArrayLike<number>, n: number, len: number): Float64Array {
  const out = new Float64Array(n).fill(NaN);
  let s = 0;
  for (let i = 0; i < n; i++) { s += a[i]; if (i >= len) s -= a[i - len]; if (i >= len - 1) out[i] = s / len; }
  return out;
}
export function rsi(close: ArrayLike<number>, n: number, len = 14): Float64Array {
  const out = new Float64Array(n).fill(NaN);
  let up = 0, dn = 0;
  for (let i = 1; i < n; i++) {
    const d = close[i] - close[i - 1], u = Math.max(d, 0), v = Math.max(-d, 0);
    if (i <= len) { up += u / len; dn += v / len; } else { up += (u - up) / len; dn += (v - dn) / len; }
    if (i >= len) out[i] = up + dn > 0 ? 100 * up / (up + dn) : 50;
  }
  return out;
}

export function trend(id: TrendId, b: Bars): Trend {
  const n = b.length, state = new Int8Array(n), flip = new Float64Array(n).fill(NaN);
  if (id === "supertrend") { // ATR 10 日 × 3
    let atr = 0, ub = NaN, lb = NaN, s = 0;
    for (let i = 1; i < n; i++) {
      const pc = b.close[i - 1], tr = Math.max(b.high[i], pc) - Math.min(b.low[i], pc);
      atr = i <= 10 ? atr + tr / 10 : atr + (tr - atr) / 10;
      if (i < 10) continue;
      const mid = (b.high[i] + b.low[i]) / 2, u = mid + 3 * atr, l = mid - 3 * atr;
      const pu = ub, pl = lb;
      ub = !(pu < u) || pc > pu ? u : pu;
      lb = !(pl > l) || pc < pl ? l : pl;
      if (s === 0) s = b.close[i] >= mid ? 1 : -1;
      else if (s < 0 && b.close[i] > pu) s = 1;
      else if (s > 0 && b.close[i] < pl) s = -1;
      state[i] = s; flip[i] = s > 0 ? lb : ub;
    }
  } else if (id === "ema") { // 20 日與 60 日指數均線交叉
    const f = ema(b.close, n, 20), g = ema(b.close, n, 60);
    for (let i = 59; i < n; i++) { state[i] = f[i] > g[i] ? 1 : -1; flip[i] = g[i]; }
  } else if (id === "channel") { // 突破前 40 日最高轉多、跌破前 20 日最低轉空
    let s = 0;
    for (let i = 40; i < n; i++) {
      let hi = -Infinity, lo = Infinity;
      for (let k = i - 40; k < i; k++) { if (b.high[k] > hi) hi = b.high[k]; if (k >= i - 20 && b.low[k] < lo) lo = b.low[k]; }
      if (b.close[i] > hi) s = 1; else if (b.close[i] < lo) s = -1;
      state[i] = s; flip[i] = s > 0 ? lo : hi;
    }
  } else { // 連續 3 天收在季線（60 日均線）另一側才算改變
    const m = sma(b.close, n, 60);
    let s = 0, run = 0;
    for (let i = 59; i < n; i++) {
      const side = b.close[i] >= m[i] ? 1 : -1;
      run = Math.sign(run) === side ? run + side : side;
      if (s === 0 || Math.abs(run) >= 3) s = side;
      state[i] = s; flip[i] = m[i];
    }
  }
  return { state, flip };
}
