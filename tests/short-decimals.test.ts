import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shortDecimals } from "../scripts/lib/short-decimals.mjs";
import { withShortIds } from "../scripts/lib/theme-tagger.ts";

test("長小數縮成 4 位，其他數字不動", () => {
  assert.equal(shortDecimals('{"pct":-0.5021764398406459,"a":6.666666666666667,"b":9.31,"code":"2330","net":123456789}'),
    '{"pct":-0.5022,"a":6.6667,"b":9.31,"code":"2330","net":123456789}');
  assert.equal(shortDecimals("漲幅（+6.6834804539722565%）。均線 24.542500000000004."), "漲幅（+6.6835%）。均線 24.5425.");
  assert.equal(shortDecimals("https://a.com/v1.234567/x?id=1.234567 10.1.1.123456"), "https://a.com/v1.234567/x?id=1.234567 10.1.1.123456");
});

test("指令列只輸出結果，不改原檔", () => {
  const file = join(mkdtempSync(join(tmpdir(), "short-")), "prompt.md");
  writeFileSync(file, "x 1.23456789\n");
  assert.equal(execFileSync("node", ["scripts/lib/short-decimals.mjs", file], { encoding: "utf8" }), "x 1.2346\n");
  assert.equal(readFileSync(file, "utf8"), "x 1.23456789\n");
});

test("shell 流程每個帶資料的 claude -p 都經過縮小數", () => {
  for (const [name, count] of [["run-daily-report-codex-parallel", 2], ["run-daily-report-claude", 3],
    ["run-claude-controller-batches", 1], ["run-claude-group-workers", 1]] as const) {
    const text = readFileSync(`scripts/${name}.sh`, "utf8");
    assert.equal(text.split("short-decimals.mjs").length - 1, count, name);
  }
});

test("題材標註只送短序號，回來對應原文章 id", async () => {
  const article = (id: string) => ({ id, title: id, body: "", url: "", source: "", publishedAt: "" }) as never;
  let sent: string[] = [];
  const tag = withShortIds(async (articles) => {
    sent = articles.map((a) => a.id);
    return [...articles].reverse().map((a) => ({ id: a.id, themes: [], stocks: [] }));
  });
  const result = await tag([article("a1108465871"), article("b2")], []);
  assert.deepEqual(sent, ["1", "2"]);
  assert.deepEqual(result.map((r) => r.id), ["b2", "a1108465871"]);
});
