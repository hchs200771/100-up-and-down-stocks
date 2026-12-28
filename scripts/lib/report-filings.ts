/** 從重大訊息的主旨判斷：這是不是「這一季的財報正式公布」。 */
const REPORT = /財務報|財報/;
const APPROVED = /通過|承認|核准|決議|提報/;
/** 更正、預告董事會日期、每月自結、替子公司公告等，都不是財報公布 */
const OTHER = /更正|重編|補正|重新|預計|日期|時間|自結|說明會|背書|資金貸與|代.{0,20}子公司|比率/;

/** 主旨寫的是第幾季；4＝年度報告，沒寫清楚回 null */
export function reportSeason(s: string): number | null {
  if (/第\s*[一1１]\s*季|[一1１]\s*季|Q1/.test(s)) return 1;
  if (/第\s*[二2２]\s*季|上半年|半年度|Q2/.test(s)) return 2;
  if (/第\s*[三3３]\s*季|前三季|Q3/.test(s)) return 3;
  if (/年度.{0,8}財務報/.test(s) && !s.includes("季")) return 4;
  return null;
}

/** 有寫季別就看季別（很多公司只寫「公告本公司115年第3季合併財務報告」），沒寫才要求有「通過」這類字。 */
export function isReportFiling(subject: string, season: number): boolean {
  if (!REPORT.test(subject) || OTHER.test(subject)) return false;
  const named = reportSeason(subject);
  return named === null ? APPROVED.test(subject) : named === season;
}
