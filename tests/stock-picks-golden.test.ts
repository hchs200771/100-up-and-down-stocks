/**
 * 選股池 golden test：固定的合成輸入 → 整份輸出逐欄比對。
 *
 * 失敗代表選股結果變了。不是故意的就去修程式；是故意改規則，就重產基準並在 PR 裡看 diff：
 *   UPDATE_GOLDEN=1 node --import tsx --test tests/stock-picks-golden.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { TRADING_DATE, writeStockPicksInput } from "./fixtures/stock-picks-input.ts";

const GOLDEN = resolve("tests/fixtures/stock-picks-golden.json");
const SCRIPT = resolve("scripts/build-stock-picks.ts");
const TSX = import.meta.resolve("tsx");

function build(options?: { days: number }) {
  const root = mkdtempSync(join(tmpdir(), "stock-picks-"));
  try {
    writeStockPicksInput(root, options);
    execFileSync(process.execPath, ["--import", TSX, SCRIPT], { cwd: root, stdio: "pipe" });
    const read = (path: string) => {
      const full = join(root, "data", path);
      return existsSync(full) ? JSON.parse(readFileSync(full, "utf8")) : null;
    };
    const { generatedAt, ...picks } = read("stock-picks-latest.json");
    assert.ok(generatedAt);
    return { picks, history: read(`stock-picks-history/${TRADING_DATE}.json`), v2: read(`stock-picks-v2-history/${TRADING_DATE}.json`) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("選股池輸出與基準完全一致", () => {
  const { picks, history, v2 } = build();
  assert.equal(picks.long.length, 10);
  assert.equal(picks.short.length, 10);
  assert.ok(history);
  const actual = { picks, v2 };
  if (process.env.UPDATE_GOLDEN) writeFileSync(GOLDEN, `${JSON.stringify(actual, null, 1)}\n`);
  assert.deepEqual(actual, JSON.parse(readFileSync(GOLDEN, "utf8")));
});

test("價格歷史不足 60 天時不出榜，也不寫歷史檔", () => {
  const { picks, history, v2 } = build({ days: 59 });
  assert.match(picks.blocked, /59 個交易日/);
  assert.deepEqual([picks.long, picks.short, history, v2], [[], [], null, null]);
});
