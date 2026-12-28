import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FactorBoard } from "./lib/factor-registry";

/**
 * 把 data/tmp/group-tasks/*.json 與 data/tmp/group-results/*.json 機械合併成
 * data/tmp/analysis-skeleton.json，供 finalizer 接手。
 *
 * 設計目的：finalizer 實測 688s（佔全流程 34%），其中絕大部分是在做「讀 150 個檔、
 * 按規則搬字串、算四軸加總」這種完全不需要模型的工作，每個 Read 都是一次 API round-trip。
 * 這裡把可機械化的部分全部搬到腳本：
 *
 *   - task + result 依 direction|category 配對，story 三層 fallback
 *   - 弱勢族群「前 3 大 ∪ retreatSignal」出 story，其餘保留族群與成員
 *   - stage 依 prompt 的客觀規則判定
 *   - entryScore 四軸中的 timing / chips / risk 三軸（規則已經是查表）
 *   - 標出含模板廢話、需要改寫的 story
 *
 * 留給 finalizer 的只剩真正需要判斷的：trend 軸、entryRationale、summary、
 * longTermStrategy、以及改寫被標記的 story。它讀 1 個檔就夠，不用讀 150 個。
 *
 * stage 與三軸都可被 finalizer 覆寫，這裡給的是有依據的預設值，不是最終答案。
 */

// runner 在 finalizer 前會把 snapshot 還原回 group-tasks，所以預設值通常就對；
// 但保留 argv 覆寫，讓斷點續跑時可以直接指到 group-tasks-backup。
const TASK_DIR = resolve(process.argv[2] ?? "data/tmp/group-tasks");
const RESULT_DIR = resolve(process.argv[3] ?? "data/tmp/group-results");
const MARKET_PATH = resolve("data/market-latest.json");
const OUT_PATH = resolve("data/tmp/analysis-skeleton.json");

/** 弱勢族群中，除 retreatSignal 之外還要寫完整 story 的組數（依成員數由大到小） */
const LOSER_ANALYZE_TOP = 3;

/**
 * speculativeRatio 這種「成員裡有幾成是投機股」的比例，在 1-2 檔的族群會退化成 0 / 0.5 / 1，
 * 完全不帶資訊（實測 42 組強勢族群裡有 21 組只有 1 檔，其中 12 組 spec 剛好等於 1）。
 * 少於這個成員數就不採用比例類訊號。
 */
const MIN_MEMBERS_FOR_RATIO = 3;

/** finalizer prompt 明令禁止出現在 story 裡的模板句，命中就標記 needsRewrite */
const BANNED_PHRASES = [
  "最近 2 天沒有",
  "最近 3 天沒有",
  "沒有查到",
  "沒有看到",
  "族群性較弱",
  "較偏個股事件整理",
  "同步轉強",
  "同步轉弱",
  "初步看",
  "若缺乏",
  "報告應",
  "fallback",
];

/**
 * 空洞填充句型：純統計模板、組內成交額／占比／排名、唯一龍頭、行情、法人家數、
 * 機械式股名漲跌幅列舉。這些不是新聞也不是產業邏輯，命中就標記 needsRewrite，不能原樣貼上。
 */
const FILLER_PATTERNS: RegExp[] = [
  /平均(漲跌幅|漲幅|跌幅|報酬)|(上漲|下跌|漲停|跌停)\s*\d+\s*檔/,
  /(組內|本榜)[^。；]{0,12}(成交|占比|佔比|排名|比重)/,
  /(成交額|成交金額|成交值)[^。；]{0,8}[占佔]/,
  /唯一(的)?(龍頭|領頭羊)/,
  /(今日|當日|今天|本日)行情|行情(強勢|轉強|轉弱|熱絡|火熱)/,
  /法人家數|(外資|投信|自營商?|法人)[^。；]{0,4}\d+\s*家/,
  /[（(]?\d{4}[)）]?\s*(漲|跌)?[+＋−-]?\d+(\.\d+)?%[^。；]{0,20}[、，,][^。；]{0,20}\d{4}[)）]?\s*(漲|跌)?[+＋−-]?\d+(\.\d+)?%/,
];

/**
 * 兩支 fallback 腳本產生的機械句，逐句比對（以 。／； 切句，不切逗號，才能認出前綴）：
 *   - generate-group-tasks-fallback.ts：「xx在漲幅榜有 2 檔，甲 1.20%、乙 2.30%。」
 *   - refine-group-tasks.ts preliminaryStory：「甲 1.20%、乙 -2.30%。」（純股名、無代號、可單檔）
 * 句中只要有一句完全是這種格式，就不能原樣貼上；含真實事件的其他句子不會因此被誤判。
 */
const MECHANICAL_SENTENCE =
  /^(?:[^。；]{0,20}在(?:漲幅|跌幅)榜有\s*\d+\s*檔，)?[^\s、。，；（()）%\d]{1,6}\s*[+＋−-]?\d+(?:\.\d+)?%(?:、[^\s、。，；（()）%\d]{1,6}\s*[+＋−-]?\d+(?:\.\d+)?%)*$/;

function isHollow(text: string): boolean {
  if (BANNED_PHRASES.some((p) => text.includes(p)) || FILLER_PATTERNS.some((re) => re.test(text))) return true;
  return text
    .split(/[。；]/)
    .map((s) => s.trim())
    .some((s) => s !== "" && MECHANICAL_SENTENCE.test(s));
}

type Direction = "gainer" | "loser";

interface MemberChips {
  foreignNet?: number;
  trustNet?: number;
  dealerNet?: number;
  totalNet?: number;
}

interface Member {
  code: string;
  name: string;
  pct: number;
  chips?: MemberChips;
  dayTradeRatio?: number;
  flags?: Record<string, boolean>;
}

interface StageSignals {
  groupAvgPct?: number;
  instNetDirection?: "buy" | "sell" | "mixed" | null;
  instVsPriceDivergence?: boolean;
  avgDayTradeRatio?: number;
  highDayTrade?: boolean;
  leaderConcentration?: "leader-only" | "broad" | "mixed" | null;
  speculativeRatio?: number;
  consecutiveDaysInStrong?: number;
  memberCountDelta?: number | null;
  retreatSignal?: boolean;
}

interface Task {
  category: string;
  direction: Direction;
  stocks: string[];
  members: Member[];
  preliminaryStory?: string;
  stageSignals?: StageSignals;
}

interface Result {
  category: string;
  direction: Direction;
  story?: string;
  confidence?: "high" | "medium" | "low";
}

type Stage = "啟動" | "擴散" | "高潮" | "退潮";

/** 成員太少時比例訊號沒有意義，回 0 當作「沒有這個訊號」而不是「投機成分低」 */
function usableSpec(s: StageSignals, memberCount: number): number {
  if (memberCount < MIN_MEMBERS_FOR_RATIO) return 0;
  return s.speculativeRatio ?? 0;
}

function readJsonDir<T>(dir: string): T[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(resolve(dir, f), "utf8")) as T);
}

const key = (direction: string, category: string) => `${direction}|${category}`;

/**
 * 依 finalizer prompt 的客觀規則判 stage。訊號不足或互相矛盾就回 undefined，
 * 不硬標——prompt 的「維持省略原則」。
 *
 * 判定順序是 退潮 → 高潮 → 擴散 → 啟動：prompt 沒有寫明重疊時誰優先，
 * 這裡採風險優先，因為 entryScore 量的是 risk/reward，寧可低估不可高估。
 */
function decideStage(
  s: StageSignals | undefined,
  memberCount: number,
  alsoInLosers = false,
): Stage | undefined {
  if (!s) return undefined;
  const avg = s.groupAvgPct ?? 0;
  const spec = usableSpec(s, memberCount);

  // 同時出現在強弱兩邊，prompt 說可能是「換手／分化／退潮」三者之一，不是必然退潮。
  // 實測直接當退潮會讓 stage 一致度從 31/42 掉到 22/42，所以只當作加重條件：
  // 要再配上法人賣超才算退潮，單純兩邊都上榜就留給 finalizer 用產業知識判斷。
  if (s.retreatSignal || (avg < 0 && s.instNetDirection === "sell")) return "退潮";
  if (alsoInLosers && s.instNetDirection === "sell") return "退潮";
  // prompt 的原文是「任一成立即可『考慮』標高潮」，不是必定。照字面把 spec > 0.5 單獨當觸發條件，
  // 42 組會標出 22 組高潮，而 timing 軸吃 stage，等於系統性壓低整份報告的分數。
  // 實測誤標幾乎全來自小族群的退化 spec，所以改成：法人與股價背離是唯一夠硬的單獨證據，
  // 投機成分要配上當沖確實偏高才算。訊號不足就不硬標，符合 prompt 的「維持省略原則」。
  if (s.instVsPriceDivergence || (s.highDayTrade && spec > 0.3)) return "高潮";
  if (
    (s.consecutiveDaysInStrong ?? 0) >= 2 &&
    ((s.memberCountDelta ?? 0) > 0 || s.leaderConcentration === "broad") &&
    s.instNetDirection !== "sell"
  ) {
    return "擴散";
  }
  if (
    (s.consecutiveDaysInStrong ?? 0) <= 1 &&
    s.instNetDirection === "buy" &&
    s.leaderConcentration === "leader-only" &&
    !s.highDayTrade
  ) {
    return "啟動";
  }
  return undefined;
}

/** B. 進場時機（0-35）：優先吃 stage，沒 stage 就用連續天數與擴散訊號抓級距 */
function timingScore(stage: Stage | undefined, s: StageSignals | undefined): number {
  switch (stage) {
    case "啟動":
      return 32;
    case "擴散":
      return 24;
    case "高潮":
      return 8;
    case "退潮":
      return 2;
    default:
      break;
  }
  if (!s) return 18;
  if (s.instVsPriceDivergence) return 10;
  const days = s.consecutiveDaysInStrong ?? 0;
  if (days === 0) return 26; // 今天才進榜，偏啟動側
  if (days >= 3) return 14; // 連強多日，上檔開始收斂
  return 20;
}

/** C. 籌碼確認（0-25）：看族群整體外資/投信方向與龍頭集中度 */
function chipsScore(members: Member[], s: StageSignals | undefined): number {
  let foreign = 0;
  let trust = 0;
  for (const m of members) {
    foreign += m.chips?.foreignNet ?? 0;
    trust += m.chips?.trustNet ?? 0;
  }
  if (s?.instNetDirection === "sell" || foreign + trust <= 0) return 3;
  if (foreign > 0 && trust > 0) return s?.leaderConcentration === "leader-only" ? 23 : 20;
  if (foreign > 0 || trust > 0) return 13;
  return 3;
}

/** D. 風險扣分（-30-0）：逐項累減，下限 -30 */
function riskScore(members: Member[], s: StageSignals | undefined): number {
  let risk = 0;
  // avgDayTradeRatio 實測有 38% 的族群是 null（資料缺失），?? 0 會讓它安靜地當成「當沖很低」。
  // 缺資料就不扣分，但也別誤判成乾淨。
  if ((s?.avgDayTradeRatio ?? 0) > 40) risk -= 10;

  const spec = s ? usableSpec(s, members.length) : 0;
  if (spec > 0.5) risk -= 10;
  else if (spec > 0.3) risk -= 5;

  const hasFlag = (name: string) => members.some((m) => m.flags?.[name]);
  if (hasFlag("attention") || hasFlag("disposition") || hasFlag("lowLiquidity")) risk -= 5;
  if (hasFlag("overnightDump")) risk -= 10;

  return Math.max(-30, risk);
}

interface SkeletonGroup {
  category: string;
  stocks: string[];
  story: string;
  storySource: "worker" | "preliminary" | "none";
  needsRewrite: boolean;
  confidence: "high" | "medium" | "low";
  stage?: Stage;
  retreatSignal?: boolean;
  /** 同一族群也出現在弱勢名單：summary 要交代這是換手、分化還是退潮 */
  alsoInLosers?: boolean;
  scoreBreakdown?: { trend: null; timing: number; chips: number; risk: number };
  signals?: StageSignals;
}

/** story 三層 fallback：worker result → task.preliminaryStory → 空 */
function pickStory(
  task: Task,
  result: Result | undefined,
): Pick<SkeletonGroup, "story" | "storySource" | "needsRewrite" | "confidence"> {
  const workerStory = (result?.story ?? "").trim();
  if (workerStory) {
    return {
      story: workerStory,
      storySource: "worker",
      needsRewrite: isHollow(workerStory),
      confidence: result?.confidence ?? "medium",
    };
  }
  const prelim = (task.preliminaryStory ?? "").trim();
  if (prelim) {
    // controller 已被要求把 preliminaryStory 寫成可直接刊出的短分析；沒有空洞填充時直接沿用，
    // 避免未派 worker 的小族群全部轉由昂貴 finalizer 重寫。
    return {
      story: prelim,
      storySource: "preliminary",
      needsRewrite: isHollow(prelim),
      confidence: "low",
    };
  }
  // 走到這裡代表 worker 掛了、task 也沒有草稿。story 留空、needsRewrite 標 true；
  // finalizer 只有在能核實的產業邏輯時才寫短段，否則保留空字串（與 group-finalizer.md 的 none 規則一致）。
  return { story: "", storySource: "none", needsRewrite: true, confidence: "low" };
}

/** 多空名單（build-factor-board.ts）的精簡版：定稿點名個股時不可以跟它矛盾。日期不同就不附。 */
function loadFactorBoard(tradingDate: string) {
  const p = resolve("data/factor-board-latest.json");
  if (!existsSync(p)) return null;
  const board = JSON.parse(readFileSync(p, "utf8")) as FactorBoard;
  if (board.date !== tradingDate) {
    console.warn(`多空名單是 ${board.date}，與交易日 ${tradingDate} 不同，骨架不附`);
    return null;
  }
  return {
    long: board.long.slice(0, 15).map((r) => ({ name: r.name, industry: r.industry, why: r.reasons.map((x) => x.text) })),
    avoid: board.avoid.map((r) => r.name),
    eventShort: board.eventShort.map((r) => r.name),
  };
}

/**
 * 固定籃子的族群強弱分級（build-rrg-alerts.ts 的 sectorStrength），給 finalizer 寫「資金流向」。
 * 只收資料日落在交易日前 4 個日曆日內的版本（RRG 抓的是 Yahoo，偶爾晚一天）；過期或缺檔就略過。
 */
function loadSectorStrength(tradingDate: string) {
  const p = resolve("data/tw-rrg-alerts.json");
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    const rows = raw?.sectorStrength;
    if (!Array.isArray(rows) || !rows.length || typeof raw.asOf !== "string") return null;
    const lagDays = (Date.parse(tradingDate) - Date.parse(raw.asOf)) / 86_400_000;
    if (!(lagDays >= 0 && lagDays <= 4)) {
      console.warn(`sectorStrength asOf ${raw.asOf} 與交易日 ${tradingDate} 不符，略過資金流向分級`);
      return null;
    }
    return {
      asOf: raw.asOf,
      rows: rows.map((r: any) => ({
        sector: r.sector,
        short: r.short,
        tier: r.tier,
        rs60: +Number(r.rs60).toFixed(1),
        streakDays: r.streakDays,
        daysCapped: r.daysCapped,
        ret20Rel: r.ret20Rel,
        ret60Rel: r.ret60Rel,
      })),
    };
  } catch {
    console.warn("tw-rrg-alerts.json unreadable, 略過資金流向分級");
    return null;
  }
}

function main() {
  if (!existsSync(MARKET_PATH)) throw new Error(`market-latest.json not found: ${MARKET_PATH}`);
  const market = JSON.parse(readFileSync(MARKET_PATH, "utf8"));

  const tasks = readJsonDir<Task>(TASK_DIR);
  if (!tasks.length) throw new Error(`no task files in ${TASK_DIR}`);
  const results = readJsonDir<Result>(RESULT_DIR);
  const resultBy = new Map(results.map((r) => [key(r.direction, r.category), r]));

  const gainerTasks = tasks.filter((t) => t.direction === "gainer");
  const loserTasks = tasks.filter((t) => t.direction === "loser");

  // 同時出現在弱勢名單的族群 → 換手/分化/退潮警訊，強勢側也要標出來
  const alsoInLosers = new Set(loserTasks.map((t) => t.category));

  const gainers: SkeletonGroup[] = gainerTasks.map((t) => {
    const both = alsoInLosers.has(t.category);
    const stage = decideStage(t.stageSignals, t.members.length, both);
    return {
      category: t.category,
      stocks: t.stocks,
      ...pickStory(t, resultBy.get(key("gainer", t.category))),
      ...(stage ? { stage } : {}),
      ...(both ? { alsoInLosers: true } : {}),
      scoreBreakdown: {
        trend: null, // 唯一需要產業判斷的一軸，留給 finalizer
        timing: timingScore(stage, t.stageSignals),
        chips: chipsScore(t.members, t.stageSignals),
        risk: riskScore(t.members, t.stageSignals),
      },
      signals: t.stageSignals,
    };
  });

  // 長篇研究有數量限制，族群與成員完整保留。
  const rankedIdx = loserTasks
    .map((t, i) => ({ i, n: t.members.length }))
    .sort((a, b) => b.n - a.n || a.i - b.i)
    .slice(0, LOSER_ANALYZE_TOP)
    .map((x) => x.i);
  const topIdx = new Set(rankedIdx);

  const losers: SkeletonGroup[] = [];
  loserTasks.forEach((t, i) => {
    const retreat = t.stageSignals?.retreatSignal === true;
    const result = resultBy.get(key("loser", t.category));
    const story = pickStory(t, result);
    if (!topIdx.has(i) && !retreat && !result && story.needsRewrite) {
      story.story = "";
      story.needsRewrite = false;
      story.storySource = "none";
    }
    losers.push({
      category: t.category,
      stocks: t.stocks,
      ...story,
      ...(retreat ? { retreatSignal: true } : {}),
      signals: t.stageSignals,
    });
  });

  const sectorStrength = loadSectorStrength(market.tradingDate);
  const factorBoard = loadFactorBoard(market.tradingDate);
  const out = {
    timestamp: market.timestamp,
    date: market.tradingDate,
    gainers,
    losers,
    ...(sectorStrength ? { sectorStrength } : {}),
    ...(factorBoard ? { factorBoard } : {}),
    marketSummary: "",
    summary: "",
    longTermStrategy: "",
  };
  writeFileSync(OUT_PATH, `${JSON.stringify(out, null, 2)}\n`, "utf8");

  const missing = tasks.filter((t) => !resultBy.has(key(t.direction, t.category)));
  const rewrite = [...gainers, ...losers].filter((g) => g.needsRewrite);
  console.log(
    `analysis-skeleton.json: ${gainers.length} gainer / ${losers.length} loser groups ` +
      `交易日 ${out.date}`,
  );
  console.log(
    `  stage 已判定 ${gainers.filter((g) => g.stage).length}/${gainers.length}, ` +
      `待改寫 story ${rewrite.length}, 缺 worker result ${missing.length}`,
  );
  if (missing.length) {
    console.log(`  缺 result: ${missing.map((t) => `${t.direction}|${t.category}`).join(", ")}`);
  }
}

main();
