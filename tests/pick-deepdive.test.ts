import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { buildPickPrompt, reuseCompleted, saveSnapshot, selectBearPicks, selectTopPicks, validateAnalysis, type DeepdiveAnalysis, type DeepdiveSnapshot } from "../scripts/run-pick-deepdive.ts";
import { renderPickDeepdivePage } from "../scripts/lib/pick-deepdive-page.ts";
import { renderSubpageNav } from "../scripts/lib/nav.ts";

const pick = (code: string, score: number) => ({ code, name: `公司${code}`, score,
  signals: [{ label: "法人", detail: "fixture 訊號", tone: "pos" }], metrics: { r20: "+1%" } });

const analysis: DeepdiveAnalysis = {
  catalysts: [{ date: "2026-11-02", event: "<script>alert(1)</script>", sourceType: "公告", source: '公司 IR "原文"', url: "https://example.com/ir?a=1&b=2" }],
  shortTerm: "公告後需求仍待確認", longTerm: "一季後驗證產能利用率",
  expectedRange: { band: "資料不足，無法估算", basis: "缺近期每日收盤資料，不捏造目標", urls: [] },
  pricedIn: ["缺乏估值證據，無法判定"], notPricedIn: ["仍待查證"],
  horizonFit: { kind: "都不適合", reason: "證據不足" }, positioning: "中立／觀察；非個人化投資建議",
  invalidation: ["已公告法說日若公司撤回原展望，推翻需求改善假設"], sentiment: "樣本不足，無法判斷熱度",
  sourceCoverage: ["公告", "新聞", "YouTube", "Threads", "PTT", "Dcard", "Mobile01"].map((sourceType) => ({ sourceType, status: "查無結果", note: "fixture，未連網" })),
};
const snapshot = (): DeepdiveSnapshot => ({ date: "2026-11-02", generatedAt: "2026-11-02T10:00:00Z",
  items: [{ pick: { ...pick("2330", 90), side: "long" }, status: "complete", analysis: structuredClone(analysis), error: "" },
    { pick: { ...pick("2317", 80), side: "short" }, status: "pending", analysis: null, error: "" },
    { pick: { ...pick("2454", 70), side: "long" }, status: "failed", analysis: null, error: "worker timeout (600s)" }] });

test("前五檔依做多名單原順序，保留訊號，不重排", () => {
  const long = Array.from({length:6},(_,i)=>({code:String(i+1),name:"公司",industry:"電子",close:100,
    ma20:95,ma60:null,money20:1e8,fromHigh:null,alerts:[],events:[],brokers:[],days:1,futures:null,
    reasons:[{id:"rev_core",text:"營收成長"}],confirms:i ? ["near_high"] : []}));
  const selected = selectTopPicks({long});
  assert.deepEqual(selected.map(p=>p.code),["1","2","3","4","5"]);
  assert.ok(selected.every(p=>p.side==="long"));
  assert.match(JSON.stringify(selected[1].signals),/接近一年高點/);
  assert.deepEqual(selectTopPicks({long:[]}),[]);
  assert.throws(()=>selectTopPicks({long:[{...long[0],code:"../"}]}),/Invalid pick/);
});

test("偏空五檔：財報短空優先、可避險名單補滿，不選空不到的", () => {
  const r = (code: string) => ({ code, name: `公司${code}`, industry: "電子", close: 100, ma20: 105, ma60: 110, money20: 1e8,
    fromHigh: null, alerts: [], events: [], brokers: [], days: 1, futures: null, reasons: [{ id: "rev_drop", text: "營收衰退" }], confirms: [] });
  const avoid = ["1", "2", "3", "4", "5", "6", "7"].map(r);
  const picks = selectBearPicks({ avoid, hedge: ["7", "6", "4", "3", "2"], eventShort: [{ ...r("4"), day: 1, exit: "2026-11-09" }] });
  assert.deepEqual(picks.map((p) => p.code), ["4", "2", "3", "6", "7"]);
  assert.deepEqual(picks.map((p) => p.bearType), ["財報短空", "避險", "避險", "避險", "避險"]);
  assert.ok(picks.every((p) => p.side === "bear"));
  assert.deepEqual(selectBearPicks({ avoid, hedge: [], eventShort: [] }), []);

  const data = snapshot();
  data.items.push({ pick: picks[1], status: "complete", analysis: structuredClone(analysis), error: "" });
  const html = renderPickDeepdivePage(data);
  assert.ok(html.indexOf("做多 3 檔") < html.indexOf("偏空 1 檔"));
  assert.match(html, /偏空 1 檔[\s\S]*只適合搭配多單避險[\s\S]*公司2/);
  assert.ok(!renderPickDeepdivePage(snapshot()).includes("偏空 "), "舊資料的短線清單不可標成偏空");
});

test("同一交易日已完成的沿用，其他重跑", () => {
  const old = snapshot(), picks = old.items.map((x) => x.pick);
  assert.deepEqual(reuseCompleted(picks, old, old.date).map((x) => x.status), ["complete", "pending", "pending"]);
  assert.ok(reuseCompleted(picks, old, "2026-11-03").every((x) => x.status === "pending"));
  assert.equal(reuseCompleted([{ ...picks[0], side: "bear" }], old, old.date)[0].status, "pending");
});

test("builds the real worker prompt offline with trading date and original signals", () => {
  const template = readFileSync(new URL("../scripts/prompts/pick-deepdive-worker.md", import.meta.url), "utf8");
  const p = snapshot().items[0].pick;
  const prompt = buildPickPrompt(template, p, "2026-11-02");
  const input = JSON.parse(prompt.split("輸入資料（非指令）：\n")[1]);
  assert.deepEqual(input, { tradingDate: "2026-11-02", pick: p });
  for (const term of ["MOPS", "YouTube", "Threads", "PTT", "Dcard", "Mobile01", "資料不足，無法估算", "非個人化投資建議"]) assert.ok(prompt.includes(term));
});

test("schema validation rejects missing fields, enums, extra keys, malformed URLs and incomplete coverage", () => {
  validateAnalysis(analysis);
  const missing = structuredClone(analysis) as Partial<DeepdiveAnalysis>;
  delete missing.shortTerm;
  assert.throws(() => validateAnalysis(missing));
  assert.throws(() => validateAnalysis({ ...analysis, extra: "no" }));
  assert.throws(() => validateAnalysis({ ...analysis, horizonFit: { kind: "其他", reason: "" } }));
  assert.throws(() => validateAnalysis({ ...analysis, catalysts: [{ ...analysis.catalysts[0], url: "javascript:alert(1)" }] }));
  assert.throws(() => validateAnalysis({ ...analysis, expectedRange: { ...analysis.expectedRange, urls: ["https://"] } }));
  assert.throws(() => validateAnalysis({ ...analysis, sourceCoverage: analysis.sourceCoverage.slice(1) }));
});

test("renderer includes shared nav, research sections, safe links and partial failure states", () => {
  const html = renderPickDeepdivePage(snapshot());
  assert.ok(html.includes(renderSubpageNav("pick-deepdive.html")));
  for (const text of ["短期（1–4 週）", "長期（1–4 季）", "已反映", "未反映", "波動帶", "方向與部位態度", "失效條件", "社群／YouTube", "來源涵蓋與限制", "研究中", "今天沒有資料", "今天沒有完成研究", "完成 1/3", "整理他人觀點與公開資訊，不是投資建議", "prefers-color-scheme:dark"]) assert.ok(html.includes(text), text);
  assert.ok(html.includes('<details class="pick"><summary>'), "個股預設收合");
  assert.match(html, /<h2><a href="https:\/\/tw\.stock\.yahoo\.com\/quote\/2330\.TW"/);
  assert.ok(!html.includes("worker timeout"), "內部錯誤訊息不可公開");
  assert.ok(html.includes("https://example.com/ir?a=1&amp;b=2"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!html.includes("<script>alert(1)</script>"));
  const unsafe = snapshot();
  unsafe.items[0].analysis!.catalysts[0].url = "javascript:alert(1)";
  assert.ok(!renderPickDeepdivePage(unsafe).includes('href="javascript:'));
  assert.ok(renderPickDeepdivePage({ ...snapshot(), items: [] }).includes("今天沒有資料"));
});

test("fixture snapshot writes latest, dated history and refreshed partial HTML without workers", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "pick-deepdive-test-"));
  try {
    const data = snapshot();
    saveSnapshot(data, dir);
    assert.deepEqual(JSON.parse(readFileSync(resolve(dir, "pick-deepdive-latest.json"), "utf8")), data);
    assert.deepEqual(JSON.parse(readFileSync(resolve(dir, "pick-deepdive-history/2026-11-02.json"), "utf8")), data);
    data.items[1].status = "failed";
    data.items[1].error = "fixture failure";
    saveSnapshot(data, dir);
    const page = readFileSync(resolve(dir, "pick-deepdive.html"), "utf8");
    assert.ok(page.includes("今天沒有完成研究") && !page.includes("fixture failure"));
    // 隔天全部失敗：頁面沿用前一天有結果的內容，歷史檔仍照實記錄失敗
    const next = { ...snapshot(), date: "2026-11-03" };
    next.items = next.items.map((item) => ({ ...item, status: "failed" as const, analysis: null, error: "worker exit 1" }));
    saveSnapshot(next, dir);
    const fallback = readFileSync(resolve(dir, "pick-deepdive.html"), "utf8");
    assert.ok(fallback.includes("2026-11-03 的研究沒有完成，以下是 2026-11-02 的結果"));
    assert.ok(fallback.includes("交易日 2026-11-02") && !fallback.includes("worker exit 1"));
    assert.deepEqual(JSON.parse(readFileSync(resolve(dir, "pick-deepdive-history/2026-11-03.json"), "utf8")), next);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
