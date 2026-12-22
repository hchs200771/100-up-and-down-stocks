/** 龍頭尾盤抄底法：美股「當年度」市值前 10 大補測（排除倖存者偏誤）。
 *  名單：每年年初用前一年底美國掛牌普通股市值前 10 大（不含 ADR），只在該年度內交易名單內的股票。
 *  名單為依公開市值排名整理，第 9～10 名在年底接近時可能與其他資料源略有出入。
 *  期間 2017-01 ~ 2026-12-11；對照組為 2026-12 固定名單同期間。
 *  用法：node --import tsx scripts/research-leader-dip-yearly.ts
 *  輸出：data/backtest/leader-dip/yearly-results.json、research/factor-lab/charts/2026-12-13-leader-dip/04-us-yearly.svg
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fetchBars, triggers, runRounds, setCosts, type Bar, type Model, type Round } from './research-leader-dip.ts';

const YEARLY: Record<number, string[]> = {
  2017: ['AAPL', 'GOOGL', 'MSFT', 'BRK-B', 'XOM', 'AMZN', 'META', 'JNJ', 'JPM', 'GE'],
  2018: ['AAPL', 'GOOGL', 'MSFT', 'AMZN', 'META', 'BRK-B', 'JNJ', 'JPM', 'XOM', 'BAC'],
  2019: ['MSFT', 'AAPL', 'AMZN', 'GOOGL', 'BRK-B', 'META', 'JNJ', 'JPM', 'XOM', 'V'],
  2020: ['AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META', 'BRK-B', 'JPM', 'V', 'JNJ', 'WMT'],
  2021: ['AAPL', 'MSFT', 'AMZN', 'GOOGL', 'META', 'TSLA', 'BRK-B', 'V', 'JNJ', 'WMT'],
  2022: ['AAPL', 'MSFT', 'GOOGL', 'AMZN', 'TSLA', 'META', 'NVDA', 'BRK-B', 'UNH', 'JPM'],
  2023: ['AAPL', 'MSFT', 'GOOGL', 'AMZN', 'BRK-B', 'UNH', 'JNJ', 'XOM', 'V', 'JPM'],
  2024: ['AAPL', 'MSFT', 'GOOGL', 'AMZN', 'NVDA', 'META', 'TSLA', 'BRK-B', 'LLY', 'V'],
  2025: ['AAPL', 'NVDA', 'MSFT', 'GOOGL', 'AMZN', 'META', 'TSLA', 'AVGO', 'BRK-B', 'LLY'],
  2026: ['NVDA', 'AAPL', 'GOOGL', 'MSFT', 'AMZN', 'AVGO', 'META', 'TSLA', 'BRK-B', 'LLY'],
};
const FIXED = ['NVDA', 'MSFT', 'AAPL', 'AMZN', 'GOOGL', 'META', 'AVGO', 'TSLA', 'BRK-B', 'JPM'];
const THRESHOLDS = [-0.05, -0.07, -0.10];
const START = '2017-01-01';
const OUT = 'data/backtest/leader-dip';
const CHART = 'research/factor-lab/charts/2026-12-13-leader-dip/04-us-yearly.svg';
const COST = 1.0005 / (1 - 0.0005);

type Tagged = Round & { ticker: string };
const pct = (v: number, d = 2) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%`;

function summarize(rounds: Tagged[]) {
  const r = rounds.map((x) => x.ret);
  const n = r.length;
  if (!n) return null;
  const avg = r.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - avg) ** 2, 0) / Math.max(1, n - 1));
  // 同一天觸發的多檔先平均成一個事件，再對事件做 t 檢定（處理同日重疊）
  const byDate = new Map<string, number[]>();
  for (const x of rounds) byDate.set(x.entryDate, [...(byDate.get(x.entryDate) ?? []), x.ret]);
  const ev = [...byDate.values()].map((v) => v.reduce((a, b) => a + b, 0) / v.length);
  const evAvg = ev.reduce((a, b) => a + b, 0) / ev.length;
  const evSd = Math.sqrt(ev.reduce((a, b) => a + (b - evAvg) ** 2, 0) / Math.max(1, ev.length - 1));
  const months = new Set(rounds.map((x) => x.entryDate.slice(0, 7))).size;
  return {
    n, win: r.filter((x) => x > 0).length / n, avg, t: sd ? avg / (sd / Math.sqrt(n)) : 0,
    worst: Math.min(...r), events: ev.length, eventAvg: evAvg,
    eventT: evSd ? evAvg / (evSd / Math.sqrt(ev.length)) : 0, months,
  };
}

/** Rounds per year: only triggers whose entry date falls in a year the ticker is on that year's list. */
/** 單日版觸發：當天收盤相對前一天收盤跌幅達門檻（不要求連跌）。 */
function singleDayTriggers(bars: Bar[], thr: number): number[] {
  const out: number[] = [];
  for (let i = 3; i < bars.length - 1; i++) if (bars[i].close / bars[i - 1].close - 1 <= thr) out.push(i);
  return out;
}

function collect(bars: Map<string, Bar[]>, inUniverse: (ticker: string, date: string) => boolean, thr: number, model: Model, trigFn = triggers) {
  const out: Tagged[] = [];
  for (const [ticker, b] of bars) {
    const trig = trigFn(b, thr).filter((i) => b[i].date >= START && inUniverse(ticker, b[i].date));
    out.push(...runRounds(b, trig, model).map((r) => ({ ...r, ticker })));
  }
  return out;
}

function baseline(bars: Map<string, Bar[]>, inUniverse: (ticker: string, date: string) => boolean) {
  let sum = 0, n = 0;
  for (const [ticker, b] of bars) for (let i = 0; i + 1 < b.length; i++) {
    if (b[i].date < START || !inUniverse(ticker, b[i].date)) continue;
    sum += b[i + 1].open / b[i].close / COST - 1; n++;
  }
  return sum / n;
}

function chart(rows: { label: string; yearly: number; fixed: number }[]): string {
  const W = 960, H = 420, left = 90, right = 920, top = 80, bottom = 340;
  const maxV = Math.max(0.005, ...rows.flatMap((r) => [r.yearly, r.fixed])) * 1.15;
  const minV = Math.min(-0.001, ...rows.flatMap((r) => [r.yearly, r.fixed]));
  const y = (v: number) => top + ((maxV - v) / (maxV - minV)) * (bottom - top);
  let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="system-ui,sans-serif" role="img">\n`;
  s += `<title>美股當年度前 10 大 vs 今天的前 10 大：平均每輪報酬</title><rect width="${W}" height="${H}" fill="white"/>\n`;
  s += `<text x="480" y="28" text-anchor="middle" fill="#333" font-size="18">美股 2017–2026：當年度前 10 大 vs 今天的前 10 大，平均每輪報酬（含成本）</text>\n`;
  s += `<rect x="${left}" y="44" width="12" height="12" fill="#2563eb"/><text x="${left + 18}" y="54" font-size="12" fill="#333">當年度名單（無倖存者偏誤）</text>`;
  s += `<rect x="${left + 240}" y="44" width="12" height="12" fill="#9ca3af"/><text x="${left + 258}" y="54" font-size="12" fill="#333">2026-12 固定名單</text>\n`;
  const step = maxV > 0.004 ? 0.001 : 0.0005;
  for (let gv = Math.ceil(minV / step) * step; gv <= maxV; gv += step) {
    const yy = y(gv);
    s += `<path d="M${left} ${yy.toFixed(1)}H${right}" stroke="${Math.abs(gv) < 1e-9 ? '#6b7280' : '#e5e7eb'}"/><text x="${left - 8}" y="${(yy + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#333">${(gv * 100).toFixed(1)}%</text>\n`;
  }
  const gw = (right - left) / rows.length;
  rows.forEach((r, i) => {
    const gx = left + i * gw;
    ([[r.yearly, '#2563eb', 0], [r.fixed, '#9ca3af', 1]] as const).forEach(([v, c, k]) => {
      const x = gx + gw / 2 - 34 + k * 36, y0 = y(Math.max(0, v)), y1 = y(Math.min(0, v));
      s += `<rect x="${x.toFixed(1)}" y="${y0.toFixed(1)}" width="32" height="${Math.max(1, y1 - y0).toFixed(1)}" fill="${c}"/><text x="${(x + 16).toFixed(1)}" y="${(v >= 0 ? y0 - 5 : y1 + 14).toFixed(1)}" text-anchor="middle" font-size="11" fill="#333">${pct(v)}</text>`;
    });
    s += `<text x="${(gx + gw / 2).toFixed(1)}" y="${bottom + 22}" text-anchor="middle" font-size="12" fill="#333">${r.label}</text>\n`;
  });
  s += `<text x="480" y="${H - 14}" text-anchor="middle" font-size="12" fill="#666">平均每輪報酬以投入資金計（全額版 S）或總資金計（分批版 B）；來回成本估 0.1%</text>\n</svg>\n`;
  return s;
}

async function main() {
  setCosts('US');
  const tickers = [...new Set([...Object.values(YEARLY).flat(), ...FIXED])];
  const bars = new Map<string, Bar[]>();
  for (const t of tickers) bars.set(t, await fetchBars(t, 'US'));
  const yearly = (t: string, d: string) => YEARLY[Number(d.slice(0, 4))]?.includes(t) ?? false;
  const fixed = (t: string) => FIXED.includes(t);
  const base = { yearly: baseline(bars, yearly), fixed: baseline(bars, fixed) };
  console.log(`無條件隔夜（每天收盤買、隔天開盤賣）：當年度 ${pct(base.yearly, 3)}、固定名單 ${pct(base.fixed, 3)}`);
  const results: Record<string, unknown> = { baseline: base, lists: YEARLY, fixed: FIXED };
  const chartRows: { label: string; yearly: number; fixed: number }[] = [];
  for (const thr of THRESHOLDS) for (const model of ['S', 'B'] as Model[]) {
    const y = summarize(collect(bars, yearly, thr, model));
    const f = summarize(collect(bars, fixed, thr, model));
    results[`${pct(thr, 0)} ${model}`] = { yearly: y, fixed: f };
    for (const [name, st] of [['當年度', y], ['固定  ', f]] as const) if (st)
      console.log(`thr ${pct(thr, 0)} ${model} ${name}: n=${st.n} win=${pct(st.win, 0)} avg=${pct(st.avg, 3)} t=${st.t.toFixed(2)} | 事件 ${st.events} 個 avg=${pct(st.eventAvg, 3)} t=${st.eventT.toFixed(2)} | ${st.months} 個月 | worst=${pct(st.worst)}`);
    if (y && f) chartRows.push({ label: `門檻 ${pct(thr, 0)} ${model === 'S' ? '全額' : '分批'}`, yearly: y.avg, fixed: f.avg });
  }
  // 逐年：當年度名單門檻 -5% 全額版
  const per: Record<string, unknown> = {};
  const rounds = collect(bars, yearly, -0.05, 'S');
  for (const yr of Object.keys(YEARLY)) {
    const st = summarize(rounds.filter((r) => r.entryDate.startsWith(yr)));
    per[yr] = st;
    if (st) console.log(`  ${yr} -5% S: n=${st.n} avg=${pct(st.avg, 3)} win=${pct(st.win, 0)}`);
  }
  results.perYearS5 = per;
  console.log('\n=== 單日跌幅版（當年度名單）：當天收盤跌幅達門檻就收盤買 ===');
  const single: Record<string, unknown> = {};
  for (const thr of [-0.05, -0.07, -0.10]) for (const model of ['S', 'B'] as Model[]) {
    const all = collect(bars, yearly, thr, model, singleDayTriggers);
    const st = summarize(all);
    const years = Object.keys(YEARLY).map((yr) => summarize(all.filter((r) => r.entryDate.startsWith(yr)))?.avg ?? null);
    single[`${pct(thr, 0)} ${model}`] = { ...st, years };
    if (st) console.log(`單日 ${pct(thr, 0)} ${model}: n=${st.n} win=${pct(st.win, 0)} avg=${pct(st.avg, 3)} t=${st.t.toFixed(2)} | 事件 ${st.events} 個 avg=${pct(st.eventAvg, 3)} t=${st.eventT.toFixed(2)} | worst=${pct(st.worst)} | 負的年度 ${years.filter((v) => v !== null && v < 0).length}/${years.filter((v) => v !== null).length}`);
  }
  results.singleDay = single;
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/yearly-results.json`, JSON.stringify(results, null, 1));
  writeFileSync(CHART, chart(chartRows));
  console.log(`saved ${OUT}/yearly-results.json and ${CHART}`);
}

main();
