import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { prepareHoldingsReview, loadHoldingsReview } from "../scripts/prepare-holdings-review.ts";

const fixture = () => ({
  tech: { date: "2026-12-17", holdings: [
    { code: "2330", direction: "多", date: "2026-12-17", verdict: "續抱", close: 100, ma10Pct: 2, stop: 95, support: { low20: 90 }, resistance: { high20: 110 } },
    { code: "2330", direction: "空", date: "2026-12-17", close: 100 },
    { code: "9999", direction: "多", date: "2026-12-16", verdict: "舊資料", close: 100, ma20Pct: 5, support: { low20: 90 } },
  ] },
  chip: { date: "2026-12-17", items: [{ code: "2330", direction: "多", institutions: { daily: { foreignNet: 1234, trustNet: -5678, dealerNet: 0, totalNet: -4444 } }, brokers: [{ broker: "甲", latestTrigger: { date: "2026-12-16", net: 1234 }, recent5: [{ date: "2026-12-16", net: 1234, triggered: true }], net20: -9876 }] }] },
  winners: { tradingDate: "2026-12-17", actions: [{ stock: "2330", broker: "乙", net: 8888 }] },
  broker: { tradingDate: "2026-12-17", items: [
    { stockCode: "2330", broker: "甲", status: "ok", triggered: true, net: -4321, net20: 5555 },
    { stockCode: "2330", broker: "乙", status: "ok", triggered: true, net: 8888 },
    { stockCode: "2330", broker: "丙", status: "ok", triggered: true, net: 7777 },
  ] },
});

test("原順序、晚到觸發、前五日與今日，合併同名分點", () => {
  const result = prepareHoldingsReview(fixture());
  assert.deepEqual(result.holdings.map(h => h.direction), ["多", "空", "多"]);
  const h = result.holdings[0];
  assert.deepEqual(h.brokers.map(b => b.broker), ["甲", "乙", "丙"]);
  assert.equal(h.brokers[0].today, "反向");
  assert.equal(h.brokers[0].previousFiveDays, "同向");
  assert.equal(h.brokers[0].twentyDay, "同向");
  assert.equal(h.brokers[2].today, "同向");
  assert.equal(result.holdings[1].brokers.find(b => b.broker === "丙")?.today, "反向");
  assert.equal(h.supportDistance, "+10.0%");
  assert.equal(h.resistanceDistance, "+10.0%");
  assert.equal(h.institutions.daily?.trustLed, true);
  const text = JSON.stringify(result);
  for (const value of ["1234", "5678", "4444", "4321", "5555", "8888", "7777", "9876", "suggestedStop", "close"]) assert.equal(text.includes(value), false, value);
});

test("已觸發停損排在輸出最前面；技術日期不符的不列", () => {
  const input = fixture();
  (input.tech.holdings[0] as any).stopStatus = "已觸發";
  (input.tech.holdings[1] as any).stopStatus = "未設停損";
  (input.tech.holdings[2] as any).stopStatus = "已觸發";
  const result = prepareHoldingsReview(input);
  assert.deepEqual(Object.keys(result).slice(0, 3), ["date", "mustExit", "noStop"]);
  assert.deepEqual(result.mustExit, ["2330 2330（多）"]);
  assert.deepEqual(result.noStop, ["2330 2330（空）"]);
});

test("缺值、舊日期與未知分點狀態不誤判", () => {
  const input = fixture();
  input.broker.items[0].net = null as any;
  input.broker.items[0].triggered = false;
  input.broker.items[1].status = "stale";
  const result = prepareHoldingsReview(input);
  assert.equal(result.holdings[0].brokers[0].today, null);
  assert.equal(result.holdings[0].brokers[1].today, "同向");
  assert.equal(result.holdings[2].verdict, null);
  assert.equal(result.holdings[2].ma20, null);
  assert.equal(result.holdings[2].supportDistance, null);
  assert.equal(result.holdings[1].stop, null);
  input.chip.date = ""; input.winners.tradingDate = ""; input.broker.tradingDate = "";
  assert.deepEqual(prepareHoldingsReview(input).holdings[0].brokers, []);
  input.tech.date = "";
  assert.throws(() => prepareHoldingsReview(input), /缺少主交易日/);
});

test("缺少非技術檔降級，CLI 重複執行不寫檔", () => {
  const root = mkdtempSync(join(tmpdir(), "holdings-review-"));
  try {
    mkdirSync(join(root, "data"));
    writeFileSync(join(root, "data/holdings-tech-latest.json"), JSON.stringify(fixture().tech));
    const old = console.error; const warnings: string[] = [];
    console.error = (s: string) => warnings.push(s);
    try { assert.equal(loadHoldingsReview(root).holdings.length, 3); } finally { console.error = old; }
    assert.equal(warnings.length, 3);
    const script = join(process.cwd(), "scripts/prepare-holdings-review.ts");
    for (let i = 0; i < 2; i++) {
      const output = execFileSync(process.execPath, ["--import", join(process.cwd(), "node_modules/tsx/dist/loader.mjs"), script], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
      assert.equal(JSON.parse(output.toString()).holdings.length, 3);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("A 級當日證據獨立於一般追蹤，缺乏證據的 stale 保持未知", () => {
  const input = fixture();
  input.broker.items[1].triggered = false;
  input.broker.items[1].net = -9999;
  input.broker.items[2].status = "stale";
  const brokers = prepareHoldingsReview(input).holdings[0].brokers;
  assert.equal(brokers.find(b => b.broker === "乙")?.today, "同向");
  assert.equal(brokers.find(b => b.broker === "丙")?.today, null);
});

test("近五日只採符合方向及正門檻的歷史觸發，明確 false 優先", () => {
  const input = fixture();
  const watch = input.broker.items[0] as any;
  watch.threshold = 10; watch.direction = "買超";
  watch.lastTrigger = { date: "2026-12-16", net: 50 };
  watch.recent5 = [
    { date: "2026-12-17", net: 50, triggered: true },
    { date: "2026-12-16", net: 50, triggered: false },
    { date: "2026-12-15", net: -50 },
    { date: "2026-12-14", net: 20 },
  ];
  const get = () => prepareHoldingsReview(input).holdings[0].brokers[0].previousFiveDays;
  assert.equal(get(), "同向");
  watch.direction = "賣超"; assert.equal(get(), "反向");
  watch.direction = "雙向"; assert.equal(get(), "反向");
  watch.threshold = 0; assert.equal(get(), null);
  watch.recent5[2].triggered = true; assert.equal(get(), "反向");
});

test("當日未知時依最近歷史反向與十日線提示出場警訊", () => {
  const input = fixture();
  input.tech.holdings[0].ma10Pct = -1;
  const watch = input.broker.items[0] as any;
  watch.status = "stale";
  const pair = input.chip.items[0].brokers[0] as any;
  pair.recent5 = [{ date: "2026-12-16", net: -100, triggered: true }];
  let broker = prepareHoldingsReview(input).holdings[0].brokers[0];
  assert.equal(broker.today, null);
  assert.equal(broker.previousFiveDays, "反向");
  assert.equal(broker.reverseAndMa10, "反向且不利於十日線");
  watch.status = "ok"; watch.triggered = false; watch.net = 0;
  broker = prepareHoldingsReview(input).holdings[0].brokers[0];
  assert.equal(broker.today, "未觸發");
  assert.equal(broker.reverseAndMa10, "反向且不利於十日線");
});
