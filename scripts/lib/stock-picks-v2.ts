/**
 * 長線榜 v2（影子版，只記錄、不上網頁）。規則 2026-12-22 凍結，累積至少 60 個進場日再和 v1 比較。
 *
 * 門票：營收核心＋收盤站上月線；排除處置股與當沖比 > 45%。
 * 不用 AI 族群判斷、RRG 象限、漲幅加減分，也不排名：通過的全部等權記錄。
 * 不套「每族群最多 3 檔」：榜內沒有排名就沒有依據挑哪 3 檔，先記族群，之後再驗證。
 * 其他因子只記在 factors，各自比較，不影響入選。
 */
export const V2_RULE = "v2-2026-12-22";

export interface V2Input {
  code: string;
  name: string;
  close: number;
  ma20: number | null;
  aboveMa20: boolean | null;
  dayTrade: number | null;
  flags: { disposition?: boolean };
  rev: { core: boolean; marginQoq: number | null } | null;
  sector: string | null;
  chips: { foreignBuyStreak?: number | null } | null;
}
export interface TierInfo { tier: string; streakDays?: number }

export function selectV2(feats: V2Input[], tiers: Map<string, TierInfo>) {
  return feats
    .filter((f) => f.rev?.core && f.aboveMa20 === true && f.ma20 !== null && !f.flags.disposition && !(f.dayTrade !== null && f.dayTrade > 45))
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((f) => {
      const tier = f.sector ? tiers.get(f.sector) : undefined;
      return {
        code: f.code, name: f.name, close: f.close, stop: Math.round(f.ma20! * 100) / 100, sector: f.sector,
        factors: {
          mainstream15: tier ? tier.tier === "主流" && (tier.streakDays ?? 0) >= 15 : null,
          weakSector: tier ? tier.tier === "弱勢" : null,
          marginUp: f.rev!.marginQoq === null ? null : f.rev!.marginQoq > 0,
          foreignStreak3: f.chips?.foreignBuyStreak == null ? null : f.chips.foreignBuyStreak >= 3,
        },
      };
    });
}
