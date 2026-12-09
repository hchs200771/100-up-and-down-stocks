import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export interface ReadyKolItem {
  id: string;
  publishedAt: string;
  postIds?: string[];
  deferred?: boolean;
  [key: string]: unknown;
}

export function selectKolSnapshot(items: ReadyKolItem[], seen: Record<string, string>, day: string, lookback = 7): ReadyKolItem[] {
  const cutoff = new Date(`${day}T00:00:00+08:00`).getTime() - lookback * 86400_000;
  const fresh = (id: string) => !seen[id] || seen[id] === day;
  return items.filter((it) => !it.deferred && Date.parse(it.publishedAt) >= cutoff
    && (it.postIds ? it.postIds.some(fresh) : fresh(it.id)));
}

export function readKolProgress(path: string): ReadyKolItem[] {
  try { return JSON.parse(readFileSync(path, "utf8")).items ?? []; } catch { return []; }
}

export function writeKolProgress(path: string, items: ReadyKolItem[]) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ generatedAt: new Date().toISOString(), items }, null, 2)}\n`);
  renameSync(tmp, path);
}

/** History files before this change have no date field; the filename is authoritative. */
export function latestKolHistory(dir: string, day: string): { date: string; overview: string; items: unknown[] } | null {
  if (!existsSync(dir)) return null;
  for (const file of readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.slice(0, 10) <= day).sort().reverse()) {
    try {
      const brief = JSON.parse(readFileSync(resolve(dir, file), "utf8"));
      if (Array.isArray(brief.items) && brief.items.length) return { ...brief, date: file.slice(0, 10) };
    } catch { /* Try the previous complete history. */ }
  }
  return null;
}
