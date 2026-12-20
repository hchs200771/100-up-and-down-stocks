import assert from "node:assert/strict";
import test from "node:test";

import { P1_MARKER, p1UiSnippet } from "../scripts/lib/p1-ui.ts";

test("p1UiSnippet: 含四項功能與冪等 marker", () => {
  const s = p1UiSnippet();
  assert.ok(s.includes(P1_MARKER));
  assert.ok(s.includes("p1-databar")); // 資料日標示
  assert.ok(s.includes("p1-def")); // 指標定義
  assert.ok(s.includes("p1-sig")); // 訊號徽章篩選
  assert.ok(s.includes("URLSearchParams")); // URL 帶條件
  assert.ok(s.includes("20日線")); // 定義字典
  assert.ok(s.includes("小型期貨"));
});

test("p1UiSnippet: 不含未跳脫的 template placeholder", () => {
  assert.ok(!p1UiSnippet().includes("${"));
});
