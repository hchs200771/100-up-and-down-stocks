import test from "node:test";
import assert from "node:assert/strict";
import { stopAlertHtml } from "../scripts/lib/stop-alert.ts";

const hit = { name: "甲<一>", stop: "95", stopStatus: "已觸發", stopOrder: false };
const noOrder = { name: "乙", stop: "90", stopStatus: "距 3.5%", stopOrder: false };
const noStop = { name: "丙", stop: "未設", stopStatus: "未設停損", stopOrder: false };
const fine = { name: "丁", stop: "80", stopStatus: "距 9.0%", stopOrder: true };

test("先列必須出場，再列沒掛條件單、沒設停損；每筆只出現一次", () => {
  const html = stopAlertHtml([fine, noStop, noOrder, hit]);
  const at = ["今天必須出場：1 筆", "還沒掛條件單（1 筆）", "還沒設停損（1 筆）"].map((s) => html.indexOf(s));
  assert.ok(at[0] >= 0 && at[0] < at[1] && at[1] < at[2]);
  for (const name of ["甲&lt;一&gt;", "乙", "丙"]) assert.equal(html.split(name).length - 1, 1, name);
  assert.ok(!html.includes("丁"));
});

test("沒有要處理的就不顯示；條件單沒同步時不當成沒掛", () => {
  assert.equal(stopAlertHtml([fine]), "");
  assert.equal(stopAlertHtml([{ ...noOrder, stopOrder: undefined }]), "");
  assert.equal(stopAlertHtml(undefined), "");
});
