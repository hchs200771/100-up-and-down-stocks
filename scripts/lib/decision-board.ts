import { renderDecisionRegime } from "./decision-regime";
import { renderDecisionFlow } from "./decision-flow";

function safe(render: (date: string) => string, date: string) {
  try {
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return render(date) || "今天沒有資料";
  } catch (error) {
    console.warn("[decision]", error);
  }
  return "今天沒有資料";
}

export function decisionFlow(date: string) {
  // 排名不完整時，底層會列出每個資料檔的錯誤，公開頁面只顯示缺資料。
  const html = safe(renderDecisionFlow, date);
  return html.includes("不產生排名") ? "今天沒有資料" : html;
}
export const decisionRegime = (date: string) => safe(renderDecisionRegime, date);
export function renderDecisionBoard(date: string) {
  return decisionRegime(date) + decisionFlow(date);
}
