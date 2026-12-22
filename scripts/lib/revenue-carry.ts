/**
 * 月初的營收名單：逐家公司取「最新已公布」的月份。
 *
 * 每月 1～10 日公司陸續公布，第一家報出新月份時，最新名單只剩寥寥幾檔，其他公司明明
 * 還有上個月的有效資料卻全部消失，長線榜因此變空（2026-11-02、11-03、12-01 都是 0 檔）。
 *
 * 規則：已公布新月份的公司只看新月份，**沒通過門檻就是沒通過**，不能拿上個月的成績補；
 * 還沒公布的公司才沿用上個月的結果。
 */
export interface RevenueList<E extends { code: string }> {
  month: string;
  entries?: E[];
}

export function carryRevenueEntries<E extends { code: string }>(
  latest: RevenueList<E>,
  previous: RevenueList<E> | null,
  /** 已公布 latest.month 的全部公司，含沒通過門檻的 */
  published: ReadonlySet<string>,
): Array<{ entry: E; month: string; carried: boolean }> {
  const out = (latest.entries ?? []).map((entry) => ({ entry, month: latest.month, carried: false }));
  if (!previous || !(previous.month < latest.month)) return out;
  const seen = new Set(out.map((x) => x.entry.code));
  for (const entry of previous.entries ?? []) {
    if (published.has(entry.code) || seen.has(entry.code)) continue;
    out.push({ entry, month: previous.month, carried: true });
  }
  return out;
}

/** 兩個 YYYY-MM（或 YYYY-MM-DD）相差幾個月 */
export function monthsApart(later: string, earlier: string): number {
  return (+later.slice(0, 4) * 12 + +later.slice(5, 7)) - (+earlier.slice(0, 4) * 12 + +earlier.slice(5, 7));
}
