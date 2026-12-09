#!/usr/bin/env npx tsx
/**
 * 從 data/tw-rrg-data.json 找出「值得講的象限異動」，輸出 data/tw-rrg-alerts.json。
 *
 * 目的：使用者不必自己看圖判讀。這支腳本負責把「圖上看得到但要盯很久才發現」的事
 * 轉成文字訊號。
 *
 * 主視窗用 60 日（120 日太慢、吃不下數日崩盤；20 日雜訊多），20 日只用來抓短線背離。
 *
 * 偵測六類事件（依重要性排序）：
 *   1. 領先→弱化      主流見頂，最可操作的警訊
 *   2. 動能轉折       仍在領先象限但動能連續下滑 —— 比象限跨越更早的預警
 *   3. 改善→領先      新主流確立
 *   4. 落後→改善      落底翻揚
 *   5. 視窗背離       60日領先但20日已弱化（獲利了結）／60日落後但20日改善（可能打底）
 *   6. 榜單背離       RRG 位階與「今日是否在漲跌幅前100名」矛盾
 */
import fs from 'fs';
import path from 'path';

const ROOT = process.cwd();
const MAIN_W = '60';
const FAST_W = '20';
const LOOKBACK = 5; // 幾個交易日前當作比較基準

type Pt = [number, number];
type Alert = {
  kind: string;
  sector: string;
  detail: string;
  severity: 'high' | 'medium' | 'low';
  rs: number;
  mom: number;
};

const quadOf = (p: Pt) =>
  p[0] >= 100 && p[1] >= 100 ? '領先'
  : p[0] < 100 && p[1] >= 100 ? '改善'
  : p[0] < 100 ? '落後'
  : '弱化';

// ── 族群強弱分級 ──────────────────────────────────────────────────────────
// 象限異動只活 LOOKBACK 天，看完就消失；分級是常駐的「現在誰是主流、誰是弱勢」。
// 中期腿 = 60 日 RS-Ratio ≥100（相對大盤的強度在 60 日均值之上，即 RRG 圖右半邊）；
// 短線腿 = 近 20 日族群報酬 − 加權指數報酬 ≥0（真的有贏大盤）：
//   主流    中期強＋近 20 日贏大盤
//   轉強中  中期仍弱，但近 20 日已贏大盤
//   退潮    中期仍強，但近 20 日已輸大盤
//   弱勢    中期弱＋近 20 日也輸大盤
// 排序：主流／轉強中／退潮依 60 日 RS 由高到低；弱勢由低到高（最弱的在最前面）。
export const STRENGTH_TIERS = ['主流', '轉強中', '退潮', '弱勢'] as const;
export type StrengthTier = (typeof STRENGTH_TIERS)[number];
export type SectorStrengthRow = {
  sector: string;
  short: string;
  members: [string, string, string][];
  tier: StrengthTier;
  rs60: number;
  mom60: number;
  rs20: number;
  mom20: number;
  quadrant60: string;
  quadrant20: string;
  /** 60 日 RS 連續停在 100 同一側（今天在上面就是連續跑贏、在下面就是連續落後）的交易日數 */
  streakDays: number;
  /** 序列長度不夠、實際天數可能更長 */
  daysCapped: boolean;
  /** 近 20 日族群報酬 − 加權指數報酬（百分點） */
  ret20Rel: number | null;
  ret60Rel: number | null;
};

function buildSectorStrength(series: any[]): SectorStrengthRow[] {
  const rows: SectorStrengthRow[] = [];
  for (const s of series) {
    const main = (s.tf[MAIN_W] ?? []).filter(Boolean) as Pt[];
    const fast = (s.tf[FAST_W] ?? []).filter(Boolean) as Pt[];
    if (!main.length || !fast.length) continue;
    const m = main[main.length - 1];
    const f = fast[fast.length - 1];
    const above = m[0] >= 100;
    let streak = 0;
    for (let i = main.length - 1; i >= 0 && (main[i][0] >= 100) === above; i--) streak++;
    const qFast = quadOf(f);
    let tier: StrengthTier;
    // 短線腿用「近 20 日實際超額報酬」而不是 20 日 RS-Ratio：RS-Ratio 是相對自身均值的 z 分數，
    // 近 20 日輸大盤 8pp 的族群只要最近幾天反彈也會 ≥100，拿來當「跑贏大盤」會誤導。
    const ret20 = typeof s.ret20Rel === 'number' ? s.ret20Rel : null;
    const shortStrong = ret20 != null ? ret20 >= 0 : f[0] >= 100;
    if (above) tier = shortStrong ? '主流' : '退潮';
    else tier = shortStrong ? '轉強中' : '弱勢';
    rows.push({
      sector: s.ticker,
      short: s.short || s.ticker,
      members: s.members ?? [],
      tier,
      rs60: m[0], mom60: m[1], rs20: f[0], mom20: f[1],
      quadrant60: quadOf(m), quadrant20: qFast,
      streakDays: streak,
      daysCapped: streak === main.length,
      ret20Rel: typeof s.ret20Rel === 'number' ? s.ret20Rel : null,
      ret60Rel: typeof s.ret60Rel === 'number' ? s.ret60Rel : null,
    });
  }
  const tierRank = (t: StrengthTier) => STRENGTH_TIERS.indexOf(t);
  return rows.sort((a, b) =>
    tierRank(a.tier) - tierRank(b.tier) || (a.tier === '弱勢' ? a.rs60 - b.rs60 : b.rs60 - a.rs60));
}

function main() {
  const dataPath = path.join(ROOT, 'data', 'tw-rrg-data.json');
  if (!fs.existsSync(dataPath)) {
    console.error('缺少 data/tw-rrg-data.json —— 先跑 npx tsx scripts/build-tw-rrg.ts');
    process.exit(1);
  }
  const d = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
  const uni = d.universes.tw_sectors;
  const asOf = uni.dates[uni.dates.length - 1];

  // 今日漲跌幅前 100 名的代號 → 用來偵測「RRG 位階 vs 今日榜單」背離
  const inGainers = new Set<string>();
  const inLosers = new Set<string>();
  const mlPath = path.join(ROOT, 'data', 'market-latest.json');
  if (fs.existsSync(mlPath)) {
    const ml = JSON.parse(fs.readFileSync(mlPath, 'utf-8'));
    for (const s of ml.gainers ?? []) inGainers.add(s.code);
    for (const s of ml.losers ?? []) inLosers.add(s.code);
  }
  const baskets = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'sector-baskets.json'), 'utf-8'));
  const membersOf: Record<string, string[]> = {};
  for (const b of baskets.baskets) membersOf[b.canonical] = b.members.map((m: [string, string]) => m[0]);

  const alerts: Alert[] = [];
  const quadrants: Record<string, string[]> = { 領先: [], 改善: [], 落後: [], 弱化: [] };

  for (const s of uni.series) {
    const main = s.tf[MAIN_W].filter(Boolean) as Pt[];
    const fast = s.tf[FAST_W].filter(Boolean) as Pt[];
    if (main.length < LOOKBACK + 3) continue;

    const now = main[main.length - 1];
    const then = main[main.length - 1 - LOOKBACK];
    const qNow = quadOf(now);
    const qThen = quadOf(then);
    quadrants[qNow].push(s.ticker);

    const dMom = now[1] - then[1];
    const dRs = now[0] - then[0];
    const fmt = (p: Pt) => `RS ${p[0].toFixed(1)} / 動能 ${p[1].toFixed(1)}`;

    // 1. 象限跨越
    if (qNow !== qThen) {
      const key = `${qThen}→${qNow}`;
      const spec: Record<string, { sev: Alert['severity']; msg: string }> = {
        '領先→弱化': { sev: 'high', msg: '主流動能轉負，資金開始撤出，是最該留意的出場訊號' },
        '改善→領先': { sev: 'high', msg: '正式站上領先象限，新主流確立' },
        '落後→改善': { sev: 'medium', msg: '相對動能翻正，落底翻揚的第一步' },
        '弱化→落後': { sev: 'medium', msg: '確認轉弱，續弱機率高' },
        '改善→落後': { sev: 'medium', msg: '改善失敗、打回落後，屬假突破' },
        '弱化→領先': { sev: 'medium', msg: '弱化後重返領先，主流地位守住' },
      };
      const m = spec[key];
      if (m) {
        alerts.push({
          kind: key, sector: s.ticker, severity: m.sev,
          detail: `${LOOKBACK} 日內由「${qThen}」轉入「${qNow}」（${fmt(now)}）。${m.msg}。`,
          rs: now[0], mom: now[1],
        });
      }
    }

    // 2. 仍在領先、但動能連續下滑 → 比象限跨越更早的預警
    if (qNow === '領先' && qThen === '領先' && dMom < -0.3) {
      alerts.push({
        kind: '領先但動能轉弱', sector: s.ticker, severity: 'high',
        detail: `仍在領先象限，但動能 ${LOOKBACK} 日內由 ${then[1].toFixed(1)} 降至 ${now[1].toFixed(1)}（${dMom.toFixed(2)}）。尚未跌出象限，屬見頂前的早期訊號，順勢單宜開始減碼而非加碼。`,
        rs: now[0], mom: now[1],
      });
    }

    // 3. 落後象限但動能明顯回升
    if (qNow === '落後' && dMom > 0.5) {
      alerts.push({
        kind: '落後但動能回升', sector: s.ticker, severity: 'low',
        detail: `仍在落後象限，但動能 ${LOOKBACK} 日內回升 ${dMom.toFixed(2)}（${fmt(now)}）。跌深反彈與真打底的分水嶺，需再觀察是否站上改善象限。`,
        rs: now[0], mom: now[1],
      });
    }

    // 4. 視窗背離：中期 vs 短期講不同的話
    if (fast.length) {
      const qFast = quadOf(fast[fast.length - 1]);
      if (qNow === '領先' && (qFast === '弱化' || qFast === '落後')) {
        alerts.push({
          kind: '中期強短線弱', sector: s.ticker, severity: 'medium',
          detail: `60 日仍在「領先」，20 日已掉到「${qFast}」。中期趨勢未破但短線資金正在獲利了結，追高風險高。`,
          rs: now[0], mom: now[1],
        });
      }
      // 「弱化」= RS 仍 ≥100（仍強於大盤、只是動能放緩），不能跟「落後」一起當成位階弱。
      if (qNow === '落後' && qFast === '改善') {
        alerts.push({
          kind: '中期弱短線強', sector: s.ticker, severity: 'low',
          detail: `60 日仍在「落後」，20 日已翻上「改善」。可能是落底，也可能只是跌深反彈——空頭市場中跌得比大盤少就會被算成改善，需搭配籌碼確認。`,
          rs: now[0], mom: now[1],
        });
      }
      if (qNow === '弱化' && qFast === '領先') {
        alerts.push({
          kind: '強勢族群再發動', sector: s.ticker, severity: 'medium',
          detail: `60 日在「弱化」（仍強於大盤、動能放緩），20 日已重回「領先」。強勢族群整理後重新發動，中期主流地位延續。`,
          rs: now[0], mom: now[1],
        });
      }
    }

    // 5. 榜單背離：RRG 說強但今天在跌幅榜（或反之）
    const codes = membersOf[s.ticker] ?? [];
    const nUp = codes.filter((c) => inGainers.has(c)).length;
    const nDn = codes.filter((c) => inLosers.has(c)).length;
    if (qNow === '領先' && nDn >= 2 && nDn > nUp) {
      alerts.push({
        kind: '位階強但今日殺盤', sector: s.ticker, severity: 'medium',
        detail: `RRG 中期仍在「領先」，但今日有 ${nDn} 檔成分股落入跌幅前 100 名。中期地位與當日走勢背離，留意是否為趨勢轉折的起點。`,
        rs: now[0], mom: now[1],
      });
    }
    if (qNow === '落後' && nUp >= 2 && nUp > nDn) {
      alerts.push({
        kind: '位階弱但今日轉強', sector: s.ticker, severity: 'low',
        detail: `RRG 中期仍在「落後」，但今日有 ${nUp} 檔成分股衝上漲幅前 100 名。屬弱勢族群中的逆勢反彈，未獲中期趨勢背書。`,
        rs: now[0], mom: now[1],
      });
    }
    if (qNow === '弱化' && nUp >= 2 && nUp > nDn) {
      alerts.push({
        kind: '強勢族群今日再攻', sector: s.ticker, severity: 'medium',
        detail: `60 日仍強於大盤（「弱化」= 相對強度 ≥100、只是動能放緩），今日有 ${nUp} 檔成分股衝上漲幅前 100 名。整理中的強勢族群重新有買盤，留意是否再回「領先」。`,
        rs: now[0], mom: now[1],
      });
    }
    void dRs;
  }

  const sevRank = { high: 0, medium: 1, low: 2 };

  // ── 收斂 ─────────────────────────────────────────────────────────────────
  // 同一種訊號如果在多數族群同時出現，那就不是「某族群的異動」，而是大盤的狀態。
  // 例：全面崩盤時幾乎每個領先族群的 20 日都會掉到弱化 —— 列成 6 條會淹沒真訊號，
  // 應該收斂成一句「市場狀態」。門檻取 5 個族群（全部 25 個的 20%）。
  const REGIME_MIN = 5;
  const byKind = new Map<string, Alert[]>();
  for (const a of alerts) {
    if (!byKind.has(a.kind)) byKind.set(a.kind, []);
    byKind.get(a.kind)!.push(a);
  }
  const regimeMsg: Record<string, string> = {
    中期強短線弱: '多數領先族群的短線動能同步轉弱 —— 這是大盤全面回檔的特徵，而非個別族群見頂，此時「改善／弱化」象限的參考價值下降',
    中期弱短線強: '多數落後族群的短線動能同步翻正 —— 空頭市場中跌得比大盤少就會被算成「改善」，多屬相對抗跌而非真打底',
    落後但動能回升: '多個落後族群同步出現動能回升 —— 屬跌深後的整體反彈，非個別族群的打底訊號',
  };
  const regime: { kind: string; sectors: string[]; note: string }[] = [];
  const suppressed = new Set<string>();
  for (const [kind, list] of byKind) {
    if (list.length >= REGIME_MIN && regimeMsg[kind]) {
      regime.push({ kind, sectors: list.map((a) => a.sector), note: regimeMsg[kind] });
      suppressed.add(kind);
    }
  }

  // 每個族群只留最重要的一條，避免同一族群洗版
  const kept: Alert[] = [];
  const seen = new Set<string>();
  for (const a of [...alerts].sort((x, y) => sevRank[x.severity] - sevRank[y.severity] || y.rs - x.rs)) {
    if (suppressed.has(a.kind) || seen.has(a.sector)) continue;
    seen.add(a.sector);
    kept.push(a);
  }
  const finalAlerts = kept.slice(0, 10);

  const sectorStrength = buildSectorStrength(uni.series);

  const out = {
    asOf,
    mainWindow: Number(MAIN_W),
    fastWindow: Number(FAST_W),
    lookback: LOOKBACK,
    basketVersion: baskets.version,
    quadrants,
    regime,
    alerts: finalAlerts,
    sectorStrength,
  };
  fs.writeFileSync(path.join(ROOT, 'data', 'tw-rrg-alerts.json'), JSON.stringify(out, null, 2));

  console.log(`asOf ${asOf} | 主視窗 ${MAIN_W} 日 | ${alerts.length} 則原始 → 收斂後 ${finalAlerts.length} 則 + ${regime.length} 則市場狀態`);
  for (const q of ['領先', '改善', '弱化', '落後']) {
    console.log(`  ${q}(${quadrants[q].length}): ${quadrants[q].join('、') || '—'}`);
  }
  if (regime.length) {
    console.log('\n── 市場狀態（收斂自多族群同時觸發）──');
    for (const r of regime) console.log(`  ${r.kind}（${r.sectors.length} 個族群）：${r.note}`);
  }
  console.log('\n── 族群強弱分級（主流／轉強中／退潮／弱勢）──');
  for (const tier of STRENGTH_TIERS) {
    const rows = sectorStrength.filter((r) => r.tier === tier);
    console.log(`  ${tier}(${rows.length}): ${rows.map((r) => `${r.short}[RS${r.rs60.toFixed(1)}｜${r.rs60 >= 100 ? "強" : "弱"}${r.streakDays}${r.daysCapped ? '+' : ''}日｜20日${r.ret20Rel ?? '—'}pp]`).join('、') || '—'}`);
  }
  console.log('\n── 個別族群異動 ──');
  for (const a of finalAlerts) {
    console.log(`[${a.severity.toUpperCase()}] ${a.kind} — ${a.sector}`);
    console.log(`        ${a.detail}`);
  }
}

main();
