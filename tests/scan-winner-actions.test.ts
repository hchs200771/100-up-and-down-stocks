import assert from "node:assert/strict";
import test from "node:test";
import { renderHtml, withRecent5, withWinnerActions, type BrokerReport } from "../scripts/fetch-broker-watch.ts";
import { buildRecent,
  buildWinnerActions, resolveMarket, sortWinnerActions, thresholdFor,
  type ListName, type ScanDeps, type WinnerAction, type WinnerActionsReport, type WinnerPair,
} from "../scripts/scan-winner-actions.ts";
import type { Week, WideRow } from "../scripts/scan-winner-brokers.ts";

const DATE = "2026-12-17";
// 新到舊 20 個日期（不需為真實交易日，測試只看排序與取值）
const days = Array.from({ length: 20 }, (_, i) => new Date(Date.parse(`${DATE}T00:00:00Z`) - i * 86400_000).toISOString().slice(0, 10));
const wide: Record<string, WideRow[]> = Object.fromEntries(days.map((d) => [d, [
  { code: "2330", name: "台積電", close: 1000, volume: 10_000_000 }, // 每日 10,000 張 → 均量 10,000 張
  { code: "6488", name: "環球晶", close: null, volume: null },    // 無收盤、無成交量 → fallback
]]));

const action = (o: Partial<WinnerAction> = {}): WinnerAction => ({
  list: "futures", stock: "2330", stockName: "台積電", broker: "甲-分點", brokerCode: "700b", hq: "7000", rawCode: "700b",
  geo: "否", geoReason: "", wins: 2, pnl: 1.5, buy: 50, sell: 0, net: 50, side: "買超",
  threshold: 40, thresholdBasis: "formula", close: 1000, amount: 5000, ...o,
});

test("threshold = ceil(max(10, 0.4% of 20d avg lots, 500萬/close)); missing close or avg falls back to 10", () => {
  assert.deepEqual(thresholdFor(1234, 77), { threshold: 65, thresholdBasis: "formula" }); // 4.936, 64.94 → 65
  assert.deepEqual(thresholdFor(10_000, 1000), { threshold: 40, thresholdBasis: "formula" });
  assert.deepEqual(thresholdFor(100, 1000), { threshold: 10, thresholdBasis: "formula" });
  assert.deepEqual(thresholdFor(null, 100), { threshold: 10, thresholdBasis: "fallback" });
  assert.deepEqual(thresholdFor(1000, null), { threshold: 10, thresholdBasis: "fallback" });
});

test("market: exact wide close > cache close > latest wide close; avg uses newest 20 volume days in lots", () => {
  const m = resolveMarket(DATE, ["2330", "6488", "3008"], {
    wideDates: () => [...days, "2026-01-02"],
    readWide: (d) => d === days[3] ? [{ code: "3008", name: "大立光", close: 2500, volume: null }] : wide[d] ?? [],
    readCloses: (d) => d === DATE ? { "6488": 55 } : undefined,
  });
  assert.deepEqual(m.get("2330"), { avgLots: 10_000, close: 1000, closeSource: "wide" });
  assert.deepEqual(m.get("6488"), { avgLots: null, close: 55, closeSource: "cache" });
  assert.deepEqual(m.get("3008"), { avgLots: null, close: 2500, closeSource: "latest-wide" });
});

const pairs: Record<ListName, WinnerPair[]> = {
  futures: [
    { stock: "2330", stockName: "台積電", broker: "甲分點", brokerCode: "700b", hq: "7000", wins: 2, pnl: 1.5, geo: "同生活圈", geoReason: "同" },
    { stock: "2330", stockName: "台積電", broker: "乙分點", brokerCode: "700B", hq: "7000", wins: 3, pnl: 2.5, geo: "地緣", geoReason: "地" },
    { stock: "9999", stockName: "壞檔", broker: "丙", brokerCode: "1234", hq: "1234", wins: 2, pnl: 1 },
  ],
  nofutures: [
    { stock: "6488", stockName: "環球晶", broker: "丁", brokerCode: "8880", hq: "8880", wins: 2, pnl: 0.5 },
  ],
};
const branches: Record<string, Week["branches"]> = {
  "2330": [
    { code: "700b", hq: "7000", name: "甲", buy: 50, sell: 0, net: 50 },   // 買超 50 ≥ 40
    { code: "700B", hq: "7000", name: "乙", buy: 0, sell: 80, net: -80 }, // 賣超 80 ≥ 40（大寫代號是另一個分點）
  ],
  "6488": [{ code: "8880", hq: "8880", name: "丁", buy: 12, sell: 0, net: 12 }], // fallback 門檻 10
};
const fixtureDeps: ScanDeps = {
  readPairs: (list) => pairs[list],
  readDay: async (stock, date) => {
    if (stock === "9999") throw new Error("全站失敗");
    const week: Week = { stock, monday: date, friday: date, fetchedAt: "t", host: "test", branches: branches[stock] ?? [] };
    return { week, source: stock === "2330" ? "cached" : "fetched" };
  },
  wideDates: () => days,
  readWide: (d) => wide[d] ?? [],
  readCloses: () => undefined,
  workers: 2,
};

test("fixture detection: branch code matched case-sensitively, side, threshold, amount, failures isolated by stock", async () => {
  const report = await buildWinnerActions(DATE, fixtureDeps, () => {});
  assert.equal(report.actions.length, 3);
  const up = report.actions.find((a) => a.brokerCode === "700b")!;
  assert.equal(up.rawCode, "700b");
  assert.equal(up.side, "買超");
  assert.equal(up.threshold, 40);
  assert.equal(up.thresholdBasis, "formula");
  assert.equal(up.amount, 5000); // 50 張 × 1000 股 × 1000 元 ÷ 10000 = 5000 萬元
  const down = report.actions.find((a) => a.brokerCode === "700B")!;
  assert.equal(down.rawCode, "700B");
  assert.equal(down.side, "賣超");
  assert.equal(down.amount, 8000);
  const noClose = report.actions.find((a) => a.stock === "6488")!;
  assert.equal(noClose.list, "nofutures");
  assert.equal(noClose.threshold, 10);
  assert.equal(noClose.thresholdBasis, "fallback");
  assert.equal(noClose.close, null);
  assert.equal(noClose.amount, null);
  assert.deepEqual(report.lists.futures, { pairs: 3, stocks: 2, fetched: 0, cached: 1, failed: ["9999"] });
  assert.deepEqual(report.lists.nofutures, { pairs: 1, stocks: 1, fetched: 1, cached: 0, failed: [] });
  assert.equal(report.actions[0].brokerCode, "700B", "地緣排第一");
});

test("sort: 地緣 → 同生活圈 → 其餘，金額大到小，缺金額最後", () => {
  const mk = (stock: string, geo: string, amount: number | null) => action({ stock, geo, amount });
  const sorted = sortWinnerActions([mk("1", "否", 100), mk("2", "地緣", null), mk("3", "同生活圈", 50), mk("4", "地緣", 300)]);
  assert.deepEqual(sorted.map((a) => a.stock), ["4", "2", "3", "1"]);
});

const emptyReport: BrokerReport = { tradingDate: DATE, notion: true, items: [] };
const winners = (tradingDate: string, actions: WinnerAction[]): WinnerActionsReport => ({
  tradingDate, generatedAt: "t", actions,
  lists: { futures: { pairs: 0, stocks: 0, fetched: 0, cached: 0, failed: [] }, nofutures: { pairs: 0, stocks: 0, fetched: 0, cached: 0, failed: [] } },
});

test("merge: A-list hits join the long/short watch lists with geo badge, A grade and no separate section", () => {
  const merged = withWinnerActions(emptyReport, winners(DATE, [action({ geo: "地緣", geoReason: "測試理由" }), action({ stock: "6488", stockName: "環球晶", net: -30, side: "賣超", threshold: 20, brokerCode: "9A9x", rawCode: undefined, hq: "9A00" })]));
  assert.equal(merged.items.length, 2);
  assert.equal(merged.items[1].brokerCode, "0039004100390078"); // wire code for detail links
  const html = renderHtml(withRecent5(merged, "/nonexistent"));
  assert.doesNotMatch(html, /A 級贏家分點今日動作/);
  assert.match(html, /多方：最近觸發為買超/);
  assert.match(html, /空方：最近觸發為賣超/);
  assert.match(html, /class="chip geo-badge geo-local" title="測試理由"/);
  assert.match(html, /等級：A 級名單/);
  assert.match(html, /A 級名單近 5 日達門檻 2 組/);
});

test("merge: stale date or null winners leave the report untouched; watchlist duplicates are not added twice", () => {
  assert.equal(withWinnerActions(emptyReport, winners("2026-12-16", [action()])), emptyReport);
  assert.equal(withWinnerActions(emptyReport, null), emptyReport);
  const watched: BrokerReport = { ...emptyReport, items: [{ pageId: "p", title: "t", stockCode: "2330", stockName: "台積電", broker: "甲分點", brokerCode: "700b", threshold: 10, direction: "雙向", grade: "A", note: "", lastTriggerDate: "", lastTriggerNet: null, status: "ok" }] };
  assert.equal(withWinnerActions(watched, winners(DATE, [action()])).items.length, 1);
});

test("detail: off-board pairs are checked only when the 15th rank exceeds the threshold", async () => {
  const branch = (code: string, net: number) => ({ code, hq: code, name: code, buy: Math.max(net, 0), sell: Math.max(-net, 0), net });
  const board = (stock: string, nets: number[]): Week => ({ stock, monday: DATE, friday: DATE, fetchedAt: "t", host: "h", branches: nets.map((n, i) => branch(`9${String(i).padStart(3, "0")}`, n)) });
  const pairs: Record<ListName, WinnerPair[]> = {
    futures: [
      { stock: "2330", stockName: "台積電", broker: "榜外", brokerCode: "1234", hq: "1230", wins: 2, pnl: 1 }, // 15th buy 60 > threshold 40 → check
      { stock: "6488", stockName: "環球晶", broker: "榜外", brokerCode: "1234", hq: "1230", wins: 2, pnl: 1 }, // short board → skip
    ],
    nofutures: [],
  };
  const checked: string[] = [];
  const deps: ScanDeps = {
    readPairs: (l) => pairs[l],
    readDay: async (stock) => ({ week: stock === "2330" ? board(stock, Array.from({ length: 15 }, () => 60)) : board(stock, [5]), source: "cached" }),
    wideDates: () => days, readWide: (d) => wide[d] ?? [], readCloses: () => undefined,
    readDetail: async (pair) => { checked.push(pair.stock); return 45; },
    workers: 1,
  };
  const report = await buildWinnerActions(DATE, deps, () => {});
  assert.deepEqual(checked, ["2330"]);
  assert.equal(report.actions.length, 1);
  assert.equal(report.actions[0].fromDetail, true);
  assert.equal(report.actions[0].net, 45);
});

test("recent: earlier-day hits stay with real daily nets; detail failure falls back to the archive", async () => {
  const base = { list: "futures" as const, stock: "1319", stockName: "東陽", broker: "凱基", brokerCode: "9200", geo: "否", geoReason: "", wins: 2, pnl: 1, buy: 0, sell: 0, side: "買超" as const, threshold: 66, thresholdBasis: "formula" as const, close: 76, amount: 1 };
  const day = (tradingDate: string, net: number) => ({ tradingDate, generatedAt: "", lists: {} as never, actions: [{ ...base, net }] });
  const reports = [day("2026-12-23", 189), day("2026-12-21", 70)];
  const [ok] = await buildRecent(reports, async () => [{ date: "2026-12-22", close: 77, net: -11 }, { date: "2026-12-23", close: 76, net: 1 }]);
  assert.equal(ok.date, "2026-12-23");
  assert.deepEqual(ok.days.map((d) => d.net), [70, -11, 189]);
  const [bad] = await buildRecent(reports, async () => { throw new Error("x"); });
  assert.deepEqual(bad.days.map((d) => d.net), [70, 189]);
});
