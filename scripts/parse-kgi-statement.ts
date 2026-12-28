// 讀凱基期貨買賣報告書（加密 PDF），列出已實現、未平倉與核對結果，供記帳使用。
// 用法：npx tsx scripts/parse-kgi-statement.ts <報告書.pdf> [更多.pdf]
// 密碼讀 .env.local 的 KGI_FUT_PDF_PASSWORD。只輸出到畫面，不寫檔、不連網。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import dotenv from "dotenv";
import { getDocumentProxy } from "unpdf";
import { checkContinuity, checkStatement, parseStatement, renderStatement, type Cell, type Statement } from "./lib/kgi-statement.ts";

dotenv.config({ path: resolve(process.cwd(), ".env.local"), quiet: true });

async function readRows(file: string, password: string): Promise<Cell[][]> {
  const pdf = await getDocumentProxy(new Uint8Array(readFileSync(file)), { password, verbosity: 0 });
  const rows: Cell[][] = [];
  for (let page = 1; page <= pdf.numPages; page++) {
    const { items } = await (await pdf.getPage(page)).getTextContent();
    const byLine = new Map<number, Cell[]>();
    for (const item of items) {
      if (!("str" in item) || !item.str.trim()) continue;
      const y = Math.round(item.transform[5] / 5), x = item.transform[4];
      byLine.set(y, [...(byLine.get(y) ?? []), { x, right: x + item.width, text: item.str.trim() }]);
    }
    for (const y of [...byLine.keys()].sort((a, b) => b - a)) rows.push(byLine.get(y)!.sort((a, b) => a.x - b.x));
  }
  return rows;
}

const files = process.argv.slice(2);
const password = process.env.KGI_FUT_PDF_PASSWORD;
if (!files.length || !password) {
  console.error(files.length ? "缺 KGI_FUT_PDF_PASSWORD，請在 .env.local 設定。" : "用法：npx tsx scripts/parse-kgi-statement.ts <報告書.pdf> [更多.pdf]");
  process.exit(1);
}

const byDate = new Map<string, Statement>();
let failed = false;
for (const file of files) {
  try {
    const statement = parseStatement(await readRows(file, password));
    byDate.set(statement.date, statement);
  } catch (error) {
    failed = true;
    const wrong = (error as Error).name === "PasswordException";
    console.error(`${file}：${wrong ? "密碼不對，打不開" : (error as Error).message}`);
  }
}
const statements = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
statements.forEach((statement, i) => {
  console.log(`${renderStatement(statement)}\n`);
  if (checkStatement(statement).length) failed = true;
  const gaps = i ? checkContinuity(statements[i - 1], statement) : [];
  if (gaps.length) {
    failed = true;
    console.log(`注意：與 ${statements[i - 1].date} 的留倉接不上，中間可能漏了報告書（${gaps.join("、")}）\n`);
  }
});
if (failed) process.exitCode = 1;
