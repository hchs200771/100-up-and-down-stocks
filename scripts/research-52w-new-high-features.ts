/**
 * 52 週創新高：guliu 式欄位（突破幅度／距低點／整理寬度／量能放大等）
 * 能不能幫現行創新高策略（前高 2～19 日前、排除收漲停）再篩一層？
 *
 * 母體與出場完全沿用 scripts/backtest-new-high.ts 的現行策略定義：
 *   訊號：收盤 > 前 250 日最高價（還原）、前高在 2～19 個交易日前、
 *         20 日均成交值（前一日）≥ 3000 萬、收盤 ≥ 10 元、排除收漲停、同檔冷卻 20 日
 *   出場 A：守突破 K 棒低點停損＋收盤跌破 MA20（最多 120 日）
 *   出場 B：守突破 K 棒低點停損＋抱滿 60 日
 *   成本 0.6%，超額 = 報酬 − 同期等權大盤（流動股票等權）
 * 先複製基準：同資料跑原 backtest-new-high.ts 的 gap 2-20 組，
 * 近 5 年（2021-10 起）1683 筆、A +2.06%（超額 +1.31%）、B +3.12%（超額 +1.95%）。
 * 對不上就先停下來查資料，不要解讀分桶。
 * （build-new-high-scan.ts 註解的 2454 筆／+1.72%／+2.85% 是舊資料版本，2026-12-20 重抓官方資料後對不上，
 *   同資料下原程式與本程式一致；差異在資料版本，不在邏輯。）
 *
 * 用法：npx tsx scripts/research-52w-new-high-features.ts
 * 讀：research/wide-market/benchmark-input.json、data/backtest/wide/daily/**、
 *     data/backtest/wide/actions/twse-ex-references.json
 * 寫：data/backtest/52w-new-high-features-results.json
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createPanel, addDayQuotes, addReferenceEvent, finalizePanel, type StockPanel } from './lib/wide-market-panel.ts';

const COST = 0.006;
const MIN_MONEY = 3e7;
const MAX_HOLD = 120;
const RECENT_FROM = '2021-10-01';
const L = 250;

const bench = JSON.parse(readFileSync('research/wide-market/benchmark-input.json', 'utf8')).benchmarkTotalReturn;
const calendar: string[] = bench.TaiwanStockPrice.map((r: { date: string }) => r.date).sort();
const panel = createPanel(calendar);
const refs = JSON.parse(readFileSync('data/backtest/wide/actions/twse-ex-references.json', 'utf8')).rows as { code: string; date: string; reference: number; kind: string }[];
const actionByKey = new Map(refs.map((a) => [`${a.date}/${a.code}`, a]));
let daysLoaded = 0;
for (let i = 0; i < calendar.length; i++) {
  for (const source of ['twse', 'tpex']) {
    const file = `data/backtest/wide/daily/${source}/${calendar[i]}.json.gz`;
    if (!existsSync(file)) continue;
    daysLoaded++;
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
console.log(`calendar ${calendar[0]}..${calendar.at(-1)} (${N} sessions), source-days loaded ${daysLoaded}, stocks ${panel.size}`);

interface S { s: StockPanel; ma20: Float64Array; money20: Float64Array }
const sma = (a: Float64Array, n: number) => {
  const out = new Float64Array(a.length).fill(NaN); let sum = 0;
  for (let i = 0; i < a.length; i++) { sum += a[i]; if (i >= n) sum -= a[i - n]; if (i >= n - 1) out[i] = sum / n; }
  return out;
};
const pre: S[] = [...panel.values()].map((s) => ({ s, ma20: sma(s.adjustedClose, 20), money20: sma(s.money, 20) }));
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

// ---- 訊號＋特徵（全部只用訊號日當天收盤前已知的資料）----
interface Sig {
  x: S; t: number; date: string;
  breakoutPct: number;   // 收盤高出前高 %
  gap: number;           // 前高距今交易日
  distLowPct: number;    // 收盤高出 250 日低點 %
  rangeWidthPct: number; // 前高 / 250 日低點 − 1（整理區間寬度）
  lowAge: number;        // 250 日低點距今交易日
  moneyRatio: number;    // 今日成交值 / 前 20 日均成交值
  dayRetPct: number;     // 今日漲幅 %
  closePos: number;      // 收盤在今日高低區間的位置 0..1
  ma20DistPct: number;   // 收盤高出 MA20 %
  riskPct: number;       // (收盤 − 突破 K 低點) / 收盤
}
function signals(): Sig[] {
  const out: Sig[] = [];
  for (const x of pre) {
    const s = x.s; let cooldown = -1;
    for (let t = L; t < N; t++) {
      if (t < cooldown || !s.seen[t] || !s.seen[t - 1] || !(x.money20[t - 1] >= MIN_MONEY) || !(s.close[t] >= 10)) continue;
      const c = s.adjustedClose[t];
      if (!(c > s.adjustedHigh[t - 1])) continue;
      if (!ok(x, t - L, t)) continue;
      let H = 0, h = t - 1, Lo = Infinity, lo = t - 1;
      for (let i = t - L; i < t; i++) {
        if (s.adjustedHigh[i] > H) { H = s.adjustedHigh[i]; h = i; }
        if (s.adjustedLow[i] < Lo) { Lo = s.adjustedLow[i]; lo = i; }
      }
      const gap = t - h;
      if (!(c > H) || gap < 2 || gap >= 20) continue;
      cooldown = t + 20; // 同原回測：收漲停的突破也吃冷卻期，之後才排除
      if (c / s.adjustedClose[t - 1] - 1 >= 0.095) continue; // 排除收漲停
      out.push({
        x, t, date: calendar[t],
        breakoutPct: (c / H - 1) * 100,
        gap,
        distLowPct: (c / Lo - 1) * 100,
        rangeWidthPct: (H / Lo - 1) * 100,
        lowAge: t - lo,
        moneyRatio: s.money[t] / x.money20[t - 1],
        dayRetPct: (c / s.adjustedClose[t - 1] - 1) * 100,
        closePos: s.adjustedHigh[t] > s.adjustedLow[t] ? (c - s.adjustedLow[t]) / (s.adjustedHigh[t] - s.adjustedLow[t]) : 1,
        ma20DistPct: (c / x.ma20[t] - 1) * 100,
        riskPct: ((c - s.adjustedLow[t] * 0.999) / c) * 100,
      });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

// ---- 出場模擬（同 backtest-new-high：bar 停損＋MA20 / 抱滿 60 日）----
interface Trade { date: string; ret: number; excess: number; hold: number; exit: string; r: number }
function simulate(g: Sig, exit: 'ma20' | 'd60'): Trade | null {
  const { x, t } = g; const s = x.s;
  const entry = s.adjustedClose[t];
  const stop = s.adjustedLow[t] * 0.999;
  if (entry <= stop * 1.002) return null; // 同原回測：收盤貼著低點、風險太小不算
  const fixed = exit === 'd60' ? 60 : MAX_HOLD;
  let px = NaN, j = t, why = 'max';
  for (j = t + 1; j < N && j <= t + fixed; j++) {
    if (s.segmentId[j] !== s.segmentId[t]) { j--; px = s.adjustedClose[j]; why = 'gap'; break; }
    if (!s.seen[j]) continue;
    if (s.adjustedLow[j] <= stop) { px = Math.min(s.adjustedOpen[j], stop); why = 'stop'; break; }
    if (exit === 'ma20' && s.adjustedClose[j] < x.ma20[j]) { px = s.adjustedClose[j]; why = 'trail'; break; }
  }
  if (Number.isNaN(px)) { j = Math.min(j, N - 1, t + fixed); px = s.adjustedClose[j]; }
  if (!(px > 0)) return null;
  const ret = px / entry - 1 - COST;
  return { date: g.date, ret, excess: ret - ewRet(t, j), hold: j - t, exit: why, r: ret / (g.riskPct / 100) };
}

const pct = (v: number) => +(v * 100).toFixed(2);
const mean = (a: number[]) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN;
function stats(tr: Trade[]) {
  if (!tr.length) return { n: 0 };
  const wins = tr.filter((t) => t.ret > 0), losses = tr.filter((t) => t.ret <= 0);
  const aw = mean(wins.map((t) => t.ret)), al = mean(losses.map((t) => t.ret));
  const years = [...new Set(tr.map((t) => t.date.slice(0, 4)))].sort();
  return {
    n: tr.length, win: pct(wins.length / tr.length), avg: pct(mean(tr.map((t) => t.ret))),
    payoff: +(aw / -al).toFixed(2), excess: pct(mean(tr.map((t) => t.excess))), avgR: +mean(tr.map((t) => t.r)).toFixed(2),
    hold: +mean(tr.map((t) => t.hold)).toFixed(1),
    stopRate: pct(tr.filter((t) => t.exit === 'stop').length / tr.length),
    yearsPosEx: `${years.filter((y) => mean(tr.filter((t) => t.date.startsWith(y)).map((t) => t.excess)) > 0).length}/${years.length}`,
  };
}

const sig = signals();
const recent = sig.filter((g) => g.date >= RECENT_FROM);
console.log(`signals all ${sig.length}, recent(${RECENT_FROM}+) ${recent.length}`);

const tradesOf = (gs: Sig[], exit: 'ma20' | 'd60') => gs.map((g) => simulate(g, exit)).filter((t): t is Trade => t !== null);
const baseline = {
  ma20: { recent: stats(tradesOf(recent, 'ma20')), all: stats(tradesOf(sig, 'ma20')) },
  d60: { recent: stats(tradesOf(recent, 'd60')), all: stats(tradesOf(sig, 'd60')) },
};
console.log('BASELINE', JSON.stringify(baseline, null, 1));

// ---- 分桶：每個特徵切 4～5 桶，兩種出場都看；只看近 5 年為主 ----
type Bucket = [string, (g: Sig) => boolean];
const FEATURES: Record<string, Bucket[]> = {
  breakoutPct: [['<0.5%', (g) => g.breakoutPct < 0.5], ['0.5-1%', (g) => g.breakoutPct >= 0.5 && g.breakoutPct < 1], ['1-2%', (g) => g.breakoutPct >= 1 && g.breakoutPct < 2], ['2-4%', (g) => g.breakoutPct >= 2 && g.breakoutPct < 4], ['>=4%', (g) => g.breakoutPct >= 4]],
  moneyRatio: [['<1x', (g) => g.moneyRatio < 1], ['1-1.5x', (g) => g.moneyRatio >= 1 && g.moneyRatio < 1.5], ['1.5-2.5x', (g) => g.moneyRatio >= 1.5 && g.moneyRatio < 2.5], ['>=2.5x', (g) => g.moneyRatio >= 2.5]],
  distLowPct: [['<50%', (g) => g.distLowPct < 50], ['50-100%', (g) => g.distLowPct >= 50 && g.distLowPct < 100], ['100-200%', (g) => g.distLowPct >= 100 && g.distLowPct < 200], ['>=200%', (g) => g.distLowPct >= 200]],
  rangeWidthPct: [['<40%', (g) => g.rangeWidthPct < 40], ['40-80%', (g) => g.rangeWidthPct >= 40 && g.rangeWidthPct < 80], ['80-150%', (g) => g.rangeWidthPct >= 80 && g.rangeWidthPct < 150], ['>=150%', (g) => g.rangeWidthPct >= 150]],
  gap: [['2-4日', (g) => g.gap <= 4], ['5-9日', (g) => g.gap >= 5 && g.gap <= 9], ['10-19日', (g) => g.gap >= 10]],
  dayRetPct: [['<1%', (g) => g.dayRetPct < 1], ['1-3%', (g) => g.dayRetPct >= 1 && g.dayRetPct < 3], ['3-6%', (g) => g.dayRetPct >= 3 && g.dayRetPct < 6], ['>=6%', (g) => g.dayRetPct >= 6]],
  closePos: [['<0.5', (g) => g.closePos < 0.5], ['0.5-0.8', (g) => g.closePos >= 0.5 && g.closePos < 0.8], ['>=0.8', (g) => g.closePos >= 0.8]],
  ma20DistPct: [['<5%', (g) => g.ma20DistPct < 5], ['5-10%', (g) => g.ma20DistPct >= 5 && g.ma20DistPct < 10], ['10-20%', (g) => g.ma20DistPct >= 10 && g.ma20DistPct < 20], ['>=20%', (g) => g.ma20DistPct >= 20]],
  riskPct: [['<3%', (g) => g.riskPct < 3], ['3-5%', (g) => g.riskPct >= 3 && g.riskPct < 5], ['5-8%', (g) => g.riskPct >= 5 && g.riskPct < 8], ['>=8%', (g) => g.riskPct >= 8]],
  lowAge: [['<60日', (g) => g.lowAge < 60], ['60-150日', (g) => g.lowAge >= 60 && g.lowAge < 150], ['>=150日', (g) => g.lowAge >= 150]],
};

const buckets: Record<string, unknown> = {};
for (const [name, defs] of Object.entries(FEATURES)) {
  buckets[name] = defs.map(([label, f]) => {
    const gs = recent.filter(f);
    return { label, share: +(gs.length / recent.length).toFixed(3), ma20: stats(tradesOf(gs, 'ma20')), d60: stats(tradesOf(gs, 'd60')) };
  });
  console.log(`\n== ${name}`);
  for (const b of buckets[name] as any[]) console.log(`  ${b.label} n=${b.ma20.n} share=${b.share} | MA20 avg=${b.ma20.avg}% ex=${b.ma20.excess}% win=${b.ma20.win}% yr=${b.ma20.yearsPosEx} | d60 avg=${b.d60.avg}% ex=${b.d60.excess}% win=${b.d60.win}% yr=${b.d60.yearsPosEx}`);
}

// ---- 組合篩選候選（只試分桶看起來單調的少數幾組，避免多重檢定挖礦）----
const COMBOS: Record<string, (g: Sig) => boolean> = {
  'breakoutPct>=0.5': (g) => g.breakoutPct >= 0.5,
  'breakoutPct>=1': (g) => g.breakoutPct >= 1,
  'moneyRatio>=1.5': (g) => g.moneyRatio >= 1.5,
  'breakout>=0.5 & money>=1.5': (g) => g.breakoutPct >= 0.5 && g.moneyRatio >= 1.5,
  'breakout>=1 & money>=1.5': (g) => g.breakoutPct >= 1 && g.moneyRatio >= 1.5,
  'breakout>=0.5 & closePos>=0.5': (g) => g.breakoutPct >= 0.5 && g.closePos >= 0.5,
  'breakout>=0.5 & distLow>=50': (g) => g.breakoutPct >= 0.5 && g.distLowPct >= 50,
  'dayRet>=3': (g) => g.dayRetPct >= 3,
};
const combos: Record<string, unknown> = {};
for (const [name, f] of Object.entries(COMBOS)) {
  const gs = recent.filter(f);
  const all = sig.filter(f);
  const half1 = gs.filter((g) => g.date < '2024-01-01'), half2 = gs.filter((g) => g.date >= '2024-01-01');
  combos[name] = {
    share: +(gs.length / recent.length).toFixed(3),
    ma20: stats(tradesOf(gs, 'ma20')), d60: stats(tradesOf(gs, 'd60')),
    allMa20: stats(tradesOf(all, 'ma20')), allD60: stats(tradesOf(all, 'd60')),
    half1Ma20: stats(tradesOf(half1, 'ma20')), half2Ma20: stats(tradesOf(half2, 'ma20')),
    half1D60: stats(tradesOf(half1, 'd60')), half2D60: stats(tradesOf(half2, 'd60')),
  };
  const c = combos[name] as any;
  console.log(`\nCOMBO ${name} share=${c.share} | MA20 avg=${c.ma20.avg}% ex=${c.ma20.excess}% avgR=${c.ma20.avgR} yr=${c.ma20.yearsPosEx} | d60 avg=${c.d60.avg}% ex=${c.d60.excess}% avgR=${c.d60.avgR} yr=${c.d60.yearsPosEx}`);
  console.log(`  all-period MA20 n=${c.allMa20.n} ex=${c.allMa20.excess}% avgR=${c.allMa20.avgR} | d60 ex=${c.allD60.excess}% avgR=${c.allD60.avgR}`);
  console.log(`  halves MA20 ex ${c.half1Ma20.excess}% (n=${c.half1Ma20.n}) -> ${c.half2Ma20.excess}% (n=${c.half2Ma20.n}) | d60 ex ${c.half1D60.excess}% -> ${c.half2D60.excess}%`);
}

writeFileSync('data/backtest/52w-new-high-features-results.json', JSON.stringify({
  generatedAt: new Date().toISOString(), period: [calendar[L], calendar.at(-1)], recentFrom: RECENT_FROM,
  cost: COST, minMoney: MIN_MONEY, daysLoaded, signals: { all: sig.length, recent: recent.length },
  baseline, buckets, combos,
}, null, 2));
console.log('\nwrote data/backtest/52w-new-high-features-results.json');
