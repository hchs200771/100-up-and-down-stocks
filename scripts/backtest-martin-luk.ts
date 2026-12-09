/** 照 Martin Luk 公開規則的台股日線版：EMA 9>21>50 領漲股、回測 EMA/AVWAP 支撐收盤轉強、緊停損、每筆風險 0.5% 帳戶模擬。 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createPanel, addDayQuotes, addReferenceEvent, finalizePanel, type StockPanel } from './lib/wide-market-panel.ts';
import { prepareBars, pullbackSignal, ema, type Bars } from './lib/pullback-signal.ts';

const SIDE_COST = Number(process.env.SIDE_COST ?? 0.003);
const MIN_MONEY = 3e7;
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
const N = calendar.length;
const taiexTR = new Map<string, number>(bench.TaiwanStockTotalReturnIndex.map((r: { date: string; price: number }) => [r.date, r.price]));

interface S { s: StockPanel; b: Bars }
const pre: S[] = [...panel.values()].map((s) => ({ s, b: prepareBars({ open: s.adjustedOpen, high: s.adjustedHigh, low: s.adjustedLow, close: s.adjustedClose, volume: s.volume, money: s.money, rawClose: s.close }) }));
const ok = (x: S, from: number, to: number) => {
  const seg = x.s.segmentId[to]; if (seg < 0 || from < 0) return false;
  for (let i = from; i <= to; i++) if (x.s.segmentId[i] !== seg || !(x.s.adjustedClose[i] > 0) || !(x.s.adjustedLow[i] > 0)) return false;
  return true;
};

interface Opts { minAdr: number; maxRisk: number; confluence: boolean; exit: 'e9' | 'e21' | 'trim3R'; futuresOnly?: boolean }
const futures = new Set(Object.keys(JSON.parse(readFileSync('data/stock-futures-list.json', 'utf8')).stocks));
interface Sig { x: S; t: number; stop: number; mom: number }
function signals(o: Opts): Sig[] {
  const out: Sig[] = [];
  for (const x of pre) {
    if (o.futuresOnly && !futures.has(x.s.code)) continue;
    const s = x.s; let cooldown = -1;
    for (let t = 130; t < N; t++) {
      if (t < cooldown || !s.seen[t] || !s.seen[t - 1] || !ok(x, t - 127, t)) continue;
      const sig = pullbackSignal(x.b, t, { ...o, minMoney: MIN_MONEY });
      if (!sig) continue;
      const { stop, mom } = sig;
      out.push({ x, t, stop, mom }); cooldown = t + 5;
    }
  }
  return out;
}

interface Fill { day: number; frac: number; px: number }
interface Trade { code: string; t: number; entry: number; risk: number; fills: Fill[]; r: number; ret: number }
function simulate(sig: Sig, exit: Opts['exit']): Trade {
  const { x, t, stop } = sig, s = x.s, entry = s.adjustedClose[t], risk = (entry - stop) / entry;
  const trail = exit === 'e21' ? x.b.e21 : x.b.e9;
  const fills: Fill[] = []; let left = 1, trimmed = 0, j = t;
  for (j = t + 1; j < N && j <= t + MAX_HOLD && left > 1e-9; j++) {
    if (s.segmentId[j] !== s.segmentId[t]) { fills.push({ day: j - 1, frac: left, px: s.adjustedClose[j - 1] }); left = 0; break; }
    if (!s.seen[j]) continue;
    if (s.adjustedLow[j] <= stop) { fills.push({ day: j, frac: left, px: Math.min(s.adjustedOpen[j], stop) }); left = 0; break; }
    if (exit === 'trim3R') { // 每到 3R、6R、9R 減碼 15%（他做空時的規則套到做多）
      while (trimmed < 3 && s.adjustedHigh[j] >= entry * (1 + 3 * (trimmed + 1) * risk)) { trimmed++; const px = Math.max(s.adjustedOpen[j], entry * (1 + 3 * trimmed * risk)); fills.push({ day: j, frac: 0.15, px }); left -= 0.15; }
    }
    if (s.adjustedClose[j] < trail[j]) { fills.push({ day: j, frac: left, px: s.adjustedClose[j] }); left = 0; break; }
  }
  if (left > 1e-9) { const d = Math.min(j, N - 1); fills.push({ day: d, frac: left, px: s.adjustedClose[d] }); }
  const gross = fills.reduce((a, f) => a + f.frac * (f.px / entry - 1), 0);
  return { code: s.code, t, entry, risk, fills, r: gross / risk, ret: gross - 2 * SIDE_COST };
}

/** 帳戶模擬：每筆風險 riskPct、單檔上限 35%、總曝險上限 maxGross；同日訊號依動能排序 */
type Regime = (d: number) => number; // 回傳風險倍數，0 = 不進場
function portfolio(sigs: Sig[], trades: Map<Sig, Trade>, riskPct: number, maxGross: number, regime: Regime = () => 1) {
  const byDay = new Map<number, Sig[]>(); for (const g of sigs) (byDay.get(g.t) ?? byDay.set(g.t, []).get(g.t)!).push(g);
  let cash = 1; const open: { sig: Sig; tr: Trade; shares: number; next: number }[] = [];
  const curve: number[] = []; let peak = 1, mdd = 0, taken = 0;
  const lastPx = (x: S, d: number) => { for (let i = d; i >= 0; i--) if (x.s.adjustedClose[i] > 0) return x.s.adjustedClose[i]; return NaN; };
  for (let d = 130; d < N; d++) {
    for (let k = open.length - 1; k >= 0; k--) { // 處理出場
      const p = open[k];
      while (p.next < p.tr.fills.length && p.tr.fills[p.next].day === d) { const f = p.tr.fills[p.next++]; cash += p.shares * f.frac * f.px * (1 - SIDE_COST); }
      if (p.next >= p.tr.fills.length) open.splice(k, 1);
    }
    const mark = () => cash + open.reduce((a, p) => { const rem = 1 - p.tr.fills.slice(0, p.next).reduce((z, f) => z + f.frac, 0); return a + p.shares * rem * lastPx(p.sig.x, d); }, 0);
    let equity = mark();
    const mult = regime(d);
    for (const g of mult > 0 ? (byDay.get(d) ?? []).sort((a, b) => b.mom - a.mom) : []) {
      if (open.some((p) => p.sig.x === g.x)) continue;
      const tr = trades.get(g)!, gross = equity - cash;
      const size = Math.min(riskPct * mult / tr.risk, 0.35) * equity, room = maxGross * equity - gross;
      const amt = Math.min(size, room, cash + (maxGross - 1) * equity); // 超過 1 倍視為融資
      if (amt < 0.02 * equity) continue;
      cash -= amt * (1 + SIDE_COST); open.push({ sig: g, tr, shares: amt / tr.entry, next: 0 }); taken++;
    }
    equity = mark(); curve.push(equity); peak = Math.max(peak, equity); mdd = Math.max(mdd, 1 - equity / peak);
  }
  const years = (N - 130) / 245, end = curve.at(-1)!;
  const yearly: Record<string, number> = {}; let prevY = '', prevE = 1;
  curve.forEach((e, i) => { const y = calendar[i + 130].slice(0, 4); if (y !== prevY) { if (prevY) yearly[prevY] = +((curve[i - 1] / prevE - 1) * 100).toFixed(1); prevE = prevY ? curve[i - 1] : 1; prevY = y; } });
  yearly[prevY] = +((end / prevE - 1) * 100).toFixed(1);
  return { taken, cagr: +((end ** (1 / years) - 1) * 100).toFixed(1), mdd: +(mdd * 100).toFixed(1), total: +((end - 1) * 100).toFixed(0), yearly };
}
function tradeStats(tr: Trade[]) {
  const m = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
  const wins = tr.filter((t) => t.r > 0), loss = tr.filter((t) => t.r <= 0);
  let streak = 0, worst = 0; for (const t of [...tr].sort((a, b) => a.t - b.t)) { streak = t.ret <= 0 ? streak + 1 : 0; worst = Math.max(worst, streak); }
  const rs = tr.map((t) => t.r).sort((a, b) => b - a);
  return { n: tr.length, win: +(wins.length / tr.length * 100).toFixed(1), avgR: +m(tr.map((t) => t.r)).toFixed(2), avgWinR: +m(wins.map((t) => t.r)).toFixed(2), avgLossR: +m(loss.map((t) => t.r)).toFixed(2), pctOver5R: +(tr.filter((t) => t.r >= 5).length / tr.length * 100).toFixed(1), top: rs.slice(0, 5).map((r) => +r.toFixed(1)), avgRet: +(m(tr.map((t) => t.ret)) * 100).toFixed(2), risk: +(m(tr.map((t) => t.risk)) * 100).toFixed(2), worstStreak: worst };
}

// 盤勢：加權指數收盤 > EMA50
const taiexClose = new Float64Array(N); bench.TaiwanStockPrice.forEach((r: { date: string; close: number }) => { const i = calIdx.get(r.date); if (i !== undefined) taiexClose[i] = r.close; });
const taiexE50 = ema(taiexClose, 50);
const indexTrend: Regime = (d) => taiexClose[d] > taiexE50[d] ? 1 : 0;
/** 策略自身熱度：所有訊號中、在 d 之前已結束的最近 20 筆，淨 R 總和 ≤ 0 時減半（off=0 則停手） */
const selfHeat = (trades: Trade[], off: number): Regime => {
  const done = trades.map((t) => ({ end: t.fills.at(-1)!.day, r: t.ret / t.risk })).sort((a, b) => a.end - b.end);
  const cache = new Map<number, number>(); let k = 0; const last: number[] = [];
  return (d) => { if (cache.has(d)) return cache.get(d)!; while (k < done.length && done[k].end < d) { last.push(done[k++].r); if (last.length > 20) last.shift(); }
    const v = last.length < 20 || last.reduce((a, b) => a + b, 0) > 0 ? 1 : off; cache.set(d, v); return v; };
};
const base: Opts = { minAdr: 0.04, maxRisk: 0.05, confluence: false, exit: 'e9' };
const variants: [string, Opts][] = [
  ['主版本：ADR≥4%、停損≤5%、碰任一支撐、EMA9 出場', base],
  ['ADR≥5%（他的原始門檻）', { ...base, minAdr: 0.05 }],
  ['ADR≥3%', { ...base, minAdr: 0.03 }],
  ['停損≤3.5%', { ...base, maxRisk: 0.035 }],
  ['支撐共振（≥2 條）', { ...base, confluence: true }],
  ['EMA21 出場', { ...base, exit: 'e21' }],
  ['3R/6R/9R 各減碼 15% + EMA9', { ...base, exit: 'trim3R' }],
  ['個股期貨標的、ADR≥3%', { ...base, futuresOnly: true, minAdr: 0.03 }],
  ['個股期貨標的、ADR≥2.5%', { ...base, futuresOnly: true, minAdr: 0.025 }],
  ['個股期貨標的、ADR≥3%、EMA21 出場', { ...base, futuresOnly: true, minAdr: 0.03, exit: 'e21' }],
];
const taiex0 = taiexTR.get(calendar[130])!, taiex1 = taiexTR.get(calendar[N - 1])!;
const yrs = (N - 130) / 245;
{ let pk = 0, dd = 0; for (let i = 130; i < N; i++) { const v = taiexTR.get(calendar[i])!; pk = Math.max(pk, v); dd = Math.max(dd, 1 - v / pk); } console.log(`加權報酬指數 MDD ${(dd * 100).toFixed(1)}%`); }
console.log(`期間 ${calendar[130]}～${calendar[N - 1]}；加權報酬指數 CAGR ${(((taiex1 / taiex0) ** (1 / yrs) - 1) * 100).toFixed(1)}%`);
const out: any[] = [];
for (const [label, o] of variants) {
  const sigs = signals(o), trades = new Map(sigs.map((g) => [g, simulate(g, o.exit)]));
  const ts = [...trades.values()];
  const row = { label, trades: tradeStats(ts), acct_0_5pct_1x: portfolio(sigs, trades, 0.005, 1),
    idx_ema50: portfolio(sigs, trades, 0.005, 1, indexTrend), self_half: portfolio(sigs, trades, 0.005, 1, selfHeat(ts, 0.5)), self_stop: portfolio(sigs, trades, 0.005, 1, selfHeat(ts, 0)), acct_1pct_1x: portfolio(sigs, trades, 0.01, 1), acct_1pct_1_6x: portfolio(sigs, trades, 0.01, 1.6),
    byYear: Object.fromEntries([...new Set(ts.map((t) => calendar[t.t].slice(0, 4)))].sort().map((y) => [y, tradeStats(ts.filter((t) => calendar[t.t].startsWith(y))).avgR])) };
  out.push(row); console.log('\n' + JSON.stringify(row));
}
writeFileSync('data/backtest/martin-luk-results.json', JSON.stringify({ generatedAt: new Date().toISOString(), period: [calendar[130], calendar[N - 1]], results: out }, null, 2));
