/** 族群相對強度研究：RRG 60 日相對強度高／被分成「主流」的族群，接下來 20、60 個交易日還會不會贏大盤？
 *  還是只是「大盤跌時跌得比較少」、之後均值回歸？
 *
 *  族群 = data/sector-baskets.json 固定籃子（成分等權、日報酬平均）；基準 = 加權報酬指數（含息，與還原股價一致）。
 *  RS-Ratio／RS-Momentum 照抄 scripts/build-tw-rrg.ts 的公式；分級照 scripts/build-rrg-alerts.ts 的 sectorStrength：
 *    主流 = 60 日 RS ≥100 且近 20 日超額 ≥0；退潮 = 60 日 RS ≥100、近 20 日超額 <0；
 *    轉強中 = 60 日 RS <100、近 20 日超額 ≥0；弱勢 = 兩者都弱。
 *  純研究腳本，不影響每日報告。用法：npx tsx scripts/research-sector-rs.ts
 *  輸出：data/backtest/sector-rs/results.json 與 research/factor-lab/charts/2026-12-08-sector-rs/*.svg
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createPanel, addDayQuotes, addReferenceEvent, finalizePanel } from './lib/wide-market-panel.ts';

const START = '2019-07-01';
const OUT = 'data/backtest/sector-rs';
const CHART_DIR = 'research/factor-lab/charts/2026-12-08-sector-rs';
const HORIZONS = [20, 60] as const;
const MIN_MEMBERS = 3;

// ---------- 讀資料（與 research-new-low-short.ts 同一套還原邏輯） ----------
const bench = JSON.parse(readFileSync('research/wide-market/benchmark-input.json', 'utf8')).benchmarkTotalReturn;
const calendar: string[] = bench.TaiwanStockPrice.map((r: { date: string }) => r.date).sort();
const n = calendar.length;
const panel = createPanel(calendar);
const refs = JSON.parse(readFileSync('data/backtest/wide/actions/twse-ex-references.json', 'utf8')).rows as { code: string; date: string; reference: number; kind: string }[];
const actionByKey = new Map(refs.map((a) => [`${a.date}/${a.code}`, a]));
const calIndex = new Map(calendar.map((d, i) => [d, i]));
let missingFiles = 0;
for (let i = 0; i < n; i++) {
  for (const source of ['twse', 'tpex'] as const) {
    const file = `data/backtest/wide/daily/${source}/${calendar[i]}.json.gz`;
    if (!existsSync(file)) { missingFiles++; continue; }
    const cached = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8'));
    addDayQuotes(panel, i, cached.rows.map((q: Record<string, any>) => {
      const a = actionByKey.get(`${calendar[i]}/${q.code}`);
      return a ? { ...q, explicitReference: a.reference, changeLabel: a.kind } : q;
    }));
  }
}
for (const [key, a] of actionByKey) { const i = calIndex.get(key.split('/')[0]); if (i !== undefined) addReferenceEvent(panel, i, a.code, a.reference); }
finalizePanel(panel);
console.error(`sessions=${n} ${calendar[0]}..${calendar[n - 1]} stocks=${panel.size} missingFiles=${missingFiles}`);

function mapSeries(rows: { date: string }[], key: string): Float64Array {
  const m = new Map(rows.map((r: any) => [r.date, r[key] as number]));
  const out = new Float64Array(n).fill(NaN);
  let last = NaN;
  for (let i = 0; i < n; i++) { const v = m.get(calendar[i]); if (v !== undefined && v > 0) last = v; out[i] = last; }
  return out;
}
const mkt = mapSeries(bench.TaiwanStockTotalReturnIndex, 'price');
const taiex = mapSeries(bench.TaiwanStockPrice, 'close');
function maOf(len: number): Float64Array {
  const out = new Float64Array(n).fill(NaN);
  for (let i = len - 1; i < n; i++) { let t = 0; for (let k = i - len + 1; k <= i; k++) t += taiex[k]; out[i] = t / len; }
  return out;
}
const ma20 = maOf(20), ma60 = maOf(60);

// ---------- 族群指數：成分等權、日報酬平均 ----------
const cfg = JSON.parse(readFileSync('data/sector-baskets.json', 'utf8'));
type Basket = { name: string; short: string; idx: Float64Array };
const baskets: Basket[] = [];
for (const b of cfg.baskets) {
  const members = (b.members as [string, string][]).map(([c]) => panel.get(c)).filter(Boolean) as any[];
  const idx = new Float64Array(n).fill(NaN);
  let level = NaN;
  for (let i = 1; i < n; i++) {
    const rets: number[] = [];
    for (const s of members) {
      const p0 = s.adjustedClose[i - 1], p1 = s.adjustedClose[i];
      if (s.segmentId[i] >= 0 && s.segmentId[i] === s.segmentId[i - 1] && p0 > 0 && p1 > 0) rets.push(p1 / p0 - 1);
    }
    if (rets.length >= MIN_MEMBERS) {
      level = Number.isFinite(level) ? level * (1 + rets.reduce((a, x) => a + x, 0) / rets.length) : 100;
      idx[i] = level;
    } else if (Number.isFinite(level)) idx[i] = level; // 成分不足當日視為持平，避免斷線
  }
  baskets.push({ name: b.canonical, short: b.short ?? b.canonical, idx });
}

// ---------- RRG（照抄 build-tw-rrg.ts） ----------
function ema(vals: (number | null)[], span: number): (number | null)[] {
  const out: (number | null)[] = new Array(vals.length).fill(null);
  const k = 2 / (span + 1);
  let prev: number | null = null;
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (v == null) { prev = null; continue; }
    prev = prev == null ? v : v * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}
const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const pstdev = (a: number[]) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length); };
function zseries(vals: (number | null)[], w: number): (number | null)[] {
  const out: (number | null)[] = new Array(vals.length).fill(null);
  for (let i = w - 1; i < vals.length; i++) {
    const win = vals.slice(i - w + 1, i + 1);
    if (win.some((v) => v == null)) continue;
    const nums = win as number[];
    const s = pstdev(nums);
    out[i] = s > 1e-12 ? 100 + ((vals[i] as number) - mean(nums)) / s : 100;
  }
  return out;
}
function rrgRatio(sec: Float64Array, w: number): (number | null)[] {
  const rs = ema(Array.from(sec, (a, i) => (Number.isFinite(a) && Number.isFinite(mkt[i]) ? (100 * a) / mkt[i] : null)), 5);
  return ema(zseries(rs, w), 3);
}

// ---------- 樣本：每個族群每天一筆 ----------
type Tier = '主流' | '轉強中' | '退潮' | '弱勢';
const TIERS: Tier[] = ['主流', '轉強中', '退潮', '弱勢'];
interface Obs { b: number; i: number; rs60: number; rank: number; tier: Tier; streak: number; cross: boolean; mktDown: boolean; belowMa20: boolean; belowMa60: boolean; fwd: Record<number, number>; abs: Record<number, number> }
const obs: Obs[] = [];
const startIdx = calendar.findIndex((d) => d >= START);
const ratios = baskets.map((b) => rrgRatio(b.idx, 60));
const ret = (a: Float64Array, i: number, h: number) => a[i + h] / a[i] - 1;
for (let bi = 0; bi < baskets.length; bi++) {
  const { idx } = baskets[bi];
  const r60 = ratios[bi];
  let streak = 0, prevAbove: boolean | null = null;
  for (let i = 20; i < n; i++) {
    const rs = r60[i];
    if (rs == null || !Number.isFinite(idx[i]) || !Number.isFinite(idx[i - 20])) { streak = 0; prevAbove = null; continue; }
    const above = rs >= 100;
    streak = prevAbove === above ? streak + 1 : 1;
    const cross = prevAbove === false && above; // 60 日 RS 由 <100 升上 ≥100（右移進領先／弱化半邊）
    prevAbove = above;
    if (i < startIdx) continue;
    const ret20Rel = ret(idx, i - 20, 20) - ret(mkt, i - 20, 20);
    const shortStrong = ret20Rel >= 0;
    const tier: Tier = above ? (shortStrong ? '主流' : '退潮') : (shortStrong ? '轉強中' : '弱勢');
    const fwd: Record<number, number> = {}, abs: Record<number, number> = {};
    for (const h of HORIZONS) {
      if (i + h < n && Number.isFinite(idx[i + h])) { abs[h] = ret(idx, i, h) * 100; fwd[h] = abs[h] - ret(mkt, i, h) * 100; }
    }
    obs.push({ b: bi, i, rs60: rs, rank: 0, tier, streak, cross, mktDown: ret(mkt, i - 20, 20) < 0, belowMa20: taiex[i] < ma20[i], belowMa60: taiex[i] < ma60[i], fwd, abs });
  }
}
// 同日 60 日 RS 排名（1 = 最強）
const byDay = new Map<number, Obs[]>();
for (const o of obs) { if (!byDay.has(o.i)) byDay.set(o.i, []); byDay.get(o.i)!.push(o); }
for (const list of byDay.values()) { list.sort((a, b) => b.rs60 - a.rs60); list.forEach((o, k) => { o.rank = k + 1; }); }
const nBaskets = baskets.length;

// ---------- 統計 ----------
// 重疊樣本（每天都算）會讓 t 值灌水；t 值改用「每 h 天取一次」的非重疊樣本計算，同族群同期間只算一筆。
function stat(list: Obs[], h: number, field: 'fwd' | 'abs' = 'fwd') {
  const xs = list.map((o) => o[field][h]).filter((x) => x !== undefined) as number[];
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const non = list.filter((o) => (o.i - startIdx) % h === 0).map((o) => o[field][h]).filter((x) => x !== undefined) as number[];
  const m = mean(non.length ? non : xs);
  const sd = non.length > 1 ? Math.sqrt(non.reduce((s, x) => s + (x - m) ** 2, 0) / (non.length - 1)) : NaN;
  return {
    n: xs.length,
    nNonOverlap: non.length,
    mean: +mean(xs).toFixed(2),
    median: +sorted[Math.floor(sorted.length / 2)].toFixed(2),
    win: +((xs.filter((x) => x > 0).length / xs.length) * 100).toFixed(1),
    t: +(m / (sd / Math.sqrt(non.length))).toFixed(2),
  };
}
const groups: Record<string, (o: Obs) => boolean> = {
  全部族群日: () => true,
  主流: (o) => o.tier === '主流',
  轉強中: (o) => o.tier === '轉強中',
  退潮: (o) => o.tier === '退潮',
  弱勢: (o) => o.tier === '弱勢',
  'RS 排名前 3': (o) => o.rank <= 3,
  'RS 排名後 3': (o) => o.rank > nBaskets - 3,
  '剛轉強（60 日 RS 升破 100 當天）': (o) => o.cross,
  '主流且連續強 ≥15 日': (o) => o.tier === '主流' && o.streak >= 15,
  '主流但連續強 <15 日': (o) => o.tier === '主流' && o.streak < 15,
};
const segments: Record<string, (o: Obs) => boolean> = {
  全期間: () => true,
  '2019–2022': (o) => calendar[o.i] < '2023-01-01',
  '2023–今': (o) => calendar[o.i] >= '2023-01-01',
  '大盤近 20 日下跌時': (o) => o.mktDown,
  '大盤近 20 日上漲時': (o) => !o.mktDown,
  '加權指數在 20 日線下': (o) => o.belowMa20,
  '加權指數在 20 日線上': (o) => !o.belowMa20,
  '加權指數在 60 日線下': (o) => o.belowMa60,
  '加權指數在 60 日線上': (o) => !o.belowMa60,
};
const results: Record<string, Record<string, Record<string, unknown>>> = {};
for (const [seg, sf] of Object.entries(segments)) {
  results[seg] = {};
  for (const [g, gf] of Object.entries(groups)) {
    const list = obs.filter((o) => sf(o) && gf(o));
    results[seg][g] = Object.fromEntries(HORIZONS.flatMap((h) => [[`excess${h}`, stat(list, h)], [`abs${h}`, stat(list, h, 'abs')]]));
  }
}

// 個案：2026-10 起紡織、資安、生技、晶圓代工的分級與實際之後 20 日超額
const caseNames = ['紡織', '資安', '生技醫材', '晶圓代工', 'AI伺服器'];
const cases: Record<string, { date: string; tier: Tier; rs60: number; rank: number; streak: number; fwd20: number | null }[]> = {};
for (const short of caseNames) {
  const bi = baskets.findIndex((b) => b.short === short);
  if (bi < 0) continue;
  cases[short] = obs
    .filter((o) => o.b === bi && calendar[o.i] >= '2026-09-01' && (o.i - startIdx) % 5 === 0)
    .map((o) => ({ date: calendar[o.i], tier: o.tier, rs60: +o.rs60.toFixed(1), rank: o.rank, streak: o.streak, fwd20: o.fwd[20] !== undefined ? +o.fwd[20].toFixed(1) : null }));
}

// ---------- 放空面：族群絕對報酬 < 0 才是空單賺錢 ----------
// 放空看的是「族群自己會不會跌」，不是會不會輸大盤；勝率 = 之後 h 日族群報酬為負的比例。未扣借券、交易成本。
const shortGroups: Record<string, (o: Obs) => boolean> = {
  弱勢: (o) => o.tier === '弱勢',
  '弱勢且連續弱 ≥15 日': (o) => o.tier === '弱勢' && o.streak >= 15,
  'RS 排名後 3': (o) => o.rank > nBaskets - 3,
  退潮: (o) => o.tier === '退潮',
};
const shortConds: Record<string, (o: Obs) => boolean> = {
  不限: () => true,
  '大盤在 20 日線下': (o) => o.belowMa20,
  '大盤在 60 日線下': (o) => o.belowMa60,
  '大盤在 20 與 60 日線下': (o) => o.belowMa20 && o.belowMa60,
  '大盤在 20 日線上': (o) => !o.belowMa20,
};
const shortSide: Record<string, Record<string, unknown>> = {};
for (const [g, gf] of Object.entries(shortGroups)) {
  shortSide[g] = {};
  for (const [c, cf] of Object.entries(shortConds)) {
    const list = obs.filter((o) => gf(o) && cf(o));
    shortSide[g][c] = Object.fromEntries(HORIZONS.map((h) => {
      const st = stat(list, h, 'abs');
      return [`abs${h}`, st ? { ...st, shortWin: +(100 - st.win).toFixed(1) } : null];
    }));
  }
}
const baseList = obs.filter((o) => o.belowMa20);
const base20 = stat(baseList, 20, 'abs');

mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}/results.json`, JSON.stringify({
  generated: new Date().toISOString(), basketVersion: cfg.version, baskets: nBaskets,
  period: [calendar[startIdx], calendar[n - 1]], results, shortSide, cases,
}, null, 2));

// ---------- 輸出摘要 ----------
const fmt = (s: any) => (s ? `均${String(s.mean).padStart(6)} 中${String(s.median).padStart(6)} 勝${String(s.win).padStart(5)}% t${String(s.t).padStart(6)} n=${s.n}/${s.nNonOverlap}` : 'n=0');
console.log(`族群 ${nBaskets} 組（籃子版本 ${cfg.version}），期間 ${calendar[startIdx]}～${calendar[n - 1]}`);
for (const seg of Object.keys(segments)) {
  console.log(`\n=== ${seg} ===（超額 = 族群報酬 − 加權報酬指數，百分點；n=全部/非重疊）`);
  for (const g of Object.keys(groups)) {
    const r = results[seg][g] as any;
    console.log(`${g.padEnd(22)} 20日超額 ${fmt(r.excess20)} | 60日超額 ${fmt(r.excess60)} | 20日絕對 均${r.abs20?.mean}`);
  }
}
console.log('\n=== 放空面：之後族群絕對報酬（%）；空方勝率 = 報酬為負的比例 ===');
for (const g of Object.keys(shortGroups)) for (const c of Object.keys(shortConds)) {
  const r = shortSide[g][c] as any;
  const f2 = (x: any) => (x ? `均${String(x.mean).padStart(6)} 中${String(x.median).padStart(6)} 空勝${String(x.shortWin).padStart(5)}% n=${x.n}/${x.nNonOverlap}` : 'n=0');
  console.log(`${(g + '｜' + c).padEnd(26)} 20日 ${f2(r.abs20)} | 60日 ${f2(r.abs60)}`);
}
console.log(`對照：大盤在 20 日線下時所有族群 20 日絕對報酬 均${base20?.mean} 空勝${base20 ? (100 - base20.win).toFixed(1) : '—'}%`);
console.log('\n=== 個案（每 5 日一筆）===');
for (const [k, rows] of Object.entries(cases)) {
  console.log(k, rows.map((r) => `${r.date.slice(5)} ${r.tier} #${r.rank} 連${r.streak} →${r.fwd20 ?? '—'}`).join(' | '));
}

// ---------- SVG ----------
function barChart(file: string, title: string, yLabel: string, cats: string[], series: { name: string; color: string; vals: (number | null)[] }[]) {
  const W = 960, H = 480, L = 76, R = 24, T = 96, B = 70;
  const all = series.flatMap((s) => s.vals).filter((v): v is number => v != null);
  const lo = Math.min(0, ...all), hi = Math.max(0, ...all);
  const pad = (hi - lo) * 0.12 || 1;
  const y0 = lo - pad, y1 = hi + pad;
  const Y = (v: number) => T + ((y1 - v) / (y1 - y0)) * (H - T - B);
  const gw = (W - L - R) / cats.length, bw = Math.min(46, (gw * 0.7) / series.length);
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="system-ui,sans-serif" role="img">\n<title>${title}</title><rect width="${W}" height="${H}" fill="white"/>\n`;
  svg += `<text x="${W / 2}" y="28" text-anchor="middle" fill="#333" font-size="19">${title}</text>\n`;
  svg += `<text x="${L}" y="${T - 14}" fill="#333" font-size="12">${yLabel}</text>\n`;
  series.forEach((s, k) => {
    svg += `<rect x="${L + k * 150}" y="44" width="12" height="12" fill="${s.color}"/><text x="${L + k * 150 + 18}" y="54" font-size="12" fill="#333">${s.name}</text>\n`;
  });
  const step = Math.max(0.5, +(((y1 - y0) / 6).toPrecision(1)));
  for (let v = Math.ceil(y0 / step) * step; v <= y1; v += step) {
    svg += `<path d="M${L} ${Y(v).toFixed(1)}H${W - R}" stroke="${Math.abs(v) < 1e-9 ? '#9ca3af' : '#e5e7eb'}"/><text x="${L - 9}" y="${(Y(v) + 4).toFixed(1)}" text-anchor="end" fill="#333" font-size="12">${+v.toFixed(2)}</text>\n`;
  }
  cats.forEach((c, ci) => {
    const gx = L + ci * gw + (gw - bw * series.length) / 2;
    series.forEach((s, k) => {
      const v = s.vals[ci];
      if (v == null) return;
      const x = gx + k * bw, ya = Y(Math.max(v, 0)), yb = Y(Math.min(v, 0));
      svg += `<rect x="${x.toFixed(1)}" y="${ya.toFixed(1)}" width="${(bw - 3).toFixed(1)}" height="${Math.max(1, yb - ya).toFixed(1)}" fill="${s.color}"/>`;
      svg += `<text x="${(x + bw / 2 - 1.5).toFixed(1)}" y="${(v >= 0 ? ya - 4 : yb + 13).toFixed(1)}" text-anchor="middle" font-size="11" fill="#333">${v.toFixed(2)}</text>\n`;
    });
    svg += `<text x="${(L + ci * gw + gw / 2).toFixed(1)}" y="${H - B + 20}" text-anchor="middle" font-size="12" fill="#333">${c}</text>\n`;
  });
  svg += '</svg>\n';
  writeFileSync(`${CHART_DIR}/${file}`, svg);
}
mkdirSync(CHART_DIR, { recursive: true });
const pick = (seg: string, g: string, k: string) => ((results[seg][g] as any)[k]?.mean ?? null) as number | null;
const tierCats = ['主流', '轉強中', '退潮', '弱勢', 'RS 排名前 3', 'RS 排名後 3'];
barChart('01-tier-excess.svg', '各分級之後 20／60 個交易日的平均超額報酬', '平均超額報酬（百分點，族群報酬減加權報酬指數）', tierCats.map((c) => c.replace('RS 排名', '排名')), [
  { name: '之後 20 日', color: '#2563eb', vals: tierCats.map((g) => pick('全期間', g, 'excess20')) },
  { name: '之後 60 日', color: '#f59e0b', vals: tierCats.map((g) => pick('全期間', g, 'excess60')) },
]);
const segCats = ['2019–2022', '2023–今', '大盤近 20 日下跌時', '大盤近 20 日上漲時'];
barChart('02-mainstream-by-period.svg', '「主流」減「弱勢」的 20 日超額差距，分期間看', '主流平均超額 − 弱勢平均超額（百分點）', segCats.map((c) => c.replace('大盤近 20 日', '大盤')), [
  { name: '之後 20 日', color: '#2563eb', vals: segCats.map((s) => { const a = pick(s, '主流', 'excess20'), b = pick(s, '弱勢', 'excess20'); return a != null && b != null ? +(a - b).toFixed(2) : null; }) },
  { name: '之後 60 日', color: '#f59e0b', vals: segCats.map((s) => { const a = pick(s, '主流', 'excess60'), b = pick(s, '弱勢', 'excess60'); return a != null && b != null ? +(a - b).toFixed(2) : null; }) },
]);
console.log(`\nwrote ${OUT}/results.json, ${CHART_DIR}/*.svg`);
