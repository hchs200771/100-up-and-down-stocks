/** 財報狗公開 sitemap 只用來找網址。法說內容由使用者的 Chrome 擷取後存入本機快取。 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const SITEMAP = "https://statementdog.com/earnings-calls/sitemap";
export const STATEMENTDOG_URL = /^https:\/\/statementdog\.com\/analysis\/([A-Za-z0-9]+)\/earnings-calls\/(\d+)$/;
export const STATEMENTDOG_DESCRIPTION = "財報狗法說整理（法說重點＋法人問答，第三方整理）";
export const ARTICLE_WAIT_STATUS = "等待財報狗／富果整理";
export const LEGACY_ARTICLE_WAIT_STATUS = "等待富果整理";
export const isArticleWaitStatus = (status: string) =>
  status === ARTICLE_WAIT_STATUS || status === LEGACY_ARTICLE_WAIT_STATUS;

export async function fetchStatementdogSitemap(): Promise<{ code: string; id: string; url: string; lastmod: string }[]> {
  try {
    const response = await fetch(SITEMAP, { signal: AbortSignal.timeout(20_000), redirect: "error" });
    if (!response.ok) return [];
    const entries = [];
    for (const [, entry] of (await response.text()).matchAll(/<url>([\s\S]*?)<\/url>/g)) {
      const url = entry.match(/<loc>([^<]+)<\/loc>/)?.[1].trim() ?? "";
      const match = STATEMENTDOG_URL.exec(url);
      if (!match) continue;
      entries.push({ code: match[1], id: match[2], url, lastmod: entry.match(/<lastmod>([^<]+)<\/lastmod>/)?.[1].trim() ?? "" });
    }
    return entries;
  } catch {
    return [];
  }
}

export const statementdogCachePath = (code: string, date: string) =>
  resolve("data/cache/investor-conf/statementdog", `${code}-${date}.json`);

export function readStatementdogCache(code: string, date: string): { text: string; url: string } | null {
  if (!/^[A-Za-z0-9]+$/.test(code) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  try {
    const { text, url } = JSON.parse(readFileSync(statementdogCachePath(code, date), "utf8"));
    if (typeof text !== "string" || text.replace(/\s/g, "").length < 500) return null;
    if (typeof url !== "string" || STATEMENTDOG_URL.exec(url)?.[1] !== code) return null;
    return { text: text.trim(), url };
  } catch {
    return null;
  }
}
