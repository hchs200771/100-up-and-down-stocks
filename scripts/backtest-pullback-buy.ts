/** Martin Luk 式「強勢股回檔到支撐、收盤重新轉強」全市場回測（另附跳空突破法對照）。 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createPanel, addDayQuotes, addReferenceEvent, finalizePanel, type StockPanel } from './lib/wide-market-panel.ts';

const COST = 0.006; // 手續費兩邊 + 證交稅，保守值
const MIN_MONEY = 3e7; // 20 日均成交值 ≥ 3000 萬
const MAX_HOLD = 60;

const bench = JSON.parse(readFileSync('research/wide-market/benchmark-input.json', 'utf8')).benchmarkTotalReturn;
const calendar: string[] = bench.TaiwanStockPrice.map((r: { date: string }) => r.date).sort();
const panel = createPanel(calendar);
const refs = JSON.parse(readFileSync('data/backtest/wide/actions/twse-ex-references.json', 'utf8')).rows as { code: string; date: string; reference: number; kind: string }[];
const actionByKey = new Map(refs.map((a) => [`${a.date}/${a.code}`, a]));
for (let i = 0; i < calendar.length; i++) {
  for (const source of ['twse', 'tpex']) {
    const file = `data/backtest/wide/daily/${source}/${calendar[i]}.json.gz`;
    if (!existsSync(file)) continue;
    const cached = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8'));
    addDayQuotes(panel, i, cached.rows.map((q: Record<string, any>) => {
      const a = actionByKey.get(`${calendar[i]}/${q.code}`);
      return a ? { ...q, explicitReference: a.reference, changeLabel: a.kind } : q;
    }));
  }
}
const calIdx = new Map(calendar.map((d, i) => [d, i]));
for (const [key, a] of actionByKey) { const i = calIdx.get(key.split('/')[0]); if (i !== undefined) addReferenceEvent(panel, i, a.code, a.reference); }
finalizePanel(panel);
const stocks = [...panel.values()];
const N = calendar.length;

// 每檔預先算均線、均量、均額
interface S { s: StockPanel; ma10: Float64Array; ma20: Float64Array; ma60: Float64Array; vol20: Float64Array; money20: Float64Array }
const sma = (a: Float64Array, n: number) => {
  const out = new Float64Array(a.length).fill(NaN); let sum = 0;
  for (let i = 0; i < a.length; i++) { sum += a[i]; if (i >= n) sum -= a[i - n]; if (i >= n - 1) out[i] = sum / n; }
  return out;
};
const pre: S[] = stocks.map((s) => ({ s, ma10: sma(s.adjustedClose, 10), ma20: sma(s.adjustedClose, 20), ma60: sma(s.adjustedClose, 60), vol20: sma(s.volume, 20), money20: sma(s.money, 20) }));
const ok = (x: S, from: number, to: number) => { // 區間內同一段、價格有效
  const seg = x.s.segmentId[to]; if (seg < 0 || from < 0) return false;
  for (let i = from; i <= to; i++) if (x.s.segmentId[i] !== seg || !(x.s.adjustedClose[i] > 0) || !(x.s.adjustedLow[i] > 0)) return false;
  return true;
};

// 等權大盤（流動性池）日報酬，做超額比較
const ewDaily = new Float64Array(N).fill(0);
for (let i = 1; i < N; i++) {
  let sum = 0, n = 0;
  for (const x of pre) {
    const s = x.s;
    if (!s.seen[i] || !s.seen[i - 1] || !(x.money20[i - 1] >= MIN_MONEY) || s.segmentId[i] !== s.segmentId[i - 1]) continue;
    const r = s.adjustedClose[i] / s.adjustedClose[i - 1] - 1;
    if (Number.isFinite(r) && Math.abs(r) < 0.11) { sum += r; n++; }
  }
  ewDaily[i] = n ? sum / n : 0;
}
const ewRet = (a: number, b: number) => { let p = 1; for (let i = a + 1; i <= b; i++) p *= 1 + ewDaily[i]; return p - 1; };

interface Trade { code: string; name: string; date: string; year: string; ret: number; r: number; excess: number; hold: number; risk: number; fwd: Record<number, number | null>; exit: string }
type Exit = 'ma10' | 'ma20';
/** 進場：signal 日收盤（close）或隔日開盤（open）；出場：停損觸及當下 / 收盤跌破均線當日收盤 */
function simulate(x: S, t: number, stop: number, entryMode: 'close' | 'open', exit: Exit): Omit<Trade, 'code' | 'name' | 'date' | 'year' | 'fwd'> | null {
  const s = x.s;
  let e = t, entry = s.adjustedClose[t];
  if (entryMode === 'open') { e = t + 1; if (e >= N || !s.seen[e] || s.segmentId[e] !== s.segmentId[t]) return null; entry = s.adjustedOpen[e]; if (entry <= stop) return null; }
  const risk = (entry - stop) / entry;
  const ma = exit === 'ma10' ? x.ma10 : x.ma20;
  let px = NaN, j = e, why = 'max';
  for (j = e + 1; j < N && j <= e + MAX_HOLD; j++) {
    if (s.segmentId[j] !== s.segmentId[t]) { px = s.adjustedClose[j - 1]; why = 'gap'; j--; break; }
    if (!s.seen[j]) continue;
    if (s.adjustedLow[j] <= stop) { px = Math.min(s.adjustedOpen[j], stop); why = 'stop'; break; }
    if (s.adjustedClose[j] < ma[j]) { px = s.adjustedClose[j]; why = 'trail'; break; }
  }
  if (Number.isNaN(px)) { j = Math.min(j, N - 1); px = s.adjustedClose[j]; if (j === N - 1 && why === 'max') why = 'open'; }
  const ret = px / entry - 1 - COST;
  return { ret, r: (px / entry - 1) / risk, excess: ret - ewRet(e, j), hold: j - e, risk, exit: why };
}
const fwd = (x: S, t: number) => Object.fromEntries([5, 10, 20].map((h) => [h, t + h < N && x.s.segmentId[t + h] === x.s.segmentId[t] ? x.s.adjustedClose[t + h] / x.s.adjustedClose[t] - 1 - ewRet(t, t + h) : null]));

// ---- 回檔買進法訊號 ----
interface PbOpts { runup: number; minDepth: number; maxDepth: number; maxRisk: number; volDry: boolean; touch: number }
function pullbackSignals(o: PbOpts) {
  const sig: { x: S; t: number; stop: number }[] = [];
  for (const x of pre) {
    const s = x.s; let cooldown = -1;
    for (let t = 120; t < N; t++) {
      if (t < cooldown || !s.seen[t] || !s.seen[t - 1]) continue;
      if (!(x.money20[t] >= MIN_MONEY) || !(s.close[t] >= 10) || !ok(x, t - 100, t)) continue;
      const c = s.adjustedClose[t];
      // 趨勢：MA20 > MA60 且 MA60 上升、站上 MA20
      if (!(x.ma20[t] > x.ma60[t] && x.ma60[t] > x.ma60[t - 20] && c > x.ma20[t])) continue;
      // 前一波上漲：近 40 日高點 H，H 之前 60 日低點 L，漲幅 ≥ runup
      let h = t - 3, H = 0;
      for (let i = t - 40; i <= t - 3; i++) if (s.adjustedHigh[i] > H) { H = s.adjustedHigh[i]; h = i; }
      let L = Infinity; for (let i = h - 60; i <= h; i++) L = Math.min(L, s.adjustedLow[i]);
      if (H / L - 1 < o.runup) continue;
      // 回檔：H 之後最低點的深度
      let pl = Infinity; for (let i = h + 1; i <= t; i++) pl = Math.min(pl, s.adjustedLow[i]);
      const depth = 1 - pl / H;
      if (depth < o.minDepth || depth > o.maxDepth || c >= H) continue;
      // 回到支撐：近 3 日低點碰到 MA20 附近
      let lo3 = Infinity; for (let i = t - 3; i <= t; i++) lo3 = Math.min(lo3, s.adjustedLow[i] / x.ma20[i]);
      if (lo3 > 1 + o.touch) continue;
      // 量縮：回檔期間均量 < 上漲段均量
      if (o.volDry) {
        let vp = 0; for (let i = h + 1; i < t; i++) vp += s.volume[i]; vp /= Math.max(1, t - h - 1);
        if (!(vp < x.vol20[h])) continue;
      }
      // 重新轉強：收盤站上前一日高點、收在當日上半部
      if (!(c > s.adjustedHigh[t - 1] && (c - s.adjustedLow[t]) >= 0.5 * (s.adjustedHigh[t] - s.adjustedLow[t]))) continue;
      let stop = Infinity; for (let i = t - 5; i <= t; i++) stop = Math.min(stop, s.adjustedLow[i]);
      stop *= 0.995;
      const risk = 1 - stop / c;
      if (risk > o.maxRisk || risk < 0.01) continue;
      sig.push({ x, t, stop }); cooldown = t + 10;
    }
  }
  return sig;
}
// ---- 跳空突破法訊號 ----
function gapSignals(gap: number, volX: number, noLimit = false, onlyLimit = false) {
  const sig: { x: S; t: number; stop: number }[] = [];
  for (const x of pre) {
    const s = x.s; let cooldown = -1;
    for (let t = 120; t < N; t++) {
      if (t < cooldown || !s.seen[t] || !s.seen[t - 1] || !(x.money20[t - 1] >= MIN_MONEY) || !(s.close[t] >= 10) || !ok(x, t - 61, t)) continue;
      const o = s.adjustedOpen[t], c = s.adjustedClose[t], pc = s.adjustedClose[t - 1];
      if (!(o / pc - 1 >= gap && c >= o && s.volume[t] >= volX * x.vol20[t - 1] && c > x.ma60[t])) continue;
      if (noLimit && c / pc - 1 >= 0.095) continue; // 收漲停買不到
      if (onlyLimit && c / pc - 1 < 0.095) continue;
      const stop = s.adjustedLow[t] * 0.995;
      if (1 - stop / c < 0.01) continue;
      sig.push({ x, t, stop }); cooldown = t + 10;
    }
  }
  return sig;
}

function run(label: string, sig: { x: S; t: number; stop: number }[], entryMode: 'close' | 'open', exit: Exit) {
  const trades: Trade[] = [];
  for (const { x, t, stop } of sig) {
    const r = simulate(x, t, stop, entryMode, exit);
    if (r) trades.push({ ...r, code: x.s.code, name: x.s.nameByIndex[t], date: calendar[t], year: calendar[t].slice(0, 4), fwd: fwd(x, t) });
  }
  return { label, entryMode, exit, ...stats(trades), byYear: Object.fromEntries([...new Set(trades.map((t) => t.year))].sort().map((y) => [y, stats(trades.filter((t) => t.year === y), false)])), trades };
}
function stats(tr: Trade[], full = true) {
  const m = (a: number[]) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN;
  const sorted = tr.map((t) => t.ret).sort((a, b) => a - b);
  const wins = tr.filter((t) => t.ret > 0), losses = tr.filter((t) => t.ret <= 0);
  const pf = -wins.reduce((s, t) => s + t.ret, 0) / losses.reduce((s, t) => s + t.ret, 0);
  const pct = (v: number) => +(v * 100).toFixed(2);
  const base = { n: tr.length, win: pct(wins.length / tr.length), avg: pct(m(sorted)), excess: pct(m(tr.map((t) => t.excess))), avgR: +m(tr.map((t) => t.r)).toFixed(2) };
  if (!full) return base;
  const f = (h: number) => { const v = tr.map((t) => t.fwd[h]).filter((x): x is number => x !== null); return { ex: pct(m(v)), win: pct(v.filter((x) => x > 0).length / v.length) }; };
  return { ...base, median: pct(sorted[Math.floor(sorted.length / 2)]), avgWin: pct(m(wins.map((t) => t.ret))), avgLoss: pct(m(losses.map((t) => t.ret))), pf: +pf.toFixed(2), hold: +m(tr.map((t) => t.hold)).toFixed(1), risk: pct(m(tr.map((t) => t.risk))), stopRate: pct(tr.filter((t) => t.exit === 'stop').length / tr.length), fwdExcess: { d5: f(5), d10: f(10), d20: f(20) }, perDay: +(tr.length / new Set(tr.map((t) => t.date)).size).toFixed(2), daysWithSignal: new Set(tr.map((t) => t.date)).size };
}
// 對照組：同樣「強勢股＋多頭排列」任一天買（不等回檔轉強），看訊號本身有沒有增量
function baselineFwd() {
  const v: Record<number, number[]> = { 5: [], 10: [], 20: [] };
  for (const x of pre) {
    const s = x.s;
    for (let t = 120; t < N; t += 5) {
      if (!s.seen[t] || !(x.money20[t] >= MIN_MONEY) || !(s.close[t] >= 10) || !ok(x, t - 100, t)) continue;
      if (!(x.ma20[t] > x.ma60[t] && x.ma60[t] > x.ma60[t - 20] && s.adjustedClose[t] > x.ma20[t])) continue;
      let H = 0, h = t; for (let i = t - 40; i <= t; i++) if (s.adjustedHigh[i] > H) { H = s.adjustedHigh[i]; h = i; }
      let L = Infinity; for (let i = h - 60; i <= h; i++) L = Math.min(L, s.adjustedLow[i]);
      if (H / L - 1 < 0.3) continue;
      const f = fwd(x, t); for (const k of [5, 10, 20]) if (f[k] !== null) v[k].push(f[k]!);
    }
  }
  const m = (a: number[]) => +(a.reduce((s, x) => s + x, 0) / a.length * 100).toFixed(2);
  return Object.fromEntries([5, 10, 20].map((k) => [`d${k}`, { n: v[k].length, ex: m(v[k]), win: +(v[k].filter((x) => x > 0).length / v[k].length * 100).toFixed(2) }]));
}

const base: PbOpts = { runup: 0.3, minDepth: 0.08, maxDepth: 0.35, maxRisk: 0.08, volDry: true, touch: 0.03 };
const variants: [string, PbOpts][] = [
  ['主版本：漲30%、回檔8-35%、量縮、碰MA20、停損≤8%', base],
  ['不要求量縮', { ...base, volDry: false }],
  ['前波漲50%以上', { ...base, runup: 0.5 }],
  ['停損≤5%（更貼近停損）', { ...base, maxRisk: 0.05 }],
  ['淺回檔 8-20%', { ...base, maxDepth: 0.2 }],
];
const results: any[] = [];
for (const [label, o] of variants) {
  const sig = pullbackSignals(o);
  for (const [em, ex] of [['open', 'ma10'], ['close', 'ma10'], ['open', 'ma20']] as const) {
    if (label !== variants[0][0] && !(em === 'open' && ex === 'ma10')) continue;
    results.push(run(`回檔買進｜${label}`, sig, em, ex));
  }
}
for (const [gap, vx] of [[0.04, 2], [0.06, 3]]) for (const nl of [false, true]) results.push(run(`跳空突破｜開高≥${gap * 100}%、量≥${vx}倍、收≥開${nl ? '、排除收漲停' : ''}`, gapSignals(gap, vx, nl), 'close', 'ma10'));
results.push(run('跳空突破｜開高≥4%、量≥2倍、只取收漲停、隔日開盤進', gapSignals(0.04, 2, false, true), 'open', 'ma10'));
results.push(run('跳空突破｜開高≥4%、量≥2倍、排除收漲停、隔日開盤進', gapSignals(0.04, 2, true), 'open', 'ma10'));
const baseline = baselineFwd();
writeFileSync('data/backtest/pullback-buy-results.json', JSON.stringify({ generatedAt: new Date().toISOString(), period: [calendar[120], calendar.at(-1)], cost: COST, minMoney: MIN_MONEY, baseline, results: results.map(({ trades, ...r }) => ({ ...r, recent: trades.slice(-0).sort((a: Trade, b: Trade) => b.date.localeCompare(a.date)).slice(0, 30) })) }, null, 2));
console.log('baseline 強勢股任一天買（扣等權大盤後）', JSON.stringify(baseline));
for (const { trades, byYear, ...r } of results) { console.log('\n' + JSON.stringify(r)); console.log('  byYear', JSON.stringify(byYear)); }
