// 凱基期貨「買賣報告書」解析。輸入是帶座標的文字列，只回傳成交資料，不含姓名與帳號。

export type Cell = { x: number; right: number; text: string };
export type Fill = { date: string; night: boolean; side: "買" | "賣"; qty: number; contract: string; price: number; pl: number };
export type Close = { contract: string; direction: "多" | "空"; qty: number; entry: Fill; exit: Fill; pl: number };
export type Expiry = { contract: string; direction: "多" | "空"; qty: number; date: string; entry: number | null; settle: number; pl: number };
export type Statement = {
  date: string; fills: Fill[]; closes: Close[]; expiries: Expiry[]; open: Fill[];
  feePerLot: Record<string, number>;
  /** 報告書自己的合計，用來核對解析結果 */
  totals: { futures?: number; options?: number; fee?: number; tax?: number };
  feeSum: number;
};

const SECTIONS = ["本日成交明細", "本日平倉明細", "本日到期明細", "未平倉明細", "未沖銷明細彙總", "帳戶財務摘要"];
const num = (text: string) => Number(text.replace(/,/g, "").replace("TWD", ""));
const isOption = (contract: string) => /\d[CP]$/.test(contract);
const sum = (values: number[]) => Math.round(values.reduce((a, b) => a + b, 0) * 100) / 100;

function parseRow(cells: Cell[]) {
  const head = cells[0]?.text.match(/^(POST)?(\d\d)\/(\d\d)\/(\d\d)$/);
  const contract = cells.find((c) => /^\d{6}TIMEX/.test(c.text));
  if (!head || !contract) return null;
  const line = cells.map((c) => c.text).join(" ");
  const name = line.match(/TIMEX\s*(.+?)\s+(?:\d*\.0000|\d+\.\d{4})(?!\d)/)?.[1] ?? "";
  const strike = line.match(/(\d+)\.\d{4} ([CP])\b/);
  const price = line.match(/(\d+\.\d{5})(?!\d)/);
  if (!name || !price) throw new Error(`看不懂的成交列：${line}`);
  // 買賣數量與支出／存入都靠右對齊，用右緣判斷欄位
  const amount = cells.find((c) => c.text.endsWith("TWD"));
  const entry = strike ? null : line.match(/(?<!\d)(\d+\.\d{4})(?!\d)/);
  return {
    date: `20${head[4]}-${head[2]}-${head[3]}`, night: Boolean(head[1]),
    side: (cells[1].right < 110 ? "買" : "賣") as Fill["side"], qty: num(cells[1].text),
    contract: `${contract.text.slice(0, 6)} ${name}${strike ? ` ${strike[1]}${strike[2]}` : ""}`,
    price: Number(price[1]), pl: amount ? num(amount.text) * (amount.right > 500 ? 1 : -1) : 0,
    entry: entry ? Number(entry[1]) : null,
  };
}

export function parseStatement(rows: Cell[][]): Statement {
  const out: Statement = { date: "", fills: [], closes: [], expiries: [], open: [], feePerLot: {}, totals: {}, feeSum: 0 };
  const lots: Record<string, number> = {}, fees: Record<string, number> = {};
  const closing: Fill[] = [];
  let section = "", current = "";
  for (const cells of rows) {
    const line = cells.map((c) => c.text).join(" ");
    const roc = line.match(/^民國 ?(\d+) ?年 ?(\d+) ?月 ?(\d+) ?日$/); // 首頁條款內文也有民國日期，只認單獨成行的
    if (roc && !out.date) out.date = `${Number(roc[1]) + 1911}-${roc[2].padStart(2, "0")}-${roc[3].padStart(2, "0")}`;
    if (line.includes("*****")) { section = SECTIONS.find((s) => line.includes(s)) ?? section; continue; }
    if (section === "帳戶財務摘要") {
      const key = ({ 期貨平倉損益淨額: "futures", 選擇權平倉參考損益: "options", 手續費: "fee", 期交稅: "tax" } as const)[cells[0]?.text as "手續費"];
      if (key && cells[1]) out.totals[key] = num(cells[1].text);
      continue;
    }
    const fee = line.match(/^\*\* .*?(手續費|到期佣金) ([\d,]*\.\d+)TWD/);
    if (fee) {
      out.feeSum = sum([out.feeSum, num(fee[2])]);
      if (section === "本日成交明細") fees[current] = (fees[current] ?? 0) + num(fee[2]);
      else if (section === "本日到期明細") out.feePerLot[current] = num(fee[2]) / sum(out.expiries.filter((e) => e.contract === current).map((e) => e.qty));
      continue;
    }
    const row = parseRow(cells);
    if (!row) continue;
    const { entry, ...fill } = row;
    current = fill.contract;
    if (section === "本日成交明細") { out.fills.push(fill); lots[current] = (lots[current] ?? 0) + fill.qty; }
    else if (section === "本日平倉明細") closing.push(fill);
    else if (section === "未平倉明細") out.open.push(fill);
    else if (section === "本日到期明細") out.expiries.push({ contract: fill.contract, direction: fill.side === "買" ? "多" : "空", qty: fill.qty, date: fill.date, entry, settle: fill.price, pl: fill.pl });
  }
  if (!out.date) throw new Error("找不到報告日期，檔案可能不是買賣報告書");
  // 每組兩列：先列平倉那筆，再列開倉那筆，因此能分出先買或先賣
  for (let i = 0; i < closing.length; i += 2) {
    const [exit, entry] = [closing[i], closing[i + 1]];
    if (!entry || exit.contract !== entry.contract || exit.qty !== entry.qty || exit.side === entry.side) throw new Error(`${out.date} 平倉明細第 ${i / 2 + 1} 組無法配對`);
    out.closes.push({ contract: exit.contract, direction: exit.side === "賣" ? "多" : "空", qty: exit.qty, entry, exit, pl: exit.pl + entry.pl });
  }
  for (const [contract, fee] of Object.entries(fees)) out.feePerLot[contract] = fee / lots[contract];
  return out;
}

/** 與報告書自己的合計比對；回傳不符的項目，空陣列代表全部相符。 */
export function checkStatement(s: Statement): string[] {
  const problems: string[] = [];
  const compare = (label: string, ours: number, theirs: number | undefined) => {
    if (theirs === undefined) problems.push(`${label}：報告書找不到合計，無法核對`);
    else if (Math.abs(ours - theirs) > 0.01) problems.push(`${label}：解析 ${ours}，報告書 ${theirs}`);
  };
  const realized = [...s.closes, ...s.expiries];
  compare("期貨平倉損益", sum(realized.filter((r) => !isOption(r.contract)).map((r) => r.pl)), s.totals.futures);
  compare("選擇權平倉損益", sum(realized.filter((r) => isOption(r.contract)).map((r) => r.pl)), s.totals.options);
  compare("手續費", s.feeSum, s.totals.fee);
  return problems;
}

/** 前一份的未平倉加上這份的成交，應等於這份的未平倉；不符通常是中間漏了報告書。 */
export function checkContinuity(prev: Statement, next: Statement): string[] {
  const net: Record<string, number> = {};
  const add = (contract: string, qty: number) => { net[contract] = (net[contract] ?? 0) + qty; };
  const signed = (f: Fill) => (f.side === "買" ? f.qty : -f.qty);
  for (const f of [...prev.open, ...next.fills]) add(f.contract, signed(f));
  for (const e of next.expiries) add(e.contract, e.direction === "多" ? -e.qty : e.qty);
  for (const f of next.open) add(f.contract, -signed(f));
  return Object.entries(net).filter(([, qty]) => qty !== 0).map(([contract, qty]) => `${contract} 差 ${qty} 口`);
}

const at = (f: Fill) => `${f.date.slice(5).replace("-", "/")}${f.night ? "夜" : ""} ${f.price}`;
const money = (value: number) => value.toLocaleString("en-US", { signDisplay: "exceptZero" });

export function renderStatement(s: Statement): string {
  const lines = [`# ${s.date} 凱基買賣報告書`, "", "## 已實現（毛損益，未扣費用）"];
  for (const contract of new Set([...s.closes, ...s.expiries].map((r) => r.contract))) {
    const closes = s.closes.filter((c) => c.contract === contract), expiries = s.expiries.filter((e) => e.contract === contract);
    const all = [...closes, ...expiries];
    const qty = sum(all.map((r) => r.qty)), perLot = s.feePerLot[contract];
    lines.push(`- ${contract}｜${qty} 口｜毛損益 ${money(sum(all.map((r) => r.pl)))}｜雙邊手續費 ${perLot === undefined ? "費率另查" : perLot * qty * 2}`);
    for (const c of closes) lines.push(`  - ${c.direction} ${c.qty} 口 ${at(c.entry)} → ${at(c.exit)}，${money(c.pl)}`);
    for (const e of expiries) lines.push(`  - ${e.direction} ${e.qty} 口 ${e.date.slice(5).replace("-", "/")} ${e.entry ?? "進場價未載"} → 到期結算 ${e.settle}，${money(e.pl)}`);
  }
  if (!s.closes.length && !s.expiries.length) lines.push("- 無");
  lines.push("", "## 未平倉", ...(s.open.length ? s.open.map((o) => `- ${o.contract}｜${o.side === "買" ? "多" : "空"} ${o.qty} 口｜${at(o)}`) : ["- 無"]));
  const problems = checkStatement(s);
  lines.push("", `核對：${problems.length ? problems.join("；") : "損益與手續費都與報告書合計相符"}`);
  return lines.join("\n");
}
