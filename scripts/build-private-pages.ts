/**
 * 產生加密的私人子頁到網站目錄（預設 data/site）：
 * - review.html：交易檢討（data/trade-review-latest.json，每日功課寫入；公司與產業近況來自 data/holdings-news-latest.json）
 *
 * 資料檔不進版控。密碼讀 .env.local 的 SITE_PASSWORD；沒設就只發布說明頁，不發布內容。
 * 用法：tsx scripts/build-private-pages.ts [siteDir]
 */
import dotenv from "dotenv";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { heldNews, holdingsNewsHtml, thesisAlertHtml, type HoldingsNewsFile } from "./lib/holdings-news";
import { renderPrivatePage } from "./lib/private-page";
import { stopAlertHtml, stopLevel } from "./lib/stop-alert";
import { stockCode, yahooUrl } from "./lib/stock-links";

dotenv.config({ path: resolve(process.cwd(), ".env.local"), quiet: true });

interface TradeReviewItem {
  name: string;
  /** 台股代號或美股代碼，用來連到 Yahoo；沒填就用台股名稱查 */
  code?: string;
  /** 買進理由：Notion「持有理由」的精簡版，不寫數量、價格與損益；沒填就空字串 */
  reason?: string;
  /** 數量、均價與現價（原幣）；multiplier 是每單位股數（張 1,000、小型個股期 100），fx 是換台幣匯率。只能出現在加密頁 */
  qty?: number;
  unit?: string;
  multiplier?: number;
  avgPrice?: number;
  price?: number;
  fx?: number;
  side?: string;
  kind?: string;
  status?: string;
  /** 停損價（使用者明確要網站也標停損，這是唯一允許上網站的價格）；沒設寫「未設」 */
  stop?: string;
  /** 停損狀態：「已觸發」、「距 3.5%」、「未設」等，由寫檔的人依收盤判定 */
  stopStatus?: string;
  /** Notion「條件單已掛」：true／false；沒同步就不寫 */
  stopOrder?: boolean;
  /** 距月線（MA20）%，取自 holdings-tech-check 的 ma20Pct，例如「+3.2%」「−5.8%」；回測顯示月線出場是主要報酬來源 */
  ma20?: string;
  exitWarning?: string;
  note: string;
}
export interface TradeReview {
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

function stockLink(it: TradeReviewItem): string {
  const code = it.code || stockCode(it.name);
  if (!code) return esc(it.name);
  // 美股代碼沒有 .TW／.TWO 後綴
  const url = /^\d/.test(code) ? yahooUrl(code) : `https://tw.stock.yahoo.com/quote/${encodeURIComponent(code)}`;
  return `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(it.name)}</a>${code === it.name ? "" : ` <small>${esc(code)}</small>`}`;
}

/** 買法：Notion 的「個股」就是現股；還沒確認的一律寫待確認。 */
const buyKind = (kind?: string) => kind === "個股" ? "現股" : !kind || kind.includes("待") ? "待確認" : kind;

const num = (n: number, digits = 2) => n.toLocaleString("en-US", { maximumFractionDigits: digits });
const signed = (n: number, digits = 0) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${num(Math.abs(n), digits)}`;

/** 未實現損益（台幣）與報酬率；算法同 Notion 公式：價差 × 數量 × 契約乘數，未扣費用。缺任何一項就不算。 */
export function unrealized(it: TradeReviewItem): { twd: number; pct: number } | null {
  if (!it.qty || !it.multiplier || !it.avgPrice || !it.price || !it.fx || !it.side) return null;
  const diff = (it.price - it.avgPrice) * (it.side === "空" ? -1 : 1);
  return { twd: diff * it.qty * it.multiplier * it.fx, pct: (diff / it.avgPrice) * 100 };
}

const noteHtml = (it: TradeReviewItem) => para(it.note).replaceAll("距二十日支撐", "距近 20 個交易日最低收盤價").replaceAll("距二十日壓力", "距近 20 個交易日最高收盤價");

const tone = (n: number) => (n > 0 ? "pos" : n < 0 ? "neg" : "");

/** 損益小計：缺資料的筆數另外寫明，全缺就空字串 */
function pnlTotal(list: TradeReviewItem[]): string {
  const known = list.map(unrealized).filter((p) => p !== null);
  if (!known.length) return "";
  const total = known.reduce((sum, p) => sum + p.twd, 0);
  return `<b class="${tone(total)}">${signed(total)} 元</b>${known.length < list.length ? `（${list.length - known.length} 筆缺資料，未計入）` : ""}`;
}

const HOLDING_GROUPS = ["現股（含融資）", "期貨選擇權", "美股"] as const;

/** 期貨與選擇權先判斷；其餘代碼不是數字開頭的算美股，查不到代碼的歸現股。 */
function holdingGroup(it: TradeReviewItem): (typeof HOLDING_GROUPS)[number] {
  if (/期|選擇權/.test(it.kind ?? "")) return "期貨選擇權";
  return /^[A-Za-z]/.test(it.code || stockCode(it.name) || "") ? "美股" : "現股（含融資）";
}

function holdingsHtml(list: TradeReviewItem[] = []): string {
  if (!list.length) return "";
  const total = pnlTotal(list);
  const groups = HOLDING_GROUPS.map((title) => {
    const items = list.filter((it) => holdingGroup(it) === title);
    if (!items.length) return "";
    return `<details class="hgroup"><summary><b>${title}</b><span class="muted">${items.length} 筆</span><span class="gp">${pnlTotal(items)}</span></summary>${holdingsTable(items)}</details>`;
  });
  return `<h2>目前持倉 · ${list.length} 筆</h2>${total ? `<p class="total">未實現損益合計 ${total}</p>` : ""}${groups.join("")}
<p class="note">損益未扣手續費、稅與融資利息。美股成本與停損為美元，損益已換成台幣。期貨報酬率以合約價值計算，不是保證金。</p>`;
}

function holdingsTable(list: TradeReviewItem[]): string {
  const pnls = list.map(unrealized);
  const rows = list.map((it, i) => {
    const level = stopLevel(it), p = pnls[i];
    const status = level === "none" ? "" : it.stopStatus ?? "";
    return `<tr><td class="nm">${stockLink(it)}</td><td>${esc(buyKind(it.kind))}<small class="${it.side === "空" ? "neg" : "pos"}">${esc(it.side ?? "—")}</small></td>
<td class="n">${it.qty ? `${num(it.qty)} ${esc(it.unit ?? "")}` : "—"}</td><td class="n">${it.avgPrice ? num(it.avgPrice) : "—"}<small>現價 ${it.price ? num(it.price) : "—"}</small></td>
<td class="n ${p ? tone(p.twd) : ""}">${p ? `<b>${signed(p.twd)}</b><small>${signed(p.pct, 2)}%</small>` : "—"}</td>
<td class="n stop-${level}-cell"><b>${esc(it.stop ?? "未設")}</b>${status ? `<small>${esc(status)}</small>` : ""}</td>
<td class="now">${it.status ? `<b class="st ${it.status === "出場" ? "st-out" : it.status === "警戒" ? "st-warn" : ""}">${esc(it.status)}</b>` : ""}${it.ma20 && it.ma20 !== "—" ? `<span class="muted">距月線 ${esc(it.ma20)}</span>` : ""}<div>${noteHtml(it)}</div></td>
<td class="why">${it.reason ? para(it.reason) : '<span class="muted">未填</span>'}</td></tr>`;
  });
  return `<div class="tablebox"><table class="holdings"><thead><tr><th>股票</th><th>買法</th><th class="n">數量</th><th class="n">成本均價</th><th class="n">損益（台幣）</th><th class="n">原定停損</th><th>現在情況（法人、分點、技術面）</th><th>買進理由</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
}

export function reviewHtml(r: TradeReview | null, d: TradeDiscipline | null, n: HoldingsNewsFile | null = null): string {
  const pinned = disciplineHtml(d);
  if (!r || (!r.trades?.length && !r.holdings?.length && !r.summary)) {
    return `${RELOCK}<h1>📒 交易檢討</h1>${pinned}<p class="note">目前沒有檢討資料。</p>`;
  }
  const stopBadge = (it: TradeReviewItem) =>
    it.stop || it.stopStatus
      ? `<span class="chip">停損 ${esc(it.stop ?? "未設")}${it.stopStatus ? `｜${esc(it.stopStatus)}` : ""}</span>`
      : "";
  const card = (it: TradeReviewItem) => {
    const futuresMonth = /(?:^|\s)(\d{4}[/-]\d{2}|\d{2,3}[年月])/u.exec(it.name)?.[1];
    const ma20Text = it.ma20 ? `月線（MA20） ${it.ma20.startsWith("-") || it.ma20.startsWith("−") ? "低於" : "高於"} ${it.ma20}` : "";
    const tags = [it.kind, it.side, it.status, futuresMonth && `合約月份 ${futuresMonth}`, ma20Text, it.exitWarning && `出場警示 ${it.exitWarning}`].filter(Boolean).map((t, i) => `<span class="${i >= 3 ? "chip emph-chip" : "chip"}">${esc(t!)}</span>`).join("");
    return `<div class="card stopcard-${stopLevel(it)}"><div class="t">${stopBadge(it)}${esc(it.name)}${tags}</div><div class="body">${noteHtml(it)}</div></div>`;
  };
  const held = heldNews(n, r.holdings);
  // 區塊順序：停損警示 → 理由變化 → 置頂紀律 → 持倉表（含健檢）→ 公司與產業近況 → 摘要 → 本期進出場。
  const block = (title: string, list?: TradeReviewItem[]) => (list?.length ? `<h2>${title}</h2>${list.map(card).join("")}` : "");
  return `${RELOCK}<h1>📒 交易檢討</h1>
<p class="sub">${esc(r.date)}</p>
${stopAlertHtml(r.holdings)}
${thesisAlertHtml(held)}
${pinned}
${holdingsHtml(r.holdings)}
${holdingsNewsHtml(held, r.date)}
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
    { file: "review.html", title: "交易檢討", icon: "📒", contentHtml: reviewHtml(readJson<TradeReview>("data/trade-review-latest.json"), readJson<TradeDiscipline>("data/trade-discipline.json"), readJson<HoldingsNewsFile>("data/holdings-news-latest.json")) },
  ];
  for (const p of pages) {
    writeFileSync(resolve(siteDir, p.file), await renderPrivatePage({ ...p, password }), "utf8");
  }
  console.log(`build-private-pages: ${pages.map((p) => p.file).join(", ")} → ${siteDir}${password ? "（已加密）" : "（未加密內容，未發布）"}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
