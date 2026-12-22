import assert from "node:assert/strict";
import test from "node:test";
import { enforceSectorTier, tierOfGroup, type GuardAnalysis } from "../scripts/lib/sector-tier-guard.ts";

const taxonomy = { categories: [] };
const rows = [
  { sector: "半導體設備/測試介面", tier: "弱勢", members: [["3131", "弘塑"], ["7856", "漢測"]] as Array<[string, string]> },
  { sector: "功率半導體/二極體", tier: "弱勢", members: [["2481", "強茂"], ["5425", "台半"], ["3675", "德微"]] as Array<[string, string]> },
  { sector: "低軌衛星/微波通訊", tier: "主流", members: [["5388", "中磊"], ["6285", "啟碁"]] as Array<[string, string]> },
];
const analysis = (): GuardAnalysis => ({
  gainers: [
    { category: "半導體設備/測試介面", stocks: ["弘塑(3131)", "漢測(7856)"], entryAction: "標準持有", entryRationale: "訂單能見度高" },
    { category: "低軌衛星/微波通訊", stocks: ["中磊(5388)", "啟碁(6285)"], entryAction: "標準持有" },
    { category: "二極體/功率半導體", stocks: ["強茂(2481)", "台半(5425)", "其他(9999)"], entryAction: "不碰減碼" },
  ],
  playbook: "可現在介入：低軌衛星/微波通訊，中磊營收已驗證；半導體設備/測試介面，弘塑卡瓶頸，連2日擴散再加碼。\n需關注：光通訊/CPO矽光子轉強中。\n避開：資安事件高潮。",
});

test("weak sectors are downgraded and moved out of the buy list; others stay untouched", () => {
  const a = analysis();
  const changes = enforceSectorTier(a, rows, taxonomy);
  assert.equal(changes.length, 2);
  assert.equal(a.gainers![0].entryAction, "觀察不追");
  assert.equal(a.gainers![0].aiEntryAction, "標準持有");
  assert.equal(a.gainers![1].entryAction, "標準持有");
  assert.equal(a.gainers![2].entryAction, "不碰減碼");
  assert.deepEqual(a.playbook!.split("\n"), [
    "可現在介入：低軌衛星/微波通訊，中磊營收已驗證。",
    "需關注：光通訊/CPO矽光子轉強中；半導體設備/測試介面（中期分級弱勢，轉強前只觀察），弘塑卡瓶頸，連2日擴散再加碼。",
    "避開：資安事件高潮。",
  ]);
  // 重跑（斷點續跑）不可重複改寫
  const once = JSON.stringify(a);
  assert.deepEqual(enforceSectorTier(a, rows, taxonomy), []);
  assert.equal(JSON.stringify(a), once);
});

test("an emptied buy list says so instead of leaving a blank line", () => {
  const a: GuardAnalysis = { gainers: [], playbook: "可現在介入：半導體設備/測試介面，弘塑。\n避開：無" };
  enforceSectorTier(a, rows, taxonomy);
  assert.ok(a.playbook!.startsWith("可現在介入：今日無。\n需關注：半導體設備/測試介面（中期分級弱勢，轉強前只觀察），弘塑。"));
});

test("renamed groups match by members only when most stocks belong to the sector", () => {
  assert.equal(tierOfGroup({ category: "二極體/功率半導體", stocks: ["強茂(2481)", "台半(5425)", "其他(9999)"] }, rows, taxonomy)?.sector, "功率半導體/二極體");
  assert.equal(tierOfGroup({ category: "其他強勢個股", stocks: ["強茂(2481)", "甲(1111)", "乙(2222)", "丙(3333)"] }, rows, taxonomy), null);
});
