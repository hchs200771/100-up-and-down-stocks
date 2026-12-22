import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifier, instrument } from "../scripts/lib/stock-classification.ts";

test("funds and notes keep their underlying asset and direction", () => {
  assert.equal(instrument({ code: "00674R", name: "期元大S&P黃金反1" }), "黃金反向ETF");
  assert.equal(instrument({ code: "00632R", name: "元大台灣50反1" }), "台股指數反向ETF");
  assert.equal(instrument({ code: "00680L", name: "元大美債20正2" }), "美債槓桿ETF");
  assert.equal(instrument({ code: "02001L", name: "富邦蘋果正二N" }), "槓桿ETN");
  assert.equal(instrument({ code: "4950", name: "金耘國際" }), undefined);
});

test("industry references use codes and exclude today and future reports", () => {
  const root = mkdtempSync(join(tmpdir(), "sector-test-"));
  try {
    for (const name of ["revenue-history", "analysis-history"]) mkdirSync(join(root, name));
    writeFileSync(
      join(root, "revenue-history/2026-11.json"),
      JSON.stringify({ stocks: { "1234": { ind: "食品工業" } } }),
    );
    for (const date of ["2026-12-09", "2026-12-10", "2026-12-11", "2026-12-14"]) {
      writeFileSync(
        join(root, "analysis-history", date + ".json"),
        JSON.stringify({
          date,
          gainers: [{ category: date < "2026-12-11" ? "電信服務" : "未來分類", stocks: ["測試(1235)"] }],
          losers: [],
        }),
      );
    }
    const lookup = classifier("2026-12-11", root);
    assert.equal(lookup({ code: "1234", name: "黃金光電" }).category, "食品工業");
    assert.equal(lookup({ code: "9999", name: "黃金光電" }).category, undefined);
    assert.deepEqual(lookup({ code: "1235", name: "測試" }), { category: "電信服務", previous: [] });
    assert.equal(lookup({ code: "3037", name: "欣興" }).category, "ABF/BT載板");
    assert.equal(lookup({ code: "7799", name: "禾榮科" }).category, "醫材/檢測與醫療通路");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
