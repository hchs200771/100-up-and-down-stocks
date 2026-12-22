/**
 * 規則檢查：中期分級「弱勢」的族群不能列為可介入。
 *
 * 族群強弱分級（tw-rrg-alerts.json 的 sectorStrength）是回測驗證過的，AI 的進場評分沒有。
 * 2026-12-21 首頁同時寫「半導體設備先避開」和「半導體設備可現在介入」，讀者無從判斷。
 * prompt 擋不住，所以在 finalizer 之後用規則改：降為「觀察不追」，並移到「需關注」。
 *
 * AI 原本的判斷留在 aiEntryAction，成績單仍然對 AI 的原始判斷打分（score-report.ts）。
 */
import { normalizeCategory, type Taxonomy } from "./taxonomy";

export interface TierRow {
  sector: string;
  short?: string;
  tier: string;
  members?: Array<[string, string, ...string[]]>;
}
export interface GuardGroup {
  category: string;
  stocks?: string[];
  entryAction?: string;
  aiEntryAction?: string;
  entryRationale?: string;
}
export interface GuardAnalysis {
  gainers?: GuardGroup[];
  playbook?: string;
}

const BUYABLE = new Set(["核心加碼", "標準持有"]);
export const DOWNGRADED = "觀察不追";
const NOTE = "中期分級弱勢，轉強前只觀察";
const codeOf = (stock: string): string | null => /\((\d{4,6}[A-Z]?)\)/.exec(stock)?.[1] ?? null;

/**
 * 找出族群對應的分級。先比名稱；報告的族群名每天會變（「二極體/功率半導體」對
 * 「功率半導體/二極體」），名稱對不上時看成分股：至少 2 檔、且占一半以上才算同一族群。
 */
export function tierOfGroup(group: Pick<GuardGroup, "category" | "stocks">, rows: TierRow[], taxonomy: Taxonomy): TierRow | null {
  const { canonical } = normalizeCategory(group.category, taxonomy);
  const byName = rows.find((r) => r.sector === group.category || r.sector === canonical);
  if (byName) return byName;
  const codes = (group.stocks ?? []).map(codeOf).filter((c): c is string => c !== null);
  let best: { row: TierRow; hits: number } | null = null;
  for (const row of rows) {
    const members = new Set((row.members ?? []).map((m) => m[0]));
    const hits = codes.filter((c) => members.has(c)).length;
    if (hits >= 2 && hits * 2 >= codes.length && hits > (best?.hits ?? 0)) best = { row, hits };
  }
  return best?.row ?? null;
}

const splitItems = (body: string): string[] =>
  body.replace(/。\s*$/, "").split("；").map((x) => x.trim()).filter((x) => x && x !== "今日無");

/** 直接修改傳入的 analysis；回傳改了哪些，供 log 使用。 */
export function enforceSectorTier(analysis: GuardAnalysis, rows: TierRow[], taxonomy: Taxonomy): string[] {
  const changes: string[] = [];
  const weak = new Set<string>();
  for (const group of analysis.gainers ?? []) {
    const row = tierOfGroup(group, rows, taxonomy);
    if (row?.tier !== "弱勢") continue;
    weak.add(group.category);
    if (!group.entryAction || !BUYABLE.has(group.entryAction)) continue;
    changes.push(`${group.category}：${group.entryAction} → ${DOWNGRADED}（${row.sector} 為弱勢）`);
    group.aiEntryAction ??= group.entryAction;
    group.entryAction = DOWNGRADED;
    group.entryRationale = `${NOTE}。${group.entryRationale ?? ""}`;
  }

  if (!analysis.playbook) return changes;
  const lines = analysis.playbook.split("\n");
  const at = (key: string) => lines.findIndex((l) => l.trim().startsWith(key));
  const buyAt = at("可現在介入");
  if (buyAt < 0) return changes;
  const isWeak = (item: string): boolean => {
    const name = item.split(/[，,（(：:]/)[0].trim();
    return weak.has(name) || tierOfGroup({ category: name, stocks: [] }, rows, taxonomy)?.tier === "弱勢";
  };
  const items = splitItems(lines[buyAt].trim().replace(/^可現在介入[：:]\s*/, ""));
  const moved = items.filter(isWeak);
  if (!moved.length) return changes;

  const kept = items.filter((x) => !isWeak(x));
  lines[buyAt] = `可現在介入：${kept.length ? `${kept.join("；")}。` : "今日無。"}`;
  const noted = moved.map((x) => {
    const cut = x.search(/[，,（(：:]/);
    return cut < 0 ? `${x}（${NOTE}）` : `${x.slice(0, cut)}（${NOTE}）${x.slice(cut)}`;
  });
  const watchAt = at("需關注");
  if (watchAt >= 0) {
    const watch = splitItems(lines[watchAt].trim().replace(/^需關注[：:]\s*/, ""));
    lines[watchAt] = `需關注：${[...watch, ...noted].join("；")}。`;
  } else {
    lines.splice(buyAt + 1, 0, `需關注：${noted.join("；")}。`);
  }
  analysis.playbook = lines.join("\n");
  for (const item of moved) changes.push(`操作建議：「${item.split(/[，,（(：:]/)[0]}」由可現在介入移到需關注`);
  return changes;
}
