import { readFileSync, writeFileSync } from "node:fs";
import { renderStrategyRedirect, renderStrongTracking } from "./lib/strong-tracking-page";

// 只讀本機快取，不重新取價或修改策略資料。
function read(path: string, fallback: any) {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error: any) { if (error.code === "ENOENT") return fallback; throw error; }
}
writeFileSync("data/strong-tracking.html", renderStrongTracking(
  read("data/new-high-scan-latest.json", null), read("data/pullback-scan-latest.json", null),
  read("data/new-high-scan-positions.json", []), read("data/pullback-scan-positions.json", []),
));
writeFileSync("data/new-high-scan.html", renderStrategyRedirect("new-high"));
writeFileSync("data/pullback-scan.html", renderStrategyRedirect("pullback"));
console.log("[strong-tracking] 已從快取產生合併頁及舊網址重新導向");
