/** 將 Chrome 擷取的 {url,title,text} JSON 從 stdin 或指定檔案存入本機快取。 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { STATEMENTDOG_URL, statementdogCachePath } from "./lib/investor-conf-statementdog";

try {
  const { url, title, text } = JSON.parse(readFileSync(process.argv[2] ?? 0, "utf8"));
  if (typeof url !== "string" || typeof title !== "string" || typeof text !== "string") {
    throw new Error("輸入須包含字串欄位 url、title、text");
  }
  const code = title.match(/[（(]([A-Za-z0-9]+)[)）]/)?.[1];
  const parts = title.match(/(?:^|[（(\s])(\d{4})\/(\d{1,2})\/(\d{1,2})(?=[)）\s｜|]|$)/);
  if (!code || !parts) throw new Error("標題須包含 (代號) 與（YYYY/MM/DD）");
  const date = `${parts[1]}-${parts[2].padStart(2, "0")}-${parts[3].padStart(2, "0")}`;
  const day = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) throw new Error("標題日期無效");
  if (STATEMENTDOG_URL.exec(url)?.[1] !== code) throw new Error("財報狗網址與標題代號不符");

  const path = statementdogCachePath(code, date);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ url, title, date, capturedAt: new Date().toISOString(), text }, null, 2));
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
  console.log(path);
} catch (error) {
  console.error(`[statementdog] ${(error as Error).message}`);
  process.exitCode = 1;
}
