/** 龍頭尾盤抄底法研究：龍頭股連跌 3 天後尾盤分批買、隔天開盤賣，有沒有用？
 *  來源：韓國交易者金亨俊的方法（X @OtherSideBJ 2026-12-13 貼文整理）。
 *  資料：Yahoo Finance 日線 OHLC，以 adjclose/close 比例還原權息，2016-01-04~2026-12-11。
 *  未用 wide-market loader：該資料自 2019 年起，且本研究需要 2016 年起的還原開盤價做隔夜出場。
 *  純研究腳本，不影響每日報告。用法：node --import tsx scripts/research-leader-dip.ts
 *  輸出：data/backtest/leader-dip/results.json、research/factor-lab/charts/2026-12-13-leader-dip/01-cumulative.svg
 */
import { mkdirSync, writeFileSync } from 'node:fs';

export type Market = 'TW' | 'US';
// 台股：手續費 0.1425%（未打折）、賣出證交稅 0.3%；美股：零佣金，單邊 0.05% 估買賣價差與規費
const COSTS: Record<Market, { buy: number; sell: number }> = {
  TW: { buy: 0.001425, sell: 0.001425 + 0.003 },
  US: { buy: 0.0005, sell: 0.0005 },
};
let BUY_COST = COSTS.TW.buy;
let SELL_COST = COSTS.TW.sell;
export function setCosts(market: Market) { ({ buy: BUY_COST, sell: SELL_COST } = COSTS[market]); }
// 2026-12 市值前 10 大（今天的名單回頭測，有倖存者偏誤）
const UNIVERSE: { market: Market; ticker: string; name: string }[] = [
  ...([['2330', '台積電'], ['2454', '聯發科'], ['2317', '鴻海'], ['2308', '台達電'], ['2382', '廣達'],
    ['3711', '日月光投控'], ['2412', '中華電'], ['2881', '富邦金'], ['2882', '國泰金'], ['2891', '中信金']] as const)
    .map(([ticker, name]) => ({ market: 'TW' as Market, ticker, name })),
  ...([['NVDA', '輝達'], ['MSFT', '微軟'], ['AAPL', '蘋果'], ['AMZN', '亞馬遜'], ['GOOGL', 'Alphabet'],
    ['META', 'Meta'], ['AVGO', '博通'], ['TSLA', '特斯拉'], ['BRK-B', '波克夏'], ['JPM', '摩根大通']] as const)
    .map(([ticker, name]) => ({ market: 'US' as Market, ticker, name })),
];
const THRESHOLDS = [-0.05, -0.07, -0.10];
const SIZES = [0.2, 0.3, 0.5];
const OUT = 'data/backtest/leader-dip';
const CHART_DIR = 'research/factor-lab/charts/2026-12-13-leader-dip';

export interface Bar { date: string; open: number; close: number }
export interface Round { entryDate: string; exitDate: string; dip3: number; tranches: number; holdDays: number; ret: number }
export type Model = 'A' | 'B' | 'S';

export async function fetchBars(ticker: string, market: Market = 'TW'): Promise<Bar[]> {
  const p1 = Math.floor(Date.UTC(2015, 11, 20) / 1000);
  const p2 = Math.floor(Date.UTC(2026, 11, 14) / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${market === 'TW' ? `${ticker}.TW` : ticker}?period1=${p1}&period2=${p2}&interval=1d&events=div,splits`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`${ticker} Yahoo fetch failed: ${res.status}`);
  const json = (await res.json()) as any;
  const result = json.chart.result[0];
  const ts: number[] = result.timestamp;
  const quote = result.indicators.quote[0];
  const adj: (number | null)[] = result.indicators.adjclose[0].adjclose;
  const bars: Bar[] = [];
  for (let i = 0; i < ts.length; i++) {
    const open = quote.open[i], close = quote.close[i], a = adj[i];
    if (open == null || close == null || a == null) continue;
    const date = new Date(ts[i] * 1000).toLocaleDateString('en-CA', { timeZone: market === 'TW' ? 'Asia/Taipei' : 'America/New_York' });
    if (date < '2016-01-01' || date > '2026-12-11') continue;
    const ratio = a / close;
    bars.push({ date, open: open * ratio, close: a });
  }
  return bars;
}

export function triggers(bars: Bar[], thr: number): number[] {
  const c = bars.map((b) => b.close);
  const out: number[] = [];
  for (let i = 3; i < bars.length - 1; i++) {
    const down3 = c[i] < c[i - 1] && c[i - 1] < c[i - 2] && c[i - 2] < c[i - 3];
    if (down3 && c[i] / c[i - 3] - 1 <= thr) out.push(i);
  }
  return out;
}

export function runRounds(bars: Bar[], trig: number[], model: Model): Round[] {
  const o = bars.map((b) => b.open), c = bars.map((b) => b.close);
  const rounds: Round[] = [];
  let busyUntil = -1;
  for (const t of trig) {
    if (t <= busyUntil) continue;
    let entries: [number, number][] = [[t, SIZES[0]]];
    let pnl = 0;
    let exitDay: number | null = null;
    if (model === 'A') {
      // 每筆獨立隔夜：次日開盤賣；當天收盤仍低於進場日收盤，收盤再買下一筆
      let day = t;
      for (let k = 0; k < 3; k++) {
        if (day + 1 >= bars.length) break;
        pnl += SIZES[k] * ((o[day + 1] * (1 - SELL_COST)) / (c[day] * (1 + BUY_COST)) - 1);
        exitDay = day + 1;
        if (k < 2 && day + 1 < bars.length - 1 && c[day + 1] < c[day]) {
          day = day + 1;
          entries.push([day, SIZES[k + 1]]);
        } else break;
      }
    } else if (model === 'B') {
      // 累積續抱：次日開盤上漲（開盤 > 前收）全賣；未漲續抱，收盤仍跌加下一筆；滿 3 筆後次日開盤無條件全賣
      let day = t;
      const held: [number, number][] = [[t, SIZES[0]]];
      for (;;) {
        if (day + 1 >= bars.length) break;
        const nxt = day + 1;
        if (o[nxt] > c[day] || held.length === 3) {
          for (const [d0, w] of held) pnl += w * ((o[nxt] * (1 - SELL_COST)) / (c[d0] * (1 + BUY_COST)) - 1);
          exitDay = nxt;
          break;
        }
        if (c[nxt] < c[day] && held.length < 3 && nxt < bars.length - 1) {
          held.push([nxt, SIZES[held.length]]);
          entries = [...held];
        }
        day = nxt;
        if (day >= bars.length - 1) {
          for (const [d0, w] of held) pnl += w * ((o[day] * (1 - SELL_COST)) / (c[d0] * (1 + BUY_COST)) - 1);
          exitDay = day;
          break;
        }
      }
    } else {
      // 簡化版 S：觸發日收盤全額買、隔天開盤全賣（對照組）
      pnl = (o[t + 1] * (1 - SELL_COST)) / (c[t] * (1 + BUY_COST)) - 1;
      exitDay = t + 1;
    }
    if (exitDay === null) continue;
    busyUntil = exitDay;
    rounds.push({
      entryDate: bars[t].date, exitDate: bars[exitDay].date,
      dip3: c[t] / c[t - 3] - 1, tranches: entries.length,
      holdDays: exitDay - t, ret: pnl,
    });
  }
  return rounds;
}

export function stats(rounds: Round[]) {
  const r = rounds.map((x) => x.ret);
  const n = r.length;
  const avg = r.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(r.reduce((a, b) => a + (b - avg) ** 2, 0) / (n - 1)) : 0;
  let eq = 1, peak = 1, mdd = 0;
  for (const x of r) { eq *= 1 + x; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1); }
  return {
    n, win: r.filter((x) => x > 0).length / n, avg, cum: eq - 1,
    worst: Math.min(...r), best: Math.max(...r), mdd,
    hold: rounds.reduce((a, x) => a + x.holdDays, 0) / n,
    avgTranches: rounds.reduce((a, x) => a + x.tranches, 0) / n,
    t: sd > 0 ? avg / (sd / Math.sqrt(n)) : 0,
  };
}

const pct = (v: number, digits = 2) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(digits)}%`;

function chartSvg(rows: { label: string; values: number[] }[]): string {
  // 三門檻 × 三模型累計報酬長條圖（兩檔股票各一組）
  const W = 960, H = 520, left = 76, right = 936, top = 96, bottom = 440;
  const all = rows.flatMap((r) => r.values);
  const maxV = Math.max(0.05, ...all), minV = Math.min(-0.05, ...all);
  const y = (v: number) => top + ((maxV - v) / (maxV - minV)) * (bottom - top);
  const colors = ['#2563eb', '#f59e0b', '#9ca3af'];
  const models = ['A 每筆獨立隔夜', 'B 累積續抱', 'S 全額隔夜（對照）'];
  let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="system-ui,sans-serif" role="img">\n`;
  s += `<title>龍頭尾盤抄底法：三門檻 × 三模型累計報酬</title><rect width="${W}" height="${H}" fill="white"/>\n`;
  s += `<text x="480" y="30" text-anchor="middle" fill="#333" font-size="19">連跌 3 天尾盤買、隔天開盤賣：累計報酬（2016–2026，含成本）</text>\n`;
  models.forEach((m, i) => {
    s += `<rect x="${left + i * 220}" y="46" width="12" height="12" fill="${colors[i]}"/><text x="${left + 18 + i * 220}" y="56" font-size="12" fill="#333">${m}</text>\n`;
  });
  for (let gv = Math.ceil(minV * 10) / 10; gv <= maxV; gv += 0.1) {
    const yy = y(gv);
    s += `<path d="M${left} ${yy.toFixed(1)}H${right}" stroke="${Math.abs(gv) < 1e-9 ? '#9ca3af' : '#e5e7eb'}"/><text x="${left - 9}" y="${(yy + 4).toFixed(1)}" text-anchor="end" fill="#333" font-size="12">${Math.round(gv * 100)}%</text>\n`;
  }
  const groupW = (right - left) / rows.length;
  rows.forEach((row, gi) => {
    const gx = left + gi * groupW;
    row.values.forEach((v, mi) => {
      const bw = 30, x = gx + groupW / 2 - 52 + mi * 36;
      const y0 = y(Math.max(0, v)), y1 = y(Math.min(0, v));
      s += `<rect x="${x.toFixed(1)}" y="${y0.toFixed(1)}" width="${bw}" height="${Math.max(1, y1 - y0).toFixed(1)}" fill="${colors[mi]}"/>`;
      s += `<text x="${(x + bw / 2).toFixed(1)}" y="${(v >= 0 ? y0 - 5 : y1 + 15).toFixed(1)}" text-anchor="middle" font-size="11" fill="#333">${pct(v, 1)}</text>\n`;
    });
    s += `<text x="${(gx + groupW / 2).toFixed(1)}" y="${bottom + 24}" text-anchor="middle" font-size="13" fill="#333">${row.label}</text>\n`;
  });
  s += `<text x="480" y="${H - 14}" text-anchor="middle" font-size="12" fill="#666">累計報酬以總資金計（含未投入現金），輪次複利；門檻 = 連跌 3 日累計跌幅至少達到的幅度</text>\n</svg>\n`;
  return s;
}

function universeSvg(rows: { label: string; b: number; s: number; n: number }[], market: Market): string {
  // 每檔股票：門檻 -5% 下 B 累積續抱 vs S 全額隔夜 的累計報酬（橫條）
  const W = 960, rowH = 30, top = 80, left = 170, right = 900;
  const H = top + rows.length * rowH + 50;
  const all = rows.flatMap((r) => [r.b, r.s]);
  const maxV = Math.max(0.1, ...all), minV = Math.min(-0.1, ...all);
  const x = (v: number) => left + ((v - minV) / (maxV - minV)) * (right - left);
  let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="system-ui,sans-serif" role="img">\n`;
  s += `<title>${market === 'TW' ? '台股' : '美股'}權值股：連跌 3 天累計跌 5% 以上</title><rect width="${W}" height="${H}" fill="white"/>\n`;
  s += `<text x="480" y="28" text-anchor="middle" fill="#333" font-size="18">${market === 'TW' ? '台股' : '美股'}市值前 10 大：門檻 -5% 的 11 年累計報酬（含成本）</text>\n`;
  s += `<rect x="${left}" y="44" width="12" height="12" fill="#f59e0b"/><text x="${left + 18}" y="54" font-size="12" fill="#333">B 累積續抱（分批 20/30/50）</text>`;
  s += `<rect x="${left + 260}" y="44" width="12" height="12" fill="#9ca3af"/><text x="${left + 278}" y="54" font-size="12" fill="#333">S 全額隔夜（對照）</text>\n`;
  for (let gv = Math.ceil(minV * 10) / 10; gv <= maxV + 1e-9; gv += 0.1) {
    const xx = x(gv);
    s += `<path d="M${xx.toFixed(1)} ${top - 6}V${top + rows.length * rowH}" stroke="${Math.abs(gv) < 1e-9 ? '#6b7280' : '#e5e7eb'}"/><text x="${xx.toFixed(1)}" y="${top + rows.length * rowH + 16}" text-anchor="middle" font-size="11" fill="#333">${Math.round(gv * 100)}%</text>\n`;
  }
  rows.forEach((r, i) => {
    const y0 = top + i * rowH;
    s += `<text x="${left - 8}" y="${y0 + 18}" text-anchor="end" font-size="12" fill="#333">${r.label}（${r.n} 輪）</text>`;
    ([[r.b, '#f59e0b', 3], [r.s, '#9ca3af', 15]] as const).forEach(([v, color, dy]) => {
      const a = x(Math.min(0, v)), b = x(Math.max(0, v));
      s += `<rect x="${a.toFixed(1)}" y="${y0 + dy}" width="${Math.max(1, b - a).toFixed(1)}" height="11" fill="${color}"><title>${pct(v, 1)}</title></rect>`;
    });
    s += '\n';
  });
  s += `<text x="480" y="${H - 10}" text-anchor="middle" font-size="12" fill="#666">累計報酬以總資金計（含未投入現金），輪次複利；${market === 'TW' ? '來回成本約 0.59%' : '來回成本估 0.1%'}</text>\n</svg>\n`;
  return s;
}

async function main() {
  const results: Record<string, unknown> = {};
  const chartRows: { label: string; values: number[] }[] = [];
  const pooled: Record<string, Round[]> = {};
  const perStock: Record<Market, { label: string; b: number; s: number; n: number }[]> = { TW: [], US: [] };
  for (const { market, ticker, name } of UNIVERSE) {
    ({ buy: BUY_COST, sell: SELL_COST } = COSTS[market]);
    const bars = await fetchBars(ticker, market);
    const bh = bars[bars.length - 1].close / bars[0].close - 1;
    console.log(`\n=== ${ticker} ${name}: ${bars[0].date} ~ ${bars[bars.length - 1].date}, ${bars.length} days, buy&hold ${pct(bh, 1)} ===`);
    const rows = [];
    for (const thr of THRESHOLDS) {
      const trig = triggers(bars, thr);
      const values: number[] = [];
      for (const model of ['A', 'B', 'S'] as Model[]) {
        const rounds = runRounds(bars, trig, model);
        (pooled[`${market} ${pct(thr, 0)} ${model}`] ??= []).push(...rounds);
        if (!rounds.length) { rows.push({ thr, model, stats: null, rounds }); values.push(0); continue; }
        const st = stats(rounds);
        rows.push({ thr, model, stats: st, rounds });
        values.push(st.cum);
        console.log(`thr ${pct(thr, 0)} model ${model}: n=${st.n} win=${pct(st.win, 0)} avg=${pct(st.avg, 3)} cum=${pct(st.cum)} worst=${pct(st.worst)} mdd=${pct(st.mdd)} hold=${st.hold.toFixed(1)}d tranches=${st.avgTranches.toFixed(2)} t=${st.t.toFixed(2)}`);
      }
      if (ticker === '2330' || ticker === '2454') chartRows.push({ label: `${ticker} 門檻 ${pct(thr, 0)}`, values });
      if (thr === -0.05) perStock[market].push({ label: `${name} ${ticker}`, b: values[1], s: values[2], n: rows.at(-2)!.rounds.length });
    }
    results[ticker] = { market, name, bh, first: bars[0].date, last: bars[bars.length - 1].date, days: bars.length, rows };
  }
  console.log('\n=== 合併各市場 10 檔（每輪報酬混在一起算；平均每輪報酬 avg 與 t 值） ===');
  const pooledStats: Record<string, unknown> = {};
  for (const [key, rounds] of Object.entries(pooled)) {
    if (!rounds.length) continue;
    const st = stats(rounds);
    pooledStats[key] = { n: st.n, win: st.win, avg: st.avg, worst: st.worst, t: st.t, hold: st.hold, avgTranches: st.avgTranches };
    console.log(`${key}: n=${st.n} win=${pct(st.win, 0)} avg=${pct(st.avg, 3)} worst=${pct(st.worst)} t=${st.t.toFixed(2)}`);
  }
  results.pooled = pooledStats;
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 1));
  mkdirSync(CHART_DIR, { recursive: true });
  writeFileSync(`${CHART_DIR}/01-cumulative.svg`, chartSvg(chartRows));
  writeFileSync(`${CHART_DIR}/02-tw-top10.svg`, universeSvg(perStock.TW, 'TW'));
  writeFileSync(`${CHART_DIR}/03-us-top10.svg`, universeSvg(perStock.US, 'US'));
  console.log(`\nsaved ${OUT}/results.json and ${CHART_DIR}/0{1,2,3}-*.svg`);
}

if (process.argv[1]?.endsWith('research-leader-dip.ts')) main();
