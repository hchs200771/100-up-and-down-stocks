/**
 * Archive today's OTC and TAIEX 1-minute closes from MIS before they disappear.
 * Use the source trading date and only shared minutes; never forward-fill gaps.
 * Save complete sessions only, keeping raw volume strings without conversion.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const HISTORY = resolve("data/otc-intraday-history");
interface MisData {
  staticObj: { key: string };
  ohlcArray: { c: string; s: string; ts: string }[];
}
export interface Bar {
  time: string;
  otc: string;
  otc_volume: string;
  taiex: string;
  taiex_volume: string;
}
interface Metadata { rows: number; first: string; last: string }

export function parseAndMergeMis(otc: MisData, tse: MisData): { date: string; bars: Bar[] } | null {
  function dateOf(data: MisData): string {
    const match = /_(\d{4})(\d{2})(\d{2})$/.exec(data.staticObj.key);
    if (!match) throw new Error("Unexpected MIS trading date key");
    const date = `${match[1]}-${match[2]}-${match[3]}`;
    if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) throw new Error(`Invalid MIS date ${date}`);
    return date;
  }
  const date = dateOf(otc);
  if (date !== dateOf(tse)) return null;
  function minutes(data: MisData) {
    const result = new Map<string, { c: string; s: string }>();
    for (const { ts, c, s } of data.ohlcArray) {
      if (!/^([01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(ts)) throw new Error(`Invalid MIS time ${ts}`);
      if (![c, s].every(v => typeof v === "string" && /^\d+(\.\d+)?$/.test(v) && Number.isFinite(Number(v))) || Number(c) <= 0) throw new Error("Invalid MIS close/volume");
      result.set(`${ts.slice(0, 2)}:${ts.slice(2, 4)}`, { c, s });
    }
    return result;
  }
  const otcMinutes = minutes(otc), tseMinutes = minutes(tse);
  const bars: Bar[] = [];
  for (const [time, o] of [...otcMinutes].sort(([a], [b]) => a.localeCompare(b))) {
    const t = tseMinutes.get(time);
    if (t) bars.push({ time, otc: o.c, otc_volume: o.s, taiex: t.c, taiex_volume: t.s });
  }
  return { date, bars };
}

async function main() {
  const [otc, tse] = await Promise.all(["OTC", "TSE"].map(async market => {
    const res = await fetch(`https://mis.twse.com.tw/stock/data/mis_ohlc_${market}.txt`, {
      headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(90_000),
    });
    if (!res.ok) throw new Error(`${market}: HTTP ${res.status}`);
    return await res.json() as MisData;
  }));
  const merged = parseAndMergeMis(otc, tse);
  if (!merged) {
    console.warn(`[otc-intraday] warn: trading dates differ (${otc.staticObj.key}, ${tse.staticObj.key}); skipping`);
    return;
  }
  const { date, bars } = merged;
  const metadata: Metadata = { rows: bars.length, first: bars[0]?.time ?? "", last: bars.at(-1)?.time ?? "" };
  if (metadata.rows < 260 || metadata.last < "13:30") {
    console.warn(`[otc-intraday] warn: ${date}: incomplete session, rows=${metadata.rows}, last=${metadata.last}; skipping`);
    return;
  }
  const target = join(HISTORY, `${date}.csv`);
  if (existsSync(target) && readFileSync(target, "utf8").trim().split(/\r?\n/).length - 1 >= bars.length) {
    console.log(`[otc-intraday] ${date}: existing archive has at least ${bars.length} rows; unchanged`);
    return;
  }
  const indexPath = join(HISTORY, "index.json");
  // Do not replace a corrupt index with an empty one.
  const index: Record<string, Metadata> = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, "utf8")) : {};
  const content = "time,otc,otc_volume,taiex,taiex_volume\n" + bars.map(b => [b.time, b.otc, b.otc_volume, b.taiex, b.taiex_volume].join(",")).join("\n") + "\n";
  mkdirSync(HISTORY, { recursive: true });
  const staged = join(HISTORY, `.${date}.tmp`);
  writeFileSync(staged, content);
  renameSync(staged, target);
  index[date] = metadata;
  const stagedIndex = join(HISTORY, ".index.tmp");
  writeFileSync(stagedIndex, JSON.stringify(Object.fromEntries(Object.entries(index).sort(([a], [b]) => a.localeCompare(b))), null, 2) + "\n");
  renameSync(stagedIndex, indexPath);
  console.log(`[otc-intraday] ${date}: saved ${metadata.rows} rows, ${metadata.first}–${metadata.last}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.warn(`[otc-intraday] warn: ${error}`); process.exitCode = 1; });
}
