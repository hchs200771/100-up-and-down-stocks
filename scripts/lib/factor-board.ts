import { existsSync, readFileSync } from "node:fs";
import { PLAN, factorById, type BoardRow, type FactorBoard, type BoardFlag } from "./factor-registry";
import { adjustedSeries, readAdjustments } from "./price-adjust";
import { quoteDates, type DailyQuotes } from "./daily-quotes";
import { createFactorCalc, loadSnapshots, SKIP_INDUSTRIES, isTib, MIN_MONTHS, GATE_YOY } from "./revenue-factors";
import { deadlineOf, prevQuarter } from "./gross-margin";
import { monthsBack } from "../fetch-monthly-revenue";
import { isTriggered, triggeredPairs, withRecent5 } from "../fetch-broker-watch";

export type History = { date: string; live: boolean; level: number | null; universe: string[]; long: string[]; avoid: string[]; eventShort: string[] };
const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const iso = (d: Date) => d.toISOString().slice(0, 10);
function percentile(a: number[], p: number) {
  const pos = (a.length - 1) * p, k = Math.floor(pos);
  return a[k] + (a[Math.ceil(pos)] - a[k]) * (pos - k);
}
const season = (q: string) => "第" + "〇一二三四"[+q.at(-1)!] + "季";
const keys = ["core", "mom3", "earn_top5", "rev_drop", "earn_bottom", "cl_bottom", "above20", "below20", "below60", "near_high", "gm_up"];
type Candidate = BoardRow & { entry: BoardFlag[]; risk: BoardFlag[]; age: number; eligible: boolean };
export function select(rows: Candidate[], flags: Record<string, string[]>, exit: (age: number) => string) {
  const long: BoardRow[] = [], avoid: BoardRow[] = [], eventShort: FactorBoard["eventShort"] = [], hedge: string[] = [];
  for (const { entry, risk, age, eligible, ...r } of rows) {
    if (!eligible) continue;
    if (risk.length) avoid.push({ ...r, confirms: [], reasons: risk });
    else if (entry.length && r.ma20 != null && r.close > r.ma20) long.push({ ...r, reasons: entry });
  }
  const near = (r: BoardRow) => +r.confirms.includes("near_high");
  long.sort((a, b) => near(b) - near(a) || b.confirms.length - a.confirms.length || b.money20 - a.money20);
  avoid.sort((a, b) => b.reasons.length - a.reasons.length || b.money20 - a.money20);
  for (const r of avoid) if (r.futures) {
    if (flags.below20.includes(r.code) && flags.below60.includes(r.code)) hedge.push(r.code);
    const age = rows.find(x => x.code === r.code)!.age;
    const reason = r.reasons.find(x => x.id === "earn_bottom");
    if (reason && age <= PLAN.freshDays) eventShort.push({ ...r, reasons: [reason], day: age, exit: exit(age) });
  }
  return { long, avoid, hedge, eventShort };
}

export function createBoard() {
  const dates = quoteDates("data/price-history"), quotes = quoteDates("data/daily-quotes"), snaps = loadSnapshots();
  if (dates.length < 251) throw Error("收盤價不足 251 天");
  if (!snaps.size) throw Error("沒有月營收");
  const cache = new Map<string, any>(), warnings = new Set<string>();
  function read(file: string, date?: string, field = "tradingDate") {
    try {
      if (!cache.has(file)) cache.set(file, JSON.parse(readFileSync("data/" + file + ".json", "utf8")));
      const x = cache.get(file);
      if (!date || x[field]?.slice(0, 10) === date) return x;
      warnings.add(file + " 日期不符");
    } catch { warnings.add(file + " 缺少或無法讀取"); }
    return {};
  }
  const raw: Record<string, number[]> = {};
  dates.forEach((d, i) => {
    for (const [c, p] of Object.entries<number>(read("price-history/" + d)))
      if (/^\d{4}$/.test(c) && c >= "1101" && !c.startsWith("91") && p > 0) (raw[c] ??= [])[i] = p;
    cache.delete("price-history/" + d);
  });
  const adj = readAdjustments(), priceWarnings = [...warnings];
  const series = (c: string, i: number, start = 0) => adjustedSeries(dates, raw[c], adj?.stocks[c], i, start);
  function amounts(i: number) {
    const ds = quotes.filter(d => d <= dates[i]).slice(-20);
    if (ds.length < 20 || ds.at(-1) !== dates[i]) warnings.add(dates[i] + " 成交金額資料不足或延遲，採用最近 " + ds.length + " 天");
    const money: Record<string, number> = {};
    for (const d of ds) for (const [c, [p, v]] of Object.entries(read("daily-quotes/" + d) as DailyQuotes))
      money[c] = (money[c] ?? 0) + p * v;
    for (const c in money) money[c] /= ds.length;
    return money;
  }
  const eligible = (c: string, i: number, m: number) => m >= PLAN.minMoney && !!raw[c]?.[i] && raw[c].slice(0, i + 1).filter(Boolean).length >= 60;
  const calc = new Map<string, ReturnType<typeof createFactorCalc>>();
  function compute(date: string, live = false, full = false) {
    warnings.clear();
    priceWarnings.forEach(w => warnings.add(w));
    const i = dates.indexOf(date), days = dates.slice(0, i + 1);
    if (i < 250) throw Error(date + " 收盤價不足 251 天或非交易日");
    if (!adj || adj.through < date || adj.from > days.at(-251)!) warnings.add("除權息調整資料不足");
    const money = amounts(i), market = read("market-latest", date), futures = read("stock-futures-list", date, "fetched").stocks;
    const level = read("taiex-trend-latest", date).level ?? null;
    const months = [1, 2].map(n => monthsBack(date.slice(0, 7), n));
    const revenueMonth = months[!live && +date.slice(-2) < 11 ? 1 : 0];
    if (!snaps.has(revenueMonth)) warnings.add(revenueMonth + " 月營收尚缺");
    let revenueCarried = 0, earningsQuarter: string | null = null;
    const earnings = new Map<string, { quarter: string; side: string; date: string }>();
    const scan = read("earnings-scan-latest");
    if (scan.tradingDate < date) warnings.add("財報掃描日期落後");
    for (const { quarter, rows } of scan.tradingDate < date ? [] : scan.seasons ?? []) for (const r of rows) {
      if (!r.date || r.date > date || earnings.get(r.code)?.quarter > quarter) continue;
      earnings.set(r.code, { quarter, side: r.side, date: r.date });
      if (!earningsQuarter || quarter > earningsQuarter) earningsQuarter = quarter;
    }
    const quarters = [-4, -3, -2, -1, 0, 1].flatMap(y => [1, 2, 3, 4].map(n => (+date.slice(0, 4) + y) + "Q" + n));
    const q = quarters.filter(k => iso(deadlineOf(k)) < date).at(-1)!, prev = prevQuarter(q);
    const t0 = dates.findIndex(d => d > iso(deadlineOf(q)));
    const cl = read("contract-liabilities-history/" + q).stocks, prior = read("contract-liabilities-history/" + prev).stocks;
    const periods = quarters.slice(quarters.indexOf(q) - 4, quarters.indexOf(q) + 1).reverse();
    const fin = periods.map(k => read("financials-history/" + k).stocks);
    function single(c: string, n: number, key: string) {
      const cur = fin[n]?.[c]?.[key], prior = periods[n].endsWith("1") ? 0 : fin[n + 1]?.[c]?.[key];
      return cur == null || prior == null ? NaN : cur - prior;
    }
    const z: Record<string, number> = {}, gm = new Set<string>();
    for (const c in raw) {
      const rev = [0, 1, 2, 3].map(n => single(c, n, "rev"));
      if (rev[0] > 0 && rev[1] > 0 && single(c, 0, "cost") / rev[0] < single(c, 1, "cost") / rev[1]) gm.add(c);
      const total = mean(rev) * 4, last = prior?.[c]?.cl;
      if (last > 0 && total > 0 && cl?.[c]?.cl != null) z[c] = (cl[c].cl - last) / total;
    }
    const base = i - t0 < PLAN.avoidDays && t0 >= 0 ? amounts(t0) : {};
    const pool = new Set(Object.keys(z).filter(c => eligible(c, t0, base[c])));
    const dist = [...pool].map(c => z[c]).sort((a, b) => a - b);
    const cutoff = percentile(dist, .2);
    const flags: Record<string, string[]> = Object.fromEntries(keys.map(k => [k, []]));
    const universe: string[] = [], candidates: Candidate[] = [];
    for (const [code, prices] of Object.entries(raw)) {
      const close = prices[i], money20 = money[code] ?? 0, ok = eligible(code, i, money20);
      if (!ok && (!full || !close)) continue;
      if (ok) universe.push(code);
      const a = series(code, i);
      // 消除浮點加總的尾差，避免平盤誤判為站上或跌破。
      const ma = (n: number) => a[i + 1 - n] != null ? +mean(a.slice(-n)).toPrecision(14) : null;
      const ma20 = ma(20), ma60 = ma(60);
      const fromHigh = a[i - 250] != null && prices.slice(0, i + 1).filter(Boolean).length >= 250 ? close / Math.max(...a.slice(-251)) - 1 : null;
      const month = live && !snaps.get(months[0])?.stocks[code] ? months[1] : revenueMonth;
      if (!calc.has(month)) calc.set(month, createFactorCalc(snaps, month));
      const f = calc.get(month)!, r = f.rowOf(code, month);
      if (ok && live && month === months[1] && r) revenueCarried++;
      const fact = r && f.factorsFor(code, r), yoy = f.yoyOf(code, month, f.targetIsJan);
      const good = fact && typeof fact !== "string" && fact.yoy >= GATE_YOY ? fact : null;
      const e = earnings.get(code), age = e ? days.filter(d => d > e.date).length : Infinity;
      const hits = {
        core: good && good.streak >= 3 && good.highMonths === 24, mom3: good && good.momStreak >= 3,
        rev_drop: r && yoy <= -GATE_YOY && !isTib(r.n) && !SKIP_INDUSTRIES.has(r.ind) && f.window24.filter(m => f.rowOf(code, m)).length >= MIN_MONTHS,
        earn_top5: e?.side === "top" && age <= PLAN.freshDays, earn_bottom: e?.side === "bottom" && age < PLAN.avoidDays,
        cl_bottom: pool.has(code) && z[code] <= cutoff, gm_up: gm.has(code), near_high: fromHigh != null && 1 + fromHigh >= .95,
        above20: ma20 != null && close > ma20, below20: ma20 != null && close < ma20, below60: ma60 != null && close < ma60
      };
      if (ok) for (const [id, hit] of Object.entries(hits)) if (hit) flags[id].push(code);
      const entry: BoardFlag[] = [], risk: BoardFlag[] = [], confirms: string[] = [];
      const rev = +month.slice(-2) + " 月營收年" + (yoy < 0 ? "減 " : "增 ") + Math.round(Math.abs(yoy) * 100) + "%";
      if (hits.core) entry.push({ id: "rev_core", text: rev + "，近 24 個月最高" });
      if (hits.mom3) entry.push({ id: "rev_mom3", text: rev + "，連續 3 個月比上月多" });
      if (hits.earn_top5) entry.push({ id: "earn_fresh", text: season(e.quarter) + "獲利進步幅度排在前 20%" });
      if (hits.rev_drop) risk.push({ id: "rev_drop", text: rev });
      if (hits.earn_bottom) risk.push({ id: "earn_bottom", text: season(e.quarter) + "獲利退步幅度排在最差 20%" });
      if (hits.cl_bottom) risk.push({ id: "cl_bottom", text: season(q) + "預收訂單減少幅度排在最多 20%" });
      if (hits.near_high) confirms.push("near_high");
      if (hits.gm_up) confirms.push("gm_up");
      if (hits.core && hits.mom3) confirms.push("rev_both");
      const s = market.stockMap?.[code], fut = s?.futures ?? futures?.[code];
      candidates.push({
        code, name: r?.n ?? s?.name ?? code, industry: r?.ind ?? "", close, ma20, ma60, fromHigh, money20,
        futures: fut ? { level: fut.level ?? "", margin: fut.margin ?? "", lot: close * 2000, lotSmall: fut.small ? close * 100 : null } : null,
        reasons: [], confirms, alerts: [], events: [], brokers: [], days: 1, entry, risk, age, eligible: ok
      });
    }
    const macro = read("macro-calendar-latest", date, "updatedAt").upcoming ?? [];
    const calendar: FactorBoard["calendar"] = [];
    const future: string[] = [];
    for (let n = 1; n <= 45; n++) {
      const dt = new Date(Date.parse(date) + n * 86400000), d = iso(dt), day = dt.getUTCDate();
      const events = macro.filter(x => x.date === d);
      if (![0, 6].includes(dt.getUTCDay()) && !events.some(x => x.region === "台灣" && x.cat === "休市")) future.push(d);
      if (n <= 30 && dt.getUTCDay() === 3 && day >= 15 && day <= 21) calendar.push({ date: d, label: "期貨結算" });
      if (day === 10 && !calendar.some(x => x.label.endsWith("月營收公布期限"))) calendar.push({ date: d, label: +monthsBack(d.slice(0, 7), 1).slice(-2) + " 月營收公布期限" });
      for (const q of quarters) if (iso(deadlineOf(q)) === d) calendar.push({ date: d, label: season(q) + "財報申報期限" });
      if (n <= 10) for (const label of new Set<string>(events.filter(x => x.cat === "休市" || x.level === "高").map(x => x.title))) calendar.push({ date: d, label });
    }
    const unique = calendar.filter((e, i) => calendar.findIndex(x => x.date === e.date && x.label === e.label) === i);
    const lists = select(candidates, flags, age => [...days, ...future][i + PLAN.eventShortDays - age]);
    const basis = {
      revenueMonth, revenueCarried, earningsQuarter, contractQuarter: dist.length ? q : null, priceDays: i + 1,
      adjustedThrough: adj?.through ?? null, quotesThrough: quotes.filter(d => d <= date).at(-1) ?? null, universe: universe.length
    };
    return { date, level, universe, flags, candidates, calendar: unique, basis, ...lists };
  }
  function enrich(board: FactorBoard, days: string[]) {
    const d = board.date, market = read("market-latest", d).stockMap;
    const target = read("target-price-latest", d, "closeDate"), tally = read("overnight-dump-tally");
    const conf = read("investor-conf-latest", d, "date"), watch = read("broker-watch-latest", d);
    const brokers: Record<string, BoardRow["brokers"]> = {};
    function add(c: string, broker: string, date: string, net: number) {
      const a = brokers[c] ??= [];
      if (days.slice(-5).includes(date) && !a.some(x => x.broker === broker && x.date === date))
        a.push({ broker, date, net, side: net > 0 ? "買超" : "賣超" });
    }
    for (const { date, action: a } of read("winner-actions-latest", d).recent ?? []) add(a.stock, a.broker, date, a.net);
    try {
      if (watch.items) for (const x of triggeredPairs(withRecent5(watch).items))
        for (const { date, net } of x.recent5) if (isTriggered(net, x.threshold, x.direction)) add(x.stockCode, x.broker, date, net);
    } catch { warnings.add("分點追蹤歷史讀取失敗"); }
    for (const r of [...board.long, ...board.avoid, ...board.eventShort]) {
      const c = r.code, f = market?.[c]?.flags;
      r.alerts = [];
      if (f?.disposition) r.alerts.push("處置股：分盤交易");
      if (f?.attention) r.alerts.push("注意股");
      const e = target.rows?.find(x => x.code === c && !x.stale)?.lastEvent;
      if (market && e?.direction === "down" && e.date >= days.at(-20) && e.date <= d)
        r.alerts.push("法人 " + e.date.slice(5).replace("-", "/") + " 調低" + (e.kind === "eps" ? "獲利預估" : "目標價"));
      if (market && tally[c]?.lastDate === d) r.alerts.push("隔日沖分點今天大買，明天開盤別追");
      r.brokers = (brokers[c] ?? []).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 3);
      const date = conf.upcoming?.filter(x => x.code === c && x.date > d).map(x => x.date).sort()[0];
      r.events = date ? [{ date, label: "法說會" }] : [];
    }
  }
  function build(date: string, live: boolean, full = live) {
    const { universe, flags, candidates, ...result } = compute(date, live, full);
    const { level, long, avoid, eventShort } = result, codes = (a: BoardRow[]) => a.map(x => x.code);
    const history: History = { date, live, level, universe, long: codes(long), avoid: codes(avoid), eventShort: codes(eventShort) };
    if (!full) return { history, flags, warnings: [...warnings] };
    const days = dates.slice(0, dates.indexOf(date) + 1), past: History[] = [];
    for (const d of days.slice(0, -1)) {
      const file = "factor-board-history/" + d;
      if (existsSync("data/" + file + ".json")) {
        const h = read(file, d, "date");
        if (h.universe) past.push(h);
      }
    }
    const prev = past.at(-1)?.date === days.at(-2) ? past.at(-1) : null;
    if (!prev) warnings.add("缺少前一交易日名單，無法比較進出");
    const changes: FactorBoard["changes"] = { longIn: [], longOut: [], avoidIn: [], avoidOut: [] };
    const board: FactorBoard = {
      ...result, prevDate: prev?.date ?? null, changes, generatedAt: new Date().toISOString(),
      maxPositions: level == null ? null : Math.floor(level * 25 / PLAN.positionPct), warnings: [], track: null
    };
    enrich(board, days);
    if (prev) {
      for (const key of ["long", "avoid", "eventShort"] as const) for (const r of board[key]) {
        let n = past.length - 1;
        while (n >= 0 && past[n].date === days.at(-1 - r.days) && past[n][key].includes(r.code)) { r.days++; n--; }
      }
      const saved = [...warnings];
      const yesterday = days.length > 251 ? compute(prev.date, prev.live, true).candidates : [];
      warnings.clear();
      saved.forEach(w => warnings.add(w));
      compare(changes, prev, history, candidates, yesterday);
    }
    board.track = track(days, past, (code, start, end) => {
      if (!raw[code]?.[start] || !raw[code][end]) return null;
      const a = series(code, end, start);
      return a[start] ? (a[end] / a[start] - 1) * 100 : null;
    });
    board.warnings = [...warnings];
    return { history, flags, board, warnings: board.warnings };
  }
  return { dates, compute, build };
}

export function compare(changes: FactorBoard["changes"], prev: History, today: History, rows: Candidate[], before: Candidate[]) {
  const names = (a: BoardFlag[]) => a.map(x => factorById(x.id)?.name).join("、");
  const added = (a: BoardFlag[], b: BoardFlag[]) => names(a.filter(x => !b.some(y => y.id === x.id)));
  const low = "成交金額不足或沒有成交";
  for (const key of ["long", "avoid"] as const) {
    for (const code of new Set([...prev[key], ...today[key]])) {
      const enter = today[key].includes(code);
      if (prev[key].includes(code) === enter) continue;
      const r = rows.find(x => x.code === code), p = before.find(x => x.code === code);
      const name = r?.name ?? p?.name ?? code;
      let why = low;
      if (key === "avoid") {
        if (enter) why = p ? added(r.risk, p.risk) || "成交金額回升" : names(r.risk);
        else if (r && !r.risk.length) why = names(p?.risk ?? []) + "避開訊號解除";
      } else if (enter) {
        why = (p ? added(r.entry, p.entry) : "") || (p?.ma20 != null && p.close <= p.ma20 ? "站回月線" :
          p?.risk.length ? "避開訊號解除" : "成交金額回升");
      } else if (r) {
        if (r.risk.length) why = "出現避開訊號：" + names(r.risk);
        else if (r.ma20 != null && r.close <= r.ma20) why = r.close === r.ma20 ? "收盤回到月線" : "收盤跌破月線";
        else if (p?.entry.some(x => x.id === "earn_fresh") && r.age > PLAN.freshDays) why = "財報公布超過 5 個交易日";
        else if (!r.entry.length) why = "最新營收不再符合條件";
        else if (r.ma20 == null) why = "價格斷點後月線資料不足";
      }
      changes[(key + (enter ? "In" : "Out")) as keyof typeof changes].push({ code, name, why });
    }
  }
}

export function track(days: string[], past: History[], ret: (c: string, start: number, end: number) => number | null): FactorBoard["track"] {
  const live = past.filter(h => h.live), out: FactorBoard["track"] = { since: live[0]?.date, long: [], top10: [], avoid: [] };
  for (const n of [5, 20, 60] as const) {
    const values = { long: [], top10: [], avoid: [] } as Record<"long" | "top10" | "avoid", number[][]>;
    for (const h of live) {
      const start = days.indexOf(h.date) + 1, end = start + n;
      if (end >= days.length) continue;
      const returns = new Map(h.universe.map(c => [c, ret(c, start, end)]));
      const avg = (codes: string[]) => mean(codes.map(c => returns.get(c)).filter(Number.isFinite));
      const market = avg(h.universe);
      for (const key of ["long", "top10", "avoid"] as const) {
        const v = avg(key === "top10" ? h.long.slice(0, 10) : h[key]);
        if (Number.isFinite(v)) values[key].push([v, v - market]);
      }
    }
    for (const key of ["long", "top10", "avoid"] as const) {
      const a = values[key];
      if (a.length) out[key].push({ days: n, lists: a.length, avgPct: mean(a.map(x => x[0])), excessPct: mean(a.map(x => x[1])), winPct: 100 * a.filter(x => x[0] > 0).length / a.length });
    }
  }
  return out.long.length || out.avoid.length ? out : null;
}
