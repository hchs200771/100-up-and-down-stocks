import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readKolProgress, selectKolSnapshot } from "./lib/kol-snapshot.ts";

const market = JSON.parse(readFileSync("data/market-latest.json", "utf8"));
let seen: Record<string, string> = {};
try { seen = JSON.parse(readFileSync("data/kol/seen.json", "utf8")); } catch { /* First run. */ }
const items = selectKolSnapshot(readKolProgress("data/tmp/kol-progress.json"), seen, market.tradingDate, Number(process.env.KOL_LOOKBACK_DAYS ?? 7));
mkdirSync("data/tmp", { recursive: true });
writeFileSync("data/tmp/kol-items.json", `${JSON.stringify({ tradingDate: market.tradingDate, generatedAt: new Date().toISOString(), items }, null, 2)}\n`);
console.log(`snapshot-kol: ${items.length} ready item(s), tradingDate=${market.tradingDate}`);
