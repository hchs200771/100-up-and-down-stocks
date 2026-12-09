/** Local, fixed-threshold event research. Run: npx tsx scripts/research-breadth-zones.ts */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { createPanel, addDayQuotes, addReferenceEvent, finalizePanel, type NormalizedQuote } from './lib/wide-market-panel.ts';

const OUT = 'data/backtest/breadth-zones';
const ID = '2026-11-10-breadth-zones';
const CHARTS = `research/factor-lab/charts/${ID}`;
const SEED = 20261110, REPS = 1000, BLOCK = 20;
const finite = Number.isFinite;
const mean = (a: number[]) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN;
function quantile(a: number[], p: number): number {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y), k = (s.length - 1) * p, j = Math.floor(k);
  return s[j] + (s[Math.min(j + 1, s.length - 1)] - s[j]) * (k - j);
}
function rng(seed: number) { return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; }; }
const benchmark = JSON.parse(readFileSync('research/wide-market/benchmark-input.json', 'utf8')).benchmarkTotalReturn.TaiwanStockPrice as { date: string; close: number }[];
benchmark.sort((a, b) => a.date.localeCompare(b.date));
const dates = benchmark.map(r => r.date), taiex = benchmark.map(r => r.close), n = dates.length;
if (!n || taiex.some(x => !finite(x) || x <= 0)) throw new Error('Invalid TAIEX closes');

// Copied from research-credit-breadth.ts: same quotes, references, adjusted prices,
// missing-session masks, carried prices, segment resets and eligible denominator.
console.error(`Loading adjusted breadth panel: ${n} Taiwan sessions...`);
const panel = createPanel(dates);
interface Action { code: string; date: string; reference: number; kind: string }
const actions = (JSON.parse(readFileSync('data/backtest/wide/actions/twse-ex-references.json', 'utf8')).rows as Action[]).filter(a => /^\d{4}$/.test(a.code));
const byKey = new Map(actions.map(a => [`${a.date}/${a.code}`, a]));
const missingFiles: string[] = [], incomplete = new Set<number>();
let progressAt = performance.now();
for (let i = 0; i < n; i++) {
  for (const market of ['twse', 'tpex']) {
    const file = `data/backtest/wide/daily/${market}/${dates[i]}.json.gz`;
    if (!existsSync(file)) { missingFiles.push(file); incomplete.add(i); continue; }
    const rows = (JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')).rows as NormalizedQuote[]).filter(q => /^\d{4}$/.test(q.code));
    addDayQuotes(panel, i, rows.map(q => {
      const a = byKey.get(`${dates[i]}/${q.code}`);
      return a ? { ...q, explicitReference: a.reference, changeLabel: a.kind } : q;
    }));
  }
  if (performance.now() - progressAt > 30000) { console.error(`Breadth loading: ${i + 1}/${n} sessions (${dates[i]})`); progressAt = performance.now(); }
}
const dateIndex = new Map(dates.map((d, i) => [d, i]));
for (const a of actions) { const i = dateIndex.get(a.date); if (i !== undefined) addReferenceEvent(panel, i, a.code, a.reference); }
finalizePanel(panel);
const above = Array<number>(n).fill(0), eligibleMa = Array<number>(n).fill(0);
let unresolved = 0;
for (const s of panel.values()) {
  unresolved += s.unresolvedAdjustmentIndices.length;
  let run = 0, sum = 0;
  for (let i = 0; i < n; i++) {
    const px = s.adjustedClose[i], ok = finite(px) && px > 0 && s.segmentId[i] >= 0;
    if (!ok || (i > 0 && s.segmentId[i] !== s.segmentId[i - 1])) { run = 0; sum = 0; }
    if (!ok) continue;
    run++;
    const quoted = !!s.seen[i] && s.close[i] > 0 && !incomplete.has(i);
    sum += px;
    if (run > 60) sum -= s.adjustedClose[i - 60];
    if (quoted && run >= 60) { eligibleMa[i]++; if (px > sum / 60) above[i]++; }
  }
}
const pct60 = dates.map((_, i) => !incomplete.has(i) && eligibleMa[i] ? above[i] / eligibleMa[i] * 100 : NaN);
const valid = pct60.map(finite), firstValid = valid.indexOf(true), lastValid = valid.lastIndexOf(true);
if (firstValid < 0) throw new Error('No valid breadth readings');
const indexMa60 = taiex.map((_, i) => i >= 59 ? mean(taiex.slice(i - 59, i + 1)) : NaN);
const change20 = pct60.map((v, i) => i >= 20 && finite(v) && finite(pct60[i - 20]) ? v - pct60[i - 20] : NaN);
interface Bucket { label: string; lo: number; hi: number }
const cuts = [0, 20, 30, 40, 50, 60, 70, 80, Infinity];
const buckets: Bucket[] = cuts.slice(0, -1).map((lo, i) => ({ lo, hi: cuts[i + 1], label: i === 0 ? '<20' : i === 7 ? '>=80' : `${lo}-${cuts[i + 1]}` }));
const coarse: Bucket[] = [{ label: '<30', lo: 0, hi: 30 }, { label: '30-50', lo: 30, hi: 50 }, { label: '50-70', lo: 50, hi: 70 }, { label: '>=70', lo: 70, hi: Infinity }];
const inside = (v: number, b: Bucket) => v >= b.lo && v < b.hi;
type Mask = boolean[];
const horizons = [20, 60];
const outcomes = new Map(horizons.map(h => {
  const ret = Array<number>(n).fill(NaN), mdd = [...ret], adverse = [...ret];
  for (let i = 0; i + h < n; i++) {
    ret[i] = taiex[i + h] / taiex[i] - 1;
    let peak = taiex[i], worst = 0, low = taiex[i];
    for (let j = i + 1; j <= i + h; j++) { peak = Math.max(peak, taiex[j]); worst = Math.min(worst, taiex[j] / peak - 1); low = Math.min(low, taiex[j]); }
    mdd[i] = worst; adverse[i] = low / taiex[i] - 1;
  }
  return [h, { ret, mdd, adverse }] as const;
}));
// Entire benchmark calendar partitioned into fixed non-overlapping 20-session
// blocks BEFORE eligibility filtering. Jointly resample conditional and baseline.
// Same block draws for each metric/specification; no post-hoc parameter selection.
function bootstrap(values: number[][], mask: Mask, eligible: Mask) {
  const groups = Array.from({ length: Math.ceil(n / BLOCK) }, () => ({ bn: 0, cn: 0, bs: values.map(() => 0), cs: values.map(() => 0) }));
  for (let i = 0; i < n; i++) if (eligible[i]) {
    const g = groups[Math.floor(i / BLOCK)]; g.bn++;
    if (mask[i]) g.cn++;
    for (let m = 0; m < values.length; m++) { g.bs[m] += values[m][i]; if (mask[i]) g.cs[m] += values[m][i]; }
  }
  const random = rng(SEED), draws = values.map(() => [] as number[]);
  for (let rep = 0; rep < REPS; rep++) {
    let bn = 0, cn = 0;
    const bs = values.map(() => 0), cs = values.map(() => 0);
    for (let j = 0; j < groups.length; j++) {
      const g = groups[Math.floor(random() * groups.length)]; bn += g.bn; cn += g.cn;
      for (let m = 0; m < values.length; m++) { bs[m] += g.bs[m]; cs[m] += g.cs[m]; }
    }
    if (bn && cn) for (let m = 0; m < values.length; m++) draws[m].push(cs[m] / cn - bs[m] / bn);
  }
  return { blockSessions: BLOCK, seed: SEED, reps: REPS, calendarBlocks: groups.length,
    eligibleBlocks: groups.filter(g => g.bn).length, signalBlocks: groups.filter(g => g.cn).length,
    intervals: draws.map(d => ({ lo: quantile(d, 0.025), hi: quantile(d, 0.975), validDraws: d.length })) };
}
function summarize(mask: Mask, horizon: number, availability: Mask = valid) {
  const { ret, mdd, adverse } = outcomes.get(horizon)!;
  const eligible = valid.map((v, i) => v && availability[i] && finite(ret[i]));
  const selected = dates.flatMap((_, i) => eligible[i] && mask[i] ? [i] : []);
  const base = dates.flatMap((_, i) => eligible[i] ? [i] : []);
  const risk5 = mdd.map(v => v <= -0.05 ? 1 : 0), risk10 = mdd.map(v => v <= -0.1 ? 1 : 0);
  const metrics = { meanReturn: ret, hitRate: ret.map(v => v > 0 ? 1 : 0), pMddLeMinus5: risk5, pMddLeMinus10: risk10, meanMdd: mdd,
    meanEntryAdverse: adverse, pEntryAdverseLeMinus5: adverse.map(v => v <= -0.05 ? 1 : 0), pEntryAdverseLeMinus10: adverse.map(v => v <= -0.1 ? 1 : 0) };
  const keys = Object.keys(metrics), boot = bootstrap(Object.values(metrics), mask, eligible);
  type MetricMeans = { [K in keyof typeof metrics]: number };
  const conditional = Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, mean(selected.map(i => v[i]))])) as MetricMeans;
  const baseline = Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, mean(base.map(i => v[i]))])) as MetricMeans;
  const excess = Object.fromEntries(keys.map((k, i) => [k, { value: conditional[k] - baseline[k], ci95: boot.intervals[i] }]));
  let episodes = 0, spaced = 0, last = -Infinity;
  for (const i of selected) { if (!mask[i - 1] || !eligible[i - 1]) episodes++; if (i - last >= horizon) { spaced++; last = i; } }
  const { intervals: _intervals, ...bootstrapInfo } = boot;
  return { horizon, n: selected.length, baselineN: base.length, fractionOfEligibleDays: selected.length / base.length,
    first: selected.length ? dates[selected[0]] : null, last: selected.length ? dates[selected.at(-1)!] : null,
    contiguousEpisodes: episodes, horizonSpacedObservations: spaced, ...conditional,
    medianReturn: quantile(selected.map(i => ret[i]), 0.5), baseline, excess, bootstrap: bootstrapInfo };
}
const levelBuckets = buckets.map(b => {
  const mask = pct60.map(v => inside(v, b));
  return { bucket: b.label, nDays: mask.filter(Boolean).length, fractionOfDays: mask.filter(Boolean).length / valid.filter(Boolean).length,
    stats: horizons.map(h => summarize(mask, h)) };
});
function crosses(direction: 'down' | 'up', level: number) {
  const raw: number[] = [], accepted: number[] = [];
  let last = -Infinity;
  for (let i = 1; i < n; i++) {
    if (!valid[i] || !valid[i - 1]) continue;
    const crossed = direction === 'down' ? pct60[i - 1] >= level && pct60[i] < level : pct60[i - 1] <= level && pct60[i] > level;
    if (!crossed) continue;
    raw.push(i);
    // Suppress t+1..t+20 inclusive. No delayed trigger while below/above.
    if (i - last > 20) { accepted.push(i); last = i; }
  }
  return { raw, accepted };
}
const crossSpecs = [...[70, 60, 50, 40, 30].map(level => ({ direction: 'down' as const, level })), ...[20, 30, 40, 50, 60].map(level => ({ direction: 'up' as const, level }))];
const crossingEvents = crossSpecs.map(({ direction, level }) => {
  const { raw, accepted } = crosses(direction, level), ids = new Set(accepted), mask = dates.map((_, i) => ids.has(i));
  // A complete valid future breadth path is required: no treating unknowns as no-hit.
  const eligible60 = accepted.filter(i => i + 60 < n && pct60.slice(i + 1, i + 61).every(finite));
  const hits = eligible60.filter(i => pct60.slice(i + 1, i + 61).some(v => v < 20));
  return { type: `${direction}-${level}`, direction, level, rawCrossings: raw.length, nEvents: accepted.length,
    dates: accepted.map(i => dates[i]), stats: horizons.map(h => summarize(mask, h)),
    thenBelow20Within60: direction === 'down' ? { nEligible: eligible60.length, nHits: hits.length, probability: hits.length / eligible60.length,
      hitDates: hits.map(i => dates[i]), unavailableDates: accepted.filter(i => !eligible60.includes(i)).map(i => dates[i]) } : null };
});
const directionAvailable = change20.map(finite);
const regime = coarse.flatMap(b => ['rising', 'falling', 'flat'].map(direction => ({ bucket: b.label, direction,
  ...summarize(pct60.map((v, i) => inside(v, b) && (direction === 'rising' ? change20[i] > 0 : direction === 'falling' ? change20[i] < 0 : change20[i] === 0)), 20, directionAvailable) })));
const trendAvailable = indexMa60.map(finite);
function trendRows(bs: Bucket[]) {
  return bs.flatMap(b => ['above', 'below', 'equal'].map(trend => {
    const trendMask = taiex.map((v, i) => trend === 'above' ? v > indexMa60[i] : trend === 'below' ? v < indexMa60[i] : v === indexMa60[i]);
    const stats = summarize(pct60.map((v, i) => inside(v, b) && trendMask[i]), 20, trendAvailable);
    const withinTrend = summarize(pct60.map(v => inside(v, b)), 20, trendAvailable.map((v, i) => v && trendMask[i]));
    return { bucket: b.label, trend, ...stats, withinTrendBaseline: withinTrend.baseline, excessWithinTrend: withinTrend.excess, withinTrendBaselineN: withinTrend.baselineN };
  }));
}
const indexTrend = trendRows(buckets), indexTrendCoarse = trendRows(coarse);
const lastDownCrosses = [70, 60, 50, 40, 30].map(level => {
  const raw = crosses('down', level).raw.filter(i => i <= lastValid), i = raw.at(-1);
  return { level, date: i === undefined ? null : dates[i], sessionsSince: i === undefined ? null : lastValid - i };
});
const mostRecent = lastDownCrosses.filter(x => x.sessionsSince !== null).sort((a, b) => a.sessionsSince! - b.sessionsSince!)[0];
const current = { date: dates[lastValid], pctAboveMa60: pct60[lastValid], bucket: buckets.find(b => inside(pct60[lastValid], b))!.label,
  eligibleStocks: eligibleMa[lastValid], change20pp: change20[lastValid], taiex: taiex[lastValid], taiexMa60: indexMa60[lastValid],
  mostRecentDownCross: mostRecent ?? null, lastDownCrosses, daysSinceMeans: 'benchmark trading sessions; raw crosses, including those suppressed by cooldown',
  benchmarkLatestDate: dates.at(-1), staleBenchmarkSessions: n - 1 - lastValid };
const warnings = [
  '固定門檻全數呈現，沒有最佳化；信賴區間未做多重比較校正，不能據單格顯著性宣布安全水位。',
  '訊號於 t 收盤判定，報酬為 t→t+h；這是事件描述，不代表能事先以該收盤成交。指數不含股息、交易成本。',
  '每日未來報酬重疊，獨立市場事件遠少於訊號日；20日區塊不足以涵蓋60日視窗相依，區間可能偏窄。冷卻20日也不保證事件獨立。',
  '稀疏分層若重抽沒有訊號，該次區間抽樣略過；逐格保留validDraws，尤其極少樣本與有效抽樣偏少的區間不宜據以推論。contiguousEpisodes只數連續區段；horizonSpacedObservations也不是獨立事件數。',
  '面板沿用停牌／缺價期間的舊報價，但僅當日有報價股票列入分母；未解決公司行動重設均線視窗。四位數篩選沿用既有研究，未另建逐日證券分類。',
  'MDD主欄位為從t開始、含t的視窗內滾動高點至後續收盤低點的最大回撤；EntryAdverse另列相對t進場價最大跌幅。皆非盤中回撤。',
  '市場寬度是股價參與程度，不能直接識別資金是否流出，也不能作為因果證據。',
  `資料截至 ${dates[lastValid]}，不是研究執行當天即時讀值；不向網路補資料。`,
];
if (missingFiles.length) warnings.push(`${missingFiles.length} 個報價檔缺少；${incomplete.size} 個交易日寬度留空，不跨缺值判定穿越。`);
if (unresolved) warnings.push(`${unresolved} 個未解決公司行動事件，依既有面板重設。`);
const results = { id: ID, units: 'returns, probabilities and excesses are fractions; breadth and change20pp are percentage points; unavailable numbers are null',
  methodology: { horizons, bucketCuts: cuts.map(v => finite(v) ? v : null), downLevels: [70, 60, 50, 40, 30], upLevels: [20, 30, 40, 50, 60],
    cooldown: 'per direction AND threshold: suppress next 20 sessions, next accepted at t+21 or later; scan through tail before horizon filtering',
    crossEquality: 'down: previous>=L and current<L; up: previous<=L and current>L',
    bootstrap: { seed: SEED, reps: REPS, blockSessions: BLOCK, calendarAnchor: dates[0], baseline: 'all valid breadth entry days with full horizon; jointly resampled with signal',
      trendControl: 'also compare each breadth bucket to all eligible days in the SAME index MA60 trend stratum' } },
  coverage: { benchmarkStart: dates[0], benchmarkEnd: dates.at(-1), firstBreadthDate: dates[firstValid], latestBreadthDate: dates[lastValid],
    validBreadthDays: valid.filter(Boolean).length, stocks: panel.size, missingFiles, incompleteSessions: incomplete.size, unresolvedAdjustmentEvents: unresolved },
  baseline: horizons.map(h => summarize(valid, h)), levelBuckets, crossingEvents, regime, indexTrend, indexTrendCoarse, current, warnings,
  daily: dates.map((date, i) => ({ date, taiex: taiex[i], taiexMa60: indexMa60[i], pctAboveMa60: pct60[i], change20pp: change20[i], above: above[i], eligibleMa60: eligibleMa[i],
    forward: Object.fromEntries(horizons.map(h => { const o = outcomes.get(h)!; return [h, { return: o.ret[i], mdd: o.mdd[i], entryAdverse: o.adverse[i] }]; })) })) };
mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2) + '\n');

const pct = (v: number, signed = false) => finite(v) ? `${signed && v > 0 ? '+' : ''}${(v * 100).toFixed(2)}%` : 'NA';
const ci = (c: { lo: number; hi: number }) => `[${pct(c.lo, true)}, ${pct(c.hi, true)}]`;
console.log(`Sample ${dates[firstValid]}..${dates[lastValid]}; latest breadth ${pct60[lastValid].toFixed(2)}%, bucket ${current.bucket}`);
console.log('Bucket | n20/n60 | days% | 20d mean/median | hit | MDD<=-5/-10 | excess [95% CI] | 60d mean | MDD<=-5/-10');
for (const b of levelBuckets) {
  const [a, z] = b.stats;
  console.log(`${b.bucket.padEnd(6)} | ${a.n}/${z.n} | ${pct(b.fractionOfDays)} | ${pct(a.meanReturn, true)}/${pct(a.medianReturn, true)} | ${pct(a.hitRate)} | ${pct(a.pMddLeMinus5)}/${pct(a.pMddLeMinus10)} | ${pct(a.excess.meanReturn.value, true)} ${ci(a.excess.meanReturn.ci95)} | ${pct(z.meanReturn, true)} | ${pct(z.pMddLeMinus5)}/${pct(z.pMddLeMinus10)}`);
}
console.log('Cross | n20/n60 | 20d mean | MDD<=-5 | return excess CI | risk5 excess CI | 60d mean | then<20');
for (const e of crossingEvents) {
  const [a, b] = e.stats;
  console.log(`${e.type.padEnd(7)} | ${a.n}/${b.n} | ${pct(a.meanReturn, true)} | ${pct(a.pMddLeMinus5)} | ${ci(a.excess.meanReturn.ci95)} | ${ci(a.excess.pMddLeMinus5.ci95)} | ${pct(b.meanReturn, true)} | ${e.thenBelow20Within60 ? `${e.thenBelow20Within60.nHits}/${e.thenBelow20Within60.nEligible}` : '-'}`);
}
for (const h of results.baseline) console.log(`Baseline ${h.horizon}d n=${h.n}: mean ${pct(h.meanReturn, true)}, hit ${pct(h.hitRate)}, MDD<=-5/-10 ${pct(h.pMddLeMinus5)}/${pct(h.pMddLeMinus10)}`);
console.log(`Last down-cross: ${JSON.stringify(current.mostRecentDownCross)}`);

// Deterministic, standalone SVG artifacts; no runtime chart dependency.
mkdirSync(CHARTS, { recursive: true });
function chart(file: string, title: string, metric: 'meanReturn' | 'pMddLeMinus5') {
  const values = levelBuckets.map(b => b.stats[0][metric]), baseline = results.baseline[0][metric];
  const lo = Math.min(0, ...values), hi = Math.max(...values, baseline) * 1.2, left = 90, top = 90, w = 760, h = 310;
  const y = (v: number) => top + (hi - v) / (hi - lo) * h;
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="520" viewBox="0 0 960 520" role="img"><title>${title}</title><rect width="960" height="520" fill="#101923"/><g font-family="sans-serif" fill="#e7eef6"><text x="40" y="38" font-size="22">${title}</text><text x="40" y="65" font-size="13">${dates[firstValid]}～${dates[lastValid]}｜固定分組；每日視窗重疊</text>`;
  for (let k = 0; k <= 5; k++) { const v = lo + (hi - lo) * k / 5; svg += `<path d="M${left},${y(v)}h${w}" stroke="#304252"/><text x="78" y="${y(v) + 5}" text-anchor="end" font-size="13">${pct(v)}</text>`; }
  values.forEach((v, i) => {
    const x = left + i * w / 8 + 15, zero = y(0);
    svg += `<rect x="${x}" y="${Math.min(zero, y(v))}" width="65" height="${Math.abs(y(v) - zero)}" fill="${metric === 'meanReturn' ? '#4ac9ac' : '#edaa70'}"/><text x="${x + 32}" y="${y(v) - 9}" text-anchor="middle" font-size="13">${pct(v)}</text><text x="${x + 32}" y="435" text-anchor="middle" font-size="14">${levelBuckets[i].bucket.replace('<', '&lt;').replace('>', '&gt;')}</text><text x="${x + 32}" y="457" text-anchor="middle" font-size="12">n=${levelBuckets[i].stats[0].n}</text>`;
  });
  svg += `<path d="M${left},${y(baseline)}h${w}" stroke="#f4dc84" stroke-width="2" stroke-dasharray="6 5"/><text x="870" y="${y(baseline)}" font-size="12">基準</text><text x="40" y="495" font-size="13">全體基準 ${pct(baseline)}；描述性比較，不代表安全保證。完整區塊信賴區間見 results.json。</text></g></svg>`;
  writeFileSync(`${CHARTS}/${file}`, svg + '\n');
}
chart('01-bucket-return20.svg', '站上60日線比例：未來20日平均指數報酬', 'meanReturn');
chart('02-bucket-drawdown20.svg', '站上60日線比例：未來20日回撤達5%的機率', 'pMddLeMinus5');

const down = crossingEvents.filter(e => e.direction === 'down');
const significantRisk = down.filter(e => e.stats[0].excess.pMddLeMinus5.ci95.lo > 0);
const downsideText = significantRisk.length
  ? `下穿${significantRisk.map(e => e.level).join('、')}%後，20日回撤達5%的機率高於全體基準，未校正的95%區間不含0；仍不足以定義通用減碼線。`
  : '所有指定下穿門檻，20日回撤達5%的機率相對基準之95%區間都含0；沒有明確的單一減碼線。';
const allBucketRiskIncludesZero = levelBuckets.every(b => b.stats.every(s => {
  const c = s.excess.pMddLeMinus5.ci95; return c.lo <= 0 && c.hi >= 0;
}));
const safeText = allBucketRiskIncludesZero
  ? '八個水位桶的20/60日回撤達5%機率差之95%區間皆含0，沒有證據把某個高水位定為做多安全線。'
  : '部分水位桶的回撤機率差區間不含0，詳見逐桶結果；未校正多重比較，不能據此選出通用做多安全線。';
const low = levelBuckets[0].stats[0];
const bucketFindings = levelBuckets.map(b => {
  const a = b.stats[0], z = b.stats[1];
  return `${b.bucket}%：20/60日 n=${a.n}/${z.n}，平均報酬${pct(a.meanReturn, true)}/${pct(z.meanReturn, true)}；20日回撤達5%機率${pct(a.pMddLeMinus5)}，相對基準${pct(a.excess.pMddLeMinus5.value, true)}、95%區間${ci(a.excess.pMddLeMinus5.ci95)}；20日報酬超額${pct(a.excess.meanReturn.value, true)}、95%區間${ci(a.excess.meanReturn.ci95)}。`;
});
const eventFindings = down.map(e => {
  const a = e.stats[0], f = e.thenBelow20Within60!;
  return `下穿${e.level}%：20日完整事件${a.n}次，平均報酬${pct(a.meanReturn, true)}、回撤達5%機率${pct(a.pMddLeMinus5)}；風險超額95%區間${ci(a.excess.pMddLeMinus5.ci95)}。之後60日落到20%以下：${f.nHits}/${f.nEligible}次。`;
});
const regimeFindings = coarse.map(b => {
  const rows = regime.filter(r => r.bucket === b.label && r.direction !== 'flat');
  return `${b.label}%搭配20日方向：${rows.map(r => `${r.direction === 'rising' ? '上升' : '下降'} n=${r.n}，20日均報酬${pct(r.meanReturn, true)}、回撤達5%機率${pct(r.pMddLeMinus5)}`).join('；')}。`;
});
const trendFindings = indexTrend.filter(r => r.trend !== 'equal').map(r => `${r.bucket}%且指數${r.trend === 'above' ? '站上' : '低於'}MA60：n=${r.n}，20日平均${pct(r.meanReturn, true)}、回撤達5%機率${pct(r.pMddLeMinus5)}；相對同一指數趨勢基準的報酬超額${pct(r.excessWithinTrend.meanReturn.value, true)}、95%區間${ci(r.excessWithinTrend.meanReturn.ci95)}。`);
const entry = {
  id: ID, date: '2026-11-10', category: '市場寬度', title: '站上60日線比例：哪個水位以上做多較安心、跌破哪裡要減碼？',
  question: '上市櫃四位數股票站上60日線比例，能否分出做多較安心的水位，或下穿後回撤風險升高的減碼線？',
  verdict: '有條件', verdictNote: downsideText,
  summary: `固定8個水位桶與10種穿越事件，沒有挑最佳門檻。${safeText}${downsideText} 低於20%後20日平均報酬${pct(low.meanReturn, true)}、回撤達5%機率${pct(low.pMddLeMinus5)}；高報酬不代表持有過程安全。樣本僅${dates[firstValid]}至${dates[lastValid]}，獨立市場事件少。`,
  method: '沿用research-credit-breadth.ts的上市櫃四位數還原價面板、公司行動參考價、缺檔遮罩與分段均線。收盤t判斷，計算t到t+20/60的指數報酬；MDD為含進場日的視窗內滾動高點至後續收盤低點，另存相對進場價最大跌幅。水位固定<20、20–30、30–40、40–50、50–60、60–70、70–80、≥80；下穿70/60/50/40/30，上穿20/30/40/50/60，每一方向與門檻獨立冷卻，t+1至t+20不再觸發。以完整指數日曆從首日起切20交易日非重疊區塊，1000次共同重抽訊號與全體基準，固定種子20261110；每次重算報酬及風險差值。分層比較20日寬度變化方向及指數自身MA60，同趨勢基準另列，以檢視寬度增量；完整日期、樣本數、區間及逐日資料見結果檔。',
  stats: [
    { label: '最新寬度', value: `${pct60[lastValid].toFixed(2)}%`, tone: '', note: `${dates[lastValid]}；${current.eligibleStocks}檔；資料非即時` },
    { label: '低於20%後20日平均', value: pct(low.meanReturn, true), tone: '', note: `n=${low.n}；連續區段${low.contiguousEpisodes}；視窗重疊` },
    { label: '全體20日回撤達5%機率', value: pct(results.baseline[0].pMddLeMinus5), tone: '', note: `n=${results.baseline[0].n}；收盤高低點回撤` },
  ],
  findings: [safeText, downsideText, ...bucketFindings, ...eventFindings, ...regimeFindings,
    '控制指數趨勢：下列超額均對相同指數MA60狀態內的基準；分層相關不能證明因果或消除其他混淆。', ...trendFindings,
    `最新${dates[lastValid]}寬度${pct60[lastValid].toFixed(2)}%，位於${current.bucket}%；最近下穿${mostRecent?.level ?? 'NA'}%在${mostRecent?.date ?? 'NA'}，距今${mostRecent?.sessionsSince ?? 'NA'}個交易日（含冷卻未採用的原始穿越）。`],
  caveats: warnings, nextIdeas: ['用未來新資料保留相同門檻驗證，並以更長區塊或獨立市場事件檢查區間穩定性；不按本次績效調參。'],
  source: { script: 'scripts/research-breadth-zones.ts', results: `${OUT}/results.json` },
  charts: [{ file: '01-bucket-return20.svg', caption: '固定水位桶的未來20日平均報酬；虛線為全體有效日基準，樣本視窗重疊。' },
    { file: '02-bucket-drawdown20.svg', caption: '未來20日從視窗滾動高點回撤達5%的機率；虛線為全體基準，完整區間見結果檔。' }],
};
const experimentsFile = 'research/factor-lab/experiments.json';
const experiments = JSON.parse(readFileSync(experimentsFile, 'utf8')) as { id: string }[];
writeFileSync(experimentsFile, JSON.stringify([entry, ...experiments.filter(e => e.id !== ID)], null, 2) + '\n');
console.log(downsideText);
console.log(`Wrote ${OUT}/results.json, 2 SVGs, and factor-lab entry.`);
