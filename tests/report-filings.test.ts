import assert from "node:assert/strict";
import { test } from "node:test";
import { isReportFiling } from "../scripts/lib/report-filings";

test("財報公布的主旨判斷（取自真實公告）", () => {
  for (const s of [
    "公告本公司董事會通過115年第3季合併財務報告",
    "公告本公司115年度第三季合併財務報告",
    "本公司115年第3季合併財務報告經董事會決議",
    "本公司董事會通過115年第三季合併財報",
    "公告本公司民國一一五年第三季財務報表",
    "公告本公司董事會決議通過一一五年前三季度合併財務報告",
    "公告115年度第三季財務報告提報董事會。",
  ]) assert.equal(isReportFiling(s, 3), true, s);
  for (const s of [
    "115年度第三季財務報告預計提報董事會決議日期",
    "公告本公司115年第三季財務報告董事會召開日期",
    "更正本公司115年第3季財務報告董事會預計召開時間",
    "公告本公司2026年第三季及前三季度自結合併財務報表",
    "公告本公司115年9月份自結合併財務報告之 負債比率、流動比率及速動比率",
    "本公司召開線上法人說明會說明2026年第三季財務報告相關資訊",
    "公告本公司新增資金貸與金額達新台幣一千萬元以上且達 本公司最近期財務報表淨值百分之二以上",
    "公告本公司董事會通過115年第2季合併財務報告",
    "公告本公司財務主管異動",
  ]) assert.equal(isReportFiling(s, 3), false, s);
  assert.equal(isReportFiling("公告本公司董事會通過114年度合併財務報告", 4), true);
  assert.equal(isReportFiling("本公司董事會決議通過財務報告", 1), true);
});
