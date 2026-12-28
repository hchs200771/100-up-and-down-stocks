import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoard, track, type History } from "../scripts/lib/factor-board";
import { writeHistory } from "../scripts/build-factor-board";

test("成交金額、避開否決、排序、短空、歷史與進出原因", t => {
  const root = mkdtempSync(join(tmpdir(), "board-")), cwd = process.cwd();
  t.after(() => { process.chdir(cwd); rmSync(root, { recursive: true, force: true }); });
  process.chdir(root);
  function save(file: string, data: unknown) {
    mkdirSync("data/" + file.split("/").slice(0, -1).join("/"), { recursive: true });
    writeFileSync("data/" + file + ".json", JSON.stringify(data));
  }
  const dates = Array.from({ length: 252 }, (_, i) => new Date(Date.UTC(2025, 11, 24 - 251 + i)).toISOString().slice(0, 10));
  const date = dates.at(-1)!, prev = dates.at(-2)!;
  const codes = ["1101", "1102", "1103", "1104", "1105", "1106"];
  for (const [i, d] of dates.entries()) {
    const prices = Object.fromEntries(codes.map(c => [c, i === 251 ? (c === "1106" ? 80 : 100) : i === 250 ? 95 : i === 30 && c === "1102" ? 120 : 90]));
    save("price-history/" + d, prices);
    if (i >= 232) save("daily-quotes/" + d, Object.fromEntries(codes.map(c => [c, [100, c === "1101" ? 200000 : c === "1105" ? 199999 : 300000]])));
  }
  for (let i = 0; i < 24; i++) {
    const month = new Date(Date.UTC(2025, 10 - i, 1)).toISOString().slice(0, 7);
    save("revenue-history/" + month, { month, stocks: Object.fromEntries(codes.map(c => [c, { n: c, ind: "電子", rev: 200000 - i * 1000, prevY: 100000 }])) });
  }
  save("market-latest", { tradingDate: date, stockMap: { "1103": { futures: { level: "1", margin: "10%", small: true } } } });
  save("earnings-scan-latest", { tradingDate: date, seasons: [{ quarter: "2025Q3", rows: ["1103", "1104"].map(code => ({ code, date, side: "bottom" })) }] });
  const b = createBoard(), { history, board } = b.build(date, true);
  assert.deepEqual(history.long, ["1101", "1102"]);
  assert.deepEqual(history.avoid, ["1103", "1104"]);
  assert.deepEqual(history.eventShort, ["1103"]);
  assert.equal(board.eventShort[0].exit, "2025-12-31");
  assert.equal(board.eventShort[0].futures.lotSmall, 10000);
  assert.equal(board.prevDate, null);
  assert.equal(board.track, null);
  assert.deepEqual(Object.values(board.changes).flat(), []);
  assert.equal(board.long[0].days, 1);
  writeHistory({ ...history, date: prev, long: ["1101", "1103", "1106"], avoid: [] });
  const next = b.build(date, true).board;
  assert.equal(next.long[0].days, 2);
  assert.match(next.changes.longOut[0].why, /財報墊底/);
  assert.equal(next.changes.longOut[1].why, "收盤跌破月線");
  assert.equal(next.changes.avoidIn[0].why, "財報墊底");
  writeHistory(history);
  writeHistory({ ...history, live: false, long: [] });
  assert.deepEqual(JSON.parse(readFileSync("data/factor-board-history/" + date + ".json", "utf8")), history);
});

test("僅計即時名單，隔日進場後滿五日才計相對報酬", () => {
  const days = ["0", "1", "2", "3", "4", "5", "6"];
  const h: History = { date: "0", level: null, live: true, long: ["a"], avoid: ["b"], eventShort: [], universe: ["a", "b"] };
  assert.equal(track(days.slice(0, 6), [h], () => 0), null);
  assert.equal(track(days, [{ ...h, live: false }], () => 0), null);
  const result = track(days, [h], (c, s, e) => { assert.deepEqual([s, e], [1, 6]); return c === "a" ? 10 : -2; });
  assert.equal(result.long[0].excessPct, 6);
  assert.equal(result.avoid[0].avgPct, -2);
});
