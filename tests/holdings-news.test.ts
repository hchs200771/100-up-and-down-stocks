import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { workerArgs } from "../scripts/claude-report-worker.ts";
import test from "node:test";
import { reviewHtml } from "../scripts/build-private-pages.ts";
import { checkNews, sinceOf, targetsOf, newsPrompt, thesisAlertHtml, heldNews } from "../scripts/lib/holdings-news.ts";

const profile = { industry: "磷化銦基板", keywords: ["磷化銦"] };
const target = { code: "PEP", name: "PepsiCo", side: "多", reason: "供應少" };
const news = (over = {}) => ({ date: "2026-12-31", text: "對手宣布擴產", effect: "bad", source: "某報", url: "https://a.test/1", ...over });
const check = (items: unknown[], extra = {}) => checkNews({ company: { state: "", news: [] }, industry: { state: "對手變多", news: items }, thesis: "broken", why: "對手擴產", next: "" },
  { target, profile, date: "2026-12-31", today: "2027-01-01", since: "2026-12-30", seen: "https://a.test/1", snippets: [], ...extra });

test("新消息從前一天算起，隔了假日從上次檢查算起，最多七天", () => {
  assert.equal(sinceOf("2026-12-31"), "2026-12-30");
  assert.equal(sinceOf("2026-12-28", "2026-12-24"), "2026-12-24");
  assert.equal(sinceOf("2026-12-31", "2026-12-01"), "2026-12-24");
});

test("同一檔分兩筆只查一次", () => {
  assert.deepEqual(targetsOf([{ code: "1101", name: "台泥" }, { code: "1101", name: "台泥（加碼）", reason: "航太" }, { name: "無代碼" }]).map((t) => [t.name, t.reason]), [["台泥", "航太"]]);
});

test("沒查到的網址、未來日期、沒出處的數字都不採用；沒有事實就不能說理由變了", () => {
  assert.equal(check([news()]).item.thesis, "broken");
  for (const bad of [{ url: "https://made.up/1" }, { date: "2027-02-01" }, { text: "擴產 350 倍" }, { url: "", source: "沒給過的報告" }]) {
    const { item } = check([news(bad)]);
    assert.deepEqual([item.industry.news.length, item.thesis], [0, "holds"]);
  }
});

test("頁面：理由變了放最上面，沒有新消息列最近一則，賣掉的不顯示", () => {
  const broken = check([news({ text: "<b>對手擴產" })]).item, quiet = { ...check([news({ date: "2026-12-20" })]).item, code: "KO", name: "Coca-Cola", thesis: "holds" as const };
  const sold = { ...broken, code: "SOLD", name: "已賣出" };
  const html = reviewHtml({ date: "2026-12-31", holdings: [{ name: "Coca-Cola", code: "KO", note: "" }, { name: "PepsiCo", code: "PEP", side: "多", note: "" }] }, null, { date: "2026-12-31", items: [quiet, sold, broken] });
  assert.match(html, /公司或產業有對持倉不利的變化：1 檔/);
  assert.ok(html.indexOf("對持倉不利的變化") < html.indexOf("目前持倉"));
  assert.match(html, /12\/30 之後沒有新消息，最近一則/);
  assert.match(html, /&lt;b&gt;對手擴產/);
  assert.doesNotMatch(html, /已賣出/);
});

test("空單：公司轉好才算不利，標籤也要寫明是對空單", () => {
  const profile = { industry: "電路板", keywords: ["PCB"] };
  const ask = (side: string) => newsPrompt({ code: "1216", name: "統一", side, reason: "" }, profile, "2026-12-31", "2027-01-02", "2026-12-30", []);
  assert.match(ask("空"), /「變好」才是不利/);
  assert.doesNotMatch(ask("多"), /「變好」才是不利/);
  const item = { code: "1216", name: "統一", checked: "2026-12-31", since: "2026-12-30", profile, company: { state: "", news: [] }, industry: { state: "", news: [] }, thesis: "watch" as const, why: "營收成長", next: "" };
  assert.match(thesisAlertHtml(heldNews({ date: "2026-12-31", items: [item] }, [{ code: "1216", side: "空" }])), /出現對空單不利的變化/);
});

test("所有背景 claude 呼叫都不載外掛（否則每次多 15 萬 token）", () => {
  const files = readdirSync("scripts", { recursive: true }).map(String).filter((f) => /\.(ts|mjs|sh)$/.test(f) && !f.includes("research-"));
  for (const f of files) {
    const text = readFileSync(`scripts/${f}`, "utf8");
    for (const m of text.matchAll(/^\s*claude -p (?:.*\\\n)+.*|spawn(?:Sync)?\("claude", \[[\s\S]*?\]/gm)) assert.match(m[0], /--strict-mcp-config/, f);
  }
  assert.ok(workerArgs("haiku", "", true).includes("--strict-mcp-config"));
});

test("平日巡查的提示詞有限制搜尋次數", () => {
  const ask = (quick: boolean) => newsPrompt({ code: "1", name: "甲", side: "多", reason: "" }, { industry: "", keywords: [] }, "2026-12-31", "2026-12-31", "2026-12-30", [], undefined, quick);
  assert.match(ask(true), /最多搜尋 4 次/);
  assert.doesNotMatch(ask(false), /最多搜尋 4 次/);
});
