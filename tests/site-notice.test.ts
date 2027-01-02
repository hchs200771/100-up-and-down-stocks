import test from "node:test";
import assert from "node:assert/strict";
import { CONTACT_EMAIL, withSiteNotice } from "../scripts/lib/site-notice";

test("頁尾聲明放在 </body> 前，重跑只更新不疊加", () => {
  const source = "<html><body><script>var s='</body>';</script><p>內容</p>\n</body></html>";
  const once = withSiteNotice(source, 2026);
  assert.match(once, /<p>內容<\/p>\n<footer class="site-notice"[\s\S]+<\/footer>\n<\/body><\/html>$/);
  assert.match(once, /禁止轉載/);
  assert.ok(once.includes(`mailto:${CONTACT_EMAIL}`));
  assert.equal(withSiteNotice(once, 2026), once);
  const next = withSiteNotice(once, 2027);
  assert.equal(next.match(/class="site-notice"/g)?.length, 1);
  assert.match(next, /© 2027/);
});

test("不是完整網頁就原樣保留", () => {
  assert.equal(withSiteNotice("<p>片段</p>"), "<p>片段</p>");
});
