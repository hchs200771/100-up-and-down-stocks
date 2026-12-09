#!/usr/bin/env npx tsx
/** 手動執行；所有名稱都有有效對照後，才寫回歷史資料。 */
import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { INDUSTRY_GROUPS, type IndustryGroup } from "./lib/investor-conf-industries";
import type { ConfResult } from "./fetch-investor-conferences";

function main() {
  const mapping = JSON.parse(readFileSync(resolve("scripts/lib/investor-conf-industry-map.json"), "utf8")) as Record<string, string>;
  const historyDir = resolve("data/investor-conf-history");
  const groups = new Set<string>(INDUSTRY_GROUPS);
  const counts = new Map<IndustryGroup, number>(INDUSTRY_GROUPS.map((group) => [group, 0]));
  const missing = new Set<string>();
  const pending: { file: string; history: Record<string, ConfResult> }[] = [];

  for (const name of readdirSync(historyDir).filter((name) => name.endsWith(".json")).sort()) {
    const file = resolve(historyDir, name);
    const history = JSON.parse(readFileSync(file, "utf8")) as Record<string, ConfResult>;
    let changed = false;
    for (const item of Object.values(history)) {
      const analysis = item.analysis;
      if (!analysis) continue;
      const old = analysis.industry ?? "";
      if (!groups.has(old)) {
        const target = Object.hasOwn(mapping, old) ? mapping[old] : undefined;
        if (!target || !groups.has(target)) {
          missing.add(old);
          continue;
        }
        analysis.subIndustry ??= old;
        analysis.industry = target;
        changed = true;
      }
      const group = analysis.industry as IndustryGroup;
      counts.set(group, counts.get(group)! + 1);
    }
    if (changed) pending.push({ file, history });
  }

  if (missing.size) {
    console.error("以下舊名稱缺少有效的大類對照，未寫入任何檔案：");
    for (const name of [...missing].sort()) console.error(`- ${JSON.stringify(name)}`);
    process.exitCode = 1;
    return;
  }

  for (const { file, history } of pending) {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(history, null, 1));
    renameSync(tmp, file);
  }
  console.log(`已更新 ${pending.length} 個歷史檔案`);
  for (const group of INDUSTRY_GROUPS) console.log(`${group}：${counts.get(group)} 場`);
}

main();
