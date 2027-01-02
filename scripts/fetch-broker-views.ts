#!/usr/bin/env npx tsx
/**
 * 券商觀點子頁。每天抓一次公開 CSV，欄位用規則解析；新增的幾則論點交給 Claude 改寫成短重點。解析與授權考量見 lib/broker-views.ts。
 *
 * 寫：data/broker-views-history/<YYYY-MM>.json — 逐月累積；來源改過舊資料就更新，來源刪掉的仍保留
 *     data/broker-views-latest.json、data/broker-views.html（發佈成 /broker-views.html）
 * 用法：npx tsx scripts/fetch-broker-views.ts [--file reports.csv] [--no-llm]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { claudeBatches } from "./lib/claude-batch";
import { digestPrompt, digestSchema, parseBrokerViews, renderBrokerViewsPage, type BrokerView, type BrokerViewsLatest } from "./lib/broker-views";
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
const { items, skipped, notes } = parseBrokerViews(csv, twDate(new Date()));
if (!items.length) throw new Error("券商觀點沒有解析到任何資料，保留上次結果");

mkdirSync(DIR, { recursive: true });
const months = new Map<string, Map<string, BrokerView>>();
for (const f of readdirSync(DIR).filter(f => /^\d{4}-\d{2}\.json$/.test(f)))
  months.set(f.slice(0, 7), new Map((JSON.parse(readFileSync(resolve(DIR, f), "utf8")) as BrokerView[]).map(v => [v.key, v])));
const hash = (key: string) => createHash("sha1").update(notes.get(key) ?? "").digest("hex").slice(0, 8);
let added = 0, changed = 0;
for (const v of items) {
  const m = v.date.slice(0, 7);
  if (!months.has(m)) months.set(m, new Map());
  const old = months.get(m)!.get(v.key);
  if (old?.digest?.of === hash(v.key)) v.digest = old.digest;
  if (!old) added++; else if (JSON.stringify(old) !== JSON.stringify(v)) changed++;
  months.get(m)!.set(v.key, v);
}
// 論點只送還沒改寫過、或原文有更正的；失敗的不寫入，下次自動補
const todo = process.argv.includes("--no-llm") ? [] : items.filter(v => !v.digest);
const plain = (key: string) => notes.get(key)!.replace(/https?:\/\/\S+/g, "");
type Digest = NonNullable<BrokerView["digest"]> & { id: string };
const done = await claudeBatches<Digest>(todo.map(v => `${v.date} ${v.name}：${plain(v.key)}`), 20, digestSchema, digestPrompt, "broker-views");
for (const [i, { points, risk, eps, pe }] of done) todo[i].digest = { of: hash(todo[i].key), points, risk, eps, pe };

for (const [m, rows] of months) {
  const path = resolve(DIR, `${m}.json`), json = JSON.stringify([...rows.values()], null, 1) + "\n";
  if (!existsSync(path) || readFileSync(path, "utf8") !== json) writeFileSync(path, json);
}
// 頁面只放最近半年，避免越來越大
const from = twDate(new Date(Date.now() - 183 * 86_400_000));
const all = [...months].sort(([a], [b]) => a.localeCompare(b)).flatMap(([, rows]) => [...rows.values()]).filter(v => v.date >= from);
const through = all.reduce((d, v) => v.date > d ? v.date : d, "");
const market = JSON.parse(readFileSync(resolve("data/market-latest.json"), "utf8")) as { closeMap: Record<string, number>; tradingDate: string };
const latest: BrokerViewsLatest = { generatedAt: twIso(new Date()), source: SOURCE, through, skipped, items: all };
writeFileSync(resolve("data/broker-views-latest.json"), JSON.stringify(latest, null, 1) + "\n");
writeFileSync(resolve("data/broker-views.html"), renderBrokerViewsPage(latest, market.closeMap, market.tradingDate));
console.log(`[broker-views] ${all.length} 則，資料到 ${through}；新增 ${added}、更正 ${changed}、格式不對略過 ${skipped}；重點改寫 ${done.size}/${todo.length}`);
