import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

// Offsets are JavaScript UTF-16 string positions, suitable for slicing the original text.
const subject = /台股|美股|大盤|股市|股價|股票|投資|財報|獲利|營收|訂單|需求|供應|估值|利率|通膨|通胀|聯準會|央行|產業|半導體|晶片|記憶體|台積電|輝達|ETF|\b(?:stocks?|market|earnings|revenue|demand|supply|inflation|rates?|valuation|semiconductors?|investors?)\b|\b[A-Z]{2,5}\b/gi;
const judgment = /看好|看空|看多|看壞|買進|賣出|買入|賣掉|上漲|下跌|成長|衰退|增加|減少|受惠|風險|不確定|高估|低估|便宜|昂貴|預期|可能|機會|擔心|\b(?:risks?|growth|grow|rises?|fall|decline|buy|sell|bullish|bearish|increase|decrease|expect|opportunity|uncertain|overvalued|undervalued)\b/gi;
const advertising = /業配|贊助|優惠碼|折扣碼|點擊連結|訂閱頻道|廣告時間|\b(?:sponsored|sponsor|promo code|advertisement)\b/gi;

export function compactTranscript(text: string): { text: string; compacted: boolean } {
  if (text.length <= 4000) return { text, compacted: false };
  const size = 200;
  const blocks = Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));
  const count = (value: string, pattern: RegExp) => [...value.matchAll(pattern)].length;
  const candidates = blocks.map((block, i) => {
    const subjects = count(block, subject), judgments = count(block, judgment);
    return { i, score: subjects && judgments ? Math.min(subjects, 5) + Math.min(judgments, 5) * 2 - count(block, advertising) * 5 : 0 };
  }).filter(candidate => candidate.score > 0);
  // A transcript without identifiable investment viewpoints must stay intact.
  if (!candidates.length) return { text, compacted: false };
  const budget = Math.min(8000, Math.floor(text.length * 0.6));
  const maxBlocks = Math.max(3, Math.floor(budget / size));
  const keep = new Set<number>([0, blocks.length - 1]);
  const seen = new Set<string>();
  // Rank for density, with a spacing bonus to cover viewpoints across the episode.
  while (candidates.length) {
    candidates.sort((a, b) => {
      const rank = (c: typeof a) => c.score + Math.min(4, Math.min(...[...keep].map(i => Math.abs(i - c.i))) / 3);
      return rank(b) - rank(a) || a.i - b.i;
    });
    const { i } = candidates.shift()!;
    if (keep.has(i) || seen.has(blocks[i])) continue;
    const context = [i - 1, i, i + 1].filter(j => j >= 0 && j < blocks.length && !keep.has(j));
    if (keep.size + context.length > maxBlocks) continue;
    context.forEach(j => keep.add(j));
    seen.add(blocks[i]);
  }
  const indices = [...keep].sort((a, b) => a - b);
  const ranges: Array<[number, number]> = [];
  for (const i of indices) {
    const last = ranges[ranges.length - 1];
    if (last && last[1] === i * size) last[1] = Math.min(text.length, (i + 1) * size);
    else ranges.push([i * size, Math.min(text.length, (i + 1) * size)]);
  }
  const result = ranges.map(([start, end]) => `[原文位置 ${start}-${end}] ${text.slice(start, end)}`).join("\n");
  return result.length < text.length ? { text: result, compacted: true } : { text, compacted: false };
}

export function buildKolBriefInput(snapshot: { tradingDate: string; generatedAt: string; items: Record<string, unknown>[] }, market: Record<string, any>, historyDir: string) {
  if (!snapshot.generatedAt || !Array.isArray(snapshot.items) || market.tradingDate !== snapshot.tradingDate || !Array.isArray(market.gainers) || !Array.isArray(market.losers)) throw new Error("invalid snapshot or market date/rankings");
  const items = snapshot.items.map(item => {
    if (item.basis !== "transcript" || typeof item.text !== "string") return item;
    const compacted = compactTranscript(item.text);
    return { ...item, text: compacted.text, ...(compacted.compacted ? { textCompacted: true } : {}) };
  });
  const ranking = (rows: any[]) => rows.map(({ code, name, pct }) => ({ code, name, pct }));
  let files: string[] = [];
  try { files = readdirSync(historyDir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.slice(0, 10) < snapshot.tradingDate).sort().reverse().slice(0, 3); }
  catch (error: any) { if (error.code !== "ENOENT") throw error; }
  const history = files.map(file => {
    const brief = JSON.parse(readFileSync(resolve(historyDir, file), "utf8"));
    if (!Array.isArray(brief.items)) throw new Error(`invalid history ${file}`);
    return { date: file.slice(0, 10), overview: brief.overview, items: brief.items.map(({ source, insight, tickers, stance }: any) => ({ source, insight, tickers, stance })) };
  });
  return { tradingDate: snapshot.tradingDate, snapshotGeneratedAt: snapshot.generatedAt, items, market: { gainers: ranking(market.gainers), losers: ranking(market.losers) }, history };
}
