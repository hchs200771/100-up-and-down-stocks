import type { ForeignSpotReport } from "../fetch-foreign-spot-signal";

export function renderForeignSpotSignal(report: ForeignSpotReport | null | undefined, date: string): string {
  if (!report || report.tradingDate !== date || report.stale) return "";
  const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
  const fmt = (v: number | null | undefined, digits = 2) => v == null ? "—" : v.toFixed(digits);
  const yi = (v: number | null | undefined) => v == null ? "—" : v.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  const t = report.today, p = report.position, rule = report.rule;
  const lookback = rule?.lookback ?? 40, th = rule?.threshold ?? 1.5, cooldown = rule?.cooldown ?? 20;
  const trigger = (side: "buy" | "sell") => {
    const buy = side === "buy", fired = buy ? t.buyTriggered : t.sellTriggered, candidate = buy ? t.buyCandidate : t.sellCandidate;
    return fired ? (buy ? "大買觸發" : "大賣觸發（僅警示）") : candidate ? "達門檻，冷卻中" : "未觸發";
  };
  // 一列說明一個方向：過去最大值 → 門檻 → 今天是最大值的幾倍 → 還差多少
  const sideRow = (side: "buy" | "sell") => {
    const buy = side === "buy", name = buy ? "買超" : "賣超";
    const threshold = buy ? t.buyThresholdYi : t.sellThresholdYi, ratio = buy ? t.buyRatio : t.sellRatio, gap = buy ? t.buyGapYi : t.sellGapYi;
    const max = threshold == null ? null : threshold / th;
    const sameSide = buy ? t.spotYi > 0 : t.spotYi < 0;
    const todayText = sameSide ? `今天${name} ${yi(Math.abs(t.spotYi))} 億＝最大值的 ${fmt(ratio)} 倍` : `今天沒有${name}（0 倍）`;
    const cd = buy ? t.buyCooldownRemaining : t.sellCooldownRemaining;
    const cdText = cd > 0 ? `；上次${buy ? "大買" : "大賣"}後冷卻中，還有 ${cd} 個交易日` : "";
    return `<tr><td style="padding:4px 8px 4px 0; white-space:nowrap; font-weight:bold; color:${buy ? "#dc2626" : "#16a34a"};">${name}</td>
<td style="padding:4px 8px; text-align:right; white-space:nowrap;">${yi(max)} 億</td>
<td style="padding:4px 8px; text-align:right; white-space:nowrap;">${yi(threshold)} 億</td>
<td style="padding:4px 8px;">${todayText}，距觸發還差 ${yi(gap)} 億${cdText}</td>
<td style="padding:4px 0 4px 8px; white-space:nowrap;"><strong>${trigger(side)}</strong></td></tr>`;
  };
  const state = { none: "無", "pending-entry": "待進場：下一交易日收盤", holding: "持有中", "pending-exit": "待出場：下一交易日收盤" }[p.status];
  const position = p.entryDate ? `進場 ${esc(p.entryDate)}／${fmt(p.entryPrice)}，持有 ${p.holdingDays} 個交易日，目前報酬 ${fmt(p.returnPct)}%，外資連賣 ${p.sellStreak} 日，停損價 ${fmt(p.stopPrice)}` : p.eventDate ? `訊號日 ${esc(p.eventDate)}` : "";
  const td = (align: "left" | "right", v: string) => `<td style="padding:4px 8px; text-align:${align}; white-space:nowrap; border-top:1px solid #e2e8f0;">${v}</td>`;
  const rows = report.trades.slice(-5).reverse().map(tr => `<tr>${td("left", tr.mode === "live" ? "實盤（模擬）" : "回測")}${td("left", `${esc(tr.entryDate)}　${fmt(tr.entryPrice)}`)}${td("left", `${esc(tr.exitDate)}　${fmt(tr.exitPrice)}`)}${td("left", esc(tr.reason))}${td("right", String(tr.holdingDays))}${td("right", `<span style="color:${(tr.returnPct ?? 0) >= 0 ? "#dc2626" : "#16a34a"};">${fmt(tr.returnPct)}%</span>`)}</tr>`).join("");
  const th_ = (align: "left" | "right", v: string) => `<th style="padding:4px 8px; text-align:${align}; white-space:nowrap; color:#64748b; font-weight:normal;">${v}</th>`;
  const summary = (kind: "backtest" | "live") => { const s = report.summary[kind]; return s.n === 0 ? "實盤（模擬）：尚無完成交易" : `${kind === "backtest" ? "回測" : "實盤（模擬）"}：n=${s.n}，勝率 ${fmt(s.winRate, 1)}%，平均 ${fmt(s.mean)}%，中位數 ${fmt(s.median)}%`; };
  return `<div style="background:#f8fafc; border:1px solid #e2e8f0; padding:15px; border-radius:8px; margin:12px 0; font-size:13px; line-height:1.6;">
<h3 style="margin-top:0; color:#334155;">外資大買大賣訊號</h3>
<div style="color:#475569; margin-bottom:8px;">這張卡在看「外資今天買賣得有多異常」：把今天的現貨買賣超，跟<strong>過去 ${lookback} 個交易日（不含今天）同方向的單日最大值</strong>比。今天超過那個最大值的 <strong>${th} 倍</strong>，才算「大買」或「大賣」。大買會觸發一筆模擬多單；大賣只當警示，不放空。同方向觸發後冷卻 ${cooldown} 個交易日，避免同一波重複計算。</div>
<div style="margin-bottom:4px;"><strong>${esc(report.tradingDate)}</strong> 上市外資及陸資（不含外資自營商）：<strong style="color:${t.spotYi >= 0 ? "#dc2626" : "#16a34a"};">${t.spotYi >= 0 ? "買超" : "賣超"} ${yi(Math.abs(t.spotYi))} 億</strong></div>
<div style="overflow-x:auto;"><table style="border-collapse:collapse; font-size:12px;"><thead><tr>${th_("left", "方向")}${th_("right", `過去${lookback}日最大`)}${th_("right", `門檻（×${th}）`)}${th_("left", "今天")}${th_("left", "結果")}</tr></thead><tbody>${sideRow("buy")}${sideRow("sell")}</tbody></table></div>
<div style="margin-top:6px;">模擬多單：${state}${p.reason ? `（${esc(p.reason)}）` : ""} ${position}</div>
<div style="font-weight:bold; color:#334155; margin-top:10px;">最近 5 筆交易</div>
<div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; font-size:12px;"><thead><tr>${th_("left", "類型")}${th_("left", "進場日　價位")}${th_("left", "出場日　價位")}${th_("left", "出場原因")}${th_("right", "天數")}${th_("right", "報酬")}</tr></thead><tbody>${rows || '<tr><td colspan="6">尚無已完成交易</td></tr>'}</tbody></table></div>
<div style="margin-top:6px;">${summary("backtest")}</div><div>${summary("live")}</div>
<div style="color:#92400e;">回測僅 13 筆，前向追蹤中</div>
<div style="color:#64748b; font-size:11px;">交易規則：訊號隔天收盤進場；外資連 2 日賣超、或收盤跌 3% 停損，隔天收盤出場；最長持有 40 個交易日；未含交易成本。</div></div>`;
}
