/**
 * 券商總公司與外資（名稱沒有「-分點」）服務全國／法人，不算地緣，也不算同生活圈。
 * 使用者決定（2026-12-17）。分點名稱如「元大-館前」「國票-敦北法人」不受影響。
 */
export function isHeadOfficeOrForeign(broker: string): boolean {
  return !broker.normalize("NFKC").includes("-");
}
