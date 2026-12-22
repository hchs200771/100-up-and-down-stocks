import { renderFuturesBadge, type FuturesMeta } from "./futures-badge.ts";

type Stock = {
  name: string;
  amount: number;
  pct: string;
  futures?: FuturesMeta;
  chips?: { totalNet?: number };
  dayTradeRatio?: number;
  flags?: { lowLiquidity?: boolean; disposition?: boolean; attention?: boolean };
};
type Market = { tradingDate: string; stockMap: Record<string, Stock>; closeMap: Record<string, number> };
type Group = { category: string; stocks: string[]; entryAction?: string; stage?: string };
type PickRow = { code: string; reason: string; metrics?: { ma20?: string } };
type Picks = { date: string; short: PickRow[]; long: PickRow[] };
type Side = "多" | "空";
export type Evidence = {
  code: string;
  name: string;
  side: Side;
  pct: number;
  close: number;
  net?: number;
  futures?: FuturesMeta;
  dayTrade?: number;
  basis: string;
  group?: string;
  action?: string;
  ma20?: string;
  canPrioritize: boolean;
};
const levels = ["優先評估", "等待確認", "提前觀察", "放棄交易"] as const;
type Rating = {
  code: string;
  side: Side;
  level: (typeof levels)[number];
  support: string;
  risk: string;
  confirm: string;
};
export type FocusResearch = {
  news: string[];
  thesis: string;
  outlook: string;
  quarter: string;
  metrics: { label: string; value: string }[];
  earnings: string;
  sources: { label: string; url: string }[];
};
export type Focus = { date: string; items: (Rating & Evidence & { research?: FocusResearch })[]; reason: string };

export function pool(
  date: string,
  market: Market,
  analysis: { date: string; gainers: Group[]; losers: Group[]; playbook?: string },
  picks: Picks | undefined,
  reversals: { longs: { code: string; reason: string }[]; shorts: { code: string; reason: string }[] },
  signal: string | undefined,
  crash: boolean,
) {
  if (date !== market.tradingDate || date !== analysis.date) throw Error("交易候選日期不符");
  const out = new Map<string, Evidence>();
  const add = (code: string, side: Side, basis: string, ma20?: string) => {
    const s = market.stockMap[code],
      close = market.closeMap[code];
    if (
      !s ||
      !/^[1-9]\d{3}$/.test(code) ||
      !(close > 0) ||
      !(s.amount >= 5e7) ||
      s.flags?.lowLiquidity ||
      s.flags?.disposition ||
      s.flags?.attention
    )
      return;
    const pct = parseFloat(s.pct),
      net = s.chips?.totalNet;
    if (!Number.isFinite(pct) || Math.abs(pct) >= 8) return;
    const existing = out.get(code);
    if (existing) {
      if (existing.side === side) {
        existing.basis += "；" + basis;
        existing.ma20 ??= ma20;
      }
      return;
    }
    const group = (side === "多" ? analysis.gainers : analysis.losers).find((g) =>
      g.stocks.some((x) => x.includes("(" + code + ")")),
    );
    const entry = analysis.playbook?.split("\n").find((line) => /^可現在介入[：:]/.test(line)) ?? "";
    const aligned =
      side === "多"
        ? signal === "green" &&
          !crash &&
          !!group &&
          ["核心加碼", "標準持有"].includes(group.entryAction ?? "") &&
          ["啟動", "擴散"].includes(group.stage ?? "") &&
          entry.includes(s.name) &&
          pct > 0 &&
          (net ?? 0) > 0
        : signal === "red" && !!s.futures && !crash && pct < 0 && (net ?? 0) < 0;
    out.set(code, {
      code,
      name: s.name,
      side,
      pct,
      close,
      net,
      futures: s.futures,
      dayTrade: s.dayTradeRatio,
      basis,
      ma20,
      group: group?.category,
      action: group?.entryAction,
      canPrioritize: aligned && (s.dayTradeRatio ?? 0) <= 40,
    });
  };
  for (const r of reversals.longs) add(r.code, "多", r.reason);
  for (const r of reversals.shorts) add(r.code, "空", r.reason);
  for (const g of analysis.gainers) {
    const entry = analysis.playbook?.split("\n")[0] ?? "";
    for (const member of g.stocks) {
      const code = member.match(/\((\d{4})\)/)?.[1];
      if (code && market.stockMap[code]?.name && entry.includes(market.stockMap[code].name))
        add(code, "多", "操作建議代表股");
    }
  }
  // short is the short-horizon bullish list, never the short-selling universe.
  if (picks?.date === date && Array.isArray(picks.short) && Array.isArray(picks.long))
    for (const p of [...picks.short, ...picks.long]) {
      if (out.size >= 18 && !out.has(p.code)) continue;
      add(p.code, "多", p.reason.slice(0, 145), p.metrics?.ma20);
    }
  return [...out.values()];
}

export function assess(date: string, reason: unknown, ratings: unknown, candidates: Evidence[]): Focus {
  if (typeof reason !== "string" || !reason.trim() || !Array.isArray(ratings)) throw Error("缺少交易判讀");
  const items: Focus["items"] = [];
  for (const r of ratings) {
    const e = candidates.find((x) => x.code === r?.code && x.side === r.side);
    if (
      !e ||
      items.some((i) => i.code === e.code) ||
      !levels.includes(r.level) ||
      ![r.support, r.risk, r.confirm].every((t) => typeof t === "string" && t.trim())
    )
      throw Error("交易判讀格式或標的不符");
    if (r.level === levels[0] && !e.canPrioritize) throw Error("優先評估與盤勢或操作建議矛盾");
    items.push({ ...e, level: r.level, support: r.support, risk: r.risk, confirm: r.confirm });
  }
  if (items.length > 3) throw Error("交易判讀超過三檔");
  return { date, reason, items: items.sort((a, b) => levels.indexOf(a.level) - levels.indexOf(b.level)) };
}

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function renderResearch(r: FocusResearch, side: Side) {
  const links = r.sources
    .map(({ label, url }) => {
      try {
        const u = new URL(url);
        if (u.protocol !== "https:" || u.username || u.password) return "";
        return `<a target="_blank" rel="noopener noreferrer" href="${esc(u.href).replaceAll('"', "&quot;")}">${esc(label)} ↗</a>`;
      } catch {
        return "";
      }
    })
    .join("");
  return `<div class="tf-study">
    <h4>近期消息</h4>${r.news.map((n) => `<p>${esc(n)}</p>`).join("")}
    <h4>${side === "多" ? "潛在催化劑" : "看空原因"}</h4><p>${esc(r.thesis)}</p>
    <h4>產業前景</h4><p>${esc(r.outlook)}</p>
    <h4>最新財報 · ${esc(r.quarter)}</h4>
    <dl>${r.metrics.map((m) => `<div><dt>${esc(m.label)}</dt><dd>${esc(m.value)}</dd></div>`).join("")}</dl>
    <p>${esc(r.earnings)}</p>
    <h4>資料來源</h4><div class="tf-links">${links}</div>
  </div>`;
}
export function renderFocus(date: string, focus?: Focus) {
  if (!focus || focus.date !== date || !Array.isArray(focus.items)) return "";
  const priority = focus.items.filter((i) => i.level === levels[0]).map((i) => i.side + "方 " + i.name);
  return `<section class="trade-focus" aria-label="今日交易重點">
  <style>
    .trade-focus{color:#192f43;background:#fff;border:1px solid #cedbe5;border-radius:14px;margin:14px 0;line-height:1.65;font-size:14px;overflow:hidden}
    .trade-focus header{padding:15px 18px;color:#eef6fc;background:#17364b}
    .trade-focus header h2{margin:0 0 3px;font-size:13px;color:#bad6e8;font-weight:500}
    .trade-focus header strong{display:block;font-size:19px;color:white}
    .trade-focus details{margin:0;border-top:1px solid #d9e3eb;background:white}
    .trade-focus summary{cursor:pointer;list-style:none;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:14px 18px}
    .trade-focus summary::-webkit-details-marker{display:none}
    .trade-focus summary:hover,.trade-focus details[open] summary{background:#f2f7fb}
    .trade-focus summary:focus-visible{outline:3px solid #327db1;outline-offset:-3px}
    .trade-focus .tf-title{display:flex;flex-wrap:wrap;align-items:center;gap:5px 9px}
    .trade-focus .tf-title b{font-size:16px}
    .trade-focus .tf-side{font-weight:700;color:#a32b36;background:#fff1f0;border-radius:5px;padding:1px 7px}
    .trade-focus .tf-short{color:#08654a;background:#e4f6ed}
    .trade-focus .tf-open{color:#245e88;flex-shrink:0;font-size:13px}
    .trade-focus .tf-open:after{content:"展開 ＋"}
    .trade-focus details[open] .tf-open:after{content:"收合 －"}
    .trade-focus .tf-body{padding:0 18px 16px;overflow-wrap:anywhere}
    .trade-focus .tf-body p{margin:5px 0;line-height:1.75}
    .trade-focus .tf-body h4{font-size:15px;color:#145074;margin:14px 0 4px}
    .trade-focus .tf-data,.trade-focus footer{font-size:13px;color:#4b6171;padding:10px 0}
    .trade-focus .tf-study,.trade-focus footer{border-top:1px solid #dde6ed;margin-top:12px}
    .trade-focus footer{padding:10px 18px;margin:0;background:#f7f9fc}
    .trade-focus dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(118px,1fr));gap:6px;margin:8px 0}
    .trade-focus dl div{background:#f1f6fa;padding:8px 10px;border-radius:7px}
    .trade-focus dt{color:#506474;font-size:12px}
    .trade-focus dd{font-size:16px;font-weight:650;margin:0;font-variant-numeric:tabular-nums}
    .trade-focus .tf-links{display:flex;flex-wrap:wrap;gap:8px 16px}
    .trade-focus a{color:#105b8d;text-decoration:underline;text-underline-offset:3px}
  </style>
    <header><h2>今日交易重點｜${esc(date)}</h2>
    <strong>${priority.length ? "優先評估 · " + esc(priority.join("、")) : "今日多空皆無優先交易標的"}</strong>
    <div>${esc(focus.reason)}</div></header>
    ${focus.items
      .map(
        (i) => `<details data-focus-code="${esc(i.code).replaceAll('"', "&quot;")}">
      <summary><span class="tf-title"><span class="tf-side ${i.side === "空" ? "tf-short" : ""}">${esc(i.side)}方</span>
        <b>${esc(i.name)}（${esc(i.code)}）</b><span>${esc(i.level)}</span>
        ${renderFuturesBadge(i, "個股期") || "<small>未見個股期標記</small>"}
        ${i.research ? "<small>深入研究</small>" : ""}</span><span class="tf-open" aria-hidden="true"></span></summary>
      <div class="tf-body">
      <div class="tf-data">收 ${i.close} 元 · ${i.pct > 0 ? "+" : ""}${i.pct}% · 法人合計 ${i.net == null ? "未提供" : i.net.toLocaleString("zh-TW") + " 張"}</div>
      <p><b>支持證據　</b>${esc(i.support)}</p><p><b>主要風險　</b>${esc(i.risk)}</p><p><b>確認條件　</b>${esc(i.confirm)}</p>
      <p><b>入選依據　</b>${esc(i.basis)}</p>
      ${i.research ? renderResearch(i.research, i.side) : ""}</div>
    </details>`,
      )
      .join("")}
    <footer>每次最多列三檔。等待確認與提前觀察均未達優先條件。個股期標記為級距與原始保證金比例，未核實券源、合約流動性或交易成本。分級尚未回測。</footer></section>`;
}
