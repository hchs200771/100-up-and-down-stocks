import assert from "node:assert/strict";
import test from "node:test";
import { scoreThemes, snapshotEnd, themesByTicker, type ThemeArticle } from "../scripts/lib/theme-radar.ts";
import { canonicalTheme, mergeThemes, tagArticles, themeTagPrompt, type ThemeTags } from "../scripts/lib/theme-tagger.ts";
import { parseThemeFeed } from "../scripts/lib/theme-feed.ts";
import { renderThemePage } from "../scripts/lib/theme-page.ts";
import { renderSubpageNav } from "../scripts/lib/nav.ts";

const asOf = "2026-09-21";
const day = 86_400_000;
const end = snapshotEnd(asOf);
const article = (id: string, time = end - 1): ThemeArticle => ({
  id, source: "fixture", publishedAt: new Date(time).toISOString(), title: id, body: "", url: "https://example.com/a",
});
function fixture(recent: number, prior: number) {
  const articles = Array.from({ length: recent + prior }, (_, i) => article(`${i}`, end - (i < recent ? 1 : 8) * day));
  const tags: ThemeTags = Object.fromEntries(articles.map(({ id }) => [id, { themes: ["CPO"], stocks: ["2330"] }]));
  return { articles, tags };
}

test("RSS and Atom parsing keeps publication dates and deduplicates tracking links", () => {
  const rss = `<rss><channel><item><title>CPO 擴產</title><link>https://example.com/a?utm_source=mail</link><pubDate>Mon, 21 Sep 2026 10:00:00 +0800</pubDate><description>新設備</description></item></channel></rss>`;
  const atom = `<feed><entry><title>CPO 擴產</title><link href="https://example.com/a"/><published>2026-09-21T02:00:00Z</published><summary>新設備</summary></entry></feed>`;
  assert.equal(parseThemeFeed(rss, "rss")[0].id, parseThemeFeed(atom, "atom")[0].id);
  assert.equal(parseThemeFeed(rss, "rss")[0].publishedAt, "2026-09-21T02:00:00.000Z");
  assert.equal(parseThemeFeed("<rss><channel><item><title>沒有日期</title></item></channel></rss>", "rss").length, 0);
});

test("theme status thresholds and source warnings preserve ticker integration", () => {
  for (const [recent, prior, status] of [[3, 0, "新出現"], [3, 4, "升溫"], [0, 8, "降溫"], [1, 12, "降溫"], [2, 0, "持平"], [3, 5, "持平"], [0, 7, "持平"]] as const) {
    const { articles, tags } = fixture(recent, prior);
    const score = scoreThemes(articles, tags, asOf)[0];
    assert.equal(score.status, status);
    assert.equal(score.ratio, (recent + 1) / (prior / 4 + 1));
    assert.equal(score.priorWeekly, prior / 4);
    assert.equal(score.recentMentions, recent);
    assert.equal(score.accelerating, status === "新出現" || status === "升溫");
    assert.equal(themesByTicker([score]).has("2330"), score.accelerating);
    assert.equal(scoreThemes(articles, tags, asOf, ["RSS failure"])[0].accelerating, false);
  }
  const { articles, tags } = fixture(1, 0);
  assert.deepEqual(scoreThemes(articles, tags, asOf), []);
});

test("Taipei rolling windows include boundaries, shares and the six most mentioned stocks", () => {
  const articles = [article("a", end - 7 * day), article("b", end - 35 * day), article("c", end - 7 * day - 1), article("d"), article("future", end), article("old", end - 35 * day - 1)];
  const tags = Object.fromEntries(articles.filter((a) => a.id !== "d").map(({ id }) => [id, { themes: ["CPO", "CPO"], stocks: ["7", "6", "5", "4", "3", "2", "1"] }]));
  tags.b.stocks = ["7", "7"];
  const score = scoreThemes([...articles, articles[0]], tags, asOf)[0];
  assert.equal(score.recentMentions, 1);
  assert.equal(score.priorWeekly, 0.5);
  assert.equal(score.recentShare, 0.5);
  assert.equal(score.baselineShare, 1);
  assert.deepEqual(score.tickers, ["7", "1", "2", "3", "4", "5"]);
  assert.deepEqual(score.sampleArticles?.map((a) => a.id), ["a", "c"]);
});

test("tag cache skips all cached entries, caps newest first, maps names and drops unknown stocks", async () => {
  const cached = { saved: { themes: ["CPO"], stocks: ["2330"] }, empty: { themes: [], stocks: [] } };
  const articles = [article("saved"), article("empty"), article("older", end - day), article("newest")];
  let calls = 0;
  const result = await tagArticles(articles, cached, async (batch, known) => {
    calls++;
    assert.deepEqual(batch.map((a) => a.id), ["newest"]);
    assert.deepEqual(known, ["CPO"]);
    return batch.map(({ id }) => ({ id, themes: ["CPO"], stocks: ["台積電", "不存在的外國公司"] }));
  }, 1);
  assert.equal(calls, 1);
  assert.deepEqual(result.tags.newest.stocks, ["2330"]);
  assert.equal(Object.hasOwn(cached, "newest"), false);
  await tagArticles([article("newest")], result.tags, async () => { throw new Error("不應重送"); });
  const prompt = themeTagPrompt([{ ...article("prompt"), body: "字".repeat(400) }], ["CPO"]);
  assert.ok(prompt.includes('"body":"' + "字".repeat(300) + '"'));
  assert.ok(!prompt.includes("字".repeat(301)));
});

test("tagger limits concurrency and retries failed or incomplete batches without caching them", async () => {
  const articles = Array.from({ length: 401 }, (_, i) => article(String(i), end - i));
  let active = 0;
  let peak = 0;
  const result = await tagArticles(articles, {}, async (batch) => {
    active++;
    peak = Math.max(peak, active);
    assert.ok(batch.length <= 80);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    if (batch[0].id === "80") throw new Error("fake failure");
    if (batch[0].id === "160") return [];
    return batch.map(({ id }) => ({ id, themes: [], stocks: [] }));
  });
  assert.equal(peak, 3);
  assert.equal(result.warnings.length, 2);
  assert.equal(Object.keys(result.tags).length, 241);
  const retry = await tagArticles(articles, result.tags, async (batch) => batch.map(({ id }) => ({ id, themes: [], stocks: [] })));
  assert.equal(Object.keys(retry.tags).length, 401);
  assert.deepEqual(retry.warnings, []);
});

test("theme page retains navigation, escapes titles and themes, blocks unsafe links and sorts hot first", () => {
  const { articles, tags } = fixture(3, 0);
  articles[0].title = '<script>alert("x")</script>';
  articles[0].url = "javascript:alert(1)";
  tags["0"].themes.push("<unsafe>");
  const signals = scoreThemes(articles, tags, asOf);
  const html = renderThemePage({ date: asOf, generatedAt: asOf, articles: articles.length, warnings: ["<bad>"], signals }, articles, tags);
  assert.ok(html.includes(renderSubpageNav("themes.html")));
  assert.ok(html.includes('<details class="howto">'));
  assert.ok(html.includes('chip hot'));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("&lt;unsafe&gt;"));
  assert.ok(html.includes("&lt;bad&gt;"));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(!html.includes("資料累積中"));
  assert.ok(html.includes("題材熱度"));
});

test("aliases combine counts and deduplicate each article without changing raw tags", () => {
  const articles = [article("a"), article("b"), article("c", end - 8 * day)];
  const tags: ThemeTags = {
    a: { themes: ["記憶體", "先進記憶體", "DRAM漲價"], stocks: ["2330"] },
    b: { themes: ["先進記憶體"], stocks: ["2330"] },
    c: { themes: ["DRAM漲價"], stocks: [] },
  };
  const original = structuredClone(tags);
  const aliases = { "先進記憶體": "記憶體", "DRAM漲價": "先進記憶體" };
  const signals = scoreThemes(articles, tags, asOf, [], aliases);
  assert.equal(signals.length, 1);
  assert.equal(signals[0].name, "記憶體");
  assert.equal(signals[0].recentMentions, 2);
  assert.equal(signals[0].recentShare, 1);
  assert.equal(signals[0].priorWeekly, 0.25);
  assert.equal(signals[0].baselineShare, 1);
  assert.deepEqual(tags, original);
  const html = renderThemePage({ date: asOf, generatedAt: asOf, articles: 3, warnings: [], signals }, articles, tags, aliases);
  assert.ok(html.includes("<strong>記憶體</strong><small>含：先進記憶體、DRAM漲價</small>"));
  assert.equal((html.match(/<td>記憶體<\/td>/g) ?? []).length, 2);
  assert.ok(!html.includes("<td>記憶體、"));
});

test("merge receives all counts once, adds aliases and never overwrites existing keys or canonical names", async () => {
  const tags: ThemeTags = {
    a: { themes: ["先進記憶體", "先進記憶體", "DRAM漲價"], stocks: [] },
    b: { themes: ["記憶體", "DRAM漲價"], stocks: [] },
  };
  const cached = { "先進記憶體": "記憶體" };
  let calls = 0;
  const result = await mergeThemes(tags, cached, async (names, known) => {
    calls++;
    assert.deepEqual(Object.fromEntries(names.map(({ name, count }) => [name, count])), { "先進記憶體": 1, "DRAM漲價": 2, "記憶體": 1 });
    assert.deepEqual(known, ["記憶體"]);
    return [{ alias: "先進記憶體", canonical: "HBM" }, { alias: "記憶體", canonical: "DRAM漲價" },
      { alias: "DRAM漲價", canonical: "記憶體" }];
  });
  assert.equal(calls, 1);
  assert.deepEqual(result.aliases, { ...cached, "DRAM漲價": "記憶體" });
  assert.deepEqual(cached, { "先進記憶體": "記憶體" });
  assert.deepEqual(result.warnings, []);
  const skipped = await mergeThemes(tags, result.aliases, async () => { throw new Error("不應重送"); });
  assert.deepEqual(skipped.warnings, []);
});

test("merge failures warn and preserve aliases so scoring continues", async () => {
  const { articles, tags } = fixture(3, 0);
  const cached = { "共同封裝光學": "CPO" };
  tags["0"].themes.push("新題材");
  const failed = await mergeThemes(tags, cached, async () => { throw new Error("fake timeout"); });
  assert.deepEqual(failed.aliases, cached);
  assert.match(failed.warnings[0], /fake timeout/);
  assert.equal(scoreThemes(articles, tags, asOf, [], failed.aliases)[0].recentMentions, 3);
  const cycle = await mergeThemes({ a: { themes: ["A", "B"], stocks: [] } }, {}, async () => [
    { alias: "A", canonical: "B" }, { alias: "B", canonical: "A" },
  ]);
  assert.deepEqual(cycle.aliases, {});
  assert.match(cycle.warnings[0], /循環/);
  assert.equal(canonicalTheme("A", { A: "B", B: "A" }), "A");
});
