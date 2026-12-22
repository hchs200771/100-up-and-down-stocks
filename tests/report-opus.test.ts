import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compactJson } from "../scripts/astra-summary.ts";

test("送模型的數字最多 4 位小數，整數與字串不變", () => {
  assert.equal(compactJson({ pct: 9.965635738831615, net: 123456789, code: "2330" }), '{"pct":9.9656,"net":123456789,"code":"2330"}');
});

test("斷點：同版本接續，另一版本只沿用抓好的資料", () => {
  const src = readFileSync("scripts/run-daily-report-codex-parallel.sh", "utf8");
  const fn = /^resume_from_checkpoint\(\) \{[\s\S]*?^\}/m.exec(src)![0];
  const dir = mkdtempSync(join(tmpdir(), "brain-"));
  try {
    execFileSync("mkdir", ["-p", join(dir, "data")]);
    writeFileSync(join(dir, "data/market-latest.json"), "{}");
    const run = (checkpoint: string, brain: string) => {
      writeFileSync(join(dir, "cp"), `${checkpoint}\n`);
      return execFileSync("/bin/bash", ["-c", `set -u; log() { :; }; market_trading_date() { echo 2026-12-22; }
PROJECT_DIR="${dir}"; CHECKPOINT_FILE="${dir}/cp"; RESUME_MAX_AGE_MINUTES=360; START_STAGE=fetch; REPORT_BRAIN=${brain}; unset CODEX_REPORT_START_STAGE CODEX_REPORT_FRESH
${fn}
resume_from_checkpoint; echo "$START_STAGE"`], { encoding: "utf8" }).trim();
    };
    assert.equal(run("2026-12-22 research opus", "opus"), "finalize");
    assert.equal(run("2026-12-22 research astra", "opus"), "classify");
    assert.equal(run("2026-12-22 research opus", "astra"), "classify");
    assert.equal(run("2026-12-22 research", "astra"), "finalize");
    assert.equal(run("2026-12-21 research opus", "opus"), "fetch");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("研究名額 8 個，弱勢最多 2 個", () => {
  const src = readFileSync("scripts/run-codex-group-workers.sh", "utf8");
  const code = /<<'NODE'\n([\s\S]*?)\nNODE\n/.exec(src)![1];
  const dir = mkdtempSync(join(tmpdir(), "cap-"));
  try {
    const files = Array.from({ length: 20 }, (_, i) => {
      const file = join(dir, `${i}.json`);
      writeFileSync(file, JSON.stringify({ direction: i < 10 ? "loser" : "gainer", category: `${i}`, members: Array(i < 10 ? 9 : 4).fill({}) }));
      return file;
    });
    const out = JSON.parse(execFileSync(process.execPath, ["-", "8", "2", ...files], { input: code, encoding: "utf8" }));
    assert.equal(out.selected.length, 8);
    assert.equal(out.selected.filter((t: { direction: string }) => t.direction === "loser").length, 2);
    assert.equal(out.skipped.length, 12);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
