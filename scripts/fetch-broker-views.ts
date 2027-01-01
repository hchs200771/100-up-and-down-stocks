#!/usr/bin/env npx tsx
/**
 * 券商觀點子頁。每天抓一次公開 CSV，純規則、零 LLM。解析與授權考量見 lib/broker-views.ts。
 *
 * 寫：data/broker-views-history/<YYYY-MM>.json — 逐月累積；來源改過舊資料就更新，來源刪掉的仍保留
 *     data/broker-views-latest.json、data/broker-views.html（發佈成 /broker-views.html）
 * 用法：npx tsx scripts/fetch-broker-views.ts [--file reports.csv]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseBrokerViews, renderBrokerViewsPage, type BrokerView, type BrokerViewsLatest } from "./lib/broker-views";
import { twDate, twIso } from "./lib/time";

const SOURCE = "https://daily-tw.up.railway.app/reports.csv";
const DIR = resolve("data/broker-views-history");

async function download(): Promise<string> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(SOURCE, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) { last = e; await new Promise(r => setTimeout(r, 2000 * (i + 1))); }
  }
  throw last;
}

const file = process.argv.indexOf("--file");
const csv = file > 0 ? readFileSync(process.argv[file + 1], "utf8") : await download();
const { items, skipped } = parseBrokerViews(csv, twDate(new Date()));
if (!items.length) throw new Error("券商觀點沒有解析到任何資料，保留上次結果");

mkdirSync(DIR, { recursive: true });
const months = new Map<string, Map<string, BrokerView>>();
for (const f of readdirSync(DIR).filter(f => /^\d{4}-\d{2}\.json$/.test(f)))
  months.set(f.slice(0, 7), new Map((JSON.parse(readFileSync(resolve(DIR, f), "utf8")) as BrokerView[]).map(v => [v.key, v])));
let added = 0, changed = 0;
for (const v of items) {
  const m = v.date.slice(0, 7);
  if (!months.has(m)) months.set(m, new Map());
  const old = months.get(m)!.get(v.key);
  if (!old) added++; else if (JSON.stringify(old) !== JSON.stringify(v)) changed++;
  months.get(m)!.set(v.key, v);
}
for (const [m, rows] of months) {
  const path = resolve(DIR, `${m}.json`), json = JSON.stringify([...rows.values()], null, 1) + "\n";
  if (!existsSync(path) || readFileSync(path, "utf8") !== json) writeFileSync(path, json);
}
// 頁面只放最近半年，避免越來越大
const from = twDate(new Date(Date.now() - 183 * 86_400_000));
const all = [...months].sort(([a], [b]) => a.localeCompare(b)).flatMap(([, rows]) => [...rows.values()]).filter(v => v.date >= from);
const through = all.reduce((d, v) => v.date > d ? v.date : d, "");
const latest: BrokerViewsLatest = { generatedAt: twIso(new Date()), source: SOURCE, through, skipped, items: all };
writeFileSync(resolve("data/broker-views-latest.json"), JSON.stringify(latest, null, 1) + "\n");
writeFileSync(resolve("data/broker-views.html"), renderBrokerViewsPage(latest));
console.log(`[broker-views] ${all.length} 則，資料到 ${through}；新增 ${added}、更正 ${changed}、格式不對略過 ${skipped}`);
