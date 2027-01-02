// One-shot Claude adapter for tasks that previously used Codex -o.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { shortDecimals } from "./lib/short-decimals.mjs";
import { logUsage } from "./lib/token-usage.mjs";

export function workerArgs(model: string, schema: string, search: boolean) {
  const tools = search ? "WebSearch,WebFetch" : "";
  return ["-p", "--model", model, "--no-session-persistence", "--disable-slash-commands", "--strict-mcp-config", // 不載外掛：限定 --tools 時外掛說明會整包載入，每次多 15 萬 token
    "--tools", tools, ...(search ? ["--allowedTools", tools] : []),
    "--output-format", "json", ...(schema ? ["--json-schema", schema] : [])];
}

export function unpack(raw: string, structured: boolean) {
  const result = JSON.parse(raw);
  const value = structured ? result.structured_output : result.result;
  if (result.is_error || (structured ? !value || typeof value !== "object" || Array.isArray(value)
    : typeof value !== "string" || !value.trim())) throw Error("Claude output missing or invalid");
  return structured ? JSON.stringify(value) : value;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , model, schema, output, mode, prompt] = process.argv;
  const child = spawn("claude", workerArgs(model, schema === "-" ? "" : readFileSync(schema, "utf8"), mode === "search"),
    // 只用網路工具、不讀專案檔；在暫存目錄執行，不必每次載入專案指示與記憶。
    { cwd: tmpdir(), stdio: ["pipe", "pipe", "inherit"] });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
  let raw = "";
  child.stdout.setEncoding("utf8").on("data", chunk => raw += chunk);
  child.stdin.on("error", () => { process.exitCode = 1; });
  child.stdin.end(shortDecimals(prompt ?? readFileSync(0, "utf8")));
  child.on("close", code => {
    logUsage(raw, basename(output), model);
    if (code !== 0 || process.exitCode) { process.exitCode = 1; return; }
    writeFileSync(output, unpack(raw, schema !== "-"), { mode: 0o600 });
  });
}
