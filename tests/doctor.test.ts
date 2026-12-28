import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("doctor reports missing data and never prints secret values", () => {
  const root = mkdtempSync(join(tmpdir(), "doctor-"));
  try {
    mkdirSync(join(root, "data/price-history"), { recursive: true });
    writeFileSync(join(root, "data/price-history/2026-12-24.json"), "{}");
    writeFileSync(join(root, "package-lock.json"), "{}");
    writeFileSync(join(root, ".env.local"), "SITE_PASSWORD=super-secret-value\nGROQ_API_KEY=\n");
    const env = { ...process.env, DOCTOR_ROOT: root };
    for (const name of ["SITE_PASSWORD", "GROQ_API_KEY", "KOL_TRANSCRIBE_CMD"]) delete env[name as keyof typeof env];
    const { status, stdout, stderr } = spawnSync(process.execPath, ["scripts/doctor.mjs"], { env, encoding: "utf8" });
    assert.equal(status, 1);
    assert.match(stdout, /❌ 每日收盤價：1 份，最新 2026-12-24/);
    assert.match(stdout, /SITE_PASSWORD：已設定/);
    assert.match(stdout, /只抓到一部分股票/);
    assert.doesNotMatch(stdout + stderr, /super-secret-value/);
  } finally { rmSync(root, { recursive: true }); }
});
