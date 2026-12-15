/**
 * 個股期貨資訊（期交所保證金 OpenAPI）。
 *
 * 同一檔股票可能同時有標準型（2,000 股）與小型（100 股）合約，
 * API 以 ContractName「小型」開頭區分；解析時合併成一筆，
 * small=true 代表另有小型合約。所有顯示個股期貨的地方都應帶出小型標示。
 */
export interface StockFutures {
  level: string;
  margin: string;
  /** 另有小型個股期貨（100 股） */
  small?: boolean;
}

export const STOCK_FUTURES_MARGINING_URL =
  "https://openapi.taifex.com.tw/v1/SingleStockFuturesMargining";

interface MarginingRow {
  UnderlyingSecurityCode?: string;
  ContractName?: string;
  GroupLevel?: string;
  InitialMarginRate?: string;
}

/** 把保證金 API 的列合併成 code → StockFutures（標準＋小型同代號不互相覆寫）。 */
export function parseStockFuturesMargining(rows: unknown): Record<string, StockFutures> {
  const out: Record<string, StockFutures> = {};
  if (!Array.isArray(rows)) return out;
  for (const row of rows as MarginingRow[]) {
    const code = row?.UnderlyingSecurityCode;
    if (!code) continue;
    const small = (row.ContractName ?? "").startsWith("小型");
    const prev = out[code];
    if (!prev) {
      out[code] = { level: row.GroupLevel ?? "", margin: row.InitialMarginRate ?? "", ...(small ? { small: true } : {}) };
    } else if (small) {
      prev.small = true;
    } else {
      // 標準型列為準（級距/保證金與小型相同，但以標準型為正）
      prev.level = row.GroupLevel ?? prev.level;
      prev.margin = row.InitialMarginRate ?? prev.margin;
    }
  }
  return out;
}

export async function fetchStockFuturesMap(): Promise<Record<string, StockFutures>> {
  const res = await fetch(STOCK_FUTURES_MARGINING_URL, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`TAIFEX 股期保證金 HTTP ${res.status}`);
  return parseStockFuturesMargining(await res.json());
}

/** 徽章文字：`級距1 13.50%`，有小型合約再加 `· 小型`。 */
export function futuresLabel(f: StockFutures): string {
  const base = [f.level, f.margin].filter(Boolean).join(" ");
  return f.small ? `${base}${base ? " · " : ""}小型` : base;
}
