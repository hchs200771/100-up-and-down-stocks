import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readKolProgress, selectKolSnapshot } from "./lib/kol-snapshot.ts";
import { buildKolBriefInput } from "./lib/kol-brief-input.ts";

const briefInputPath = "data/tmp/kol-brief-input.json";
// Invalidate the previous input even if snapshot creation fails.
rmSync(briefInputPath, { force: true });
const marketText = readFileSync("data/market-latest.json", "utf8");
const market = JSON.parse(marketText);
let seen: Record<string, string> = {};
try { seen = JSON.parse(readFileSync("data/kol/seen.json", "utf8")); } catch { /* First run. */ }
const items = selectKolSnapshot(readKolProgress("data/tmp/kol-progress.json"), seen, market.tradingDate, Number(process.env.KOL_LOOKBACK_DAYS ?? 7));
mkdirSync("data/tmp", { recursive: true });
const snapshot = { tradingDate: market.tradingDate, generatedAt: new Date().toISOString(), items };
const snapshotText = `${JSON.stringify(snapshot, null, 2)}\n`;
writeFileSync("data/tmp/kol-items.json", snapshotText);
console.log(`snapshot-kol: ${items.length} ready item(s), tradingDate=${market.tradingDate}`);
if (process.env.KOL_BRIEF_COMPACT !== "0") {
  try {
    const input = buildKolBriefInput(snapshot, market, "data/kol/history");
    const result = `${JSON.stringify(input)}\n`;
    writeFileSync(briefInputPath, result);
    const transcripts = snapshot.items.filter(item => item.basis === "transcript" && typeof item.text === "string");
    const originalChars = transcripts.reduce((sum, item) => sum + (item.text as string).length, 0);
    const compactChars = input.items.filter(item => item.basis === "transcript" && typeof item.text === "string").reduce((sum, item) => sum + (item.text as string).length, 0);
    console.log(`snapshot-kol: transcript ${originalChars} -> ${compactChars} characters; ${input.items.filter(item => item.textCompacted).length} compacted`);
    const before = Buffer.byteLength(snapshotText) + Buffer.byteLength(marketText);
    const after = Buffer.byteLength(result);
    console.log(`snapshot-kol: compact input ${after} bytes vs snapshot+market ${before} bytes (${(100 * (1 - after / before)).toFixed(1)}% saved; history excluded from baseline)`);
  } catch (error) {
    rmSync(briefInputPath, { force: true });
    console.warn(`snapshot-kol: compact input failed; use original files: ${error}`);
  }
}
