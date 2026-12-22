#!/usr/bin/env npx tsx
/**
 * finalizer 完成後、選股池與網站產生前執行：弱勢族群不得列為可介入（lib/sector-tier-guard.ts）。
 *
 * 用法：npx tsx scripts/enforce-sector-tier.ts [analysis.json] [tw-rrg-alerts.json]
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { enforceSectorTier, type GuardAnalysis, type TierRow } from "./lib/sector-tier-guard";
import { loadTaxonomy, type Taxonomy } from "./lib/taxonomy";

const analysisPath = resolve(process.argv[2] ?? "data/analysis-latest.json");
const rrgPath = resolve(process.argv[3] ?? "data/tw-rrg-alerts.json");
const taxonomyPath = resolve("data/taxonomy.json");

const analysis = JSON.parse(readFileSync(analysisPath, "utf8")) as GuardAnalysis & { date?: string };
const rrg = existsSync(rrgPath)
  ? JSON.parse(readFileSync(rrgPath, "utf8")) as { asOf?: string; sectorStrength?: TierRow[] } : null;

if (!rrg?.sectorStrength?.length) {
  console.warn("[warn] 沒有族群強弱分級，略過弱勢族群檢查");
} else if (rrg.asOf !== analysis.date) {
  console.warn(`[warn] 族群分級日期 ${rrg.asOf ?? "—"} 與分析 ${analysis.date ?? "—"} 不同，略過弱勢族群檢查`);
} else {
  const taxonomy: Taxonomy = existsSync(taxonomyPath) ? loadTaxonomy(taxonomyPath) : { categories: [] };
  const changes = enforceSectorTier(analysis, rrg.sectorStrength, taxonomy);
  if (changes.length) writeFileSync(analysisPath, `${JSON.stringify(analysis, null, 2)}\n`, "utf8");
  console.log(changes.length ? `[ok] 弱勢族群檢查改了 ${changes.length} 處：\n  - ${changes.join("\n  - ")}` : "[ok] 弱勢族群檢查：沒有矛盾");
}
