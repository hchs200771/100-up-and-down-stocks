import { renderDecisionRegime } from "./decision-regime";
import { renderDecisionFlow } from "./decision-flow";
import { renderDecisionCandidates } from "./decision-candidates";

// 各區獨立讀本機快照。一份輔助檔損壞時，其餘觀察與原報告仍能顯示。
export function renderDecisionBoard(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "";
  const cards = [
    ["盤勢", renderDecisionRegime],
    ["族群成交", renderDecisionFlow],
    ["多空觀察", renderDecisionCandidates],
  ] as const;
  const html = cards.map(([title, render]) => {
    try {
      const card = render(date);
      if (card) return card;
    } catch (error) {
      console.warn(`[decision] ${date} ${title}無法顯示`, error instanceof Error ? error.message : error);
    }
    return `<p style="font-size:13px;color:#64748b;">${title}資料不足，略過本日判讀。</p>`;
  }).join("");
  return `<section aria-label="盤勢與多空觀察" data-trading-date="${date}">${html}</section>`;
}
