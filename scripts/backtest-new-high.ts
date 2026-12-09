/** 「買創新高、停損守突破點／突破 K 棒低點」全台股回測（摩根大通式新高突破說法）。 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createPanel, addDayQuotes, addReferenceEvent, finalizePanel, type StockPanel } from './lib/wide-market-panel.ts';

const COST = Number(process.env.COST ?? 0.006); // 來回手續費＋證交稅，保守值
const MIN_MONEY = 3e7;
const MAX_HOLD = 120;
const RECENT_FROM = '2021-10-01'; // 近 5 年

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
const N = calendar.length;

interface S { s: StockPanel; ma10: Float64Array; ma20: Float64Array; money20: Float64Array }
const sma = (a: Float64Array, n: number) => {
  const out = new Float64Array(a.length).fill(NaN); let sum = 0;
  for (let i = 0; i < a.length; i++) { sum += a[i]; if (i >= n) sum -= a[i - n]; if (i >= n - 1) out[i] = sum / n; }
  return out;
};
const pre: S[] = [...panel.values()].map((s) => ({ s, ma10: sma(s.adjustedClose, 10), ma20: sma(s.adjustedClose, 20), money20: sma(s.money, 20) }));
const ok = (x: S, from: number, to: number) => {
  const seg = x.s.segmentId[to]; if (seg < 0 || from < 0) return false;
  for (let i = from; i <= to; i++) if (x.s.segmentId[i] !== seg || !(x.s.adjustedClose[i] > 0) || !(x.s.adjustedHigh[i] > 0)) return false;
  return true;
};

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

// ---- 產業：月營收檔的 ind 欄位；產業指數 = 成員等權日報酬累乘 ----
const indOf = new Map<string, string>();
for (const f of readdirSync('data/revenue-history').filter((f) => f >= '2019-01.json').sort()) for (const [code, v] of Object.entries(JSON.parse(readFileSync(`data/revenue-history/${f}`, 'utf8')).stocks as Record<string, { ind?: string }>)) if (v.ind) indOf.set(code, v.ind);
const indIdx = new Map<string, Float64Array>();
{
  const sums = new Map<string, { s: Float64Array; n: Float64Array }>();
  for (const x of pre) {
    const ind = indOf.get(x.s.code); if (!ind) continue;
    if (!sums.has(ind)) sums.set(ind, { s: new Float64Array(N), n: new Float64Array(N) });
    const a = sums.get(ind)!;
    for (let i = 1; i < N; i++) {
      if (!x.s.seen[i] || !x.s.seen[i - 1] || x.s.segmentId[i] !== x.s.segmentId[i - 1]) continue;
      const r = x.s.adjustedClose[i] / x.s.adjustedClose[i - 1] - 1;
      if (Number.isFinite(r) && Math.abs(r) < 0.11) { a.s[i] += r; a.n[i]++; }
    }
  }
  for (const [ind, a] of sums) { const v = new Float64Array(N); v[0] = 1; for (let i = 1; i < N; i++) v[i] = v[i - 1] * (1 + (a.n[i] >= 3 ? a.s[i] / a.n[i] : 0)); indIdx.set(ind, v); }
}
/** 產業指數距 250 日高點 ≤ tol */
const industryNearHigh = (code: string, t: number, tol: number) => {
  const v = indIdx.get(indOf.get(code) ?? ''); if (!v || t < 250) return null;
  let m = 0; for (let i = t - 250; i <= t; i++) m = Math.max(m, v[i]);
  return v[t] >= m * (1 - tol);
};

// ---- 訊號：收盤突破前 L 日最高價；fresh = 前高至少 base 日前設下（整理後第一次突破） ----
interface Sig { x: S; t: number; H: number; limitUp: boolean }
function signals(L: number, base: number, maxBase = Infinity): Sig[] {
  const out: Sig[] = [];
  for (const x of pre) {
    const s = x.s; let cooldown = -1;
    for (let t = L; t < N; t++) {
      if (t < cooldown || !s.seen[t] || !s.seen[t - 1] || !(x.money20[t - 1] >= MIN_MONEY) || !(s.close[t] >= 10)) continue;
      const c = s.adjustedClose[t];
      if (!(c > s.adjustedHigh[t - 1])) continue; // 快篩
      if (!ok(x, t - L, t)) continue;
      let H = 0, h = t - 1; for (let i = t - L; i < t; i++) if (s.adjustedHigh[i] > H) { H = s.adjustedHigh[i]; h = i; }
      if (!(c > H) || t - h < base || t - h >= maxBase) continue;
      out.push({ x, t, H, limitUp: c / s.adjustedClose[t - 1] - 1 >= 0.095 }); cooldown = t + 20;
    }
  }
  return out;
}

type Stop = 'bar' | 'h1' | 'h2' | 'h5' | 'none';
type Exit = 'ma10' | 'ma20' | 'd20' | 'd60' | 'black' | 'black2';
interface Trade { code: string; date: string; ret: number; r: number; excess: number; hold: number; risk: number; exit: string }
function simulate(g: Sig, stopRule: Stop, entryMode: 'close' | 'open', exit: Exit): Omit<Trade, 'code' | 'date'> | null {
  const { x, t, H } = g; const s = x.s;
  let e = t, entry = s.adjustedClose[t];
  if (entryMode === 'open') { e = t + 1; if (e >= N || !s.seen[e] || s.segmentId[e] !== s.segmentId[t]) return null; entry = s.adjustedOpen[e]; }
  const stop = stopRule === 'bar' ? s.adjustedLow[t] * 0.999 : stopRule === 'h1' ? H * 0.99 : stopRule === 'h2' ? H * 0.98 : stopRule === 'h5' ? H * 0.95 : 0;
  if (stopRule !== 'none' && entry <= stop * 1.002) return null; // 隔日開盤已跌破停損，不進
  const risk = stopRule === 'none' ? 0.1 : (entry - stop) / entry;
  const fixed = exit === 'd20' ? 20 : exit === 'd60' ? 60 : MAX_HOLD;
  const ma = exit === 'ma10' ? x.ma10 : x.ma20;
  let px = NaN, j = e, why = 'max';
  for (j = e + 1; j < N && j <= e + fixed; j++) {
    if (s.segmentId[j] !== s.segmentId[t]) { j--; px = s.adjustedClose[j]; why = 'gap'; break; }
    if (!s.seen[j]) continue;
    if (s.adjustedLow[j] <= stop) { px = Math.min(s.adjustedOpen[j], stop); why = 'stop'; break; }
    if ((exit === 'ma10' || exit === 'ma20') && s.adjustedClose[j] < ma[j]) { px = s.adjustedClose[j]; why = 'trail'; break; }
    // black：第一根黑 K（收<開）收盤出場；black2：黑 K 且收盤跌破前一日低點
    if (exit === 'black' && s.adjustedClose[j] < s.adjustedOpen[j]) { px = s.adjustedClose[j]; why = 'trail'; break; }
    if (exit === 'black2' && s.adjustedClose[j] < s.adjustedOpen[j] && s.adjustedClose[j] < s.adjustedLow[j - 1]) { px = s.adjustedClose[j]; why = 'trail'; break; }
  }
  if (Number.isNaN(px)) { j = Math.min(j, N - 1, e + fixed); px = s.adjustedClose[j]; }
  if (!(px > 0)) return null;
  const ret = px / entry - 1 - COST;
  return { ret, r: ret / risk, excess: ret - ewRet(e, j), hold: j - e, risk, exit: why };
}
const pct = (v: number) => +(v * 100).toFixed(2);
const mean = (a: number[]) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN;
function stats(tr: Trade[]) {
  const wins = tr.filter((t) => t.ret > 0), losses = tr.filter((t) => t.ret <= 0);
  const aw = mean(wins.map((t) => t.ret)), al = mean(losses.map((t) => t.ret));
  return { n: tr.length, win: pct(wins.length / tr.length), avg: pct(mean(tr.map((t) => t.ret))), avgWin: pct(aw), avgLoss: pct(al), payoff: +(aw / -al).toFixed(2), pf: +(-wins.reduce((s, t) => s + t.ret, 0) / losses.reduce((s, t) => s + t.ret, 0)).toFixed(2), avgR: +mean(tr.map((t) => t.r)).toFixed(2), excess: pct(mean(tr.map((t) => t.excess))), risk: pct(mean(tr.map((t) => t.risk))), hold: +mean(tr.map((t) => t.hold)).toFixed(1), stopRate: pct(tr.filter((t) => t.exit === 'stop').length / tr.length) };
}
function run(label: string, sig: Sig[], stopRule: Stop, entryMode: 'close' | 'open', exit: Exit) {
  const trades: Trade[] = [];
  for (const g of sig) { const r = simulate(g, stopRule, entryMode, exit); if (r) trades.push({ ...r, code: g.x.s.code, date: calendar[g.t] }); }
  const recent = trades.filter((t) => t.date >= RECENT_FROM);
  const years = [...new Set(trades.map((t) => t.date.slice(0, 4)))].sort();
  return { label, stopRule, entryMode, exit, recent5y: stats(recent), all: stats(trades), byYear: Object.fromEntries(years.map((y) => { const s = stats(trades.filter((t) => t.date.startsWith(y))); return [y, { n: s.n, win: s.win, avg: s.avg, payoff: s.payoff, excess: s.excess }]; })) };
}
// 對照：新高訊號後 20/60 日超額 vs 所有流動股票任一天
function fwdCompare(sig: Sig[]) {
  const f = (x: S, t: number, h: number) => t + h < N && x.s.segmentId[t + h] === x.s.segmentId[t] ? x.s.adjustedClose[t + h] / x.s.adjustedClose[t] - 1 - ewRet(t, t + h) : null;
  const agg = (pairs: { x: S; t: number }[]) => Object.fromEntries([20, 60].map((h) => { const v = pairs.filter((p) => calendar[p.t] >= RECENT_FROM).map((p) => f(p.x, p.t, h)).filter((z): z is number => z !== null); return [`d${h}`, { n: v.length, ex: pct(mean(v)), win: pct(v.filter((z) => z > 0).length / v.length) }]; }));
  const all: { x: S; t: number }[] = [];
  for (const x of pre) for (let t = 250; t < N; t += 5) if (x.s.seen[t] && x.money20[t] >= MIN_MONEY && x.s.close[t] >= 10 && x.s.adjustedClose[t] > 0) all.push({ x, t });
  return { signal: agg(sig), signalNoLimit: agg(sig.filter((g) => !g.limitUp)), anyDay: agg(all) };
}

const results: any[] = [];
const fwd: Record<string, any> = {};
for (const [L, base, name] of [[250, 20, '52週新高（前高≥20日前，整理後首次突破）'], [250, 1, '52週新高（任何一次新高）'], [750, 20, '3年新高（前高≥20日前）']] as const) {
  const sig = signals(L, base);
  const noLimit = sig.filter((g) => !g.limitUp);
  fwd[name] = fwdCompare(sig);
  for (const stop of ['bar', 'h1', 'h2', 'h5', 'none'] as Stop[]) for (const exit of ['ma20', 'ma10', 'd20', 'd60'] as Exit[]) {
    if (L !== 250 || base !== 20) { if (!(exit === 'ma20' && (stop === 'bar' || stop === 'h2'))) continue; }
    results.push(run(`${name}｜收盤進（排除收漲停）｜停損${stop}｜出場${exit}`, noLimit, stop, 'close', exit));
    if (exit === 'ma20' && (stop === 'bar' || stop === 'h2')) results.push(run(`${name}｜隔日開盤進（含漲停）｜停損${stop}｜出場${exit}`, sig, stop, 'open', exit));
  }
}
{
  const sig = signals(250, 20).filter((g) => !g.limitUp);
  const withInd = sig.filter((g) => industryNearHigh(g.x.s.code, g.t, 0.02) === true);
  const noInd = sig.filter((g) => industryNearHigh(g.x.s.code, g.t, 0.02) === false);
  fwd['族群同步創高（產業指數距高≤2%）'] = fwdCompare(withInd); fwd['族群未創高'] = fwdCompare(noInd);
  for (const exit of ['black', 'black2'] as Exit[]) for (const stop of ['bar', 'h5'] as Stop[]) results.push(run(`52週新高（首次突破）｜收盤進（排除收漲停）｜停損${stop}｜出場${exit}`, sig, stop, 'close', exit));
  for (const [name, g] of [['族群同步創高', withInd], ['族群未創高', noInd]] as const) for (const [stop, exit] of [['bar', 'ma20'], ['h5', 'ma20'], ['bar', 'd60']] as [Stop, Exit][]) results.push(run(`52週新高（首次突破）＋${name}｜收盤進（排除收漲停）｜停損${stop}｜出場${exit}`, g, stop, 'close', exit));
}
// 距上一個高點多久：拉回再創高（前高 2～20 日前）vs 整理後首次 vs 很久沒創高的第一根
const gapGrid: any[] = [];
for (const L of [250, 500]) for (const [lo, hi] of [[2, 20], [2, 5], [5, 20], [20, 60], [60, 120], [120, 250], [250, 500]]) {
  if (lo >= L) continue;
  const sig = signals(L, lo, hi).filter((g) => !g.limitUp);
  const f = fwdCompare(sig);
  const row: any = { L, gap: `${lo}-${hi}`, fwd20: f.signal.d20, fwd60: f.signal.d60 };
  for (const [stop, exit] of [['bar', 'ma20'], ['h5', 'ma20'], ['bar', 'd60']] as [Stop, Exit][]) { const r = run('', sig, stop, 'close', exit); row[`${stop}/${exit}`] = { ...r.recent5y, allYears: r.all, byYear: r.byYear, yearsPosEx: Object.values(r.byYear).filter((v: any) => v.excess > 0).length + '/' + Object.keys(r.byYear).length }; }
  gapGrid.push(row);
}
fwd.gapGrid = gapGrid;
writeFileSync('data/backtest/new-high-results.json', JSON.stringify({ generatedAt: new Date().toISOString(), period: [calendar[250], calendar.at(-1)], recentFrom: RECENT_FROM, cost: COST, minMoney: MIN_MONEY, fwd, results }, null, 2));
console.log(JSON.stringify(fwd, null, 1));
for (const r of results) console.log(`\n${r.label}\n  5y ${JSON.stringify(r.recent5y)}\n  all ${JSON.stringify(r.all)}\n  yr ${JSON.stringify(r.byYear)}`);
