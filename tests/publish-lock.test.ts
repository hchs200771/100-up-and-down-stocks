import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 僅抽出鎖片段在暫存目錄執行；不執行發布腳本、git 或網站組裝。
const source = readFileSync(new URL("../scripts/publish-github-pages.sh", import.meta.url), "utf8");
const lock = source.slice(source.indexOf("# 主流程與背景工作共用鎖"), source.indexOf('SITE_DIR="'));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean) {
  for (let i = 0; i < 100; i++) { if (check()) return; await pause(50); }
  throw new Error("等待鎖測試逾時");
}
function run(dir: string, body: string, snippet = lock) {
  const child = spawn("bash", ["-c", `set -u\nPROJECT_DIR="$1"\n${snippet}\n${body}`, "lock-test", dir], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (s) => output += s);
  child.stderr.on("data", (s) => output += s);
  const done = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
  return { child, done };
}

test("發布鎖序列化兩個工作，離開時由 trap 釋放", async () => {
  const dir = mkdtempSync(join(tmpdir(), "publish-lock-"));
  const a = run(dir, 'echo enter-a >> "$PROJECT_DIR/events"\nwhile [ ! -f "$PROJECT_DIR/release" ]; do sleep 0.1; done\necho exit-a >> "$PROJECT_DIR/events"');
  let b: ReturnType<typeof run> | undefined;
  try {
    await until(() => existsSync(join(dir, "events")));
    b = run(dir, 'echo enter-b >> "$PROJECT_DIR/events"');
    await pause(200);
    assert.equal(readFileSync(join(dir, "events"), "utf8"), "enter-a\n");
    writeFileSync(join(dir, "release"), "");
    assert.equal((await a.done).code, 0);
    assert.equal((await b.done).code, 0);
    assert.equal(readFileSync(join(dir, "events"), "utf8"), "enter-a\nexit-a\nenter-b\n");
    assert.ok(!existsSync(join(dir, "data/tmp/publish.lock")));
  } finally { a.child.kill(); b?.child.kill(); rmSync(dir, { recursive: true, force: true }); }
});

test("發布鎖接管失效 pid 及取得後未寫 pid 就中斷的舊鎖", async () => {
  const dir = mkdtempSync(join(tmpdir(), "publish-lock-stale-"));
  try {
    const path = join(dir, "data/tmp/publish.lock");
    for (const deadPid of [true, false]) {
      mkdirSync(path, { recursive: true });
      if (deadPid) writeFileSync(join(path, "pid"), "2147483647\n");
      else { const old = new Date(Date.now() - 180_000); utimesSync(path, old, old); }
      const result = await run(dir, "true").done;
      assert.equal(result.code, 0, result.output);
      assert.ok(result.output.includes("已清理失效鎖"));
      assert.ok(!existsSync(path));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("活躍發布鎖超時會明確退出，不移除持有者的鎖", async () => {
  const dir = mkdtempSync(join(tmpdir(), "publish-lock-timeout-"));
  try {
    const path = join(dir, "data/tmp/publish.lock");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "pid"), String(process.pid));
    const result = await run(dir, "true", lock.replace("-ge 120", "-ge 1")).done;
    assert.equal(result.code, 1);
    assert.ok(result.output.includes("等待發布鎖超過 120 秒"));
    assert.equal(readFileSync(join(path, "pid"), "utf8"), String(process.pid));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
