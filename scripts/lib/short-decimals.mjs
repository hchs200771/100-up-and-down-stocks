// 送給 Claude 的文字，小數一律縮成最多 4 位：省 token，也避免長小數被防敏感資料 hook 誤認成信用卡號。
// 指令列用法：node scripts/lib/short-decimals.mjs <prompt 檔>（輸出到 stdout，不改原檔）
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** 只處理獨立的小數；網址、版本號、代號與整數原樣保留。 */
export const shortDecimals = (text) =>
  text.replace(/(?<![\w./=-])-?\d+\.\d{5,}(?:e[+-]?\d+)?(?![\w/]|\.\d)/gi, (raw) => String(Number(Number(raw).toFixed(4))));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(shortDecimals(readFileSync(process.argv[2], "utf8")));
}
