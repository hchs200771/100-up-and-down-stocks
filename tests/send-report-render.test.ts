import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";

/** 這份行情檔不進版控，只有跑過回測的機器才有；沒有就略過，不算失敗。 */
const localOnly = existsSync(new URL("../data/backtest/foreign-spot-shock/daily.json", import.meta.url)) ? false : "缺本機行情檔";

// We import the pure render functions by re-exporting them from a thin wrapper.
// Since send-report.ts is a script with side-effect imports (dotenv, etc.) we
// inline the minimal logic under test here as extracted pure functions.
// These tests exercise the HTML-generation rules directly.

// ---------------------------------------------------------------------------
// Extracted pure render helpers (mirrors send-report.ts logic)
// ---------------------------------------------------------------------------

interface StockMeta {
  pct: string | number;
  futures?: { level: string; margin: string };
  chips?: { foreignNet: number; trustNet: number; dealerNet: number; totalNet: number; foreignRatio?: number; trustRatio?: number; foreignBuyStreak?: number; trustBuyStreak?: number };
  dayTradeRatio?: number;
  flags?: { attention?: boolean; disposition?: boolean; lowLiquidity?: boolean };
}

interface MarketBlock {
  taiex?: { close: number; change: number; amount: number };
  tpex?: { close: number; change: number; amount: number };
  breadth?: { up: number; down: number; flat: number; limitUp: number; limitDown: number };
  dayTrade?: { twseVolumePct: number; tpexVolumePct: number };
  microFuturesRetail?: { dataDate: string; totalOI: number; instLong: number; instShort: number; retailLong: number; retailShort: number; retailNetPct: number };
}

interface CategoryGroup {
  category: string;
  stocks: string[];
  story?: string;
  confidence?: "high" | "medium" | "low";
  stage?: string;
  retreatSignal?: boolean;
}

function renderStockChipBadges(meta?: StockMeta): string {
  if (!meta) return "";
  let badges = "";
  const flags = meta.flags ?? {};
  if (flags.attention) badges += `<span style="font-size: 10px; color: #d97706; margin-left: 3px;">⚠</span>`;
  if (flags.disposition) badges += `<span style="font-size: 10px; color: #dc2626; margin-left: 3px;">⛔</span>`;
  if (meta.chips) {
    const { foreignRatio, trustRatio, foreignBuyStreak, trustBuyStreak } = meta.chips;
    if (foreignRatio !== undefined && Math.abs(foreignRatio) >= 0.2) {
      const sign = foreignRatio > 0 ? "+" : "";
      const color = foreignRatio > 0 ? "#dc2626" : "#16a34a";
      badges += `<span style="font-size: 10px; color: ${color}; margin-left: 3px;">外本比 ${sign}${foreignRatio.toFixed(2)}%</span>`;
    }
    if (trustRatio !== undefined && Math.abs(trustRatio) >= 0.1) {
      const sign = trustRatio > 0 ? "+" : "";
      const color = trustRatio > 0 ? "#dc2626" : "#16a34a";
      badges += `<span style="font-size: 10px; color: ${color}; margin-left: 3px;">投本比 ${sign}${trustRatio.toFixed(2)}%</span>`;
    }
    if (foreignBuyStreak !== undefined && foreignBuyStreak >= 3) {
      badges += `<span style="font-size: 10px; background-color: #fee2e2; color: #991b1b; padding: 1px 4px; border-radius: 4px; margin-left: 3px;">外資連買${foreignBuyStreak}日</span>`;
    }
    if (trustBuyStreak !== undefined && trustBuyStreak >= 3) {
      badges += `<span style="font-size: 10px; background-color: #fee2e2; color: #991b1b; padding: 1px 4px; border-radius: 4px; margin-left: 3px;">投信連買${trustBuyStreak}日</span>`;
    }
  }
  if (meta.dayTradeRatio !== undefined && meta.dayTradeRatio >= 40) {
    badges += `<span style="font-size: 10px; color: #6b7280; margin-left: 3px;">沖${Math.round(meta.dayTradeRatio)}%</span>`;
  }
  return badges;
}

function renderMarketDashboard(market: MarketBlock | null | undefined): string {
  if (!market) return "";
  const rows: string[] = [];
  const taiex = market.taiex;
  if (taiex) {
    const changeSign = taiex.change >= 0 ? "+" : "";
    const changeColor = taiex.change >= 0 ? "#dc2626" : "#16a34a";
    rows.push(`<tr><td style="padding: 4px 8px; color: #6b7280;">加權指數</td><td style="padding: 4px 8px; font-weight: bold;">${taiex.close.toLocaleString()}</td><td style="padding: 4px 8px; color: ${changeColor}; font-weight: bold;">${changeSign}${taiex.change.toFixed(2)}</td></tr>`);
  }
  const tpex = market.tpex;
  if (tpex) {
    const changeSign = tpex.change >= 0 ? "+" : "";
    const changeColor = tpex.change >= 0 ? "#dc2626" : "#16a34a";
    rows.push(`<tr><td style="padding: 4px 8px; color: #6b7280;">櫃買指數</td><td style="padding: 4px 8px; font-weight: bold;">${tpex.close.toLocaleString()}</td><td style="padding: 4px 8px; color: ${changeColor}; font-weight: bold;">${changeSign}${tpex.change.toFixed(2)}</td></tr>`);
  }
  const breadth = market.breadth;
  if (breadth) {
    rows.push(`<tr><td style="padding: 4px 8px; color: #6b7280;">上漲/下跌</td><td style="padding: 4px 8px;" colspan="2"><span style="color: #dc2626;">${breadth.up}家</span> / <span style="color: #16a34a;">${breadth.down}家</span>　漲停 <strong style="color: #dc2626;">${breadth.limitUp}</strong> / 跌停 <strong style="color: #16a34a;">${breadth.limitDown}</strong></td></tr>`);
  }
  const dt = market.dayTrade;
  if (dt) {
    rows.push(`<tr><td style="padding: 4px 8px; color: #6b7280;">當沖比重</td><td style="padding: 4px 8px;" colspan="2">上市 ${dt.twseVolumePct.toFixed(2)}%　上櫃 ${dt.tpexVolumePct.toFixed(2)}%</td></tr>`);
  }
  const mfr = market.microFuturesRetail;
  if (mfr) {
    const netPct = mfr.retailNetPct.toFixed(2);
    const netColor = mfr.retailNetPct < 0 ? "#16a34a" : "#dc2626";
    rows.push(`<tr><td style="padding: 4px 8px; color: #6b7280;">微臺散戶淨多空</td><td style="padding: 4px 8px; color: ${netColor}; font-weight: bold;" colspan="2">${netPct}%　<span style="font-size: 11px; color: #9ca3af;">(${mfr.dataDate})</span></td></tr>`);
  }
  if (rows.length === 0) return "";
  return `<div style="background-color: #f8fafc; border: 1px solid #e2e8f0; padding: 15px; border-radius: 8px; margin-bottom: 20px;">
  <h3 style="margin-top: 0; color: #334155;">📊 市場儀表板</h3>
  <table style="border-collapse: collapse; font-size: 13px; width: 100%;">
    ${rows.join("\n    ")}
  </table>
</div>`;
}

function renderCategoryBadges(g: CategoryGroup, kind: "gainer" | "loser"): string {
  let badges = "";
  if (g.confidence === "low") {
    badges += `⚠ 題材未經新聞驗證`;
  }
  if (g.stage) {
    badges += g.stage;
  }
  if (kind === "loser" && g.retreatSignal) {
    badges += `🔻 退潮警訊`;
  }
  return badges;
}

// ---------------------------------------------------------------------------
// Tests: renderStockChipBadges
// ---------------------------------------------------------------------------

test("renderStockChipBadges: returns empty for undefined meta", () => {
  assert.equal(renderStockChipBadges(undefined), "");
});

test("renderStockChipBadges: shows ⚠ for attention flag", () => {
  const html = renderStockChipBadges({ pct: 5, flags: { attention: true } });
  assert.ok(html.includes("⚠"), "should contain attention icon");
});

test("renderStockChipBadges: shows ⛔ for disposition flag", () => {
  const html = renderStockChipBadges({ pct: 5, flags: { disposition: true } });
  assert.ok(html.includes("⛔"), "should contain disposition icon");
});

test("renderStockChipBadges: shows 外本比 badge when |foreignRatio| >= 0.2", () => {
  const html = renderStockChipBadges({ pct: 10, chips: { foreignNet: 0, trustNet: 0, dealerNet: 0, totalNet: 0, foreignRatio: 0.85 } });
  assert.ok(html.includes("外本比 +0.85%"), "should show positive foreignRatio");
});

test("renderStockChipBadges: shows 外本比 badge at exactly 0.2 threshold", () => {
  const html = renderStockChipBadges({ pct: 5, chips: { foreignNet: 0, trustNet: 0, dealerNet: 0, totalNet: 0, foreignRatio: 0.2 } });
  assert.ok(html.includes("外本比 +0.20%"), "should show badge at exactly 0.2");
});

test("renderStockChipBadges: shows 外本比 negative in green when foreignRatio < -0.2", () => {
  const html = renderStockChipBadges({ pct: -3, chips: { foreignNet: 0, trustNet: 0, dealerNet: 0, totalNet: 0, foreignRatio: -0.5 } });
  assert.ok(html.includes("外本比 -0.50%"), "should show negative foreignRatio");
  assert.ok(html.includes("#16a34a"), "negative should use green color");
});

test("renderStockChipBadges: skips 外本比 badge when |foreignRatio| < 0.2", () => {
  const html = renderStockChipBadges({ pct: 3, chips: { foreignNet: 0, trustNet: 0, dealerNet: 0, totalNet: 0, foreignRatio: 0.1 } });
  assert.ok(!html.includes("外本比"), "should NOT show badge for small foreignRatio");
});

test("renderStockChipBadges: shows 投本比 badge when |trustRatio| >= 0.1", () => {
  const html = renderStockChipBadges({ pct: 5, chips: { foreignNet: 0, trustNet: 0, dealerNet: 0, totalNet: 0, trustRatio: 0.25 } });
  assert.ok(html.includes("投本比 +0.25%"), "should show positive trustRatio");
});

test("renderStockChipBadges: skips 投本比 badge when |trustRatio| < 0.1", () => {
  const html = renderStockChipBadges({ pct: 5, chips: { foreignNet: 0, trustNet: 0, dealerNet: 0, totalNet: 0, trustRatio: 0.05 } });
  assert.ok(!html.includes("投本比"), "should NOT show badge for small trustRatio");
});

test("renderStockChipBadges: shows 外資連買N日 badge when foreignBuyStreak >= 3", () => {
  const html = renderStockChipBadges({ pct: 5, chips: { foreignNet: 0, trustNet: 0, dealerNet: 0, totalNet: 0, foreignBuyStreak: 5 } });
  assert.ok(html.includes("外資連買5日"), "should show foreign buy streak");
  assert.ok(html.includes("#991b1b"), "should use dark red text");
});

test("renderStockChipBadges: skips 外資連買 badge when foreignBuyStreak < 3", () => {
  const html = renderStockChipBadges({ pct: 5, chips: { foreignNet: 0, trustNet: 0, dealerNet: 0, totalNet: 0, foreignBuyStreak: 2 } });
  assert.ok(!html.includes("外資連買"), "should NOT show streak badge below threshold");
});

test("renderStockChipBadges: shows 投信連買N日 badge when trustBuyStreak >= 3", () => {
  const html = renderStockChipBadges({ pct: 5, chips: { foreignNet: 0, trustNet: 0, dealerNet: 0, totalNet: 0, trustBuyStreak: 3 } });
  assert.ok(html.includes("投信連買3日"), "should show trust buy streak");
});

test("renderStockChipBadges: shows 沖 badge when dayTradeRatio >= 40", () => {
  const html = renderStockChipBadges({ pct: 10, dayTradeRatio: 41.4 });
  assert.ok(html.includes("沖41%"), "should show day trade ratio");
});

test("renderStockChipBadges: no 沖 badge when dayTradeRatio < 40", () => {
  const html = renderStockChipBadges({ pct: 5, dayTradeRatio: 25 });
  assert.ok(!html.includes("沖"), "should NOT show day trade ratio below threshold");
});

// ---------------------------------------------------------------------------
// Tests: renderMarketDashboard
// ---------------------------------------------------------------------------

test("renderMarketDashboard: returns empty string for null", () => {
  assert.equal(renderMarketDashboard(null), "");
});

test("renderMarketDashboard: returns empty string for undefined", () => {
  assert.equal(renderMarketDashboard(undefined), "");
});

test("renderMarketDashboard: returns empty string for empty object", () => {
  assert.equal(renderMarketDashboard({}), "");
});

test("renderMarketDashboard: renders taiex with positive change in red", () => {
  const html = renderMarketDashboard({ taiex: { close: 44169.04, change: 1019.58, amount: 0 } });
  assert.ok(html.includes("加權指數"), "should contain 加權指數 label");
  assert.ok(html.includes("+1019.58"), "should show positive change");
  assert.ok(html.includes("#dc2626"), "positive change should be red");
  assert.ok(html.includes("📊 市場儀表板"), "should have dashboard header");
});

test("renderMarketDashboard: renders tpex with negative change in green", () => {
  const html = renderMarketDashboard({ tpex: { close: 300.0, change: -5.5, amount: 0 } });
  assert.ok(html.includes("櫃買指數"));
  assert.ok(html.includes("-5.50"));
  assert.ok(html.includes("#16a34a"), "negative should be green");
});

test("renderMarketDashboard: renders breadth with limitUp/limitDown", () => {
  const html = renderMarketDashboard({
    breadth: { up: 1652, down: 441, flat: 128, limitUp: 60, limitDown: 6 },
  });
  assert.ok(html.includes("1652家"), "should show up count");
  assert.ok(html.includes("441家"), "should show down count");
  assert.ok(html.includes(">60<"), "should show limitUp");
  assert.ok(html.includes(">6<"), "should show limitDown");
});

test("renderMarketDashboard: renders microFuturesRetail with negative netPct in green (bearish signal)", () => {
  const html = renderMarketDashboard({
    microFuturesRetail: {
      dataDate: "20260611",
      totalOI: 88651,
      instLong: 0,
      instShort: 0,
      retailLong: 0,
      retailShort: 0,
      retailNetPct: -39.49,
    },
  });
  assert.ok(html.includes("微臺散戶淨多空"));
  assert.ok(html.includes("-39.49%"));
  assert.ok(html.includes("20260611"), "should show dataDate");
  assert.ok(html.includes("#16a34a"), "negative retailNetPct → green");
});

// ---------------------------------------------------------------------------
// Tests: category badges (confidence, stage, retreatSignal)
// ---------------------------------------------------------------------------

test("renderCategoryBadges: shows ⚠ 題材未經新聞驗證 for low confidence", () => {
  const badges = renderCategoryBadges({ category: "test", stocks: [], confidence: "low" }, "gainer");
  assert.ok(badges.includes("⚠ 題材未經新聞驗證"));
});

test("renderCategoryBadges: shows stage chip", () => {
  const badges = renderCategoryBadges({ category: "test", stocks: [], stage: "擴散" }, "gainer");
  assert.ok(badges.includes("擴散"));
});

test("renderCategoryBadges: shows 🔻 退潮警訊 for loser retreatSignal", () => {
  const badges = renderCategoryBadges({ category: "test", stocks: [], retreatSignal: true }, "loser");
  assert.ok(badges.includes("🔻 退潮警訊"));
});

test("renderCategoryBadges: does NOT show 🔻 for gainer retreatSignal", () => {
  const badges = renderCategoryBadges({ category: "test", stocks: [], retreatSignal: true }, "gainer");
  assert.ok(!badges.includes("🔻 退潮警訊"), "retreat badge only for losers");
});

test("renderCategoryBadges: no badges for high confidence with no stage", () => {
  const badges = renderCategoryBadges({ category: "test", stocks: [], confidence: "high" }, "gainer");
  assert.equal(badges, "");
});

// Compile the actual render functions without executing the report script or touching data/.
// Keep these checks tied to production code rather than copying the new renderer here.
async function actualHomeRenderer(hedgeSnapshot: unknown = null) {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const ts = await import("typescript");
  const { computeMarketRegime } = await import("../scripts/lib/market-regime.ts");
  const { WATCH_LEVEL_LABELS, summarizeWatch } = await import("../scripts/lib/hedge-fund-watch.ts");
  const { renderFocus } = await import("../scripts/lib/trade-focus.ts");
  const source = readFileSync(new URL("../scripts/send-report.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("send-report.ts", source, ts.ScriptTarget.Latest, true);
  const wanted = new Set(["renderHome", "renderSummaryParagraphs", "renderMarketRegime", "renderMoneyFlow", "escHtml"]);
  const functions = ast.statements.filter((node) => ts.isFunctionDeclaration(node) && wanted.has(node.name?.text ?? ""));
  assert.equal(functions.length, wanted.size);
  const variables = ast.statements.filter((node) => ts.isVariableStatement(node) &&
    /^const (YAHOO_QUOTE|CHART_LINKS|STRENGTH_TIER_META|STRENGTH_TIER_ORDER|STRENGTH_DEFINITION|streakText|relText|upDown)\b/.test(node.getText(ast)));
  const js = ts.transpileModule([...variables, ...functions].map((node) => node.getText(ast)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  return runInNewContext(`${js}\nrenderHome`, {
    computeMarketRegime, WATCH_LEVEL_LABELS, summarizeWatch, renderFocus, renderHoldingLevel: () => "", renderDecisionBoard: (date: string) => date ? `盤勢測試-${date}` : "",
    readDataJson: (path: string) => path === "data/hedge-fund-watch-latest.json" ? hedgeSnapshot : null,
  });
}

test("actual renderHome: decision board uses report date and precedes global signals", async () => {
  const render = await actualHomeRenderer();
  const html = render({ a: { date: "2026-12-10", summary: "摘要" }, tabs: [] });
  const position = html.indexOf("盤勢測試-2026-12-10");
  assert.ok(position >= 0 && position < html.indexOf("<!--WORLD_MARKETS-->"));
});

test("actual renderHome: money flow chips toggle and link to member technical analysis", async () => {
  const { JSDOM } = await import("jsdom");
  const renderHome = await actualHomeRenderer();
  const date = "2026-12-09";
  const row = { tier: "主流", rs60: 102, streakDays: 3, daysCapped: false, ret20Rel: 1 };
  const sectorStrength = [
    { ...row, sector: "有成分股", short: "有成分股", members: [["2330", "台積電"], ["A/B", "上櫃 <公司>", ".TWO"]] },
    { ...row, sector: "空成分股", short: "空成分股", members: [] },
    { ...row, sector: "舊格式", short: "舊格式" },
  ];
  const dom = new JSDOM(renderHome({ a: { date, summary: "摘要", rrg: { asOf: date, sectorStrength } }, tabs: [] }));
  try {
    const doc: Document = dom.window.document;
    assert.equal(doc.querySelectorAll("details.money-flow-chip").length, 1);
    const chip = doc.querySelector<HTMLDetailsElement>('details[title="有成分股"]')!;
    const summary = chip.querySelector("summary")!;
    assert.match(summary.textContent!, /強 3 日/);
    assert.equal(chip.open, false);
    summary.click();
    assert.equal(chip.open, true);
    assert.deepEqual(Array.from(chip.querySelectorAll("a"), (a) => [a.href, a.textContent, a.target, a.rel]), [
      ["https://tw.stock.yahoo.com/quote/2330.TW/technical-analysis", "台積電 2330", "_blank", "noopener"],
      ["https://tw.stock.yahoo.com/quote/A%2FB.TWO/technical-analysis", "上櫃 <公司> A/B", "_blank", "noopener"],
    ]);
    summary.click();
    assert.equal(chip.open, false);
    assert.equal(doc.querySelectorAll('span[title="空成分股"], span[title="舊格式"]').length, 2);
  } finally { dom.window.close(); }
});

test("actual renderHome: hedge fund row prefixes each level and separates the reasons", async () => {
  const { JSDOM } = await import("jsdom");
  const date = "2026-11-20";
  const cases = [
    { level: "red", lit: ["MTUM/SPY 11/20 新亮燈", "標普 500 槓桿基金極端偏多"], expected: "紅燈：MTUM/SPY 11/20 新亮燈；標普 500 槓桿基金極端偏多" },
    { level: "yellow", lit: ["MTUM/SPY 警戒期至 2027-02-19"], expected: "黃燈：MTUM/SPY 警戒期至 2027-02-19（資料不完整）", incomplete: true },
    { level: "green", status: "平靜", lit: [], expected: "綠燈：平靜" },
  ];
  for (const { expected, ...snapshot } of cases) {
    const renderHome = await actualHomeRenderer({ ...snapshot, asOf: date });
    const dom = new JSDOM(renderHome({ a: { date, summary: "摘要" }, tabs: [] }));
    try {
      const row = dom.window.document.querySelector('a[href="hedge-fund-watch.html"]')?.closest("tr");
      assert.equal(row?.cells[1].textContent, expected);
      assert.equal(row?.cells[2].textContent, date);
    } finally {
      dom.window.close();
    }
  }
});

test("actual renderHome: international signal precedes daily figures and supports legacy data", async () => {
  const renderHome = await actualHomeRenderer();
  const html = renderHome({
    a: { date: "2026-10-15", timestamp: "2026-10-15", summary: "今日摘要", intl: { indices: [{ key: "sp500", name: "標普500", close: 6000 }] } },
    tabs: [],
  });
  assert.ok(html.includes('class="market-regime"'));
  assert.ok(html.indexOf("國際多空燈號") < html.indexOf("今天的結論"));
  assert.ok(html.includes("資料缺"));
  assert.ok(html.includes("綠＝偏多"));
  assert.ok(html.includes("table-layout:fixed"));
  assert.ok(!html.includes("NaN"));
});

test("actual renderHome: signal renders even without intl", async () => {
  const renderHome = await actualHomeRenderer();
  const html = renderHome({ a: { timestamp: "2026-10-15", summary: "摘要" }, tabs: [] });
  assert.ok(html.includes("國際多空燈號"));
  assert.ok(html.includes("黃燈"));
});

test("actual renderHome: audio status shows running only for today, otherwise no audio", async () => {
  const { JSDOM } = await import("jsdom");
  const renderHome = await actualHomeRenderer();
  const date = "2026-11-03";
  const message = '<img src=x onerror="alert(1)">';
  for (const [status, expected] of [
    [{ date, state: "running" }, "⏳ 語音版製作中"],
    [{ date, state: "failed", message }, "今天沒有語音版"],
    [{ date: "2026-11-02", state: "running" }, "今天沒有語音版"],
    [null, "今天沒有語音版"],
  ] as const) {
    const dom = new JSDOM(renderHome({ a: { date, summary: "摘要" }, tabs: [] }), {
      url: "https://example.org/", runScripts: "outside-only",
    });
    try {
      let pollMs = 0;
      Object.assign(dom.window, {
        fetch: async (path: string, options: { cache: string }) => {
          assert.equal(options.cache, "no-store");
          const value = path === "audio-status.json" ? status : { date: "2026-11-02" };
          return { ok: value !== null, json: async () => value };
        },
        setInterval: (_load: unknown, ms: number) => { pollMs = ms; },
      });
      dom.window.eval(dom.window.document.querySelector("script")!.textContent!);
      await new Promise((r) => setTimeout(r, 0));
      const doc = dom.window.document;
      assert.equal(doc.querySelector("#daily-audio")!.hidden, false);
      assert.equal(doc.querySelector("#daily-audio-title")!.textContent, expected);
      assert.equal(doc.querySelector("#daily-audio-title img"), null);
      assert.equal(doc.querySelector("audio")!.hidden, true);
      assert.equal(doc.querySelector("#daily-audio-feed")!.hidden, true);
      assert.equal(pollMs, 60000);
    } finally { dom.window.close(); }
  }
});

test("foreign spot production card: fresh snapshot, states, recent trades and stale suppression", { skip: localOnly }, async () => {
  const { renderForeignSpotSignal } = await import("../scripts/lib/foreign-spot-card");
  const { calculateForeignSpotSignal, RULE } = await import("../scripts/fetch-foreign-spot-signal");
  const { readFileSync } = await import("node:fs");
  const data = JSON.parse(readFileSync(new URL("../data/backtest/foreign-spot-shock/daily.json", import.meta.url), "utf8"));
  const report = { ...calculateForeignSpotSignal(data), generatedAt: "2026-11-10T00:00:00Z", requestedTradingDate: "2026-11-05", stale: false, rule: RULE };
  const html = renderForeignSpotSignal(report, report.tradingDate);
  assert.ok(html.includes("外資大買大賣訊號"));
  assert.ok(html.includes("回測僅 13 筆，前向追蹤中"));
  assert.ok(html.includes("距觸發還差"));
  assert.ok(html.includes("實盤（模擬）：尚無完成交易"));
  assert.equal((html.match(/<td[^>]*>回測<\/td>/g) ?? []).length, 5);
  assert.ok(!html.includes("NaN"));
  assert.equal(renderForeignSpotSignal(null, report.tradingDate), "");
  assert.equal(renderForeignSpotSignal(report, "2026-11-10"), "");
  assert.equal(renderForeignSpotSignal({ ...report, stale: true }, report.tradingDate), "");
  const holding = renderForeignSpotSignal({ ...report, position: { status: "pending-exit", entryDate: "2026-11-04", entryPrice: 100, holdingDays: 1, returnPct: -3, sellStreak: 2, stopPrice: 97, reason: "<連賣>" } }, report.tradingDate);
  assert.ok(holding.includes("待出場")); assert.ok(holding.includes("停損價 97.00")); assert.ok(holding.includes("&lt;連賣&gt;"));
});

async function actualRetailRenderer() {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const ts = await import("typescript");
  const source = readFileSync(new URL("../scripts/send-report.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("send-report.ts", source, ts.ScriptTarget.Latest, true);
  const fn = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "renderRetailTrend")!;
  const js = ts.transpileModule(fn.getText(ast).replace(/^export /, ""), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  return runInNewContext(`${js}\nrenderRetailTrend`);
}

test("retail trend: 80-day window, persistent month ticks, extrema, toggles and hover date", async () => {
  const { JSDOM } = await import("jsdom");
  const render = await actualRetailRenderer();
  const history = Array.from({ length: 100 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 7, i + 1)).toISOString().slice(0, 10),
    retailNetLots: (i - 50) * 100, retailNetPct: null,
    taiexClose: i === 20 ? 25001 : i === 99 ? 28123 : 26000 + i,
  }));
  const dom = new JSDOM(render(history), { runScripts: "outside-only" });
  try {
    const doc: Document = dom.window.document;
    const payload = JSON.parse(doc.querySelector('.rt-data')!.textContent!);
    assert.equal(payload.d.length, 80);
    assert.equal(payload.d[0], "08-21");
    assert.equal(payload.g.bw, 4);
    assert.match(doc.querySelector('.rt-root')!.textContent!, /近80日/);
    const months = doc.querySelector('.rt-months')!.innerHTML;
    assert.deepEqual(Array.from(doc.querySelectorAll('.rt-months text'), el => el.textContent), ["8月", "9月", "10月", "11月"]);
    const checkLine = () => {
      const line = doc.querySelector('.rt-taiex polyline')!;
      assert.equal(line.getAttribute('stroke-width'), '2.6');
      assert.equal(doc.querySelectorAll('.rt-taiex circle').length, 2);
      const labels = Array.from(doc.querySelectorAll('.rt-taiex text')).filter(el => /^[高低] /.test(el.textContent!));
      assert.equal(labels.length, 2);
      assert.ok(labels.some(el => el.textContent === '高 28,123（11/08）' && el.getAttribute('text-anchor') === 'end'));
      assert.ok(labels.some(el => el.textContent === '低 25,001（08/21）' && el.getAttribute('text-anchor') === 'start'));
    };
    checkLine();
    assert.equal(doc.querySelector('.rt-legend line')!.getAttribute('stroke-width'), '2.6');
    const script = Array.from(doc.querySelectorAll('script')).find(el => !el.type)!;
    Object.defineProperty(doc, 'currentScript', { value: script, configurable: true });
    dom.window.eval(script.textContent!);
    checkLine();
    const toggle = doc.querySelector<HTMLInputElement>('[data-k="t"]')!;
    toggle.checked = false;
    toggle.dispatchEvent(new dom.window.Event('change'));
    assert.equal(doc.querySelectorAll('.rt-taiex circle').length, 0);
    assert.equal(doc.querySelector('.rt-months')!.innerHTML, months);
    toggle.checked = true;
    toggle.dispatchEvent(new dom.window.Event('change'));
    checkLine();
    const svg = doc.querySelector<SVGSVGElement>('.rt-svg')!;
    svg.getBoundingClientRect = () => ({ left: 0, width: 560, top: 0, height: 220 } as DOMRect);
    svg.dispatchEvent(new dom.window.MouseEvent('mousemove', { clientX: 506 }));
    const date = doc.querySelector<HTMLElement>('.rt-tip div')!;
    assert.equal(date.textContent, '11/08（週日）');
    assert.equal(date.style.fontSize, '12px');
    assert.equal(date.style.fontWeight, 'bold');
    assert.equal(doc.querySelector('.rt-date')!.textContent, '11/08');
    assert.equal(doc.querySelector<SVGGElement>('.rt-hover')!.style.display, '');
    svg.dispatchEvent(new dom.window.MouseEvent('mouseleave'));
    assert.equal(doc.querySelector<SVGGElement>('.rt-hover')!.style.display, 'none');
  } finally { dom.window.close(); }
});

test("retail trend: skips crowded first month and handles missing TAIEX", async () => {
  const { JSDOM } = await import("jsdom");
  const render = await actualRetailRenderer();
  const history = Array.from({ length: 80 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 7, i + 31)).toISOString().slice(0, 10),
    retailNetLots: 100, taiexClose: null,
  }));
  const dom = new JSDOM(render(history));
  try {
    assert.equal(dom.window.document.querySelector('.rt-months text')!.textContent, '9月');
    assert.equal(dom.window.document.querySelectorAll('.rt-taiex circle').length, 0);
    assert.ok(!dom.window.document.querySelector('svg')!.outerHTML.includes('NaN'));
  } finally { dom.window.close(); }
});

// Exercise the real section assembly, summary markup, linkification and hash routing.
async function actualSummaryReport(picksHtml = "") {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const ts = await import("typescript");
  const nav = await import("../scripts/lib/nav.ts");
  const { linkifyStocks } = await import("../scripts/lib/stock-links.ts");
  const source = readFileSync(new URL("../scripts/send-report.ts", import.meta.url), "utf8");
  const ast = ts.createSourceFile("send-report.ts", source, ts.ScriptTarget.Latest, true);
  const wanted = new Set(["renderHtml", "renderHome", "renderSummaryParagraphs", "escHtml"]);
  const nodes = ast.statements.filter(node =>
    ts.isFunctionDeclaration(node) && wanted.has(node.name?.text ?? "") ||
    ts.isVariableStatement(node) && /^const (YAHOO_QUOTE|CHART_LINKS)\b/.test(node.getText(ast)));
  const js = ts.transpileModule(nodes.map(node => node.getText(ast)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const blank = () => "";
  return runInNewContext(`${js}\nrenderHtml`, {
    ...nav, linkifyStocks, FONT_STACK: "sans-serif", WEB_CSS: "",
    sortGroupsByMemberCount: (groups: unknown[]) => groups,
    renderCategoryBlock: blank, renderMarketDashboard: () => '<div id="dashboard">市場儀表板</div>',
    renderIntl: (intl: { summary: string }) => intl ? `<h3>🌐 國際情勢</h3><p>${intl.summary}</p>` : "",
    renderKol: blank, renderRrg: blank, renderIndexContribution: blank, renderTdcc: blank,
    renderLegend: blank, renderScoringRubric: blank, renderPicks: () => picksHtml,
    renderMarketRegime: blank, renderHoldingLevel: blank, renderMoneyFlow: blank, renderDecisionBoard: blank, renderFocus: blank, readDataJson: () => null,
  });
}

function reportPanel(doc: Document, label: string): HTMLElement | undefined {
  return Array.from(doc.querySelectorAll<HTMLElement>('.tabpanel')).find(el => el.getAttribute('data-label') === label);
}

test("two-part summaries render in home and market overview with company links and escaping", async () => {
  const { JSDOM } = await import("jsdom");
  const render = await actualSummaryReport();
  const dom = new JSDOM(render({ date: "2026-11-09", summary: '台積電主線\n<script>', marketSummary: '市場量能與台積電', gainers: [], losers: [] }, {}, new Map()));
  try {
    for (const label of ["🏠 總覽", "📊 市場總覽"]) {
      const panel = reportPanel(dom.window.document, label)!;
      assert.deepEqual(Array.from(panel.querySelectorAll('h4'), el => el.textContent), ["市場總覽", "產業與個股"]);
      assert.ok(panel.textContent!.indexOf('市場量能') < panel.textContent!.indexOf('台積電主線'));
      assert.ok(panel.innerHTML.includes('&lt;script&gt;'));
      const summaries = Array.from(panel.querySelectorAll('h4 + p'));
      assert.equal(summaries.length, 2);
      assert.ok(summaries.every(p => p.querySelector('a[href*="/2330"]')));
    }
  } finally { dom.window.close(); }
});

test("legacy summary preserves single paragraph and exact styles without new headings", async () => {
  const { JSDOM } = await import("jsdom");
  const render = await actualSummaryReport();
  for (const marketSummary of [undefined, "", "  "]) {
    const dom = new JSDOM(render({ summary: '舊摘要\n第二行', marketSummary, gainers: [], losers: [] }, {}, new Map()));
    try {
      const home = reportPanel(dom.window.document, "🏠 總覽")!;
      const market = reportPanel(dom.window.document, "📊 市場總覽")!;
      assert.equal(home.querySelectorAll('h4').length, 0);
      assert.equal(market.querySelectorAll('h4').length, 0);
      assert.ok(home.innerHTML.includes('<p style="margin:0; font-size:14px; line-height:1.8; color:#1f2937;">舊摘要<br>第二行</p>'));
      assert.ok(market.innerHTML.includes('<p style="line-height: 1.6; margin-bottom: 0;">舊摘要<br>第二行</p>'));
    } finally { dom.window.close(); }
  }
});

test("international content follows dashboard in market tab and old hashes still activate it", async () => {
  const { JSDOM } = await import("jsdom");
  const render = await actualSummaryReport();
  const html = render({ summary: '摘要', gainers: [], losers: [], intl: { summary: '國際測試內容' } }, {}, new Map());
  const dom = new JSDOM(html, { url: `https://example.org/#tab=${encodeURIComponent('🌐 國際情勢')}`, runScripts: "outside-only" });
  try {
    const doc: Document = dom.window.document;
    // Run only the tab router; audio polling is covered separately.
    dom.window.eval(doc.scripts[doc.scripts.length - 1].textContent!);
    assert.equal(reportPanel(doc, "🌐 國際情勢"), undefined);
    assert.equal(doc.querySelector('[data-tab="🌐 國際情勢"]'), null);
    const market = reportPanel(doc, "📊 市場總覽")!;
    assert.ok(market.innerHTML.indexOf('市場儀表板') < market.innerHTML.indexOf('國際測試內容'));
    assert.ok(market.innerHTML.includes('<h3>🌐 國際情勢</h3>'));
    assert.equal(market.style.display, '');
    assert.equal(reportPanel(doc, "🏠 總覽")!.style.display, 'none');
    const intlLine = Array.from(reportPanel(doc, "🏠 總覽")!.querySelectorAll('div')).find(el => el.textContent?.includes('🌐 國際') && el.textContent?.includes('國際測試內容') && el.querySelectorAll('a').length === 1);
    const intlLink = intlLine?.querySelector('a');
    assert.equal(intlLink?.getAttribute('href'), '#tab=' + encodeURIComponent('📊 市場總覽'));
  } finally { dom.window.close(); }
});


test("舊選股池 hash 轉入觀察名單，頁面只呈現新名稱", async () => {
  const { JSDOM } = await import("jsdom");
  const render = await actualSummaryReport("<p>觀察名單內容</p>");
  const html = render({ summary: "摘要", gainers: [], losers: [] }, {}, new Map());
  const dom = new JSDOM(html, { url: `https://example.org/#tab=${encodeURIComponent("🏆 終極選股池")}`, runScripts: "outside-only" });
  try {
    const doc = dom.window.document;
    dom.window.eval(doc.scripts[doc.scripts.length - 1].textContent!);
    assert.equal(reportPanel(doc, "👀 觀察名單")!.style.display, "");
    assert.equal(reportPanel(doc, "🏠 總覽")!.style.display, "none");
    assert.ok(!html.includes("終極選股池"));
  } finally { dom.window.close(); }
});
