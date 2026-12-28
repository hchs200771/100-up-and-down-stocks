/**
 * 交易檢討頁最上方的停損警示：先列今天必須出場，再列沒掛條件單、沒設停損的持倉。
 * 只提醒，不影響多空名單（2026-12-28 使用者決定）。私人資料，只能放在加密的 review.html。
 */
export interface StopItem {
  name: string;
  stop?: string;
  stopStatus?: string;
  /** Notion「條件單已掛」：true 已掛、false 未掛；沒填代表還沒同步，不猜 */
  stopOrder?: boolean;
}
export type StopLevel = "hit" | "none" | "ok";

export const stopLevel = (it: StopItem): StopLevel =>
  it.stopStatus?.includes("觸發") ? "hit" : !it.stop || it.stop === "未設" || it.stopStatus?.includes("未設") ? "none" : "ok";

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function stopAlertHtml(holdings: StopItem[] = []): string {
  const hit = holdings.filter((it) => stopLevel(it) === "hit");
  const noStop = holdings.filter((it) => stopLevel(it) === "none");
  // 已觸發的要直接出場、沒設停損的還不能掛單，都不重複列在「沒掛條件單」。
  const noOrder = holdings.filter((it) => stopLevel(it) === "ok" && it.stopOrder === false);
  const names = (list: StopItem[]) => list.map((it) => esc(it.name)).join("、");
  const lines = [
    hit.length ? `<div class="t pos">今天必須出場：${hit.length} 筆停損已觸發</div><div class="body"><ul>${hit
      .map((it) => `<li><b>${esc(it.name)}</b>${it.stop ? `（停損 ${esc(it.stop)}）` : ""}</li>`).join("")}</ul></div>` : "",
    noOrder.length ? `<div class="body"><b>還沒掛條件單（${noOrder.length} 筆）：</b>${names(noOrder)}</div>` : "",
    noStop.length ? `<div class="body"><b>還沒設停損（${noStop.length} 筆）：</b>${names(noStop)}</div>` : "",
  ].filter(Boolean);
  return lines.length ? `<div class="card ${hit.length ? "stopcard-hit" : ""}">${lines.join("")}</div>` : "";
}
