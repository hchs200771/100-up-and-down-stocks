import assert from "node:assert/strict";
import test from "node:test";

import { renderFactorLabPage, type FactorExperiment } from "../scripts/lib/factor-lab-page.ts";

const experiment: FactorExperiment = {
  id: "sections-test",
  date: "2026-11-13",
  title: "分標的實驗",
  question: "不同標的的結果如何？",
  verdict: "有條件",
  verdictNote: "依標的而異",
  summary: "各標的分開呈現",
  method: "比較每日資料",
  source: { script: "scripts/research-example.ts" },
};

test("sections render their content in order between top-level content and caveats", () => {
  const html = renderFactorLabPage([{
    ...experiment,
    stats: [{ label: "全體樣本", value: "100 天" }],
    findings: ["全體發現"],
    charts: [{ file: "all.svg", caption: "全體圖表" }],
    sections: [
      {
        title: "上市指數",
        intro: "比較 **上市** 結果",
        stats: [{ label: "上市樣本", value: "60 天", note: "**有效**樣本" }],
        findings: ["上市發現"],
        charts: [{ file: "taiex.svg", caption: "上市圖表" }],
      },
      {
        title: "上櫃指數",
        stats: [{ label: "上櫃樣本", value: "40 天" }],
        charts: [{ file: "otc.svg", caption: "上櫃圖表" }],
      },
    ],
    caveats: ["樣本有限"],
  }], new Map([
    ["sections-test/all.svg", '<svg><title>all</title></svg>'],
    ["sections-test/taiex.svg", '<svg><title>taiex</title></svg>'],
    ["sections-test/otc.svg", '<svg><title>otc</title></svg>'],
  ]));

  const ordered = [
    '<span class="cname">全體樣本</span>',
    "<p>全體發現</p>",
    "<figcaption>全體圖表</figcaption>",
    '<section class="part"><h3>上市指數</h3>',
    '<p class="part-intro">比較 <b>上市</b> 結果</p>',
    '<span class="cname">上市樣本</span>',
    "<p>上市發現</p>",
    "<figcaption>上市圖表</figcaption>",
    "<title>taiex</title>",
    '<section class="part"><h3>上櫃指數</h3>',
    '<span class="cname">上櫃樣本</span>',
    "<figcaption>上櫃圖表</figcaption>",
    "<title>otc</title>",
    "<h3>限制與注意</h3>",
  ];
  let previous = -1;
  for (const fragment of ordered) {
    const index = html.indexOf(fragment);
    assert.ok(index > previous, `${fragment} should appear after the preceding content`);
    previous = index;
  }
  assert.ok(html.includes('<span class="cdesc"><b>有效</b>樣本</span>'));
});

test("an experiment with only sections has an expandable body and escapes section titles", () => {
  const html = renderFactorLabPage([{
    ...experiment,
    sections: [{ title: "標的 <A>" }],
  }], {});

  assert.ok(html.includes('<section id="sections-test" class="collapsible">'));
  assert.ok(html.includes('aria-controls="sections-test-body"'));
  assert.ok(html.includes('<section class="part"><h3>標的 &lt;A&gt;</h3>'));
});
