/** 趨勢雷達類策略回測（規則參考 gooptions.cc 公開說明）。
 *  他沒有公開「趨勢何時轉向」的公式，所以用四種常見定義各跑一次，看結論是否一致；這不是重現他的模型。
 *  用法：node --import tsx scripts/research-trend-strategies.ts [--partial]
 *  輸出：research/trend-strategies/results.json
 *
 *  事先訂好的通過條件（看結果前寫死）：之後 20 日超額扣掉來回成本仍大於 0、按月重抽的 95% 區間不含 0、
 *  2019～2022 與 2023～2026 兩段都為正，而且四種趨勢定義至少三種同時做到。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { addDayQuotes, addReferenceEvent, createPanel, finalizePanel, type StockPanel } from "./lib/wide-market-panel.ts";
import { rsi, sma, trend, type TrendId } from "./lib/trend-rules.ts";

const BUY = 0.001425, SELL = 0.004425, BORROW = 0.0008, ROUND = BUY + SELL;
const SPLIT = "2023-01-01", PARTIAL = process.argv.includes("--partial");
const bench = JSON.parse(readFileSync("research/wide-market/benchmark-input.json", "utf8")).benchmarkTotalReturn;
let cal: string[] = bench.TaiwanStockPrice.map((r: { date: string }) => r.date).sort();
const path = (m: string, d: string) => `data/backtest/wide/daily/${m}/${d}.json.gz`;
const missing = cal.filter(d => !existsSync(path("twse", d)) || !existsSync(path("tpex", d)));
if (missing.length && !PARTIAL) throw new Error(`缺 ${missing.length} 天行情，先跑 scripts/fetch-wide-market-history.py`);
if (PARTIAL) cal = cal.slice(0, cal.indexOf(missing[0]));
const N = cal.length, at = new Map(cal.map((d, i) => [d, i]));

const panel = createPanel(cal);
const refs = JSON.parse(readFileSync("data/backtest/wide/actions/twse-ex-references.json", "utf8")).rows as { code: string; date: string; reference: number; kind: string }[];
const actions = new Map(refs.map(a => [`${a.date}/${a.code}`, a]));
for (let i = 0; i < N; i++) for (const m of ["twse", "tpex"]) {
  const rows = JSON.parse(gunzipSync(readFileSync(path(m, cal[i]))).toString("utf8")).rows;
  addDayQuotes(panel, i, rows.map((q: Record<string, any>) => {
    const a = actions.get(`${cal[i]}/${q.code}`);
    return a ? { ...q, explicitReference: a.reference, changeLabel: a.kind } : q;
  }));
}
for (const a of actions.values()) { const i = at.get(a.date); if (i !== undefined) addReferenceEvent(panel, i, a.code, a.reference); }
finalizePanel(panel);
console.error(`交易日 ${N}（${cal[0]}～${cal[N - 1]}），股票 ${panel.size}`);

// 每段連續可比的價格當成一條序列；少於 200 天不用。排除 91 開頭存託憑證。
interface Series { code: string; s: StockPanel; from: number; n: number; o: Float64Array; h: Float64Array; l: Float64Array; c: Float64Array; money: Float64Array; rsi: Float64Array; ma20: Float64Array; ma60: Float64Array; ma120: Float64Array }
const all: Series[] = [];
for (const s of panel.values()) {
  if (s.code.startsWith("91")) continue;
  for (let a = 0; a < N;) {
    if (s.segmentId[a] < 0) { a++; continue; }
    let b = a; while (b < N && s.segmentId[b] === s.segmentId[a]) b++;
    if (b - a >= 200) {
      const c = s.adjustedClose.slice(a, b), fix = (x: Float64Array) => x.slice(a, b).map((v, i) => v > 0 ? v : c[i]);
      const n = b - a;
      all.push({ code: s.code, s, from: a, n, c, o: fix(s.adjustedOpen), h: fix(s.adjustedHigh), l: fix(s.adjustedLow),
        money: sma(s.money.slice(a, b).map(v => v > 0 ? v : 0), n, 20), rsi: rsi(c, n), ma20: sma(c, n, 20), ma60: sma(c, n, 60), ma120: sma(c, n, 120) });
    }
    a = b;
  }
}
// 母體：收盤至少 10 元、有 120 日歷史、當天有成交，且 20 日平均成交金額排在全市場前 60%
const eligible = all.map(x => new Uint8Array(x.n));
for (let t = 0; t < N; t++) {
  const row: [number, number][] = [];
  all.forEach((x, k) => { const i = t - x.from; if (i >= 120 && i < x.n && x.s.volume[t] > 0 && x.s.close[t] > 0) row.push([x.money[i], k]); });
  row.sort((p, q) => q[0] - p[0]);
  for (const [, k] of row.slice(0, Math.floor(row.length * 0.6))) if (all[k].s.close[t] >= 10) eligible[k][t - all[k].from] = 1;
}

// 隔天開盤買得到嗎：開盤就鎖漲停（整天同價且漲 9.5% 以上）買不到；鎖跌停同理賣不掉
const traded = (x: Series, i: number) => x.s.volume[x.from + i] > 0 && x.s.open[x.from + i] > 0;
const lockedUp = (x: Series, i: number) => x.o[i] / x.c[i - 1] > 1.095 && x.h[i] === x.l[i];
const lockedDown = (x: Series, i: number) => x.o[i] / x.c[i - 1] < 0.905 && x.h[i] === x.l[i];
const canBuy = (x: Series, i: number) => i < x.n && traded(x, i) && !lockedUp(x, i);
const canSell = (x: Series, i: number) => i < x.n && traded(x, i) && !lockedDown(x, i);

const mean = (a: number[]) => a.length ? a.reduce((p, q) => p + q, 0) / a.length : NaN;
const med = (a: number[]) => { const b = [...a].sort((p, q) => p - q); return b.length ? b[b.length >> 1] : NaN; };
/** 先把同一個月平均成一筆，再以月為單位重抽，避免同月訊號互相重複計算 */
function monthly(rows: { t: number; v: number }[]) {
  const g = new Map<string, [number, number]>();
  for (const r of rows) { const k = cal[r.t].slice(0, 7), e = g.get(k) ?? [0, 0]; e[0] += r.v; e[1]++; g.set(k, e); }
  const m = [...g].map(([k, [s, n]]) => ({ k, v: s / n })), v = m.map(x => x.v);
  let seed = 42; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const b: number[] = [];
  for (let j = 0; j < 2000; j++) { let s = 0; for (let q = 0; q < v.length; q++) s += v[Math.floor(rnd() * v.length)]; b.push(s / v.length); }
  b.sort((p, q) => p - q);
  return { n: rows.length, months: v.length, mean: mean(v), lo: b[50], hi: b[1949], early: mean(m.filter(x => x.k < SPLIT.slice(0, 7)).map(x => x.v)), late: mean(m.filter(x => x.k >= SPLIT.slice(0, 7)).map(x => x.v)) };
}

// 之後 H 日報酬：隔天開盤買、第 H 天收盤賣；同一天全母體平均當比較基準
const H = [20, 60] as const;
const fwd = (x: Series, i: number, h: number) => i + h < x.n && canBuy(x, i + 1) ? x.c[i + h] / x.o[i + 1] - 1 : NaN;
const base = H.map(h => {
  const s = new Float64Array(N), c = new Int32Array(N);
  all.forEach((x, k) => { for (let i = 120; i < x.n; i++) if (eligible[k][i]) { const r = fwd(x, i, h); if (r === r) { s[x.from + i] += r; c[x.from + i]++; } } });
  return s.map((v, t) => v / c[t]);
});
// 母體等權指數（每日），拿來算每筆交易同期的市場報酬與組合基準
const ew = new Float64Array(N);
{
  const c = new Int32Array(N);
  all.forEach((x, k) => { for (let i = 121; i < x.n; i++) if (eligible[k][i - 1]) { ew[x.from + i] += x.c[i] / x.c[i - 1] - 1; c[x.from + i]++; } });
  for (let t = 0; t < N; t++) ew[t] = c[t] ? ew[t] / c[t] : 0;
}
const ewIdx = new Float64Array(N); ewIdx[0] = 1; for (let t = 1; t < N; t++) ewIdx[t] = ewIdx[t - 1] * (1 + ew[t]);

function curve(daily: Float64Array, start: number) {
  let v = 1, peak = 1, mdd = 0, s = 0, q = 0; const n = N - start;
  for (let t = start; t < N; t++) { v *= 1 + daily[t]; peak = Math.max(peak, v); mdd = Math.max(mdd, 1 - v / peak); s += daily[t]; q += daily[t] ** 2; }
  const m = s / n; return { cagr: v ** (245 / n) - 1, mdd, sharpe: m / Math.sqrt(q / n - m * m) * Math.sqrt(245) };
}
const tr = new Map(bench.TaiwanStockTotalReturnIndex.map((r: { date: string; price: number }) => [r.date, r.price]));
const taiex = Float64Array.from(cal, (d, t) => t ? (tr.get(d) as number) / (tr.get(cal[t - 1]) as number) - 1 : 0);

const METHODS = ["long", "dip", "both", "short"] as const;
type Method = typeof METHODS[number];
const VIEWS = ["up", "freshUp", "freshDown", "nearTurn", "pullback", "trendOn", "triple"] as const;
const out: Record<string, any> = {};
for (const id of ["supertrend", "ema", "channel", "ma60"] as TrendId[]) {
  const views = Object.fromEntries(VIEWS.map(v => [v, H.map(() => [] as { t: number; v: number }[])])) as Record<string, { t: number; v: number }[][]>;
  const trades = Object.fromEntries(METHODS.map(m => [m, [] as { t: number; ret: number; ex: number; gross: number; days: number }[]])) as Record<Method, any[]>;
  const port = Object.fromEntries(METHODS.map(m => [m, { s: new Float64Array(N), c: new Int32Array(N) }])) as Record<Method, { s: Float64Array; c: Int32Array }>;
  const done: Record<Method, { t: number; gross: number }[][]> = { long: [], dip: [], both: [], short: [] };
  const strat: Record<Method, Float32Array[]> = { long: [], dip: [], both: [], short: [] };
  all.forEach((x, k) => {
    const { state, flip } = trend(id, { high: x.h, low: x.l, close: x.c, length: x.n });
    let since = -1;
    for (let i = 1; i < x.n; i++) {
      if (state[i] !== state[i - 1]) since = state[i - 1] ? i : -1;
      if (!eligible[k][i] || !state[i]) continue;
      const up = state[i] > 0, age = since < 0 ? 999 : i - since, r = x.rsi[i];
      const bull = x.ma20[i] > x.ma60[i] && x.ma60[i] > x.ma120[i];
      const hit: Record<string, boolean> = {
        up, freshUp: up && age < 3, freshDown: !up && age < 3,
        nearTurn: !up && Math.abs(flip[i] / x.c[i] - 1) <= 0.05 && x.c[i] > x.ma120[i] && r >= 40 && r > x.rsi[i - 5] && x.money[i] >= 3e7,
        pullback: up && r >= 40 && r < 50, trendOn: up && bull && r >= 50 && r < 70, triple: up && age < 3 && bull && r >= 50 && r < 65,
      };
      H.forEach((h, j) => { const f = fwd(x, i, h); if (f === f) for (const v of VIEWS) if (hit[v]) views[v][j].push({ t: x.from + i, v: f - base[j][x.from + i] }); });
    }
    // 四種做法：訊號隔天開盤進出
    for (const m of METHODS) {
      const d = new Float32Array(x.n), fin: { t: number; gross: number }[] = [];
      let pos = 0, e = 0, want = 0;
      for (let i = 121; i < x.n; i++) {
        const flipUp = state[i - 1] > 0 && state[i - 2] < 0, flipDn = state[i - 1] < 0 && state[i - 2] > 0;
        if (flipUp || flipDn) want = m === "long" ? (flipUp ? 1 : 0) : m === "short" ? (flipDn ? -1 : 0) : m === "both" ? (flipUp ? 1 : -1) : flipDn ? (pos ? 0 : 1) : want;
        let r = pos ? pos * (x.c[i] / x.c[i - 1] - 1) : 0;
        if (pos && want !== pos && (pos > 0 ? canSell(x, i) : canBuy(x, i))) {
          r = pos * (x.o[i] / x.c[i - 1] - 1) - (pos > 0 ? SELL : BUY);
          const gross = pos * (x.o[i] / x.o[e] - 1), ret = gross - (pos > 0 ? ROUND : ROUND + BORROW);
          const mk = ewIdx[x.from + i - 1] / ewIdx[x.from + e - 1] - 1;
          trades[m].push({ t: x.from + e, ret, gross, ex: ret - pos * mk, days: i - e }); fin.push({ t: x.from + i, gross }); pos = 0;
          if (!want) { d[i] = r; port[m].s[x.from + i] += r; port[m].c[x.from + i]++; continue; }
        }
        if (!pos && want) {
          const fresh = flipUp || flipDn;
          if (fresh && eligible[k][i - 1] && (want > 0 ? canBuy(x, i) : canSell(x, i))) { pos = want; e = i; r += pos * (x.c[i] / x.o[i] - 1) - (pos > 0 ? BUY : SELL + BORROW); }
          else want = 0; // 當天買不到就放棄這次訊號
        }
        if (pos || r) { d[i] = r; port[m].s[x.from + i] += r; port[m].c[x.from + i]++; }
      }
      strat[m].push(d); done[m].push(fin);
    }
  });
  // 策略選股：每月底取「過去 250 日已完成交易報酬相加」前 100 名，看之後 60 日
  const START = Math.min(N - 1, 380), rank: Record<string, any> = {};
  const start = Math.min(N - 1, 130);
  for (const m of METHODS) {
    const follow: { t: number; v: number }[] = [], hold: { t: number; v: number }[] = [], matched: { t: number; v: number }[] = [];
    for (let t = START; t + 60 < N; t++) {
      if (cal[t].slice(0, 7) === cal[t + 1].slice(0, 7)) continue;
      const row: { k: number; score: number; f: number; h: number; mom: number }[] = [];
      all.forEach((x, k) => {
        const i = t - x.from; if (i < 250 || i + 60 >= x.n || !eligible[k][i]) return;
        const fin = done[m][k].filter(q => q.t <= t && q.t > t - 250);
        let f = 1; for (let q = i + 1; q <= i + 60; q++) f *= 1 + strat[m][k][q];
        row.push({ k, score: fin.length ? fin.reduce((p, q) => p + q.gross, 0) : -Infinity, f: f - 1, h: fwd(x, i, 60), mom: x.c[i] / x.c[i - 250] - 1 });
      });
      const ok = row.filter(r => r.h === r.h), af = mean(ok.map(r => r.f)), ah = mean(ok.map(r => r.h));
      ok.sort((p, q) => p.mom - q.mom); ok.forEach((r, j) => (r as any).g = Math.floor(j * 20 / ok.length));
      const gm = Array.from({ length: 20 }, (_, g) => mean(ok.filter(r => (r as any).g === g).map(r => r.h)));
      for (const r of ok.filter(r => r.score > -Infinity).sort((p, q) => q.score - p.score).slice(0, 100)) {
        follow.push({ t, v: r.f - af }); hold.push({ t, v: r.h - ah }); matched.push({ t, v: r.h - gm[(r as any).g] });
      }
    }
    rank[m] = { follow: monthly(follow), hold: monthly(hold), vsMomentum: monthly(matched) };
  }
  out[id] = {
    views: Object.fromEntries(VIEWS.map(v => [v, Object.fromEntries(H.map((h, j) => [h, monthly(views[v][j])]))])),
    methods: Object.fromEntries(METHODS.map(m => {
      const a = trades[m], g = a.map(r => r.ret), p = port[m], daily = p.s.map((v, t) => p.c[t] ? v / p.c[t] : 0);
      return [m, { trades: a.length, win: g.filter(v => v > 0).length / g.length, mean: mean(g), median: med(g), gross: mean(a.map(r => r.gross)), days: mean(a.map(r => r.days)), excess: monthly(a.map(r => ({ t: r.t, v: r.ex }))), portfolio: curve(daily, start) }];
    })), rank };
  console.error(`${id} 完成`);
}
// 追加對照（看過主結果後才加，不改上面的通過條件）：「趨勢延續」是不是只是漲多、接近高點的股票換個名字。
// 每天把母體依過去 120 日漲幅分 20 組、再分是否在近一年（最多 250 日）最高收盤的 95% 以上，跟同一格的平均比。
const STATES = (["supertrend", "ema", "channel", "ma60"] as TrendId[]).map(id => all.map(x => trend(id, { high: x.h, low: x.l, close: x.c, length: x.n }).state));
const near = all.map(x => Uint8Array.from({ length: x.n }, (_, i) => { let m = 0; for (let q = Math.max(0, i - 249); q <= i; q++) m = Math.max(m, x.c[q]); return +(x.c[i] >= m * 0.95); }));
const CHECK = ["supertrend", "ema", "channel", "ma60", "noTrendRule", "nearHigh", "trendNear", "trendNotNear", "nearNotTrend"] as const;
const control: Record<string, any> = Object.fromEntries(CHECK.map(c => [c, {}]));
H.forEach((h, j) => {
  const raw = CHECK.map(() => [] as { t: number; v: number }[]), same = CHECK.map(() => [] as { t: number; v: number }[]);
  for (let t = 120; t + h < N; t++) {
    const row: { k: number; i: number; mom: number; r: number; g: number }[] = [];
    all.forEach((x, k) => { const i = t - x.from; if (i < 120 || i >= x.n || !eligible[k][i]) return; const r = fwd(x, i, h); if (r === r) row.push({ k, i, r, g: 0, mom: x.c[i] / x.c[i - 120] - 1 }); });
    row.sort((p, q) => p.mom - q.mom);
    const sum = new Float64Array(40), cnt = new Int32Array(40);
    row.forEach((e, q) => { e.g = Math.floor(q * 20 / row.length) * 2 + near[e.k][e.i]; sum[e.g] += e.r; cnt[e.g]++; });
    for (const e of row) {
      const x = all[e.k], i = e.i, nh = !!near[e.k][i];
      const core = x.ma20[i] > x.ma60[i] && x.ma60[i] > x.ma120[i] && x.rsi[i] >= 50 && x.rsi[i] < 70;
      const on = STATES.map(z => core && z[e.k][i] > 0);
      [...on, core, nh, on[3] && nh, on[3] && !nh, nh && !on[3]].forEach((hit, c) => {
        if (!hit) return;
        raw[c].push({ t, v: e.r - base[j][t] });
        if (cnt[e.g] >= 5) same[c].push({ t, v: e.r - sum[e.g] / cnt[e.g] });
      });
    }
  }
  CHECK.forEach((c, q) => {
    const years: Record<string, number[]> = {}; for (const r of raw[q]) (years[cal[r.t].slice(0, 4)] ??= []).push(r.v);
    control[c][h] = { raw: monthly(raw[q]), matched: monthly(same[q]), median: med(raw[q].map(r => r.v)), beat: mean(raw[q].map(r => +(r.v > 0))), byYear: Object.fromEntries(Object.entries(years).map(([y, v]) => [y, mean(v)])) };
  });
});
const start = Math.min(N - 1, 130);
const result = { meta: { from: cal[0], to: cal[N - 1], sessions: N, series: all.length, evaluateFrom: cal[start], roundTripCost: ROUND, partial: PARTIAL }, benchmark: { equalWeightUniverse: curve(ew, start), taiexTotalReturn: curve(taiex, start) }, definitions: out, trendOnControl: control };
const dir = PARTIAL ? "data/tmp" : "research/trend-strategies"; mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}/${PARTIAL ? "trend-strategies-partial" : "results"}.json`, JSON.stringify(result, (_k, v) => typeof v === "number" ? +v.toFixed(5) : v, 1));
const p = (v: number) => (v * 100).toFixed(2).padStart(7);
console.log(JSON.stringify(result.meta), "\n基準", JSON.stringify(result.benchmark));
for (const [id, r] of Object.entries(out)) {
  console.log(`\n== ${id}`);
  for (const [v, x] of Object.entries(r.views) as any) for (const h of H) { const q = x[h]; console.log(`${v.padEnd(10)}${h}日 n=${String(q.n).padStart(7)} 超額${p(q.mean)} [${p(q.lo)},${p(q.hi)}] 前${p(q.early)} 後${p(q.late)}`); }
  for (const [m, x] of Object.entries(r.methods) as any) console.log(`${m.padEnd(6)} n=${x.trades} 勝${p(x.win)} 淨均${p(x.mean)} 中位${p(x.median)} 毛均${p(x.gross)} 天${x.days.toFixed(0)} 超額${p(x.excess.mean)} [${p(x.excess.lo)},${p(x.excess.hi)}] 前${p(x.excess.early)} 後${p(x.excess.late)} | 年化${p(x.portfolio.cagr)} 回撤${p(x.portfolio.mdd)} 夏普${x.portfolio.sharpe.toFixed(2)}`);
  for (const [m, x] of Object.entries(r.rank) as any) for (const k of ["follow", "hold", "vsMomentum"]) { const q = x[k]; console.log(`排行 ${m.padEnd(6)}${k.padEnd(11)} 月${q.months} ${p(q.mean)} [${p(q.lo)},${p(q.hi)}] 前${p(q.early)} 後${p(q.late)}`); }
}
console.log("\n== 趨勢延續對照：原始超額／跟同漲幅、同高點位置的股票比");
for (const c of CHECK) for (const h of H) { const q = control[c][h], f = (m: any) => `${p(m.mean)} [${p(m.lo)},${p(m.hi)}] 前${p(m.early)} 後${p(m.late)}`; console.log(`${c.padEnd(13)}${h}日 n=${q.raw.n} ${f(q.raw)} ｜ ${f(q.matched)} ｜ 中位${p(q.median)} 贏${p(q.beat)}`, h === 20 ? Object.entries(q.byYear).map(([y, v]) => y.slice(2) + ":" + p(v as number).trim()).join(" ") : ""); }
