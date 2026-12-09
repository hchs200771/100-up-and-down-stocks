#!/usr/bin/env npx tsx
/**
 * 創新高掃描：強勢股小拉回後再創 250 日新高、收盤觸發。純規則、零 LLM。
 *
 * 依據 scripts/backtest-new-high.ts（全上市櫃、20 日均額 ≥ 3000 萬、排除收漲停、成本 0.6%）：
 * 前高在 2～20 個交易日前的那一組最好。近 5 年（2021-10～2026-09）2454 筆：
 *   守突破 K 棒低＋跌破 MA20 出場：勝率 24.9%、盈虧比 4.6、每筆 +1.72%、扣等權大盤 +1.06%
 *   守突破 K 棒低＋抱滿 60 日：    勝率 19.6%、盈虧比 7.1、每筆 +2.85%、扣等權大盤 +1.75%（7/7 年為正）
 * 很久沒創高的第一根（前高 120～250 日前）反而最差，第一根黑 K 出場會虧，所以都不用。
 * 先做「前瞻追蹤」，兩種出場同時記紙上部位，不是下單訊號。
 *
 * 讀：data/market-latest.json（交易日、收盤對帳、成交值）、data/cache/close-*.json（初篩）、
 *     data/revenue-history（上市／上櫃別）、Yahoo 日線（還原）
 * 寫：data/new-high-scan-latest.json（HTML 由 build-strong-tracking.ts 合併產生）
 *     data/new-high-scan-history/<date>.json（每日訊號）、data/new-high-scan-positions.json（紙上部位）
 *
 * 用法：npx tsx scripts/build-new-high-scan.ts
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { sma } from "./lib/pullback-signal";

const ROOT = process.cwd();
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
const OUT_LATEST = "data/new-high-scan-latest.json";
const HISTORY_DIR = "data/new-high-scan-history";
const POSITIONS_PATH = "data/new-high-scan-positions.json";
const LOOKBACK = 250;
/** 前高距今 [MIN_GAP, MAX_GAP) 個交易日：剛創過高、小拉回又創高 */
const MIN_GAP = 2, MAX_GAP = 20;
const MIN_MONEY = 3e7;
const COST = 0.006;
const HOLD_DAYS = 60, MAX_TRAIL = 120;
/** 同一檔 20 個交易日內只算一次（跟回測一樣） */
const COOLDOWN = 20;
/** 初篩：未還原收盤 ≥ 前 250 日最高收盤 × 0.9（除權息讓舊價偏高，所以放寬），今日成交值 ≥ 2000 萬 */
const PRE_RATIO = 0.9, PRE_MONEY = 2e7;

const readJson = <T>(p: string): T | null => { try { return JSON.parse(readFileSync(resolve(ROOT, p), "utf8")) as T; } catch { return null; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { for (;;) { const i = next++; if (i >= items.length) return; out[i] = await fn(items[i]); } }));
  return out;
}

// ---------- Yahoo 日線（還原；寫法同 build-pullback-scan.ts） ----------
interface Series { dates: string[]; open: number[]; high: number[]; low: number[]; close: number[]; raw: number[]; money20: Float64Array; ma20: Float64Array }
async function fetchChart(ticker: string, range: string): Promise<any | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=${range}&interval=1d`, { headers: { "User-Agent": UA } });
      if (res.ok) return (await res.json())?.chart?.result?.[0] ?? null;
      if (res.status === 404) return null;
    } catch { /* retry */ }
    await sleep(500 * (attempt + 1));
  }
  return null;
}
/** 2y 為主、5d 覆蓋最新幾根（Yahoo 長區間的最後一根常是 null） */
async function fetchSeries(ticker: string): Promise<Series | null> {
  const [long, recent] = await Promise.all([fetchChart(ticker, "2y"), fetchChart(ticker, "5d")]);
  if (!long?.timestamp) return null;
  const rows = new Map<string, { o: number; h: number; l: number; c: number; v: number; adj: number }>();
  for (const r of [long, recent]) {
    if (!r?.timestamp) continue;
    const q = r.indicators?.quote?.[0], adj = r.indicators?.adjclose?.[0]?.adjclose ?? q?.close;
    r.timestamp.forEach((ts: number, i: number) => {
      const r2 = (x: number | null) => (x == null ? NaN : Math.round(x * 100) / 100);
      const o = r2(q.open[i]), h = r2(q.high[i]), l = r2(q.low[i]), c = r2(q.close[i]), v = q.volume[i];
      if ([o, h, l, c].some((x) => !(x > 0))) return;
      rows.set(new Date((ts + 8 * 3600) * 1000).toISOString().slice(0, 10), { o, h, l, c, v: v ?? 0, adj: adj[i] > 0 ? adj[i] : c });
    });
  }
  const dates = [...rows.keys()].sort(), rs = dates.map((d) => rows.get(d)!);
  if (dates.length < 2) return null;
  const f = rs.map((r) => r.adj / r.c), lastF = f.at(-1)!, k = f.map((x) => x / lastF); // 最新一天還原價 = 原始價
  const close = rs.map((r, i) => r.c * k[i]);
  return {
    dates, open: rs.map((r, i) => r.o * k[i]), high: rs.map((r, i) => r.h * k[i]), low: rs.map((r, i) => r.l * k[i]), close, raw: rs.map((r) => r.c),
    money20: sma(rs.map((r) => r.v * r.c), 20), ma20: sma(close, 20),
  };
}

// ---------- 紙上部位：同一筆進場，兩種出場各記一次 ----------
interface Leg { status: "open" | "closed"; exitDate?: string; exit?: number; reason?: "stop" | "ma20" | "d60" | "max"; ret?: number; held?: number }
interface Position { code: string; name: string; market: string; date: string; entry: number; stop: number; risk: number; gap: number; lastClose?: number; lastDate?: string; ret?: number; held?: number; ma20: Leg; d60: Leg }
/** 盤中破停損 → 停損價（跳空則開盤）出場；ma20 腿：收盤跌破 MA20 出場、最多 120 日；d60 腿：抱滿 60 日收盤出場 */
function updatePosition(p: Position, s: Series): void {
  const e = s.dates.indexOf(p.date); if (e < 0) return;
  const k = s.close[e] / s.raw[e], entry = s.close[e], stop = p.stop * k;
  const ret = (px: number) => +((px / entry - 1 - COST) * 100).toFixed(2);
  for (const [name, leg] of [["ma20", p.ma20], ["d60", p.d60]] as const) {
    if (leg.status === "closed") continue;
    const max = name === "ma20" ? MAX_TRAIL : HOLD_DAYS;
    for (let j = e + 1; j < s.dates.length; j++) {
      const kj = s.close[j] / s.raw[j];
      const done = (px: number, reason: Leg["reason"]) => Object.assign(leg, { status: "closed", exitDate: s.dates[j], exit: +(px / kj).toFixed(2), reason, ret: ret(px), held: j - e });
      if (s.low[j] <= stop) { done(Math.min(s.open[j], stop), "stop"); break; }
      if (name === "ma20" && s.close[j] < s.ma20[j]) { done(s.close[j], "ma20"); break; }
      if (j - e >= max) { done(s.close[j], name === "d60" ? "d60" : "max"); break; }
    }
  }
  const last = s.dates.length - 1;
  Object.assign(p, { lastClose: s.raw[last], lastDate: s.dates[last], ret: ret(s.close[last]), held: last - e });
}

// ---------- main ----------
async function main() {
  const market = readJson<{ tradingDate: string; closeMap: Record<string, number>; stockMap: Record<string, { name: string; amount?: number }> }>("data/market-latest.json");
  if (!market?.tradingDate) throw new Error("data/market-latest.json 沒有 tradingDate");
  const tradingDate = market.tradingDate, ymd = tradingDate.replaceAll("-", "");
  const warnings: string[] = [];

  // 上市／上櫃別：最新幾個月的月營收檔
  const marketOf = new Map<string, string>();
  for (const f of readdirSync(resolve(ROOT, "data/revenue-history")).filter((f) => /^\d{4}-\d{2}\.json$/.test(f)).sort().slice(-6))
    for (const [code, v] of Object.entries(readJson<{ stocks: Record<string, { m?: string }> }>(`data/revenue-history/${f}`)?.stocks ?? {})) if (v.m) marketOf.set(code, v.m);

  // 初篩：用本地全市場收盤快取，挑接近一年高點的普通股
  const files = readdirSync(resolve(ROOT, "data/cache")).filter((f) => /^close-\d{8}\.json$/.test(f) && f.slice(6, 14) < ymd).sort();
  const hist: Record<string, number>[] = [];
  for (let i = files.length - 1; i >= 0 && hist.length < LOOKBACK; i--) { const d = readJson<Record<string, number>>(`data/cache/${files[i]}`); if (d && Object.keys(d).length > 500) hist.push(d); }
  if (hist.length < LOOKBACK) warnings.push(`本地收盤快取只有 ${hist.length} 個交易日（要 ${LOOKBACK}），初篩可能漏掉`);
  const candidates = Object.entries(market.closeMap).filter(([code, c]) => {
    if (!/^[1-9]\d{3}$/.test(code) || !(c >= 10) || !((market.stockMap[code]?.amount ?? 0) >= PRE_MONEY)) return false;
    let m = 0; for (const d of hist) m = Math.max(m, d[code] ?? 0);
    return m > 0 && c >= m * PRE_RATIO;
  }).map(([code]) => code);

  const positions = readJson<Position[]>(POSITIONS_PATH) ?? [];
  const openCodes = positions.filter((p) => p.ma20.status === "open" || p.d60.status === "open").map((p) => p.code);
  const codes = [...new Set([...candidates, ...openCodes])];
  const series = new Map<string, Series>(), mkt = new Map<string, string>();
  await mapPool(codes, 6, async (code) => {
    const known = marketOf.get(code) ?? positions.find((p) => p.code === code)?.market;
    for (const m of known ? [known] : ["twse", "tpex"]) {
      const s = await fetchSeries(`${code}${m === "twse" ? ".TW" : ".TWO"}`);
      if (s) { series.set(code, s); mkt.set(code, m); return; }
    }
  });
  const stale: string[] = [], young: string[] = [];
  const signals: any[] = [], others: any[] = [];
  for (const code of candidates) {
    const s = series.get(code);
    const official = market.closeMap[code];
    if (!s || s.dates.at(-1) !== tradingDate || Math.abs(s.raw.at(-1)! - official) > 0.011) { stale.push(code); continue; }
    const t = s.dates.length - 1;
    if (t < LOOKBACK) { young.push(code); continue; }
    if (!(s.money20[t] >= MIN_MONEY)) continue;
    let H = 0, h = t - 1; for (let i = t - LOOKBACK; i < t; i++) if (s.high[i] > H) { H = s.high[i]; h = i; }
    const c = s.close[t]; if (!(c > H)) continue;
    const gap = t - h, chg = c / s.close[t - 1] - 1;
    const k = s.raw[t] / c, stop = +(s.low[t] * 0.999 * k).toFixed(2);
    const row = {
      code, name: market.stockMap[code]?.name ?? code, market: mkt.get(code)!, close: s.raw[t], chg: +(chg * 100).toFixed(2), prevHigh: +(H * k).toFixed(2), prevHighDate: s.dates[h], gap,
      stop, risk: +((1 - stop / s.raw[t]) * 100).toFixed(2), ma20: +(s.ma20[t] * k).toFixed(2), money20: Math.round(s.money20[t] / 1e6),
      limitUp: chg >= 0.095,
      dup: positions.some((p) => p.code === code && p.date !== tradingDate && s.dates.indexOf(p.date) > t - COOLDOWN),
    };
    if (gap >= MIN_GAP && gap < MAX_GAP && !row.limitUp) signals.push(row);
    else if (gap > 1) others.push(row); // 前高就是昨天（連續創高中）不列
  }
  signals.sort((a, b) => a.risk - b.risk); others.sort((a, b) => b.gap - a.gap);
  if (young.length) warnings.push(`${young.length} 檔在 Yahoo 上的歷史不到 ${LOOKBACK + 1} 個交易日，不判斷：${young.join("、")}`);
  if (stale.length) warnings.push(`${stale.length} 檔的 Yahoo 日線沒有今天或收盤對不上，今天不判斷：${stale.slice(0, 10).join("、")}${stale.length > 10 ? " 等" : ""}`);

  for (const g of signals) if (!g.dup && !positions.some((p) => p.code === g.code && p.date === tradingDate))
    positions.push({ code: g.code, name: g.name, market: g.market, date: tradingDate, entry: g.close, stop: g.stop, risk: g.risk, gap: g.gap, ma20: { status: "open" }, d60: { status: "open" } });
  for (const p of positions) if (p.ma20.status === "open" || p.d60.status === "open") { const s = series.get(p.code); if (s) updatePosition(p, s); }
  writeFileSync(resolve(ROOT, POSITIONS_PATH), JSON.stringify(positions, null, 1));

  const legStats = (name: "ma20" | "d60") => {
    const c = positions.map((p) => p[name]).filter((l) => l.status === "closed");
    if (!c.length) return null;
    const wins = c.filter((l) => (l.ret ?? 0) > 0), losses = c.filter((l) => (l.ret ?? 0) <= 0);
    const mean = (a: Leg[]) => a.length ? a.reduce((s, l) => s + (l.ret ?? 0), 0) / a.length : NaN;
    return { n: c.length, win: +(wins.length / c.length * 100).toFixed(1), avg: +mean(c).toFixed(2), payoff: losses.length && wins.length ? +(mean(wins) / -mean(losses)).toFixed(2) : null };
  };
  const open = positions.filter((p) => p.ma20.status === "open" || p.d60.status === "open");
  const closed = positions.filter((p) => p.ma20.status === "closed" && p.d60.status === "closed");
  const result = {
    generatedAt: new Date().toISOString(), tradingDate, warnings,
    universe: { candidates: candidates.length, priced: candidates.length - stale.length - young.length },
    signals, others, positions: { open, closed: closed.slice(-60).reverse(), total: positions.length, stats: { ma20: legStats("ma20"), d60: legStats("d60") } },
  };
  writeFileSync(resolve(ROOT, OUT_LATEST), JSON.stringify(result, null, 2));
  mkdirSync(resolve(ROOT, HISTORY_DIR), { recursive: true });
  writeFileSync(resolve(ROOT, `${HISTORY_DIR}/${tradingDate}.json`), JSON.stringify({ tradingDate, universe: result.universe, signals, others }, null, 1));
  // 舊網址由合併頁建置器統一產生重新導向。
  console.log(`[new-high-scan] ${tradingDate} 初篩 ${candidates.length}、有效 ${result.universe.priced}；觸發 ${signals.length}、其他新高 ${others.length}；紙上部位 ${open.length} 檔持有、${closed.length} 筆兩腿都出場`);
  for (const w of warnings) console.warn(`[new-high-scan][warn] ${w}`);
}

main().catch((e) => { console.error(`[new-high-scan] ${(e as Error).stack ?? e}`); process.exit(1); });
