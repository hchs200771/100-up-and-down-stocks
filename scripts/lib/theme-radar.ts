import { canonicalTheme, type ThemeAliases, type ThemeTags } from "./theme-tagger";

export type ThemeStatus = "新出現" | "升溫" | "降溫" | "持平";

export interface ThemeArticle {
  id: string;
  source: string;
  publishedAt: string;
  title: string;
  body: string;
  url: string;
}

export interface ThemeSignal {
  id: string;
  name: string;
  tickers: string[];
  recentShare: number;
  baselineShare: number;
  ratio: number;
  z: number;
  recentMentions: number;
  accelerating: boolean;
  status?: ThemeStatus;
  priorWeekly?: number;
  sampleArticles?: ThemeArticle[];
}

const DAY = 86_400_000;

/** 基準日台北 24:00；使用半開區間，排除隔日文章。 */
export function snapshotEnd(asOf: string): number {
  const day = Date.parse(`${asOf}T00:00:00+08:00`);
  if (!Number.isFinite(day)) throw new Error(`無效日期：${asOf}`);
  return day + DAY;
}

export function scoreThemes(
  articles: ThemeArticle[], tags: ThemeTags, asOf: string, sourceWarnings: string[] = [],
  aliases: ThemeAliases = {},
): ThemeSignal[] {
  const end = snapshotEnd(asOf);
  const valid = [...new Map(articles.map((article) => [article.id, article])).values()].filter((article) => {
    const time = Date.parse(article.publishedAt);
    return time >= end - 35 * DAY && time < end;
  }).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  const recentStart = end - 7 * DAY;
  const recentTotal = valid.filter((article) => Date.parse(article.publishedAt) >= recentStart).length;
  const priorTotal = valid.length - recentTotal;
  const groups = new Map<string, ThemeArticle[]>();
  for (const article of valid) for (const name of new Set((tags[article.id]?.themes ?? []).map((theme) => canonicalTheme(theme, aliases)))) {
    groups.set(name, [...(groups.get(name) ?? []), article]);
  }
  return [...groups].filter(([, hits]) => hits.length >= 2).map(([name, hits]) => {
    const recent = hits.filter((article) => Date.parse(article.publishedAt) >= recentStart).length;
    const prior = hits.length - recent;
    const priorWeekly = prior / 4;
    const ratio = (recent + 1) / (priorWeekly + 1);
    const status: ThemeStatus = recent >= 3 && prior === 0 ? "新出現"
      : recent >= 3 && ratio >= 2 ? "升溫"
      : ratio <= 0.5 && priorWeekly >= 2 ? "降溫" : "持平";
    const stocks = new Map<string, number>();
    for (const article of hits) for (const code of new Set(tags[article.id]?.stocks ?? [])) stocks.set(code, (stocks.get(code) ?? 0) + 1);
    return {
      id: name, name, tickers: [...stocks].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6).map(([code]) => code),
      recentShare: recentTotal ? recent / recentTotal : 0,
      baselineShare: priorTotal ? prior / priorTotal : 0,
      ratio, z: 0, recentMentions: recent, priorWeekly, status,
      sampleArticles: hits.slice(0, 2),
      accelerating: !sourceWarnings.length && (status === "新出現" || status === "升溫"),
    };
  });
}

export function themesByTicker(signals: ThemeSignal[]): Map<string, ThemeSignal[]> {
  const map = new Map<string, ThemeSignal[]>();
  for (const signal of signals.filter((item) => item.accelerating)) {
    for (const ticker of signal.tickers) {
      map.set(ticker, [...(map.get(ticker) ?? []), signal]);
    }
  }
  return map;
}
