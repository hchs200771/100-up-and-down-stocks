import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { JSDOM } from "jsdom";
import { mergeCreditHistory } from "../scripts/fetch-credit-spreads.ts";

const source = readFileSync(new URL("../scripts/send-report.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("send-report.ts", source, ts.ScriptTarget.Latest, true);
function renderer(name: string) {
  const node = ast.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name)!;
  const js = ts.transpileModule(node.getText(ast).replace(/^export /, ""), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  return runInNewContext(`${js}\n${name}`, {});
}
const renderCredit = renderer("renderCreditVsSp500");
const renderRetail = renderer("renderRetailTrend");

test("credit history aligns dates, converts bps and omits absent/nonfinite stock values without mutation", () => {
  const hy = [{ date: "2026-11-06", value: 3.21 }, { date: "2026-11-04", value: 3.1 }, { date: "2026-11-05", value: 3.2 }];
  const before = structuredClone(hy);
  assert.deepEqual(mergeCreditHistory(hy, [
    { date: "2026-11-04", value: 6000.12 }, { date: "2026-11-05", value: NaN }, { date: "2026-11-03", value: 5900 },
  ]), [
    { date: "2026-11-04", hyOas: 310, sp500: 6000.12 }, { date: "2026-11-05", hyOas: 320 }, { date: "2026-11-06", hyOas: 321 },
  ]);
  assert.deepEqual(hy, before);
  assert.deepEqual(mergeCreditHistory(hy, []), mergeCreditHistory(hy, []).map(({ date, hyOas }) => ({ date, hyOas })));
});

test("credit history keeps latest 300 sorted HY rows", () => {
  const hy = Array.from({ length: 305 }, (_, i) => ({ date: new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10), value: 3 }));
  const result = mergeCreditHistory([...hy].reverse(), hy.map(p => ({ ...p, value: 6000 })));
  assert.equal(result.length, 300);
  assert.equal(result[0].date, hy[5].date);
  assert.equal(result[299].date, hy[304].date);
  assert.ok(result.every(p => p.sp500 === 6000));
});

test("credit SVG renders two paths, latest values and 21-session change without JS", () => {
  const rows = Array.from({ length: 90 }, (_, i) => ({ date: new Date(Date.UTC(2026, 6, i + 1)).toISOString().slice(0, 10), hyOas: 300 + i, sp500: 6000 + i }));
  const html = renderCredit(rows);
  const doc = new JSDOM(html).window.document;
  assert.equal(doc.querySelectorAll("svg path").length, 2);
  assert.ok(html.includes("近64個美國交易日")); // 90 個日曆日只有 64 個交易日，少於 80 日視窗
  assert.ok(html.includes("2026-09-28"));
  assert.ok(html.includes("6,089.00"));
  assert.ok(html.includes("389 bps"));
  assert.ok(html.includes("+31 bps"));
  assert.ok(html.includes("不是領先指標"));
  assert.equal(doc.querySelectorAll("script").length, 0);
  // Larger spreads must appear higher on the un-reversed right axis.
  const d = doc.querySelector(".credit-hyOas")!.getAttribute("d")!;
  const ys = [...d.matchAll(/[ML][\d.]+,([\d.]+)/g)].map(m => Number(m[1]));
  assert.ok(ys[0] > ys.at(-1)!);
});

test("credit SVG supports HY-only legacy data, gaps, flat/single values and empty input", () => {
  assert.equal(renderCredit([]), "");
  for (const rows of [[{ date: "2026-11-06", hyOas: 300 }], [{ date: "2026-11-05", hyOas: 300 }, { date: "2026-11-06", hyOas: 300 }]]) {
    const html = renderCredit(rows);
    assert.equal(new JSDOM(html).window.document.querySelectorAll("svg path").length, 1);
    assert.ok(html.includes("300 bps"));
    assert.ok(!html.includes("NaN"));
  }
  const html = renderCredit([{ date: "2026-11-04", hyOas: 300, sp500: 6000 }, { date: "2026-11-05", hyOas: 301 }, { date: "2026-11-06", hyOas: 302, sp500: 6100 }]);
  const d = new JSDOM(html).window.document.querySelector("path.credit-sp500")!.getAttribute("d")!;
  assert.equal((d.match(/M/g) ?? []).length, 2);
});

test("retail removes credit and draws breadth 20% threshold in static SVG and interactive repaint", () => {
  const history = [{ date: "2026-11-05", retailNetLots: 100, taiexClose: 30000 }, { date: "2026-11-06", retailNetLots: 200, taiexClose: 30100 }];
  const html = renderRetail(history, [], { credit: [{ date: "2026-11-05", hyOas: 300 }], breadth: history.map(p => ({ date: p.date, pctAboveMa60: 15 })) });
  assert.ok(!/信用利差|HY|hyOas|on\.c|D\.c|data-k="c"/.test(html));
  const dom = new JSDOM(html, { runScripts: "dangerously" });
  // Before scripts execute, the server's SVG must contain the reference line.
  const staticDoc = new JSDOM(html).window.document;
  assert.ok(staticDoc.querySelector(".rt-breadth")!.textContent!.includes("20% 極端低檔"));
  assert.ok(staticDoc.querySelector('.rt-breadth line[stroke-dasharray]'));
  const cb = dom.window.document.querySelector('input[data-k="b"]') as HTMLInputElement;
  cb.checked = true;
  cb.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  assert.ok(dom.window.document.querySelector(".rt-taiex")!.textContent!.includes("20% 極端低檔"));
  assert.ok(dom.window.document.querySelector('.rt-taiex line[stroke-dasharray]'));
  dom.window.close();
});
