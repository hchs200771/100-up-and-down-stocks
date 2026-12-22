export type FuturesMeta = { level?: string; margin?: string; small?: boolean };

/** 同一交易日的期交所個股期保證金資料。部分標的只有原始保證金比例。 */
export function renderFuturesBadge(meta?: { futures?: FuturesMeta }, title = "期貨"): string {
  if (!meta?.futures) return "";
  const base = [meta.futures.level, meta.futures.margin].filter(Boolean).join(" ");
  const label = (meta.futures.small ? `${base}${base ? " · " : ""}小型` : base)
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<span style="font-size: 12px; background-color: #e0e7ff; color: #4338ca; padding: 2px 4px; border-radius: 4px; margin-left: 4px; white-space: nowrap;">${title}${label ? `(${label})` : ""}</span>`;
}
