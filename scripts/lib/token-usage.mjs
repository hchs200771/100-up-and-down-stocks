// 每次模型呼叫記一行 token 用量到 data/logs/token-usage.jsonl，供依實際數字決定該省哪一段。
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const FILE = resolve(dirname(fileURLToPath(import.meta.url)), "../../data/logs/token-usage.jsonl");

export function usageRow(raw, label, model, at = new Date().toISOString()) {
  const r = JSON.parse(raw), u = r.usage ?? {};
  return { at, label, model, input: u.input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0, turns: r.num_turns ?? 0, costUsd: r.total_cost_usd ?? 0 };
}

/** 紀錄失敗不可影響報告。 */
export function logUsage(raw, label, model) {
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    appendFileSync(FILE, `${JSON.stringify(usageRow(raw, label, model))}\n`);
  } catch { /* 逾時或輸出不完整時沒有用量可記 */ }
}

// 用法：node scripts/lib/token-usage.mjs <label> <model> <claude JSON 輸出檔>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , label, model, file] = process.argv;
  try { logUsage(readFileSync(file, "utf8"), label, model); } catch { /* 沒有輸出檔 */ }
}
