#!/usr/bin/env npx tsx
/**
 * 季營收展望子頁：每週用 Claude 整理新的法說會說法，月營收對帳則每次執行都更新。
 *
 * 讀：data/investor-conf-history/、data/revenue-history/
 * 寫：data/revenue-outlook-history/<季>.json — 每場法說的判斷，做過的不重做
 *     data/revenue-outlook.html（發佈成 /revenue-outlook.html）
 * 用法：npx tsx scripts/build-revenue-outlook.ts [--force] [--render-only]
 *   距離上次整理不到 7 天就只更新對帳；--force 立刻整理，--render-only 完全不呼叫 Claude
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { adjustedSeries, readAdjustments } from "./lib/price-adjust";
import { claudeBatches } from "./lib/claude-batch";
import { hasGuidance, outlookPrompt, outlookQuarter, outlookSchema, outlookTrack, renderRevenueOutlookPage, sinceOf, sourceText, type ConfSession, type Outlook, type OutlookFile } from "./lib/revenue-outlook";
import { twDate, twIso } from "./lib/time";

const json = (path: string) => JSON.parse(readFileSync(resolve(path), "utf8"));
const now = new Date(), quarter = outlookQuarter(twDate(now)), since = sinceOf(quarter), DIR = "data/revenue-outlook-history", path = resolve(DIR, `${quarter}.json`);
const sessions = readdirSync(resolve("data/investor-conf-history")).filter(f => /^\d{4}-\d{2}\.json$/.test(f) && f.slice(0, 7) >= since.slice(0, 7)).sort()
  .flatMap(f => Object.values(json(`data/investor-conf-history/${f}`)) as ConfSession[]).filter(s => s.analysis && s.date >= since);
const file: OutlookFile = existsSync(path) ? json(path) : { quarter, classifiedAt: "", items: [] };

const due = process.argv.includes("--force") || !file.classifiedAt || now.getTime() - Date.parse(file.classifiedAt) >= 6.5 * 86_400_000;
if (due && !process.argv.includes("--render-only")) {
  const hash = (s: ConfSession) => createHash("sha1").update(sourceText(s)).digest("hex").slice(0, 8);
  const kept = new Map(file.items.map(i => [i.key, i]));
  const todo = sessions.filter(hasGuidance).filter(s => kept.get(s.key)?.of !== hash(s));
  const done = await claudeBatches<Outlook & { id: string }>(todo.map(sourceText), 20, outlookSchema, outlookPrompt(quarter), "revenue-outlook");
  for (const [i, { call, driver, claim, timing, caveat }] of done) {
    const s = todo[i], fugle = JSON.stringify(s.analysis).match(/https:\/\/blog\.fugle\.tw\/post\/[\w-]+/)?.[0] ?? null;
    kept.set(s.key, { key: s.key, code: s.code, name: s.name, date: s.date, industry: s.analysis!.industry, evidence: s.analysis!.evidence, fugle, of: hash(s), seen: kept.get(s.key)?.call === call ? kept.get(s.key)!.seen : twDate(now), call, driver, claim, timing, caveat });
  }
  if (todo.length && !done.size) throw new Error("季營收展望這次全部失敗，保留上次結果");
  file.items = [...kept.values()].sort((a, b) => a.key.localeCompare(b.key));
  // 有超過一成沒拿到結果就不算整理完，明天接著補
  if (done.size >= todo.length * 0.9) file.classifiedAt = twIso(now);
  mkdirSync(resolve(DIR), { recursive: true });
  writeFileSync(path, JSON.stringify(file, null, 1) + "\n");
  console.log(`[revenue-outlook] ${quarter} 整理 ${done.size}/${todo.length} 場`);
}
const months = readdirSync(resolve("data/revenue-history")).filter(f => /^\d{4}-\d{2}\.json$/.test(f)).sort().slice(-16).map(f => json(`data/revenue-history/${f}`));
/** 從開始記錄那天起的還原股價；檔案不多，每次重算 */
function trackOf() {
  const since = file.items.reduce((d, i) => i.seen < d ? i.seen : d, twDate(now));
  const days = readdirSync(resolve("data/price-history")).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map(f => f.slice(0, 10)).filter(d => d > since).sort();
  const raw: Record<string, number[]> = {}, adj = readAdjustments();
  days.forEach((d, i) => { for (const [c, p] of Object.entries<number>(json(`data/price-history/${d}.json`))) if (/^[1-9]\d{3}$/.test(c) && !c.startsWith("91") && p > 0) (raw[c] ??= [])[i] = p; });
  const ret = (c: string, start: number, end: number) => {
    if (!raw[c]?.[start] || !raw[c][end]) return null;
    const a = adjustedSeries(days, raw[c], adj?.stocks[c], end, start);
    return a[start] ? (a[end] / a[start] - 1) * 100 : null;
  };
  const cache = new Map<string, number>(), market = (start: number, end: number) => {
    const k = `${start}-${end}`;
    if (!cache.has(k)) { const r = Object.keys(raw).flatMap(c => ret(c, start, end) ?? []); cache.set(k, r.reduce((s, x) => s + x, 0) / r.length); }
    return cache.get(k)!;
  };
  return { since, track: outlookTrack(file.items, days, ret, market) };
}
if (!file.items.length) throw new Error("季營收展望還沒有任何資料");
const { since: trackSince, track } = trackOf();
writeFileSync(resolve("data/revenue-outlook.html"), renderRevenueOutlookPage({ ...file, classifiedAt: file.classifiedAt || twIso(now) }, months, sessions.length, track, trackSince));
console.log(`[revenue-outlook] ${quarter} 頁面已更新，${sessions.length} 場法說、${file.items.filter(i => i.call === "up").length} 場說會更好`);
