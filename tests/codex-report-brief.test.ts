import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { checkedSummary, sideInput } from "../scripts/astra-summary.ts";
import { workerArgs, unpack } from "../scripts/claude-report-worker.ts";
import { draftInput, finalContext } from "../scripts/codex-report-brief.ts";

const date = "2026-12-10";
test("Claude receives only public classification fields from matching dates", () => {
  const member = { code: "1234", name: "甲", pct: 2 };
  const task = { tradingDate: date, category: "測試", direction: "gainer", members: [{ ...member, chips: 99 }], preliminaryStory: "ignored" };
  assert.deepEqual(draftInput(date, [task]), [{ category: "測試", direction: "gainer", members: [member] }]);
  assert.throws(() => draftInput("2026-12-11", [task]));
  assert.throws(() => draftInput(date, []));
});

test("final context contains board facts without CSS, omits stale or missing drafts", () => {
  const board = "<style>.hidden{}</style><b>偏空</b>";
  const notes = { date, text: "分類底稿" };
  const output = finalContext(date, board, notes);
  assert.match(output, /偏空/);
  assert.match(output, /分類底稿/);
  assert.doesNotMatch(output, /hidden/);
  assert.equal(finalContext(date, board, { ...notes, date: "2026-12-09" }), finalContext(date, board));
});

test("Codex role defaults and opt-in overrides are resolved without starting a report", () => {
  const shell = readFileSync("scripts/run-daily-report-codex-parallel.sh", "utf8");
  const defaults = shell.slice(shell.indexOf("CONTROLLER_MODEL="), shell.indexOf('log "run-daily-report-codex-parallel.sh start"'));
  const roles = (env: Record<string, string>) => execFileSync("/bin/bash", ["-uc", defaults +
    'echo "$CONTROLLER_ENGINE $CONTROLLER_MODEL $SUMMARY_MODEL $FINALIZER_ENGINE $CLAUDE_FINALIZER_MODEL $BRAIN_EFFORT $CODEX_GROUP_WORKER_MODEL $INTL_MODEL $KOL_MODEL $INVESTOR_CONF_READ_MODEL $INVESTOR_CONF_MODEL $AUDIO_SCRIPT_MODEL"'],
    { env: { PROJECT_DIR: ".", REPORT_BRAIN: "astra", ...env }, encoding: "utf8" }).trim();
  assert.equal(roles({}), "codex gpt-6.3-astra gpt-6.3-astra claude claude-opus-5-5 medium sonnet sonnet haiku sonnet claude-opus-5-5 haiku");
  assert.match(roles({ CODEX_CONTROLLER_ENGINE: "claude", CODEX_GROUP_WORKER_MODEL: "custom" }), /^claude .* custom sonnet haiku /);
  assert.equal(roles({ REPORT_BRAIN: "opus" }).split(" ").slice(0, 6).join(" "), "claude gpt-6.3-astra claude-opus-5-6 claude claude-opus-5-6 medium");
  assert.match(defaults, /SUMMARY_RUNNER=run_codex_structured_with_timeout\nif/);
  assert.match(shell, /timed summary "\$SUMMARY_RUNNER"/);
  assert.match(shell, /timed kol-brief run_claude_prompt_with_timeout/);
  assert.match(shell, /timed intl-brief run_claude_prompt_with_timeout/);
});

test("classification sends only one side and canonical names", () => {
  const input = { tradingDate: date, gainers: [1], losers: [2], taxonomy: { categories: [{ canonical: "晶圓", aliases: ["其他"] }] }, recentMemory: [] };
  assert.deepEqual(sideInput(input, "losers"), { tradingDate: date, taxonomy: ["晶圓"], losers: [2] });
});

test("summary cannot overwrite unrelated fields or cross dates", () => {
  const value = { date, marketSummary: "盤勢", summary: "族群", gainers: [] };
  assert.deepEqual(checkedSummary(value, date), { marketSummary: "盤勢", summary: "族群" });
  assert.throws(() => checkedSummary(value, "2026-12-11"));
  assert.throws(() => checkedSummary({ ...value, summary: " " }, date));
});

test("Claude output adapter rejects errors and missing structured results", () => {
  const raw = JSON.stringify({ result: "文稿", structured_output: { story: "甲" } });
  assert.equal(unpack(raw, false), "文稿");
  assert.equal(unpack(raw, true), '{"story":"甲"}');
  assert.throws(() => unpack('{"result":"ok"}', true));
  assert.throws(() => unpack('{"is_error":true,"result":"error"}', false));
  assert.ok(!workerArgs("haiku", "", false).join(" ").includes("WebSearch"));
  assert.ok(workerArgs("sonnet", "{}", true).includes("--json-schema"));
});
