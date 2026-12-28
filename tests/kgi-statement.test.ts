import assert from "node:assert/strict";
import test from "node:test";
import { checkContinuity, checkStatement, parseStatement, renderStatement, type Cell } from "../scripts/lib/kgi-statement.ts";

// 版面仿照報告書，價格與金額全是虛構
const c = (right: number, text: string): Cell => ({ x: right - text.length * 4, right, text });
const title = (name: string) => [c(558, `***** ${name} *****`)];
const row = (date: string, side: "買" | "賣", qty: number, contract: string, strike: string, price: string, amount?: [string, "支出" | "存入"]) =>
  [c(73, date), c(side === "買" ? 99 : 122, String(qty)), c(235, contract), c(288, strike), c(369, price), ...(amount ? [c(amount[1] === "支出" ? 463 : 553, `${amount[0]}TWD`)] : [])];
const fee = (value: string) => [c(32, "**"), c(126, "2"), c(365, "手續費"), c(464, `${value}TWD`)];
const summary = (name: string, value: string) => [c(95, name), c(235, value)];
const date = [["民國", 235], ["115", 261], ["年", 280], ["01", 298], ["月", 315], ["06", 333], ["日", 351]].map(([t, x]) => c(x as number, t as string));
const TMF = "202601TIMEX 微台指", OPT = "202601TIMEX TXU 週台指";

const rows: Cell[][] = [
  [c(400, "依民國 100 年 2 月 3 日公告之條款")], // 首頁條款裡的日期不是報告日期
  date, title("本日成交明細"),
  row("POST01/05/26", "買", 1, TMF, ".0000", "WEB 20000.00000"),
  row("01/06/26", "買", 2, TMF, ".0000", "WEB 20050.00000"), fee("54.00"),
  row("01/06/26", "賣", 2, TMF, ".0000", "WEB 20100.00000"), fee("36.00"),
  row("01/06/26", "買", 1, OPT, "20000.0000 C WEB", "100.00000", ["5,000.00", "支出"]), fee("17.00"),
  row("01/06/26", "賣", 1, OPT, "20000.0000 C WEB", "80.00000", ["4,000.00", "存入"]), fee("17.00"),
  title("本日平倉明細"),
  row("01/06/26", "賣", 1, TMF, ".0000", "20100.00000"),
  row("POST01/05/26", "買", 1, TMF, ".0000", "20000.00000", ["1,000.00", "存入"]),
  row("01/06/26", "買", 1, TMF, ".0000", "20050.00000"),
  row("01/06/26", "賣", 1, TMF, ".0000", "20100.00000", ["500.00", "存入"]),
  row("01/06/26", "賣", 1, OPT, "20000.0000 C", "80.00000"),
  row("01/06/26", "買", 1, OPT, "20000.0000 C", "100.00000", ["1,000.00", "支出"]),
  title("本日到期明細"),
  row("01/05/26", "買", 1, "202601TIMEX ABF 測試期", "50.5000", "51.00000", ["1,000.00", "存入"]),
  [c(32, "**"), c(99, "1"), c(365, "到期佣金"), c(464, "16.00TWD")],
  title("未平倉明細"),
  row("01/06/26", "買", 1, TMF, ".0000", "20050.00000"),
  title("帳戶財務摘要"),
  summary("期貨平倉損益淨額", "2,500.00"), summary("選擇權平倉參考損益", "-1,000.00"), summary("手續費", "140.00"), summary("期交稅", "9.00"),
];

test("closing row comes first, so long and short day trades are told apart", () => {
  const s = parseStatement(rows);
  assert.equal(s.date, "2026-01-06");
  assert.deepEqual(s.closes.map((x) => [x.contract, x.direction, x.entry.price, x.exit.price, x.pl]), [
    ["202601 微台指", "多", 20000, 20100, 1000],
    ["202601 微台指", "空", 20100, 20050, 500],
    ["202601 TXU 週台指 20000C", "多", 100, 80, -1000],
  ]);
  assert.equal(s.closes[0].entry.night, true);
  assert.deepEqual([s.expiries[0].entry, s.expiries[0].settle, s.expiries[0].pl], [50.5, 51, 1000]);
  assert.equal(s.feePerLot["202601 微台指"], 18);
  assert.equal(s.feePerLot["202601 ABF 測試期"], 16);
});

test("results are checked against the statement's own totals", () => {
  assert.deepEqual(checkStatement(parseStatement(rows)), []);
  const wrong = rows.map((r) => (r[0].text === "期貨平倉損益淨額" ? summary("期貨平倉損益淨額", "9,999.00") : r));
  assert.match(checkStatement(parseStatement(wrong)).join(), /期貨平倉損益：解析 2500，報告書 9999/);
  assert.match(checkStatement(parseStatement(rows.filter((r) => r[0].text !== "手續費"))).join(), /無法核對/);
});

test("a missing statement in between shows up as a position gap", () => {
  const s = parseStatement(rows);
  const before = { ...s, fills: [], closes: [], expiries: [], open: [{ ...s.fills[0], contract: "202601 ABF 測試期" }] };
  assert.deepEqual(checkContinuity(before, s), []);
  assert.deepEqual(checkContinuity({ ...before, open: [] }, s), ["202601 ABF 測試期 差 -1 口"]);
});

test("unpaired closing rows stop instead of guessing", () => {
  const at = rows.findIndex((r) => r[0].text.includes("本日平倉明細"));
  assert.throws(() => parseStatement(rows.filter((_, i) => i !== at + 1)), /無法配對/);
});

test("output leaves out the holder's name and account", () => {
  const named = [[c(95, "期貨交易人姓名："), c(136, "王小明"), c(298, "期貨交易人帳號："), c(355, "000 0000000")], ...rows];
  assert.doesNotMatch(renderStatement(parseStatement(named)), /王小明|0000000/);
});
