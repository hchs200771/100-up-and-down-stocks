import { existsSync, readFileSync } from "node:fs";

type Event = [string, number | null];
export type Adjustments = { from: string; through: string; stocks: Record<string, Event[]> };
type Print = { code: string; close: number | null; change?: number; changeLabel?: string };
type Day = { date: string; rows: Print[]; seed?: boolean };

export function readAdjustments(path = "data/price-adjustments.json"): Adjustments | null {
  try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null; } catch { return null; }
}

export function calculateAdjustments(days: Iterable<Day>, refs: Record<string, Record<string, number>>, old?: Adjustments | null) {
  const out: Adjustments = old ? structuredClone(old) : { from: "", through: "", stocks: {} };
  const last = new Map<string, { date: string; close: number; count: number; carry: number }>();
  let prev = "";
  for (const { date, rows, seed } of days) {
    const official = refs[date] ?? {};
    for (const [code, ref] of Object.entries(official)) {
      const p = last.get(code);
      if (p) p.carry = ref;
    }
    for (const { code, close, change, changeLabel } of rows) {
      if (!close || close <= 0 || !/^\d{4}$/.test(code)) continue;
      const p = last.get(code);
      if (p && !seed) {
        const x = /^[XＸ]/.test(changeLabel ?? "");
        const ref = official[code] ?? (x ? (prev !== p.date ? p.carry : 0) : change == null ? 0 : close - change);
        const ratio = ref <= 0 || (p.count >= 5 && Math.abs(close / ref - 1) > .112) ? null : ref / p.close;
        if (ratio === null || Math.abs(ratio - 1) > .0001) (out.stocks[code] ??= []).push([date, ratio]);
      }
      last.set(code, { date, close, carry: close, count: (p?.count ?? 0) + 1 });
    }
    prev = date;
    out.from ||= date;
    out.through = date;
  }
  return out;
}

// 從今天往回調整，停牌日沿用前次成交價；斷點以前不參與本段統計。
export function adjustedSeries(dates: string[], raw: ArrayLike<number>, events: Event[] = [], end = dates.length - 1, start = 0) {
  const values: number[] = [];
  let scale = 1, j = events.length - 1;
  while (j >= 0 && events[j][0] > dates[end]) j--;
  for (let i = end; i >= start; i--) {
    while (j >= 0 && events[j][0] > dates[i]) {
      const k = events[j--][1];
      if (k == null) return values;
      scale *= k;
    }
    if (raw[i] > 0) {
      for (let n = i; n <= end && values[n] == null; n++) values[n] = raw[i] * scale;
    }
  }
  return values;
}
