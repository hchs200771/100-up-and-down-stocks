import { renderFuturesBadge, type FuturesMeta } from "./futures-badge.ts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

type Row = { code?: string; name?: string; pct?: number; close?: number; amount?: string | number; flags?: { lowLiquidity?: boolean } };
type Candidate = { code: string; name: string; amount: number; reason: string; trigger: string; invalid: string };
const read = <T>(path: string): T | null => {
  try { return JSON.parse(readFileSync(resolve(process.cwd(), path), "utf8")) as T; } catch { return null; }
};
const validDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const fmt = (n: number) => Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");

/** Render a cautious, date-bounded watchlist; this is not an entry signal. */
export function reversalPool(date: string, includeFutures = false) {
  if (!validDate(date)) return null;
  const market = read<{ tradingDate?: string; gainers?: Row[]; losers?: Row[]; stockMap?: Record<string, { futures?: FuturesMeta; pct?:string; amount?:number; name?:string; flags?:Row["flags"] }>; closeMap?: Record<string, number> }>("data/market-latest.json");
  const history = read<Array<{ date: string }>>("data/market-history.json") ?? [];
  const dates = [...new Set(history.map(x => x.date).filter(d => validDate(d) && d < date))].sort().slice(-5);
  const priorDays = dates.map(d => read<Record<string, number>>(`data/price-history/${d}.json`));
  if (market?.tradingDate !== date || priorDays.length < 5 || priorDays.some(day => !day)
      || !Array.isArray(market.gainers) || !Array.isArray(market.losers)) return null;

  const build = (rows: Row[], long: boolean): Candidate[] => {
    const out: Candidate[] = [];
    for (const r of rows) {
      const code = String(r.code ?? "");
      const close = market.closeMap?.[code] ?? r.close;
      const amount = Number(r.amount);
      const pct = r.pct;
      if (!/^\d{4,6}$/.test(code) || !Number.isFinite(close) || !(close > 0) ||
          !Number.isFinite(amount) || amount < 50_000_000 || r.flags?.lowLiquidity ||
          !Number.isFinite(pct) || Math.abs(pct) >= 8 || (long ? pct <= 0 : pct >= 0)) continue;

      // 區間不含今天，避免把當日收盤直接當成支撐或壓力。
      const prior = priorDays.map(day => day[code]);
      if (!prior.every(price => Number.isFinite(price) && price > 0)) continue;
      const yesterday = prior[4];
      const low = Math.min(...prior), high = Math.max(...prior);
      const move = (yesterday / prior[0] - 1) * 100;
      if (long ? move > -1.5 || yesterday > low * 1.015 || close <= yesterday
               : move < 1.5 || yesterday < high * 0.985 || close >= yesterday) continue;

      out.push({ code, name: r.name ?? code, amount,
        reason: `前 5 日首尾 ${fmt(move)}%，今日 ${pct > 0 ? "+" : ""}${fmt(pct)}%，收 ${fmt(close)} 元`,
        trigger: long ? `再測 ${fmt(low)} 元守穩後轉強` : `再彈至 ${fmt(high)} 元遇壓轉弱`,
        invalid: long ? `收盤跌破 ${fmt(low)} 元` : `收盤站上 ${fmt(high)} 元`,
      });
    }
    return out.sort((a, b) => b.amount - a.amount).slice(0, 3);
  };
  const longs = build(market.gainers, true);
  const extra = includeFutures ? Object.entries(market.stockMap ?? {})
    .filter(([code, s])=>s.futures && !market.losers.some(r=>r.code===code))
    .map(([code,s])=>({...s,code,pct:parseFloat(s.pct??"")})) : [];
  const shorts = build([...market.losers,...extra], false);
  return {longs, shorts, market};
}

export function renderDecisionCandidates(date: string): string {
  if (!validDate(date)) return `<section class="decision-candidates"><h2>多空觀察名單</h2><p>日期格式錯誤，略過。</p></section>`;
  const result = reversalPool(date);
  if (!result) return "";
  const {longs, shorts, market} = result;
  const card = (c: Candidate) => `<article><b>${esc(c.name)}（${c.code}）</b>${renderFuturesBadge(market.stockMap?.[c.code], "個股期")}<small>${c.reason}</small>等待：${c.trigger}<br>失效：${c.invalid}</article>`;
  const label = (xs: Candidate[]) => xs.length ? xs.map(card).join("") : "<p>目前沒有符合條件的名單。</p>";
  return `<section class="decision-candidates"><style>.decision-candidates{font-size:14px;margin:12px 0}.decision-candidates h2{font-size:17px}.decision-candidates article{margin-bottom:6px}.decision-candidates .dc-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.decision-candidates article{border:1px solid #ddd;border-radius:8px;padding:10px}.decision-candidates article small{display:block;color:#666}@media(max-width:640px){.decision-candidates{font-size:14px;margin:12px 0}.decision-candidates h2{font-size:17px}.decision-candidates article{margin-bottom:6px}.decision-candidates .dc-grid{grid-template-columns:1fr}}</style><h2>多空觀察名單｜${date}</h2><div class="note">這是價格反轉初篩，未綜合盤勢與籌碼，入榜不代表可進場。個股期標記顯示級距與原始保證金比例。觀察條件尚未回測，現股券源未核實。<details><summary>如何篩選多空候選</summary>從漲跌幅榜篩出前 5 日首尾跌／漲至少 1.5%、昨收距同期收盤低／高點 1.5% 內，今天反向上漲／下跌且幅度未達 8% 的股票。以未還原收盤價計算，需另核對除權息。排除低流動性及成交未達 5,000 萬元者，按成交額各列最多 3 檔。</details></div><div class="dc-grid"><div><h3>偏多觀察</h3>${label(longs)}</div><div><h3>偏空觀察</h3>${label(shorts)}</div></div></section>`;
}
function esc(s: string): string { return s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!)); }
