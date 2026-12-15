#!/usr/bin/env npx tsx
/**
 * 回檔買進掃描（Martin Luk 式）— 個股期貨標的、收盤觸發。純規則、零 LLM。
 *
 * 依據 scripts/backtest-martin-luk.ts（2019-07～2026-09）：個股期貨標的、ADR≥3%、EMA21 出場、
 * 加權指數 > EMA50 才進場，扣成本平均 +0.49R、勝率約 21%；單獨跑年化約 16%、最大回撤 26%，
 * 沒贏過同期大盤。所以這頁先做「前瞻追蹤」，不是下單訊號。規則在 scripts/lib/pullback-signal.ts。
 *
 * 讀：期交所股票期貨標的清單、期交所期貨每日行情（近 20 日成交量）、Yahoo 日線（還原）
 *     data/market-latest.json（交易日、收盤價對帳、保證金級距）
 * 寫：data/pullback-scan-latest.json（HTML 由 build-strong-tracking.ts 合併產生）
 *     data/pullback-scan-history/<date>.json（每日訊號）、data/pullback-scan-positions.json（紙上部位）
 *
 * 用法：npx tsx scripts/build-pullback-scan.ts
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { prepareBars, pullbackSignal, leaderAt, supportsAt, ema, SCAN_OPTS, type Bars } from "./lib/pullback-signal";
import { fetchStockFuturesMap, type StockFutures } from "./lib/stock-futures";

const ROOT = process.cwd();
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
const LIST_PATH = "data/stock-futures-list.json";
const OUT_LATEST = "data/pullback-scan-latest.json";
const HISTORY_DIR = "data/pullback-scan-history";
const POSITIONS_PATH = "data/pullback-scan-positions.json";
/** 期貨近 20 日平均成交量門檻（口，一般交易時段、全部月份合計，不含價差單） */
const MIN_FUT_VOLUME = 50;
const CONTRACT_SHARES = 2000;
const MAX_HOLD = 60;
const COOLDOWN = 5;
/** 明日觀察：領漲股已回檔 ≥5%、收盤離最近一條下方支撐 ≤ 3% */
const WATCH_DIST = 0.03;

const readJson = <T>(p: string): T | null => { try { return JSON.parse(readFileSync(resolve(ROOT, p), "utf8")) as T; } catch { return null; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { for (;;) { const i = next++; if (i >= items.length) return; out[i] = await fn(items[i]); } }));
  return out;
}

// ---------- 1. 期貨標的清單 ----------
interface FutStock { sym: string; name: string; market: "twse" | "tpex"; small?: boolean }
async function fetchFuturesList(): Promise<Record<string, FutStock>> {
  const res = await fetch("https://www.taifex.com.tw/cht/2/stockLists", { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`stockLists HTTP ${res.status}`);
  const html = await res.text(), out: Record<string, FutStock> = {};
  for (const row of html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) ?? []) {
    const t = row.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    const m = t.match(/^\s*(\w+)\s+\S+\s+(\d{4})\s+(\S+)\s+●\s+是股票期貨標的/);
    if (!m) continue;
    const market = t.includes("上市普通股") ? "twse" : t.includes("上櫃普通股") ? "tpex" : null;
    if (market) out[m[2]] = { sym: m[1], name: m[3], market };
  }
  if (Object.keys(out).length < 150) throw new Error(`stockLists 只解析到 ${Object.keys(out).length} 檔，版面可能改了`);
  // 小型合約旗標：保證金 API 的「小型」前綴；抓不到只警告，清單照用（small 未知）
  try {
    const futMap = await fetchStockFuturesMap();
    for (const [code, info] of Object.entries(out)) if (futMap[code]?.small) info.small = true;
  } catch (e) {
    console.warn(`[pullback-scan][warn] 小型期貨清單抓取失敗（${(e as Error).message}），這次不標小型`);
  }
  return out;
}

// ---------- 2. 期貨近 20 日成交量 ----------
async function fetchFuturesVolume(syms: Map<string, string>, tradingDate: string): Promise<Map<string, { avg: number; last: number; days: number }>> {
  const end = new Date(`${tradingDate}T00:00:00+08:00`), start = new Date(end.getTime() - 30 * 86_400_000); // 期交所單次最多查一個月
  const ymd = (d: Date) => d.toLocaleDateString("sv-SE", { timeZone: "Asia/Taipei" }).replaceAll("-", "/");
  const body = new URLSearchParams({ down_type: "1", commodity_id: "all", queryStartDate: ymd(start), queryEndDate: ymd(end) });
  const res = await fetch("https://www.taifex.com.tw/cht/3/futDataDown", { method: "POST", body, headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`futDataDown HTTP ${res.status}`);
  const csv = new TextDecoder("big5").decode(await res.arrayBuffer());
  const byCode = new Map<string, Map<string, number>>(), dates = new Set<string>();
  for (const line of csv.split(/\r?\n/)) {
    const f = line.split(",");
    if (f.length < 18 || f[17] !== "一般" || f[2].includes("/")) continue;
    const code = syms.get(f[1].trim()); if (!code) continue;
    dates.add(f[0]);
    const m = byCode.get(code) ?? new Map<string, number>(); byCode.set(code, m);
    m.set(f[0], (m.get(f[0]) ?? 0) + (Number(f[9]) || 0));
  }
  const last20 = [...dates].sort().slice(-20);
  if (last20.length < 5) throw new Error(`futDataDown 只有 ${last20.length} 個交易日`);
  const out = new Map<string, { avg: number; last: number; days: number }>();
  for (const code of syms.values()) {
    const m = byCode.get(code);
    out.set(code, { avg: last20.reduce((a, d) => a + (m?.get(d) ?? 0), 0) / last20.length, last: m?.get(last20.at(-1)!) ?? 0, days: last20.length });
  }
  return out;
}

// ---------- 3. Yahoo 日線 ----------
interface Series { dates: string[]; bars: Bars; raw: { open: number[]; high: number[]; low: number[]; close: number[] } }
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
/** 1y 為主、5d 覆蓋最新幾根（Yahoo 長區間的最後一根常是 null） */
async function fetchSeries(ticker: string): Promise<Series | null> {
  const [long, recent] = await Promise.all([fetchChart(ticker, "1y"), fetchChart(ticker, "5d")]);
  if (!long?.timestamp) return null;
  const rows = new Map<string, { o: number; h: number; l: number; c: number; v: number; adj: number }>();
  for (const r of [long, recent]) {
    if (!r?.timestamp) continue;
    const q = r.indicators?.quote?.[0], adj = r.indicators?.adjclose?.[0]?.adjclose ?? q?.close;
    r.timestamp.forEach((ts: number, i: number) => {
      const r2 = (x: number | null) => (x == null ? NaN : Math.round(x * 100) / 100); // Yahoo 回 float32，還原成兩位小數
      const o = r2(q.open[i]), h = r2(q.high[i]), l = r2(q.low[i]), c = r2(q.close[i]), v = q.volume[i];
      if ([o, h, l, c].some((x) => !(x > 0))) return;
      rows.set(new Date((ts + 8 * 3600) * 1000).toISOString().slice(0, 10), { o, h, l, c, v: v ?? 0, adj: adj[i] > 0 ? adj[i] : c });
    });
  }
  const dates = [...rows.keys()].sort(), rs = dates.map((d) => rows.get(d)!);
  if (dates.length < 2) return null;
  // 5d 的 adjclose 尺度可能跟 1y 不同：用「還原/原始」比例逐日換算，比例只在除權息日跳動
  const f = rs.map((r) => r.adj / r.c);
  const lastF = f.at(-1)!;
  const k = f.map((x) => x / lastF); // 以最新一天為基準（最新一天還原價 = 原始價）
  const bars = prepareBars({
    open: rs.map((r, i) => r.o * k[i]), high: rs.map((r, i) => r.h * k[i]), low: rs.map((r, i) => r.l * k[i]), close: rs.map((r, i) => r.c * k[i]),
    volume: rs.map((r) => r.v), money: rs.map((r) => r.v * r.c), rawClose: rs.map((r) => r.c),
  });
  return { dates, bars, raw: { open: rs.map((r) => r.o), high: rs.map((r) => r.h), low: rs.map((r) => r.l), close: rs.map((r) => r.c) } };
}
const tickerOf = (code: string, market: string) => `${code}${market === "twse" ? ".TW" : ".TWO"}`;

// ---------- 4. 紙上部位（前瞻追蹤） ----------
interface Position {
  code: string; name: string; market: string; date: string; entry: number; stop: number; risk: number;
  status: "open" | "closed"; exitDate?: string; exit?: number; exitReason?: "stop" | "ema21" | "max"; r?: number; lastClose?: number; lastDate?: string; held?: number;
}
/** 從進場日往後走：盤中破停損 → 停損價（跳空則開盤）出場；收盤跌破 EMA21 → 收盤出場；最多 60 個交易日 */
function updatePosition(p: Position, s: Series): void {
  const e = s.dates.indexOf(p.date); if (e < 0) return;
  const k = s.bars.close[e] / s.raw.close[e]; // 進場日的還原比例：原始價 × k = 還原價
  const entry = s.bars.close[e], stop = p.stop * k, risk = (entry - stop) / entry;
  for (let j = e + 1; j < s.dates.length; j++) {
    const kj = s.bars.close[j] / s.raw.close[j];
    if (s.bars.low[j] <= stop) { const px = Math.min(s.bars.open[j], stop); Object.assign(p, { status: "closed", exitDate: s.dates[j], exit: +(px / kj).toFixed(2), exitReason: "stop", r: +((px / entry - 1) / risk).toFixed(2), held: j - e }); return; }
    if (s.bars.close[j] < s.bars.e21[j]) { Object.assign(p, { status: "closed", exitDate: s.dates[j], exit: s.raw.close[j], exitReason: "ema21", r: +((s.bars.close[j] / entry - 1) / risk).toFixed(2), held: j - e }); return; }
    if (j - e >= MAX_HOLD) { Object.assign(p, { status: "closed", exitDate: s.dates[j], exit: s.raw.close[j], exitReason: "max", r: +((s.bars.close[j] / entry - 1) / risk).toFixed(2), held: j - e }); return; }
  }
  const last = s.dates.length - 1;
  Object.assign(p, { lastClose: s.raw.close[last], lastDate: s.dates[last], r: +((s.bars.close[last] / entry - 1) / risk).toFixed(2), held: last - e });
}

// ---------- main ----------
async function main() {
  const market = readJson<{ tradingDate: string; closeMap: Record<string, number>; stockMap: Record<string, { futures?: StockFutures }> }>("data/market-latest.json");
  if (!market?.tradingDate) throw new Error("data/market-latest.json 沒有 tradingDate");
  const tradingDate = market.tradingDate;
  const warnings: string[] = [];

  let list: Record<string, FutStock>;
  try {
    list = await fetchFuturesList();
    writeFileSync(resolve(ROOT, LIST_PATH), JSON.stringify({ source: "https://www.taifex.com.tw/cht/2/stockLists", fetched: tradingDate, stocks: list }, null, 1));
  } catch (e) {
    const cached = readJson<{ stocks: Record<string, FutStock>; fetched: string }>(LIST_PATH);
    if (!cached) throw e;
    list = cached.stocks; warnings.push(`期貨標的清單抓取失敗，沿用 ${cached.fetched} 的版本`);
  }
  const symToCode = new Map(Object.entries(list).map(([code, v]) => [`${v.sym}F`, code]));

  let vol: Map<string, { avg: number; last: number; days: number }> | null = null;
  try { vol = await fetchFuturesVolume(symToCode, tradingDate); } catch (e) {
    const prev = readJson<{ futVolume: Record<string, { avg: number; last: number; days: number }> }>(OUT_LATEST);
    if (prev?.futVolume) { vol = new Map(Object.entries(prev.futVolume)); warnings.push(`期貨成交量抓取失敗（${(e as Error).message}），沿用上次結果`); }
    else warnings.push(`期貨成交量抓取失敗（${(e as Error).message}），這次沒套用 ${MIN_FUT_VOLUME} 口門檻`);
  }
  const universe = Object.keys(list).filter((c) => !vol || (vol.get(c)?.avg ?? 0) >= MIN_FUT_VOLUME);

  // 盤勢：加權指數收盤 > EMA50
  const twii = await fetchChart("^TWII", "1y");
  const tq = twii?.indicators?.quote?.[0];
  const tDates: string[] = (twii?.timestamp ?? []).map((ts: number) => new Date((ts + 8 * 3600) * 1000).toISOString().slice(0, 10));
  const tClose = new Float64Array(tDates.length).map((_, i) => tq?.close?.[i] ?? NaN);
  const ti = tDates.indexOf(tradingDate);
  const taiexE50 = ema(tClose, 50);
  const regime = ti >= 0 && tClose[ti] > 0 ? { close: tClose[ti], ema50: +taiexE50[ti].toFixed(2), ok: tClose[ti] > taiexE50[ti] } : null;
  if (!regime) warnings.push("Yahoo 加權指數沒有今天的資料，盤勢濾網無法判斷，今天的訊號不列入紙上部位");

  // 價格：今天的母體＋還沒出場的紙上部位
  const positions = readJson<Position[]>(POSITIONS_PATH) ?? [];
  const openCodes = positions.filter((p) => p.status === "open").map((p) => p.code);
  const codes = [...new Set([...universe, ...openCodes])];
  const series = new Map<string, Series>();
  const fetched = await mapPool(codes, 6, async (code) => [code, await fetchSeries(tickerOf(code, list[code]?.market ?? positions.find((p) => p.code === code)?.market ?? "twse"))] as const);
  const stale: string[] = [], young: string[] = [];
  for (const [code, s] of fetched) {
    if (s && s.dates.length < 130) { young.push(code); series.set(code, s); continue; } // 上市不到半年，EMA 與 6 個月動能算不出來
    // 最新一根必須是今天、而且跟證交所/櫃買收盤一致，否則今天不判斷這檔
    const official = market.closeMap[code];
    if (!s || s.dates.at(-1) !== tradingDate || (official && Math.abs(s.raw.close.at(-1)! - official) > 0.011)) { stale.push(code); if (s) series.set(code, s); continue; }
    series.set(code, s);
  }
  if (young.length) warnings.push(`${young.length} 檔上市（或在 Yahoo 上的歷史）不到 130 個交易日，不判斷：${young.join("、")}`);
  if (stale.length) warnings.push(`${stale.length} 檔的 Yahoo 日線沒有今天或收盤對不上，今天不判斷：${stale.slice(0, 10).join("、")}${stale.length > 10 ? " 等" : ""}`);

  // 訊號與明日觀察
  const signals: any[] = [], watch: any[] = [];
  for (const code of universe) {
    const s = series.get(code); if (!s || stale.includes(code) || young.includes(code)) continue;
    const b = s.bars, t = s.dates.length - 1, info = list[code], fut = market.stockMap[code]?.futures;
    const base = { code, name: info.name, market: info.market, close: s.raw.close[t], futVol: Math.round(vol?.get(code)?.avg ?? 0), margin: fut?.margin ?? null, small: fut?.small ?? info.small ?? false, adr: +(b.adr[t] * 100).toFixed(1) };
    const sig = pullbackSignal(b, t, SCAN_OPTS);
    if (sig) {
      const k = s.raw.close[t] / b.close[t], stop = +(sig.stop * k).toFixed(2);
      const recent = positions.some((p) => p.code === code && p.date !== tradingDate && (p.status === "open" || s.dates.indexOf(p.date) > t - COOLDOWN)); // 同日重跑不算重複
      signals.push({ ...base, stop, risk: +(sig.risk * 100).toFixed(2), riskPerContract: Math.round((s.raw.close[t] - stop) * CONTRACT_SHARES), mom: +(sig.mom * 100).toFixed(0), supports: sig.supports, dup: recent });
      continue;
    }
    const lead = leaderAt(b, t, SCAN_OPTS); if (!lead) continue;
    let hc = 0; for (let i = t - 10; i < t; i++) hc = Math.max(hc, b.close[i]);
    if (hc < b.close[t] * 1.05) continue;
    const k = s.raw.close[t] / b.close[t];
    // 明天要看的支撐是「今天」的 EMA 與 AVWAP（訊號判斷用前一日 EMA，所以這裡取 t）
    const levels: [string, number][] = [["EMA9", b.e9[t]], ["EMA21", b.e21[t]], ["AVWAP", supportsAt(b, t)[2][1]]];
    const near = levels.filter(([, v]) => v < b.close[t] && b.close[t] / v - 1 <= WATCH_DIST).map(([n, v]) => ({ name: n, price: +(v * k).toFixed(2), dist: +((b.close[t] / v - 1) * 100).toFixed(1) }));
    if (near.length) watch.push({ ...base, mom: +(lead.mom * 100).toFixed(0), pullback: +((1 - b.close[t] / hc) * 100).toFixed(1), near });
  }
  signals.sort((a, b) => b.mom - a.mom); watch.sort((a, b) => Math.min(...a.near.map((n: any) => n.dist)) - Math.min(...b.near.map((n: any) => n.dist)));

  // 紙上部位：只收「盤勢濾網通過」且非重複的訊號（跟回測主版本一致）
  if (regime?.ok) for (const g of signals) if (!g.dup && !positions.some((p) => p.code === g.code && p.date === tradingDate))
    positions.push({ code: g.code, name: g.name, market: g.market, date: tradingDate, entry: g.close, stop: g.stop, risk: g.risk, status: "open" });
  for (const p of positions) if (p.status === "open") { const s = series.get(p.code); if (s) updatePosition(p, s); }
  writeFileSync(resolve(ROOT, POSITIONS_PATH), JSON.stringify(positions, null, 1));

  const closed = positions.filter((p) => p.status === "closed");
  const stats = closed.length ? { n: closed.length, win: +(closed.filter((p) => (p.r ?? 0) > 0).length / closed.length * 100).toFixed(1), avgR: +(closed.reduce((a, p) => a + (p.r ?? 0), 0) / closed.length).toFixed(2), sumR: +closed.reduce((a, p) => a + (p.r ?? 0), 0).toFixed(1) } : null;
  const result = {
    generatedAt: new Date().toISOString(), tradingDate, regime, warnings,
    universe: { listed: Object.keys(list).length, liquid: universe.length, minFutVolume: MIN_FUT_VOLUME, priced: universe.filter((c) => series.has(c) && !stale.includes(c) && !young.includes(c)).length },
    signals, watch, positions: { open: positions.filter((p) => p.status === "open"), closed: closed.slice(-60).reverse(), stats },
    futVolume: vol ? Object.fromEntries(vol) : null,
  };
  writeFileSync(resolve(ROOT, OUT_LATEST), JSON.stringify(result, null, 2));
  mkdirSync(resolve(ROOT, HISTORY_DIR), { recursive: true });
  writeFileSync(resolve(ROOT, `${HISTORY_DIR}/${tradingDate}.json`), JSON.stringify({ tradingDate, regime, universe: result.universe, signals, watch }, null, 1));
  // 舊網址由合併頁建置器統一產生重新導向。
  console.log(`[pullback-scan] ${tradingDate} 期貨標的 ${result.universe.listed}、≥${MIN_FUT_VOLUME}口 ${result.universe.liquid}、有效 ${result.universe.priced}；觸發 ${signals.length}、明日觀察 ${watch.length}；盤勢 ${regime ? (regime.ok ? "多" : "弱") : "未知"}；紙上部位 ${result.positions.open.length} 檔持有、${closed.length} 筆已出場`);
  for (const w of warnings) console.warn(`[pullback-scan][warn] ${w}`);
}

main().catch((e) => { console.error(`[pullback-scan] ${(e as Error).stack ?? e}`); process.exit(1); });
