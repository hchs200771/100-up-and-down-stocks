import assert from "node:assert/strict";
import test from "node:test";
import { monthsBack, type RevenueSnapshot } from "../scripts/fetch-monthly-revenue";
import { createFactorCalc, screen } from "../scripts/lib/revenue-factors";

/** 單一公司的合成月報：rev(月份) 給營收，去年同月固定 100 萬（千元） */
function calc(target: string, rev: (month: string) => number) {
  const snaps = new Map<string, RevenueSnapshot>();
  for (let i = 0; i < 26; i++) {
    const month = monthsBack(target, i);
    snaps.set(month, { month, stocks: { "1234": { n: "測試", ind: "半導體業", rev: rev(month), prevY: 1_000_000, cum: 0, cumPrevY: 0 } } } as unknown as RevenueSnapshot);
  }
  const f = createFactorCalc(snaps, target).factorsFor("1234", snaps.get(target)!.stocks["1234"]);
  assert.ok(typeof f === "object");
  return f;
}

test("2 月的 24 月新高用 1、2 月平均，不拿合計去比單月", () => {
  const flat = calc("2026-02", () => 1_300_000);
  assert.equal(flat.highMonths, 0, "營收持平，合計是單月兩倍也不算新高");
  const strong = calc("2026-02", (m) => (m === "2026-01" ? 1_900_000 : m === "2026-02" ? 1_200_000 : 1_300_000));
  assert.equal(strong.highMonths, 24, "平均 155 萬高於先前單月 130 萬");
  assert.equal(screen(strong)?.tier, "核心");
});

test("1 月的連續成長用單月起算，不等 2 月公布", () => {
  const f = calc("2026-01", (m) => (m === "2026-01" ? 1_600_000 : 1_300_000));
  assert.ok(f.streak >= 3);
  assert.equal(screen(f)?.tier, "核心");
});

test("一般月份的定義不變：單月要高過前 23 個月", () => {
  assert.equal(calc("2026-08", (m) => (m === "2026-08" ? 1_400_000 : 1_300_000)).highMonths, 24);
  assert.equal(calc("2026-08", (m) => (m === "2025-09" ? 1_400_000 : 1_300_000)).highMonths, 0);
});
