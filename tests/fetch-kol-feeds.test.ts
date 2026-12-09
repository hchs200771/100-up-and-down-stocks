import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { readKolProgress, writeKolProgress } from "../scripts/lib/kol-snapshot.ts";

test("X inboxes produce independent bundles and an unavailable inbox only warns", (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "kol-feeds-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(resolve(dir, "data/kol/x-inbox"), { recursive: true });
  mkdirSync(resolve(dir, "data/tmp"), { recursive: true });
  const postedAt = new Date().toISOString();
  const tradingDate = "2026-11-23";
  writeFileSync(resolve(dir, "data/market-latest.json"), JSON.stringify({ tradingDate }));
  const progress = resolve(dir, "data/tmp/kol-progress.json");
  writeKolProgress(progress, [{
    id: "x:QQ_Timmy@2026-11-20",
    platform: "x",
    url: "https://x.com/QQ_Timmy",
    publishedAt: "2026-11-20",
    postIds: ["x:QQ_Timmy/123"],
  }]);
  const writeInbox = (filename: string, handle: string, name: string) => {
    const posts = [{ id: "123", url: "https://example.com/", postedAt, text: "Test post", images: "" }];
    writeFileSync(resolve(dir, `data/kol/x-inbox/${filename}.json`), JSON.stringify({ handle, name, capturedAt: postedAt, posts }));
  };
  const emptyFeeds = "data:text/javascript," + encodeURIComponent('globalThis.fetch = async () => new Response("");');
  const runFetch = () => {
    const result = spawnSync(process.execPath, [
      "--import", resolve("node_modules/tsx/dist/loader.mjs"),
      "--import", emptyFeeds,
      resolve("scripts/fetch-kol-feeds.ts"),
    ], {
      cwd: dir,
      env: { ...process.env, KOL_TRANSCRIBE_CMD: "off", KOL_LOOKBACK_DAYS: "7" },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stderr;
  };

  writeInbox("QQ_Timmy", "QQ_Timmy", "駿哥");
  assert.match(runFetch(), /Bill Ackman（X） posts failed: ENOENT/);
  assert.deepEqual(readKolProgress(progress).map((item) => item.id), [`x:QQ_Timmy@${tradingDate}`]);

  writeInbox("BillAckman", "QQ_Timmy", "Bill Ackman");
  assert.match(runFetch(), /Bill Ackman（X） posts failed: invalid X inbox/);
  assert.deepEqual(readKolProgress(progress).map((item) => item.id), [`x:QQ_Timmy@${tradingDate}`]);

  writeInbox("BillAckman", "BillAckman", "Bill Ackman");
  assert.doesNotMatch(runFetch(), /posts failed/);
  const bundles = readKolProgress(progress);
  assert.deepEqual(bundles.map((item) => item.id), [`x:QQ_Timmy@${tradingDate}`, `x:BillAckman@${tradingDate}`]);
  assert.deepEqual(bundles.map((item) => item.source), ["駿哥（X）", "Bill Ackman（X）"]);
  for (const [index, handle] of ["QQ_Timmy", "BillAckman"].entries()) {
    assert.deepEqual(bundles[index].postIds, [`x:${handle}/123`]);
    assert.equal(bundles[index].url, `https://x.com/${handle}`);
    assert.ok(String(bundles[index].text).includes(`https://x.com/${handle}/status/123`));
  }
});
