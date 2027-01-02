/** 全站頁尾的版權與下架聯絡聲明；發布最後一步由 sync-site-nav.ts 放進每一頁。 */
export const CONTACT_EMAIL = "maxdoit@muse.ai";

const NOTICE_RE = /<footer class="site-notice"[\s\S]*?<\/footer>\n?/g;

export function renderSiteNotice(year = new Date().getFullYear()): string {
  return `<footer class="site-notice" style="max-width:960px;margin:32px auto 0;padding:16px;border-top:1px solid rgba(128,128,128,.3);font-size:12px;line-height:1.7;opacity:.75">
© ${year} 本站。本站原創之文字、圖表與編排，未經同意禁止轉載、公開傳輸，歡迎分享連結。引用之新聞標題、公司公告及第三方觀點，權利屬原權利人所有。權利人如有疑慮，請來信 <a href="mailto:${CONTACT_EMAIL}" style="color:inherit">${CONTACT_EMAIL}</a>，將儘速處理。內容僅供參考，不構成投資建議。
</footer>`;
}

/** 放在最後一個 </body> 前；重複執行只會更新，不會疊加。 */
export function withSiteNotice(html: string, year?: number): string {
  const clean = html.replace(NOTICE_RE, "");
  const end = clean.lastIndexOf("</body>");
  if (end < 0) return html;
  return `${clean.slice(0, end)}${renderSiteNotice(year)}\n${clean.slice(end)}`;
}
