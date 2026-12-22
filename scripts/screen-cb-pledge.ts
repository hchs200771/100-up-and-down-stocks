#!/usr/bin/env npx tsx
/**
 * 「董監設質 + CB」特殊事件與風險觀察 screener。
 *
 * 這兩項資料同時出現時，代表融資、稀釋、轉換與治理因素值得優先研究；它們不能
 * 單向證明公司派會拉抬，也不能取代基本面與量價確認。本工具只做事件排序與風險標註。
 * 時間軸：階段與 CB／CBAS 估值供觀察；盲盒落空為回測過的風險提示，在冷卻期扣分，其餘不影響評分。
 *
 * 資料源（全公開、免金鑰）：
 *   1. 董監持股/設質明細（月頻，MOPS 每月 15 日左右公布上月）
 *      - 上市 https://openapi.twse.com.tw/v1/opendata/t187ap11_L
 *      - 上櫃 https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap11_O
 *   2. 轉換公司債資訊看板（日頻 CSV，Big5）：現行轉換價格、發行餘額（算已轉換比例）、
 *      轉債參考價格、轉換標的股票價格 —— 一檔全包
 *   3. 每日轉(交)換公司債行情 CSV（Big5）：近 N 日成交單位 → CB 日均量
 *   4. Yahoo Finance：候選股的 MA20 / 20 日均量（只抓進候選池的，不掃全市場）
 *
 * ── 執行週期與冪等 ────────────────────────────────────────────
 * 設質資料是月頻，但 CB 價格、成交量與現股價位天天動，因此每日重抓。
 * 同一台北日內重跑時直接使用上次結果（--force 可覆蓋）。
 * 設質月快照存 data/cb-pledge-history/pledge-{年月}.json、永不重抓，
 * 累積兩個月後開始算得出「當月新增設質」；首次執行只能建基線，
 * 新增設質欄位為 null，排序退回用設質比例水位。
 *
 * ── 已知限制 ─────────────────────────────────────────────────
 * - 設質彙總只加總職稱含「本人」的列（含法人董事本身），避免把法人代表人
 *   個人持股跟法人持股重複計；跟官方 t187ap09 彙總表會有小差異，看趨勢用。
 * - 質押維持率推不出精確斷頭價（不知銀行成數與補擔保品），只給設質比例。
 * - 基本面過濾（近 3 季虧損擴大）未做：OpenAPI 只給最新一季，等快照累積。
 *
 * 用法：
 *   npx tsx scripts/screen-cb-pledge.ts          # 每日一次，同日跳過
 *   npx tsx scripts/screen-cb-pledge.ts --force  # 強制重跑
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { twIso, fmtTw, twNow } from "./lib/time";
import { renderSubpageNav } from "./lib/nav";
const ROOT = process.cwd();
const CACHE_DIR = path.join(ROOT, "data", "cache", "cb-pledge");
/** 設質月快照。OpenAPI 只給最新一月、遺失補不回來，所以放在會進版控的 data/ 而不是 cache。 */
const SNAP_DIR = path.join(ROOT, "data", "cb-pledge-history");
const STATE_FILE = path.join(CACHE_DIR, "state.json");
const OUT_FILE = path.join(ROOT, "data", "cb-pledge-latest.json");
const OUT_HTML = path.join(ROOT, "data", "cb-pledge.html");
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
const FORCE = process.argv.includes("--force");

/** CB 日均量的取樣天數（交易日）。 */
const CB_VOLUME_DAYS = 15;
/** 流動性門檻：現股 20 日均量（張）與 CB 日均量（張）。低於就標為流動性陷阱。 */
const MIN_STOCK_LOTS = 500;
const MIN_CB_UNITS = 50;
/** Yahoo 併發上限，沿用 build-tw-rrg 的經驗值。 */
const FETCH_CONCURRENCY = 6;
/** 盲盒落空門檻：已回測（10/15/20% 結果相近），見 docs/cb-time-axis-backtest.md。 */
const BLIND_BOX_MAX_RETURN_PCT = 10;
/** 盲盒落空且仍在冷卻期（發行 6–12 個月）時扣分；回測該區間平均落後等權大盤 6.8pp、8 個年度皆為負（docs/cb-time-axis-backtest.md）。12 個月後證據轉弱，不扣。 */
const BLIND_BOX_PENALTY = 10;
const TIME_TAGS = ["盲盒落空"];
/** 資產交換折現率，暫定，券商實際報價會不同。 */
const CBAS_RATE = 0.02;
/** 權利金低於此值（每 100 面額）時，槓桿與倍數會失真（深價外選擇權 delta 很低），不顯示。 */
const CBAS_MIN_PREMIUM = 2;

// 台灣時間的「現在」用共用版（lib/time.ts）。TPEx 的「當月」以台灣日期為準，
// 跨午夜時用 UTC 會差一個月。

const num = (v: unknown): number => {
  const n = Number(String(v ?? "").replace(/[,%\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const utcDate = (date: string) => new Date(`${date.replace(/\//g, "-")}T00:00:00Z`);
const dateString = (date: Date) => date.toISOString().slice(0, 10).replace(/-/g, "/");
/** UTC 日曆月運算；月底日期夾到目標月份的最後一天。 */
function addMonths(date: string, months: number): string {
  if (!date) return "";
  const d = utcDate(date);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  return dateString(target);
}

/** 以月週年為整數，剩餘天數按該日曆月長度折算；判斷條件用未四捨五入的值。 */
function monthsBetween(start: string, end: string): number | null {
  if (!start || !end) return null;
  if (end < start) {
    const reverse = monthsBetween(end, start);
    return reverse == null ? null : -reverse;
  }
  const a = utcDate(start), b = utcDate(end);
  let months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth();
  if (addMonths(start, months) > end) months--;
  const anchor = utcDate(addMonths(start, months)).getTime();
  const next = utcDate(addMonths(start, months + 1)).getTime();
  return months + (b.getTime() - anchor) / (next - anchor);
}

async function mapPool<T, R>(items: T[], limit: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function fetchJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

/** TPEx 的 CSV 是 Big5。Node 的 TextDecoder 需要 full-icu 才認得 big5，抓不到就退回系統 iconv。 */
async function fetchBig5(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  try {
    return new TextDecoder("big5").decode(buf);
  } catch {
    return execFileSync("iconv", ["-f", "big5", "-t", "utf-8"], { input: buf, maxBuffer: 64 * 1024 * 1024 }).toString();
  }
}

/** 解析 TPEx 報表 CSV 的一行（有引號、引號內含逗號）。 */
function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQ = !inQ;
    else if (ch === "," && !inQ) { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/** 取 TPEx 報表 CSV 裡的 BODY 列。 */
function bodyRows(csv: string): string[][] {
  return csv
    .split(/\r?\n/)
    .filter((l) => l.startsWith("BODY,"))
    .map((l) => splitCsvLine(l.slice(5)));
}

// ── 週期控制 ─────────────────────────────────────────────────

function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

interface State {
  lastRunAt: string;
  runDate?: string;
  isoWeek: string;
  pledgeMonth: string;
  boardDate: string;
}

// ── 1) 董監設質（月頻）─────────────────────────────────────────

interface PledgeCompany {
  code: string;
  name: string;
  market: "twse" | "tpex";
  /** 董監（本人列）目前持股合計，股 */
  holdings: number;
  /** 董監（本人列）設質股數合計，股 */
  pledged: number;
  /** 設質比例 % */
  pledgeRatio: number;
}

async function fetchPledge(): Promise<{ month: string; companies: Record<string, PledgeCompany> }> {
  const [twse, tpex] = await Promise.all([
    fetchJson("https://openapi.twse.com.tw/v1/opendata/t187ap11_L"),
    fetchJson("https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap11_O"),
  ]);
  const companies: Record<string, PledgeCompany> = {};
  let month = "";
  const ingest = (rows: any[], market: "twse" | "tpex") => {
    for (const r of rows) {
      const title = String(r["職稱"] ?? "");
      if (!title.includes("本人")) continue; // 避免法人代表人與法人重複計
      const code = String(r["公司代號"] ?? "").trim();
      if (!/^\d{4}$/.test(code)) continue;
      month ||= String(r["資料年月"] ?? "");
      const c = (companies[code] ??= {
        code,
        name: String(r["公司名稱"] ?? "").trim(),
        market,
        holdings: 0,
        pledged: 0,
        pledgeRatio: 0,
      });
      c.holdings += num(r["目前持股"]);
      c.pledged += num(r["設質股數"]);
    }
  };
  ingest(twse, "twse");
  ingest(tpex, "tpex");
  for (const c of Object.values(companies)) {
    c.pledgeRatio = c.holdings > 0 ? +(100 * c.pledged / c.holdings).toFixed(2) : 0;
  }
  return { month, companies };
}

// ── 2) CB 資訊看板 + 行情 ──────────────────────────────────────

interface CbInfo {
  bondCode: string;
  bondName: string;
  stockCode: string;
  /** 現行轉換價格 */
  conversionPrice: number;
  conversionStart: string;
  conversionEnd: string;
  putStart: string;
  putEnd: string;
  putPrice: number | null;
  delistDate: string;
  issueDateEst: string;
  maturityDate: string;
  /** 原始發行總額（元） */
  issueAmount: number;
  /** 上月底發行餘額（元） */
  outstanding: number;
  /** 已轉換比例 %（1 - 餘額/發行額） */
  convertedPct: number;
  /** 轉債參考價格 */
  cbPrice: number | null;
  /** 轉換標的股票價格（看板附的） */
  stockPrice: number | null;
  /** 近 N 個交易日的 CB 日均成交單位（張） */
  avgUnits: number | null;
}

async function fetchCbFileList(fileCode: string): Promise<[string, string][]> {
  const get = async (dateParam: string) => {
    const j = await fetchJson(
      `https://www.tpex.org.tw/www/zh-tw/bond/cbDaily?fileCode=${fileCode}${dateParam}&response=json`,
    );
    // data 列：[民國日期, csv 路徑, (xls 路徑)]
    return (j?.tables?.[0]?.data ?? []).map((r: string[]) => [r[0], r[1]] as [string, string]);
  };
  const cur = await get("");
  if (cur.length) return cur;
  // 不帶日期只回「當月」清單（以台灣日期為準）；月初第一個交易日收盤前當月
  // 還沒有檔，清單是空的。帶上個月最後一天（西元 yyyy/mm/dd）補抓上月清單。
  const prev = twNow();
  prev.setUTCDate(0); // 上個月最後一天
  const ym = `${prev.getUTCFullYear()}/${String(prev.getUTCMonth() + 1).padStart(2, "0")}/${String(prev.getUTCDate()).padStart(2, "0")}`;
  return get(`&date=${ym}`);
}

async function fetchCbBoard(): Promise<{ boardDate: string; bonds: CbInfo[] }> {
  const files = await fetchCbFileList("cbdrs001");
  if (!files.length) throw new Error("CB 資訊看板檔案清單是空的");
  const [boardDate, csvPath] = files[0];
  const csv = await fetchBig5(`https://www.tpex.org.tw${csvPath}`);
  const bonds: CbInfo[] = [];
  for (const f of bodyRows(csv)) {
    // HEADER: 債券代碼,債券簡稱,轉換起日,轉換迄日,轉換價格,下次轉換價格生效日期,最近賣回權起日,
    // 最近賣回權迄日,最近賣回權價格,強制贖回起日,強制贖回迄日,強制贖回價格,終止櫃檯買賣日,
    // 原始發行總額,上月底發行餘額,轉債參考價格,轉換標的股票價格,停止交易起日,停止交易迄日,票面利率
    const bondCode = f[0];
    const stockCode = bondCode.slice(0, 4);
    if (!/^\d{4}/.test(bondCode)) continue;
    const issueAmount = num(f[13]);
    const outstanding = num(f[14]);
    const conversionPrice = num(f[4]);
    if (!conversionPrice) continue;
    bonds.push({
      bondCode,
      bondName: f[1],
      stockCode,
      conversionPrice,
      conversionStart: f[2].trim(),
      conversionEnd: f[3].trim(),
      putStart: (f[6] ?? "").trim(),
      putEnd: (f[7] ?? "").trim(),
      putPrice: num(f[8]) || null,
      delistDate: (f[12] ?? "").trim(),
      issueDateEst: addMonths(f[2].trim(), -3),
      // 契約到期日=轉換迄日（不因強贖提前下櫃而改變）；提前終止另見 delistDate
      maturityDate: f[3].trim(),
      issueAmount,
      outstanding,
      convertedPct: issueAmount > 0 ? +(100 * (1 - outstanding / issueAmount)).toFixed(1) : 0,
      cbPrice: num(f[15]) || null,
      stockPrice: num(f[16]) || null,
      avgUnits: null,
    });
  }
  // 來源偶爾回空檔（2026-12-22）；當成失敗，由流程沿用上次結果，不要用 0 檔覆蓋。
  if (!bonds.length) throw new Error(`CB 資訊看板 ${boardDate} 沒有任何債券`);
  return { boardDate, bonds };
}

/** 近 N 個交易日行情表，彙總每檔 CB 的成交單位 → 日均量。等價與議價列都算。 */
async function fetchCbVolumes(): Promise<Record<string, number>> {
  const files = (await fetchCbFileList("rsta0113")).slice(0, CB_VOLUME_DAYS);
  const totals: Record<string, number> = {};
  await mapPool(files, 4, async ([, csvPath]) => {
    let csv: string;
    try {
      csv = await fetchBig5(`https://www.tpex.org.tw${csvPath}`);
    } catch {
      return; // 缺一天就少一天，均量容錯
    }
    let lastCode = "";
    for (const f of bodyRows(csv)) {
      // HEADER: 代號,名稱,交易,收市,漲跌,開市,最高,最低,筆數,單位,金額,均價,...
      if (f[0]) lastCode = f[0]; // 議價列的代號是空的，掛在上一列的債券
      if (!lastCode) continue;
      totals[lastCode] = (totals[lastCode] ?? 0) + num(f[9]);
    }
  });
  const days = Math.max(files.length, 1);
  const avg: Record<string, number> = {};
  for (const [code, t] of Object.entries(totals)) avg[code] = +(t / days).toFixed(1);
  return avg;
}

// ── 3) 候選股的現股量價（Yahoo）───────────────────────────────

interface DailyBar {
  date: string;
  close: number;
  high: number;
  volume: number;
}

interface StockStat {
  close: number | null;
  ma20: number | null;
  /** 20 日均量（張） */
  avgLots: number | null;
  series: DailyBar[];
}

async function fetchStockStat(code: string, market: "twse" | "tpex"): Promise<StockStat> {
  const ticker = `${code}.${market === "twse" ? "TW" : "TWO"}`;
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?range=5y&interval=1d`;
    const j = await fetchJson(url);
    const r = j?.chart?.result?.[0];
    const closes: (number | null)[] = r?.indicators?.quote?.[0]?.close ?? [];
    const vols: (number | null)[] = r?.indicators?.quote?.[0]?.volume ?? [];
    const highs: (number | null)[] = r?.indicators?.quote?.[0]?.high ?? [];
    const timestamps: number[] = r?.timestamp ?? [];
    // 日線只留日期、收盤、最高、量皆完整的 bar；原有評分統計仍各自排除 null。
    const series: DailyBar[] = timestamps.flatMap((t, i) => {
      const close = closes[i], high = highs[i], volume = vols[i];
      return close == null || high == null || volume == null ? [] : [{
        date: dateString(new Date((t + 8 * 3600) * 1000)), close, high, volume,
      }];
    });
    const c = closes.filter((x): x is number => x != null);
    const v = vols.filter((x): x is number => x != null);
    if (!c.length) return { close: null, ma20: null, avgLots: null, series };
    const last20c = c.slice(-20);
    const last20v = v.slice(-20);
    return {
      series,
      close: +c[c.length - 1].toFixed(2),
      ma20: +(last20c.reduce((a, b) => a + b, 0) / last20c.length).toFixed(2),
      avgLots: last20v.length ? Math.round(last20v.reduce((a, b) => a + b, 0) / last20v.length / 1000) : null,
    };
  } catch {
    return { close: null, ma20: null, avgLots: null, series: [] };
  }
}

// ── 4) 組合與輸出 ─────────────────────────────────────────────

interface BondTimeAxis {
  putStart: string;
  putEnd: string;
  putPrice: number | null;
  delistDate: string;
  issueDateEst: string;
  maturityDate: string;
  monthsSinceIssue: number | null;
  monthsToMaturity: number | null;
  stage: string;
  timeTags: string[];
  floorReturnPct: number | null;
  floorPrice: number | null;
  floorDate: string | null;
  redeemLineUpsidePct: number | null;
  cbasFloorPV: number | null;
  cbasPremium: number | null;
  cbasLeverage: number | null;
  cbasRedeemLineMultiple: number | null;
}

function bondTimeAxis(b: CbInfo, s: StockStat, today: string): BondTimeAxis {
  const since = monthsBetween(b.issueDateEst, today);
  const remaining = monthsBetween(today, b.maturityDate);
  const expired = b.conversionEnd < today;
  const stage = expired ? "已到期" : since != null && since < 3 ? "閉鎖期"
    : since != null && since < 6 ? "盲盒期" : since != null && since < 12 ? "冷卻期"
    : remaining != null && remaining <= 12 ? "到期前一年" : "滿一年後";
  const putPending = !!b.putEnd && b.putEnd >= today;
  const timeTags: string[] = [];
  if (!expired) {
    const start = addMonths(b.issueDateEst, 3), end = addMonths(b.issueDateEst, 6);
    const bars = s.series;
    if (start && end && end < today && bars.length && bars[0].date <= start && bars[bars.length - 1].date >= end) {
      const window = bars.filter((bar) => start <= bar.date && bar.date <= end);
      // 使用現行轉換價：這裡沒有歷史轉換價重設資料。
      if (window.length && window[0].close > 0
        && (Math.max(...window.map((bar) => bar.close)) / window[0].close - 1) * 100 < BLIND_BOX_MAX_RETURN_PCT
        && !window.some((bar) => bar.close >= b.conversionPrice)) timeTags.push("盲盒落空");
    }
  }
  // 補償金／超過面額的賣回收益溢價未建模；待賣回但缺價時保留 null。
  const floorPrice = b.cbPrice == null ? null : putPending ? b.putPrice : 100;
  const floorDate = b.cbPrice == null ? null : putPending ? b.putEnd
    : (b.delistDate && b.delistDate < b.maturityDate ? b.delistDate : b.maturityDate); // 保底日：已公告終止櫃買日則取較早者
  const years = floorDate ? Math.max(0, (utcDate(floorDate).getTime() - utcDate(today).getTime()) / (365.25 * 86400000)) : null;
  const pv = !expired && floorPrice != null && years != null ? floorPrice / (1 + CBAS_RATE) ** years : null;
  const premium = pv != null && b.cbPrice != null ? Math.max(0, b.cbPrice - pv) : null;
  const stockPx = s.close ?? b.stockPrice;
  const parity = stockPx == null ? null : stockPx / b.conversionPrice * 100;
  return {
    putStart: b.putStart, putEnd: b.putEnd, putPrice: b.putPrice, delistDate: b.delistDate,
    issueDateEst: b.issueDateEst, maturityDate: b.maturityDate,
    monthsSinceIssue: since == null ? null : +since.toFixed(1),
    monthsToMaturity: remaining == null ? null : +remaining.toFixed(1), stage, timeTags,
    floorPrice, floorDate,
    floorReturnPct: floorPrice != null && b.cbPrice != null ? +((floorPrice - b.cbPrice) / b.cbPrice * 100).toFixed(1) : null,
    // 股價達到 130% 強贖線時的 CB 轉換價值，相對目前 CB 價。
    redeemLineUpsidePct: b.cbPrice == null ? null : +((130 - b.cbPrice) / b.cbPrice * 100).toFixed(1),
    cbasFloorPV: pv == null ? null : +pv.toFixed(2),
    cbasPremium: premium == null ? null : +premium.toFixed(2),
    cbasLeverage: premium != null && premium >= CBAS_MIN_PREMIUM && parity != null ? +(parity / premium).toFixed(1) : null,
    cbasRedeemLineMultiple: premium != null && premium >= CBAS_MIN_PREMIUM && pv != null ? +((130 - pv) / premium).toFixed(1) : null,
  };
}

interface BondView extends BondTimeAxis {
  bondCode: string;
  bondName: string;
  conversionPrice: number;
  conversionStart: string;
  conversionEnd: string;
  inWindow: boolean;
  /** 轉換期已結束 */
  expired: boolean;
  convertedPct: number;
  /** 上月底發行餘額（億元），判斷這檔還剩多少籌碼 */
  outstandingBn: number;
  cbPrice: number | null;
  cbAvgUnits: number | null;
  /** 現價 ÷ 這檔的轉換價 - 1（%） */
  vsConvPct: number | null;
  /** CB 溢價率 %：CB價 ÷ 轉換價值 - 1（轉換價值 = 股價/轉換價×100） */
  premiumPct: number | null;
}

interface Candidate {
  code: string;
  name: string;
  market: "twse" | "tpex";
  pledgeRatio: number;
  pledgedLots: number;
  /** 相對上月新增設質（張）；沒有上月快照時為 null */
  newPledgeLots: number | null;
  pledgeOver50: boolean;
  bonds: BondView[];
  close: number | null;
  ma20: number | null;
  avgLots: number | null;
  /** 現價 ÷ 轉換價 - 1（%），取條件最好的那檔 CB（見 pickMainBond） */
  vsConversionPct: number | null;
  flags: string[];
  /** 優先度評分 0-100（見 scoreCandidate 的配分） */
  score: number;
  scoreBreakdown: { position: number; progress: number; pledge: number; tradable: number; bonus: number; blindPenalty: number };
}

/**
 * 優先度評分 0-100：把「先看哪幾檔」的判斷收斂成一個數字。
 *
 *   位置分   0-35  vs轉換價在 -20%~+5% 滿分。**不對稱**：往上每 1% 扣 1 分（漲越多肉越薄），
 *                  往下每 1% 只扣 0.6（價外空間大、但劇本未證實，罰得輕）——同樣條件下
 *                  低於轉換價的排前面，反映「低於轉換價期望報酬較好」的判斷
 *   轉換進度 0-25  已轉換 ≤10% 滿分，往 70% 線性遞減（肉還剩多少）
 *   設質關注 0-25  有月增資料：月增 2000 張以上滿分、線性；解質不加分也不倒扣
 *                  基線月退回用設質比例水位：50% 滿分封頂（分數高代表優先檢查風險）
 *   可執行性 0-15  現股均量 ≥500 張給 10、CB 均量 ≥50 張給 5（買不進的訊號沒有意義）
 *   加分     +5    突破轉換價+MA20（策略一的進場確認已出現）
 *   扣分     −10   盲盒落空且在冷卻期
 *
 * 「轉換期已過」「CB已轉換>70%」直接 0 分沉底——戲演完了，分數再高都不用看。
 */
const positionScore = (v: number | null) =>
  v == null ? 0 : Math.round(Math.max(0, 35 - (v > 5 ? (v - 5) * 1.0 : v < -20 ? (-20 - v) * 0.6 : 0)));
const progressScore = (convertedPct: number) =>
  Math.round(Math.max(0, Math.min(25, ((70 - convertedPct) / 60) * 25)));

/**
 * 一家公司有多檔 CB 時，用哪一檔代表它？取**條件最好的那檔**，不是餘額最大的。
 *
 * 同家公司只要任何一檔仍有顯著轉換條件，就值得追蹤，所以看條件最相關的那檔：
 * 未到期優先 → 位置分＋進度分最高 → 同分時餘額大的優先（籌碼多、動機強）。
 * 之前取餘額最大會誤判：例如康普三轉換價 96.9、康普四只有 69.9，
 * 挑錯一檔「vs轉換價」的結論會完全相反。
 */
function pickMainBond(bonds: BondView[]): BondView {
  const alive = bonds.filter((b) => !b.expired);
  const pool = alive.length ? alive : bonds;
  return pool.reduce((best, b) => {
    const s = (x: BondView) => positionScore(x.vsConvPct) + progressScore(x.convertedPct);
    const d = s(b) - s(best);
    return d > 0 || (d === 0 && b.outstandingBn > best.outstandingBn) ? b : best;
  }, pool[0]);
}

function scoreCandidate(c: Omit<Candidate, "score" | "scoreBreakdown">): Candidate["scoreBreakdown"] & { total: number } {
  const zero = { position: 0, progress: 0, pledge: 0, tradable: 0, bonus: 0, blindPenalty: 0, total: 0 };
  if (c.flags.includes("轉換期已過") || c.flags.includes("CB已轉換>70%")) return zero;

  const position = positionScore(c.vsConversionPct);
  const progress = progressScore(pickMainBond(c.bonds).convertedPct);

  let pledgeScore: number;
  if (c.newPledgeLots != null) {
    pledgeScore = c.newPledgeLots >= 0
      ? Math.round(Math.min(25, (c.newPledgeLots / 2000) * 25))
      : 0; // 解質可能代表壓力降低或資金安排改變，不預設方向
  } else {
    pledgeScore = Math.round(Math.min(25, (c.pledgeRatio / 50) * 25));
  }

  const tradable =
    (c.avgLots != null && c.avgLots >= MIN_STOCK_LOTS ? 10 : 0) +
    (c.bonds.some((b) => (b.cbAvgUnits ?? 0) >= MIN_CB_UNITS) ? 5 : 0);

  const bonus = c.flags.includes("突破轉換價+MA20") ? 5 : 0;

  const blindPenalty = c.bonds.some((b) => !b.expired && b.stage === "冷卻期" && b.timeTags.includes("盲盒落空"))
    ? BLIND_BOX_PENALTY : 0;

  let total = Math.max(0, Math.min(100, position + progress + pledgeScore + tradable + bonus - blindPenalty));
  // 幾乎沒設質又沒有月增時，只剩一般 CB 事件，降低本頁的追蹤優先度。
  if (c.pledgeRatio < 5 && !(c.newPledgeLots != null && c.newPledgeLots > 0)) total = Math.min(total, 59);
  return { position, progress, pledge: pledgeScore, tradable, bonus, blindPenalty, total };
}

/** 分級：只是讓人一眼挑出該先看哪幾檔，跟報告的評分同一個精神。 */
function tierOf(score: number): string {
  return score >= 75 ? "🔴" : score >= 60 ? "🟠" : score >= 45 ? "🟡" : "⚪";
}

async function main() {
  mkdirSync(CACHE_DIR, { recursive: true });
  const now = new Date();
  const week = isoWeek(now);
  const runDate = twIso(now).slice(0, 10);

  if (!FORCE && existsSync(STATE_FILE) && existsSync(OUT_FILE)) {
    const st: State = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (st.runDate === runDate) {
      const prev = JSON.parse(readFileSync(OUT_FILE, "utf8"));
      console.log(`今日（${runDate}）已跑過（${st.lastRunAt}，設質資料 ${st.pledgeMonth}、看板 ${st.boardDate}），直接用上次結果；--force 可強制重跑。`);
      writeFileSync(OUT_HTML, renderHtml(prev)); // 樣板改版時不用等下週，重跑就更新網頁
      printSummary(prev);
      return;
    }
  }

  console.log("抓董監設質（上市+上櫃）與 CB 資訊看板…");
  const [pledge, board] = await Promise.all([fetchPledge(), fetchCbBoard()]);
  console.log(`  設質資料年月 ${pledge.month}、${Object.keys(pledge.companies).length} 家；CB 看板 ${board.boardDate}、${board.bonds.length} 檔`);

  // 月快照：同月只寫一次，供之後算「新增設質」
  mkdirSync(SNAP_DIR, { recursive: true });
  const snapFile = path.join(SNAP_DIR, `pledge-${pledge.month}.json`);
  if (!existsSync(snapFile)) writeFileSync(snapFile, JSON.stringify(pledge.companies));
  // 找最近一個「更早」的月快照
  const prevSnap = ((): Record<string, PledgeCompany> | null => {
    const months = readdirSync(SNAP_DIR)
      .map((f: string) => /^pledge-(\d+)\.json$/.exec(f)?.[1])
      .filter((m): m is string => !!m && m < pledge.month)
      .sort();
    const m = months[months.length - 1];
    return m ? JSON.parse(readFileSync(path.join(SNAP_DIR, `pledge-${m}.json`), "utf8")) : null;
  })();
  if (!prevSnap) console.log("  （沒有更早的月快照：本次建立基線，「新增設質」下個月開始才算得出來）");

  console.log(`抓近 ${CB_VOLUME_DAYS} 日 CB 行情算均量…`);
  const cbVol = await fetchCbVolumes();
  for (const b of board.bonds) b.avgUnits = cbVol[b.bondCode] ?? 0;

  // 候選池：有流通 CB 且查得到董監資料的公司
  const byStock: Record<string, CbInfo[]> = {};
  for (const b of board.bonds) (byStock[b.stockCode] ??= []).push(b);
  const pool = Object.entries(byStock).flatMap(([code, bonds]) => {
    const p = pledge.companies[code];
    return p ? [{ p, bonds }] : [];
  });
  console.log(`候選池 ${pool.length} 家，抓現股量價…`);

  const today = twNow().toISOString().slice(0, 10).replace(/-/g, "/");
  const stats = await mapPool(pool, FETCH_CONCURRENCY, ({ p }) => fetchStockStat(p.code, p.market));

  const candidates: Candidate[] = pool.map(({ p, bonds }, i) => {
    const s = stats[i];
    const prev = prevSnap?.[p.code];
    const newPledgeLots = prev ? Math.round((p.pledged - prev.pledged) / 1000) : null;
    const enriched: BondView[] = bonds.map((b) => {
      const stockPx = s.close ?? b.stockPrice;
      const inWindow = b.conversionStart <= today && today <= b.conversionEnd;
      const parity = stockPx && b.conversionPrice ? (stockPx / b.conversionPrice) * 100 : null;
      return {
        ...bondTimeAxis(b, s, today),
        bondCode: b.bondCode,
        bondName: b.bondName.trim(),
        conversionPrice: b.conversionPrice,
        conversionStart: b.conversionStart,
        conversionEnd: b.conversionEnd,
        inWindow,
        expired: b.conversionEnd < today,
        convertedPct: b.convertedPct,
        outstandingBn: +(b.outstanding / 1e8).toFixed(2),
        cbPrice: b.cbPrice,
        cbAvgUnits: b.avgUnits,
        vsConvPct: stockPx && b.conversionPrice ? +((stockPx / b.conversionPrice - 1) * 100).toFixed(1) : null,
        premiumPct: b.cbPrice && parity ? +((b.cbPrice / parity - 1) * 100).toFixed(1) : null,
      };
    });
    // 主 CB＝條件最好的那檔（不是餘額最大；理由見 pickMainBond）
    const main = pickMainBond(enriched);
    const stockPx = s.close ?? bonds[0].stockPrice;
    const flags: string[] = [];
    if (enriched.length > 1) flags.push(`多CB×${enriched.length}`);
    if (s.avgLots != null && s.avgLots < MIN_STOCK_LOTS) flags.push("現股量低");
    if (enriched.every((b) => (b.cbAvgUnits ?? 0) < MIN_CB_UNITS)) flags.push("CB量低");
    if (enriched.every((b) => b.convertedPct > 70)) flags.push("CB已轉換>70%");
    // 轉換期「已結束」才失去事件關聯；未開始只標示時程，不推測公司派行為。
    if (bonds.every((b) => b.conversionEnd < today)) flags.push("轉換期已過");
    else if (!enriched.some((b) => b.inWindow)) flags.push("轉換期未開始");
    if (p.pledgeRatio >= 50) flags.push("設質>50%");
    else if (p.pledgeRatio < 5) flags.push("設質近零");
    if (stockPx && s.ma20 && stockPx > s.ma20 && stockPx > main.conversionPrice) flags.push("突破轉換價+MA20");
    for (const tag of TIME_TAGS) {
      if (enriched.some((b) => !b.expired && b.timeTags.includes(tag))) flags.push(tag);
    }
    const base = {
      code: p.code,
      name: p.name,
      market: p.market,
      pledgeRatio: p.pledgeRatio,
      pledgedLots: Math.round(p.pledged / 1000),
      newPledgeLots,
      pledgeOver50: p.pledgeRatio >= 50,
      bonds: enriched,
      close: s.close,
      ma20: s.ma20,
      avgLots: s.avgLots,
      vsConversionPct: main.vsConvPct,
      flags,
    };
    const { total, ...breakdown } = scoreCandidate(base);
    return { ...base, score: total, scoreBreakdown: breakdown };
  });

  // 排序：優先度評分高→低；同分用設質比例。死訊號的（已過期/已轉換>70%）分數是 0，自然沉底。
  candidates.sort((a, b) => b.score - a.score || b.pledgeRatio - a.pledgeRatio);

  const out = {
    generatedAt: twIso(now),
    isoWeek: week,
    pledgeMonth: pledge.month,
    boardDate: board.boardDate,
    hasMonthOverMonth: !!prevSnap,
    thresholds: { MIN_STOCK_LOTS, MIN_CB_UNITS },
    candidates,
  };
  writeFileSync(OUT_FILE, JSON.stringify(out, null, 1));
  writeFileSync(OUT_HTML, renderHtml(out));
  const st: State = { lastRunAt: now.toISOString(), runDate, isoWeek: week, pledgeMonth: pledge.month, boardDate: board.boardDate };
  writeFileSync(STATE_FILE, JSON.stringify(st, null, 1));
  console.log(`寫出 ${path.relative(ROOT, OUT_FILE)} 與 ${path.relative(ROOT, OUT_HTML)}（${candidates.length} 檔）`);
  printSummary(out);
}

/**
 * 自足單頁：可排序、可篩選的候選池表格，發佈到日報網站當子頁 /cb-pledge.html。
 * 資料直接內嵌（~300 檔很小），不打 API、不吃外部資源。
 */
function renderHtml(out: any): string {
  const cands = out.candidates as Candidate[];
  const rows = cands.map((c) => {
    const b = pickMainBond(c.bonds);
    return {
      code: c.code,
      name: c.name,
      market: c.market,
      score: c.score,
      tier: tierOf(c.score),
      pledgeRatio: c.pledgeRatio,
      newPledgeLots: c.newPledgeLots,
      close: c.close,
      ma20: c.ma20,
      avgLots: c.avgLots,
      vsConv: c.vsConversionPct,
      convPrice: b?.conversionPrice ?? null,
      premium: b?.premiumPct ?? null,
      converted: b?.convertedPct ?? null,
      cbUnits: b?.cbAvgUnits ?? null,
      convEnd: b?.conversionEnd ?? "",
      stage: b?.stage ?? "—",
      bondName: b?.bondName ?? "",
      bondCode: b?.bondCode ?? "",
      flags: c.flags,
      // 子列：這家公司**轉換期還沒結束**的所有 CB，展開才看得到。
      // 已到期的不列——沒得轉換也買不到，只會干擾。
      cbs: c.bonds
        .filter((x) => !x.expired)
        .sort((x, y) => (y.inWindow ? 1 : 0) - (x.inWindow ? 1 : 0) || x.bondCode.localeCompare(y.bondCode))
        .map((x) => ({
          code: x.bondCode,
          name: x.bondName,
          cp: x.conversionPrice,
          vs: x.vsConvPct,
          px: x.cbPrice,
          prem: x.premiumPct,
          conv: x.convertedPct,
          units: x.cbAvgUnits,
          out: x.outstandingBn,
          win: x.inWindow,
          start: x.conversionStart,
          end: x.conversionEnd,
          stage: x.stage ?? "—",
          tags: x.timeTags ?? [],
          floorReturn: x.floorReturnPct ?? null,
          redeemUpside: x.redeemLineUpsidePct ?? null,
          cbasPremium: x.cbasPremium ?? null,
          cbasLeverage: x.cbasLeverage ?? null,
        })),
    };
  });
  const note = out.hasMonthOverMonth
    ? ""
    : "<p class='note'>⚠️ 目前是基線月：OpenAPI 只提供最新一個月的設質資料，「月增設質」要等下個月中公布新資料後才算得出來。</p>";
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>董監設質 + CB 事件觀察池</title>
<meta name="robots" content="noindex">
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text y=".9em" font-size="88">🔐</text></svg>')}">
<style>
/* 漲跌色照台股慣例：紅＝正／站上、綠＝負／跌破。--warn 是提醒類（基線月說明、「轉換期未開始」等旗標），跟漲跌分開 */
:root{--bg:#f7f8fa;--card:#fff;--fg:#1a202c;--muted:#64748b;--line:#e2e8f0;--accent:#2563eb;--up:#dc2626;--down:#15803d;--warn:#c2410c;--chip:#eef2f7}
@media (prefers-color-scheme:dark){:root{--bg:#0f1420;--card:#171e2e;--fg:#e5eaf3;--muted:#8b98ad;--line:#28334a;--accent:#7aa2ff;--up:#f87171;--down:#4ade80;--warn:#ff8a5c;--chip:#222c42}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang TC","Noto Sans TC","Microsoft JhengHei","Segoe UI",sans-serif;padding:16px;-webkit-text-size-adjust:100%}
.wrap{max-width:1200px;margin:0 auto}
h1{font-size:22px;font-weight:800;margin:6px 0 4px;line-height:1.35}
.sub,.note{color:var(--muted);font-size:13px;margin:2px 0}
.note{color:var(--warn)}
.filters{display:flex;flex-wrap:wrap;gap:6px 14px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin:12px 0;font-size:13px}
.filters label{display:flex;align-items:center;gap:5px;cursor:pointer;white-space:nowrap}
.tablebox{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:10px}
table{border-collapse:collapse;width:100%;min-width:1080px;font-size:13px;font-variant-numeric:tabular-nums}
th,td{padding:6px 10px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
th:nth-child(-n+3),td:nth-child(-n+3){text-align:left}
th{position:sticky;top:0;background:var(--card);cursor:pointer;user-select:none;color:var(--muted);font-weight:600;font-size:12px}
th:hover{color:var(--fg)}
/* 旗標欄放得下兩三個 chip 就換行，不要把整張表撐到 1300px 寬 */
th:last-child,td:last-child{white-space:normal;text-align:left;min-width:190px}
th .arr{font-size:10px}
tr:hover td{background:color-mix(in srgb,var(--accent) 6%,transparent)}
a{color:var(--accent);text-decoration:none}
.chip{display:inline-block;background:var(--chip);border-radius:99px;padding:0 8px;margin:1px 2px;font-size:11px;color:var(--muted)}
.chip.hot{color:var(--warn)}
.chip.go{color:var(--down)}
.pos{color:var(--up)}.neg{color:var(--down)}
.count{margin:8px 2px;color:var(--muted);font-size:13px}
.nav{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}
.nav a{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:7px 12px;font-size:13px;font-weight:700;background:var(--card);color:var(--fg)}
.nav a:hover{border-color:var(--accent);color:var(--accent)}
.nav a.here{background:var(--accent);border-color:var(--accent);color:#fff}
tr.parent td:first-child{cursor:pointer}
tr.parent .tw{display:inline-block;width:12px;color:var(--accent);font-size:10px;transition:transform .15s}
tr.parent.open .tw{transform:rotate(90deg)}
tr.cbrow td{background:color-mix(in srgb,var(--accent) 4%,transparent);font-size:12px;color:var(--muted);border-bottom:1px dashed var(--line)}
tr.cbrow .bn{color:var(--fg);font-weight:600}
tr.cbrow .off{opacity:.6}
details.howto{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:12px 0;font-size:13px;color:var(--muted)}
details.howto summary{cursor:pointer;list-style:none;padding:10px 16px;font-size:14px;font-weight:600;color:var(--fg);user-select:none}
details.howto summary::-webkit-details-marker{display:none}
details.howto summary::before{content:"▸";display:inline-block;margin-right:8px;color:var(--accent);transition:transform .15s}
details.howto[open] summary::before{transform:rotate(90deg)}
details.howto .body{padding:0 16px 12px;border-top:1px solid var(--line)}
details.howto h4{margin:12px 0 4px;font-size:13px;color:var(--fg)}
details.howto ul{margin:4px 0;padding-left:18px}
details.howto li{margin:3px 0}
details.howto b{color:var(--fg)}
</style>
</head>
<body><div class="wrap">
${renderSubpageNav("cb-pledge.html")}
<h1>🔐 董監設質 + CB 事件觀察池</h1>
<p class="sub">設質資料年月 ${out.pledgeMonth}（民國）｜CB 看板 ${out.boardDate}｜產生於 ${fmtTw(out.generatedAt)}（台北時間）｜CB 每日更新、設質月更</p>
${note}
<details class="howto">
<summary>📖 本頁說明與事件排序邏輯（點開）</summary>
<div class="body">
<h4>這個池子在找什麼</h4>
<p><b>流通中 CB</b>與<b>董監設質</b>同時存在，代表轉換、潛在稀釋、融資壓力及治理風險值得優先研究。分數是事件關注度，不代表預期報酬，也不推定公司派會拉抬。</p>
<h4>評分怎麼算（0-100）</h4>
<p>🔴 ≥75 優先檢查｜🟠 60-74｜🟡 45-59｜⚪ &lt;45</p>
<ul>
<li><b>位置分 0-35</b>：vs轉換價在 <b>-20%~+5% 滿分</b>。不對稱設計：往上每 1% 扣 1 分（漲越多肉越薄），往下每 1% 只扣 0.6 分（價外空間大、但劇本未證實）——同條件下低於轉換價的排前面。</li>
<li><b>轉換進度 0-25</b>：已轉換 ≤10% 滿分、往 70% 線性遞減；分數衡量事件尚有多少觀察空間。</li>
<li><b>設質關注 0-25</b>：有月增資料時用當月新增設質張數（2000 張滿分）；解質不預設多空。基線月先用設質比例水位（50% 封頂），高分代表風險更值得檢查。</li>
<li><b>可執行性 0-15</b>：現股 20 日均量 ≥500 張給 10、CB 日均量 ≥50 張給 5。買不進出不掉的訊號沒有意義。</li>
<li><b>加分 +5</b>：突破轉換價＋站上 MA20（策略的進場確認訊號已出現）。</li>
<li><b>扣分 −${BLIND_BOX_PENALTY}</b>：任一未到期 CB 為「盲盒落空」且仍在冷卻期（發行 6–12 個月）。回測該區間平均落後等權大盤 6.8pp、8 個年度皆為負；滿 12 個月後證據轉弱，不再扣分。</li>
</ul>
<p>「轉換期已過」或「已轉換&gt;70%」代表本頁關注的事件已大幅消退，直接 0 分；「設質近零」（&lt;5% 且無月增）封頂 59 分。</p>
<h4>一家公司常常不只一檔 CB</h4>
<p>候選池裡約 <b>兩成公司有 2 檔以上</b>（最多的晟德有四檔），各檔的轉換價、餘額、轉換進度都不一樣。<b>點任一列可展開</b>，列出該公司所有轉換期未結束的 CB。表格主列顯示未到期且位置與進度最值得追蹤的一檔。</p>
<h4>欄位怎麼讀</h4>
<ul>
<li><b>vs轉換價</b>：負＝還在轉換價下（空間大、待證實），正＝已站上（劇本執行中）。終點參考：轉換價 × 1.3 的強贖線。</li>
<li><b>CB溢價%</b>：低＝CB 貼著平價走；<b>已轉換%</b>：高＝戲近尾聲。</li>
<li><span class="chip go">突破轉換價+MA20</span>＝價格趨勢確認；<span class="chip hot">轉換期未開始</span>＝CB 剛發行，先追蹤時程與條款。</li>
</ul>
<h4>時間軸（已回測）</h4>
<p>發行日以轉換起日往前推 3 個日曆月估算；到期日用轉換迄日（契約到期，不因強贖提前下櫃而改變）；保底日若已公告終止櫃檯買賣日則取較早者。階段依序為：未滿 3 個月「閉鎖期」、3–6 個月「盲盒期」、6–12 個月「冷卻期」、距到期 ≤12 個月「到期前一年」、其餘「滿一年後」；轉換迄日已過則為「已到期」。</p>
<ul>
<li><span class="chip hot">盲盒落空</span>（風險提示）：3–6 個月視窗已完整結束且日線涵蓋，最高收盤相對首日漲幅 &lt;${BLIND_BOX_MAX_RETURN_PCT}%，且沒有收盤達到現行轉換價（未取得歷史重設價）。回測顯示這類股票後續 6–12 個月平均落後等權大盤 6.8pp、8 個年度皆為負；僅在冷卻期扣 ${BLIND_BOX_PENALTY} 分，其餘階段不影響評分。</li>
<li><b>保底%</b>：待賣回用賣回價（缺價則不估算），其餘用面額 100，相對 CB 現價的報酬；補償金／賣回收益溢價未建模，不是年化報酬。<b>強贖線%</b>：股價達轉換價 130% 時，CB 轉換價值 130 相對 CB 現價的漲幅。</li>
<li><b>CBAS 權利金</b>：CB 價減債券保底現值，最低為 0（每 100 面額）；<b>名目槓桿</b>＝目前轉換價值 ÷權利金（未乘 delta，價外越深越高估）。JSON 另列強贖線時 (130−保底現值) ÷權利金的給付倍數，忽略剩餘時間價值；權利金 &lt;${CBAS_MIN_PREMIUM} 時槓桿與倍數不顯示。</li>
</ul>
<p>CBAS 為粗估：固定 2% 折現率、無信用利差／補償利息，券商實際報價會不同。「一年後啟動」「公司起手勢」兩個標記經回測後已移除（扣成本後淨超額為負），詳見 docs/cb-time-axis-backtest.md。階段與估值皆<b>不影響評分</b>。</p>
<p>此為候選池與優先排序，<b>不是買賣建議</b>；進場仍要等量價確認。資料：設質為月頻（每月中更新上月）、CB 看板日頻，本頁每日重新抓取。</p>
</div>
</details>
<div class="filters">
  <label><input type="checkbox" id="fLiquid" checked> 排除流動性不足（現股&lt;${out.thresholds.MIN_STOCK_LOTS}張 或 CB&lt;${out.thresholds.MIN_CB_UNITS}張）</label>
  <label><input type="checkbox" id="fWindow"> 只看轉換期內</label>
  <label><input type="checkbox" id="fP50"> 只看設質&gt;50%</label>
  <label><input type="checkbox" id="fBreak"> 只看突破轉換價+MA20</label>
  <label><input type="checkbox" id="fNoBlind"> 排除盲盒落空</label>
  <label><input type="checkbox" id="fAlive" checked> 隱藏已過期/已轉換&gt;70%</label>
</div>
<div class="count" id="count"></div>
<div class="tablebox"><table id="tbl">
<thead><tr>
<th data-k="score">評分</th>
<th data-k="code">代號</th><th data-k="name">名稱</th><th data-k="pledgeRatio">設質%</th><th data-k="newPledgeLots">月增(張)</th>
<th data-k="close">現價</th><th data-k="ma20">MA20</th><th data-k="avgLots">均量(張)</th>
<th data-k="convPrice">轉換價</th><th data-k="vsConv">vs轉換價</th><th data-k="premium">CB溢價%</th>
<th data-k="converted">已轉換%</th><th data-k="cbUnits">CB均量</th><th data-k="convEnd">轉換迄日</th><th data-k="stage">階段</th><th>旗標</th>
</tr></thead><tbody></tbody></table></div>
<script>
const ROWS=${JSON.stringify(rows)};
const fmt=(v,suf)=>v==null?"—":v+(suf||"");
const chipsFor=flags=>flags.map(fl=>{
  const c=fl==="突破轉換價+MA20"?"chip go":fl.indexOf("多CB")===0?"chip":fl==="轉換期未開始"||fl==="設質>50%"||fl==="盲盒落空"?"chip hot":"chip";
  return '<span class="'+c+'">'+fl+"</span>"}).join("");
const cls=v=>v==null?"":v>0?" class=pos":v<0?" class=neg":"";
let sortK="score",sortDir=-1;
function dead(r){return r.flags.includes("轉換期已過")||r.flags.includes("CB已轉換>70%")}
function render(){
  const f={liquid:fLiquid.checked,win:fWindow.checked,p50:fP50.checked,brk:fBreak.checked,noBlind:fNoBlind.checked,alive:fAlive.checked};
  let rs=ROWS.filter(r=>
    !(f.alive&&dead(r))&&
    !(f.liquid&&(r.flags.includes("現股量低")||r.flags.includes("CB量低")))&&
    !(f.win&&r.flags.includes("轉換期未開始"))&&
    !(f.p50&&!r.flags.includes("設質>50%"))&&
    !(f.brk&&!r.flags.includes("突破轉換價+MA20"))&&
    !(f.noBlind&&r.flags.includes("盲盒落空")));
  rs.sort((a,b)=>{const x=a[sortK],y=b[sortK];
    if(x==null&&y==null)return 0;if(x==null)return 1;if(y==null)return -1;
    return(x<y?-1:x>y?1:0)*sortDir});
  document.querySelector("#tbl tbody").innerHTML=rs.map((r,ri)=>{
    const url="https://tw.stock.yahoo.com/quote/"+r.code+(r.market==="twse"?".TW":".TWO");
    const chips=chipsFor(r.flags);
    const head="<tr class='parent' data-i='"+ri+"'><td><span class='tw'>▸</span> "+r.tier+" <b>"+r.score+"</b></td>"+
      "<td><a href='"+url+"' target='_blank'>"+r.code+"</a></td><td>"+r.name+
      "</td><td>"+fmt(r.pledgeRatio)+"</td><td"+cls(r.newPledgeLots)+">"+fmt(r.newPledgeLots)+
      "</td><td>"+fmt(r.close)+"</td><td>"+fmt(r.ma20)+"</td><td>"+fmt(r.avgLots)+
      "</td><td>"+fmt(r.convPrice)+"</td><td"+cls(r.vsConv)+">"+fmt(r.vsConv,"%")+"</td><td>"+fmt(r.premium)+
      "</td><td>"+fmt(r.converted)+"</td><td>"+fmt(r.cbUnits)+"</td><td>"+r.convEnd+"</td><td>"+r.stage+"</td><td>"+chips+"</td></tr>";
    // 子列：轉換期未結束的每一檔 CB 各一行。Yahoo 對台灣 CB 收錄不全（測過約半數查無），
    // 所以債券代號連到櫃買官方頁（一定有），另附 Yahoo 連結但標成次要。
    const subs=r.cbs.map(b=>{
      const tpex="https://www.tpex.org.tw/zh-tw/bond/info/statistics-cb/day.html";
      const y="https://tw.stock.yahoo.com/quote/"+b.code+".TWO";
      const state=b.win?"轉換中":"未開始("+b.start+")";
      return "<tr class='cbrow"+(b.win?"":" off")+"' data-p='"+ri+"' style='display:none'><td></td>"+
        "<td><a href='"+y+"' target='_blank' title='Yahoo（部分 CB 無資料）'>"+b.code+"</a></td>"+
        "<td class='bn'>"+b.name+"</td><td colspan='2' style='text-align:left'>"+state+"</td>"+
        "<td colspan='3' style='text-align:left'>餘額 "+fmt(b.out,"億")+"</td>"+
        "<td>"+fmt(b.cp)+"</td><td"+cls(b.vs)+">"+fmt(b.vs,"%")+"</td><td>"+fmt(b.prem)+
        "</td><td>"+fmt(b.conv)+"</td><td>"+fmt(b.units)+"</td><td>"+b.end+
        "</td><td>"+b.stage+"</td><td>保底 "+fmt(b.floorReturn,"%")+" / 強贖線 "+fmt(b.redeemUpside,"%")+
        "<br>CBAS 權利金 "+fmt(b.cbasPremium)+" / 名目槓桿 "+fmt(b.cbasLeverage,"x")+
        "<br>"+chipsFor(b.tags)+" <a href='"+tpex+"' target='_blank'>櫃買 ↗</a></td></tr>"}).join("");
    return head+subs}).join("");
  document.querySelectorAll("#tbl tr.parent").forEach(tr=>tr.onclick=e=>{
    if(e.target.tagName==="A")return; // 點代號連結時不要順便展開
    const i=tr.dataset.i,open=tr.classList.toggle("open");
    document.querySelectorAll("#tbl tr.cbrow[data-p='"+i+"']").forEach(s=>s.style.display=open?"":"none")});
  count.textContent="顯示 "+rs.length+" / "+ROWS.length+" 檔";
  document.querySelectorAll("#tbl th").forEach(th=>{
    const a=th.querySelector(".arr");if(a)a.remove();
    if(th.dataset.k===sortK)th.insertAdjacentHTML("beforeend"," <span class='arr'>"+(sortDir<0?"▼":"▲")+"</span>")});
}
document.querySelectorAll("#tbl th[data-k]").forEach(th=>th.onclick=()=>{
  const k=th.dataset.k;
  if(k===sortK)sortDir*=-1;else{sortK=k;sortDir=-1}
  render()});
document.querySelectorAll(".filters input").forEach(i=>i.onchange=render);
render();
</script>
</div></body></html>`;
}

function printSummary(out: any) {
  const rows = (out.candidates as Candidate[]).filter(
    (c) => !c.flags.includes("轉換期已過") && !c.flags.includes("CB已轉換>70%"),
  );
  console.log(`\n設質資料 ${out.pledgeMonth}｜CB 看板 ${out.boardDate}｜月增設質${out.hasMonthOverMonth ? "已可比較" : "＝基線月，暫無"}`);
  console.log("     評分 代號   名稱      設質%  月增(張) 現價    vs轉換價  CB溢價%  已轉換%  旗標");
  for (const c of rows.slice(0, 30)) {
    const b = pickMainBond(c.bonds); // 與評分、網頁用同一檔，否則數字對不起來
    console.log(
      [
        `${tierOf(c.score)}${String(c.score).padStart(4)}`,
        c.code.padEnd(6),
        c.name.padEnd(5, "　"),
        String(c.pledgeRatio).padStart(5),
        String(c.newPledgeLots ?? "—").padStart(7),
        String(c.close ?? "—").padStart(7),
        `${c.vsConversionPct ?? "—"}%`.padStart(8),
        `${b?.premiumPct ?? "—"}`.padStart(7),
        `${b?.convertedPct ?? "—"}`.padStart(7),
        " " + c.flags.join(","),
      ].join(" "),
    );
  }
  console.log(`（共 ${rows.length} 檔有效候選，完整資料在 data/cb-pledge-latest.json）`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
