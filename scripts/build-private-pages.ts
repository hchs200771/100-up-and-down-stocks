/**
 * 產生加密的私人子頁到網站目錄（預設 data/site）：
 * - review.html：交易檢討（data/trade-review-latest.json，每日功課寫入）
 *
 * 資料檔不進版控。密碼讀 .env.local 的 SITE_PASSWORD；沒設就只發布說明頁，不發布內容。
 * 用法：tsx scripts/build-private-pages.ts [siteDir]
 */
import dotenv from "dotenv";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderPrivatePage } from "./lib/private-page";

dotenv.config({ path: resolve(process.cwd(), ".env.local"), quiet: true });

interface TradeReviewItem {
  name: string;
  side?: string;
  kind?: string;
  status?: string;
  /** 停損價（使用者明確要網站也標停損，這是唯一允許上網站的價格）；沒設寫「未設」 */
  stop?: string;
  /** 停損狀態：「已觸發」、「距 3.5%」、「未設」等，由寫檔的人依收盤判定 */
  stopStatus?: string;
  /** 距月線（MA20）%，取自 holdings-tech-check 的 ma20Pct，例如「+3.2%」「−5.8%」；回測顯示月線出場是主要報酬來源 */
  ma20?: string;
  exitWarning?: string;
  note: string;
}
interface TradeReview {
  date: string;
  summary?: string;
  trades?: TradeReviewItem[];
  holdings?: TradeReviewItem[];
}

/** 置頂的教訓與紀律（data/trade-discipline.json，手動維護、不隨每日檢討覆寫）；同樣不放數量、價格與損益 */
interface TradeDiscipline {
  title: string;
  lessons?: string[];
  rules?: string[];
  checks?: { title: string; items: string[] }[];
  quote?: string;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const para = (s: string) => esc(s).replace(/\n/g, "<br>");
const RELOCK = `<button class="relock" onclick="relock()">鎖上</button>`;

function readJson<T>(rel: string): T | null {
  const p = resolve(process.cwd(), rel);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as T;
  } catch {
    console.warn(`build-private-pages: ${rel} 無法解析，略過`);
    return null;
  }
}

function disciplineHtml(d: TradeDiscipline | null): string {
  if (!d) return "";
  const list = (tag: "ul" | "ol", items?: string[]) =>
    items?.length ? `<${tag}>${items.map((s) => `<li>${esc(s)}</li>`).join("")}</${tag}>` : "";
  const box = (title: string, inner: string) =>
    inner ? `<div class="card"><div class="t">${esc(title)}</div><div class="body">${inner}</div></div>` : "";
  return `<details><summary style="cursor:pointer;font-size:16px;font-weight:bold">${esc(d.title)}</summary>
${box("我犯的錯", list("ul", d.lessons))}
${box("交易紀律（每天對照）", list("ol", d.rules))}
${(d.checks ?? []).map((c) => box(c.title, list("ul", c.items))).join("")}
${d.quote ? `<p class="note">${esc(d.quote)}</p>` : ""}</details>`;
}

function reviewHtml(r: TradeReview | null, d: TradeDiscipline | null): string {
  const pinned = disciplineHtml(d);
  if (!r || (!r.trades?.length && !r.holdings?.length && !r.summary)) {
    return `${RELOCK}<h1>📒 交易檢討</h1>${pinned}<p class="note">目前沒有檢討資料。</p>`;
  }
  const stopLevel = (it: TradeReviewItem) =>
    it.stopStatus?.includes("觸發") ? "hit" : !it.stop || it.stop === "未設" || it.stopStatus?.includes("未設") ? "none" : "ok";
  const stopBadge = (it: TradeReviewItem) =>
    it.stop || it.stopStatus
      ? `<span class="chip">停損 ${esc(it.stop ?? "未設")}${it.stopStatus ? `｜${esc(it.stopStatus)}` : ""}</span>`
      : "";
  const card = (it: TradeReviewItem) => {
    const futuresMonth = /(?:^|\s)(\d{4}[/-]\d{2}|\d{2,3}[年月])/u.exec(it.name)?.[1];
    const ma20Text = it.ma20 ? `月線（MA20） ${it.ma20.startsWith("-") || it.ma20.startsWith("−") ? "低於" : "高於"} ${it.ma20}` : "";
    const tags = [it.kind, it.side, it.status, futuresMonth && `合約月份 ${futuresMonth}`, ma20Text, it.exitWarning && `出場警示 ${it.exitWarning}`].filter(Boolean).map((t, i) => `<span class="${i >= 3 ? "chip emph-chip" : "chip"}">${esc(t!)}</span>`).join("");
    const note = para(it.note).replaceAll("距二十日支撐", "距近 20 個交易日最低收盤價").replaceAll("距二十日壓力", "距近 20 個交易日最高收盤價");
    return `<div class="card stopcard-${stopLevel(it)}"><div class="t">${stopBadge(it)}${esc(it.name)}${tags}</div><div class="body">${note}</div></div>`;
  };
  // 區塊順序：置頂紀律 → 持倉健檢 → 停損一覽 → 摘要 → 本期進出場；停損列依已觸發、未設、其他排序。
  const order = { hit: 0, none: 1, ok: 2 } as const;
  const stops = (r.holdings ?? []).filter((it) => it.stop || it.stopStatus)
    .sort((a, b) => order[stopLevel(a)] - order[stopLevel(b)]);
  const stopTable = stops.length
    ? `<h2>停損一覽</h2><div class="tablebox"><table class="stops"><tr><th>標的</th><th>停損</th><th>狀態</th><th>距月線</th></tr>${stops
      .map((it) => `<tr class="stop-row-${stopLevel(it)}"><td>${esc(it.name)}</td><td><b>${esc(it.stop ?? "未設")}</b></td><td>${esc(it.stopStatus ?? "")}</td><td>${esc(it.ma20 ?? "")}</td></tr>`)
      .join("")}</table></div>`
    : "";
  const block = (title: string, list?: TradeReviewItem[]) => (list?.length ? `<h2>${title}</h2>${list.map(card).join("")}` : "");
  return `${RELOCK}<h1>📒 交易檢討</h1>
<p class="sub">${esc(r.date)}</p>
${pinned}
${block("持倉健檢", r.holdings)}
${stopTable}
${r.summary ? `<div class="card"><div class="body">${para(r.summary)}</div></div>` : ""}
${block("本期進出場", r.trades)}
`;
}

async function main() {
  const siteDir = resolve(process.cwd(), process.argv[2] ?? "data/site");
  mkdirSync(siteDir, { recursive: true });
  const password = process.env.SITE_PASSWORD?.trim();
  if (!password) console.warn("build-private-pages: [warn] 沒有 SITE_PASSWORD，私人頁只發布說明、不含內容");

  const pages = [
    { file: "review.html", title: "交易檢討", icon: "📒", contentHtml: reviewHtml(readJson<TradeReview>("data/trade-review-latest.json"), readJson<TradeDiscipline>("data/trade-discipline.json")) },
  ];
  for (const p of pages) {
    writeFileSync(resolve(siteDir, p.file), await renderPrivatePage({ ...p, password }), "utf8");
  }
  console.log(`build-private-pages: ${pages.map((p) => p.file).join(", ")} → ${siteDir}${password ? "（已加密）" : "（未加密內容，未發布）"}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
