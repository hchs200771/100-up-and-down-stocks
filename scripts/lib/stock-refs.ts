/**
 * 多空名單上的參考資訊：公司在法說會怎麼說、券商最近的目標價。
 *
 * 只在畫面上補充，不參與選股與排名：目標價空間回測沒有優勢，法說會說法的紀錄還太短、無法回測。
 */
import { viewText, type BrokerView, type BrokerViewsLatest } from "./broker-views";
import { latestCalls, outlookQuarter, plain, type Call, type OutlookFile } from "./revenue-outlook";

export interface StockRef { call?: Call; html: string[] }
export interface StockRefs { short: string; up: string[]; byCode: Record<string, StockRef> }

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const md = (d: string) => d.slice(5).replace("-", "/");
const VIEW_DAYS = 30;

export function stockRefs(outlook: OutlookFile | null, views: BrokerViewsLatest | null, date: string): StockRefs {
  const current = outlook?.quarter === outlookQuarter(date) ? outlook : null, short = `第 ${outlookQuarter(date)[5]} 季`;
  const label: Record<Call, string> = { up: `${short}有動能`, year: "只說全年會成長", later: "要等更晚", down: "可能變差", none: "" };
  const byCode: Record<string, StockRef> = {}, at = (code: string) => byCode[code] ??= { html: [] };
  const calls = latestCalls((current?.items ?? []).filter(i => i.date <= date));
  for (const i of calls) {
    const r = at(i.code);
    r.call = i.call;
    r.html.push(`公司說法（${label[i.call]}，${md(i.date)} 法說會）：${plain(i.claim)}`);
  }
  const latest = new Map<string, BrokerView>();
  for (const v of views?.items ?? [])
    if (v.target !== null && v.date <= date && Date.parse(date) - Date.parse(v.date) <= VIEW_DAYS * 86_400_000 && v.date >= (latest.get(v.code)?.date ?? "")) latest.set(v.code, v);
  for (const v of latest.values())
    at(v.code).html.push(`券商觀點：${esc(v.broker ?? "未具名券商")} ${md(v.date)}，${esc(viewText(v))}。<a href="broker-views.html?code=${v.code}">看理由</a>`);
  return { short, up: calls.filter(i => i.call === "up").map(i => i.code), byCode };
}
