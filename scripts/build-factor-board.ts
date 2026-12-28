import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createBoard, type History } from "./lib/factor-board";

function save(file: string, data: unknown) {
  const tmp = file + "." + process.pid;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, file);
}
const dir = "data/factor-board-history";
export function writeHistory(h: History, path = dir) {
  mkdirSync(path, { recursive: true });
  const file = path + "/" + h.date + ".json";
  if (!h.live && existsSync(file) && JSON.parse(readFileSync(file, "utf8")).live) return;
  save(file, h);
}

function main([mode, arg, ...extra]: string[]) {
  const { dates, build } = createBoard();
  if (!mode) {
    const { history, board } = build(dates.at(-1)!, true);
    writeHistory(history);
    save("data/factor-board-latest.json", board);
    console.log(history.date, board.basis, board.warnings);
  } else if (mode === "--backfill" && /^[1-9]\d*$/.test(arg) && !extra.length) {
    for (const date of dates.slice(250).slice(-Number(arg)))
      if (!existsSync(dir + "/" + date + ".json")) writeHistory(build(date, false).history);
  } else if (["--date", "--flags"].includes(mode) && dates.includes(arg) && !extra.length) {
    const { history, flags } = build(arg, false);
    if (mode === "--flags") console.log(JSON.stringify({ ...history, ...flags }));
    else writeHistory(history);
  } else throw Error("用法：--date 日期、--flags 日期或 --backfill 天數");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
