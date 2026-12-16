/** 把 data/broker-scan/raw（gitignored）打包成可進版控的 data/broker-scan-archive/<stock>.json.gz，或反向展開。 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

type RawWeek = { stock: string; monday: string; friday: string; fetchedAt: string; host: string;
  branches: { code: string; hq: string; name: string; buy: number; sell: number; net: number }[] };
type ArchWeek = { monday: string; friday: string; fetchedAt: string; host: string; branches: [string, string, string, number, number][] };

const rawRoot = (base: string) => resolve(base, "raw");
const toArch = (w: RawWeek): ArchWeek => ({ monday: w.monday, friday: w.friday, fetchedAt: w.fetchedAt, host: w.host,
  branches: w.branches.map((b) => [b.code, b.hq, b.name, b.buy, b.sell]) });

export function pack(scanRoot = "data/broker-scan", archiveRoot = "data/broker-scan-archive") {
  if (!existsSync(rawRoot(scanRoot))) throw new Error(`找不到 ${rawRoot(scanRoot)}`);
  mkdirSync(resolve(archiveRoot), { recursive: true });
  let stocks = 0, weeks = 0;
  for (const stock of readdirSync(rawRoot(scanRoot))) {
    const file = resolve(archiveRoot, `${stock}.json.gz`);
    const byMonday = new Map<string, ArchWeek>();
    if (existsSync(file)) for (const w of (JSON.parse(gunzipSync(readFileSync(file)).toString("utf8")) as { weeks: ArchWeek[] }).weeks) byMonday.set(w.monday, w);
    const dir = resolve(rawRoot(scanRoot), stock);
    for (const f of readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n))) {
      const w = JSON.parse(readFileSync(resolve(dir, f), "utf8")) as RawWeek;
      byMonday.set(w.monday, toArch(w)); // raw 優先
    }
    const sorted = [...byMonday.values()].sort((a, b) => a.monday.localeCompare(b.monday));
    writeFileSync(file, gzipSync(JSON.stringify({ stock, weeks: sorted })));
    stocks++; weeks += sorted.length;
  }
  console.log(`[archive] pack：${stocks} 檔、${weeks} 週 → ${resolve(archiveRoot)}`);
}

export function unpack(scanRoot = "data/broker-scan", archiveRoot = "data/broker-scan-archive") {
  if (!existsSync(resolve(archiveRoot))) throw new Error(`找不到 ${resolve(archiveRoot)}`);
  let written = 0, skipped = 0, stocks = 0;
  for (const f of readdirSync(resolve(archiveRoot)).filter((n) => n.endsWith(".json.gz"))) {
    const { stock, weeks } = JSON.parse(gunzipSync(readFileSync(resolve(archiveRoot, f))).toString("utf8")) as { stock: string; weeks: ArchWeek[] };
    const dir = resolve(rawRoot(scanRoot), stock);
    mkdirSync(dir, { recursive: true });
    stocks++;
    for (const w of weeks) {
      const path = resolve(dir, `${w.monday}.json`);
      if (existsSync(path)) { skipped++; continue; }
      const week: RawWeek = { stock, monday: w.monday, friday: w.friday, fetchedAt: w.fetchedAt, host: w.host,
        branches: w.branches.map(([code, hq, name, buy, sell]) => ({ code, hq, name, buy, sell, net: buy - sell })) };
      writeFileSync(path, JSON.stringify(week, null, 2));
      written++;
    }
  }
  console.log(`[archive] unpack：${stocks} 檔，寫入 ${written} 週，略過已存在 ${skipped} 週`);
}

const [cmd, scanRoot, archiveRoot] = process.argv.slice(2);
if (cmd === "pack") pack(scanRoot, archiveRoot);
else if (cmd === "unpack") unpack(scanRoot, archiveRoot);
else { console.error("用法: npx tsx scripts/broker-scan-archive.ts pack|unpack [scanRoot] [archiveRoot]"); process.exitCode = 1; }
