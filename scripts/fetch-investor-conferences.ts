#!/usr/bin/env npx tsx
/**
 * 法說會判讀：每天掃公開資訊觀測站的法人說明會一覽表，讀簡報與法說整理或影音逐字稿。
 *
 * 資料源：公開資訊觀測站舊站（mopsov）。新站（mops.twse.com.tw）會擋非瀏覽器請求，舊站一般請求即可。
 * 1. 一覽表：POST ajax_t100sb02_1，上市 sii／上櫃 otc／興櫃 rotc 各一次，一次回一整個月，自己依日期篩。
 * 2. 簡報：POST server-java/FileDownLoad（沒有穩定的 GET 網址），優先中文檔，沒有才用英文檔。
 *    用 unpdf 抽文字；每頁平均字數太少的標成「簡報多為圖片」——圖表裡的數字抽不到。
 * 3. 法說內容依序用財報狗本機快取、富果整理。都無且已過等待期時，才將支援的影音轉文字。
 *    財報狗內容由 Claude 用使用者的 Chrome 擷取；用 list-statementdog-pending.ts 找候選，
 *    確認頁面標題日期後以 save-statementdog.ts 存入快取。此流程不請求財報狗文章頁。
 *    影音支援直接 MP4 與 YouTube，必要時以 ffmpeg 切成 20 分鐘音檔送 Groq Whisper。
 * 4. 判讀：每場一個 codex exec（預設 gpt-6.2-sol），簡報文字＋法說整理或逐字稿＋月營收動能／當日漲跌，
 *    依 schemas/codex-investor-conf.schema.json 輸出重點與 1~5 分。
 *
 * 預設看最近 7 天，已判讀過的沿用；補上簡報或法說內容時重新判讀。
 * 7 天窗口內晚到的財報狗快取會取代富果整理或影音逐字稿，並觸發重新判讀。
 *
 * 讀：data/market-latest.json（交易日、漲跌幅前 100）、data/revenue-momentum-latest.json
 * 寫：data/cache/investor-conf/ — 抽出的簡報文字與逐字稿（快取，不進版控；PDF 與音檔用完即刪）
 *     data/investor-conf-history/<YYYY-MM>.json — 每場的判讀結果，依「代號-日期」去重
 *     data/investor-conf-latest.json、data/investor-conf.html — 子頁 /investor-conf.html
 *
 * 用法：
 *   npx tsx scripts/fetch-investor-conferences.ts                       # 含交易日的最近 7 天
 *   npx tsx scripts/fetch-investor-conferences.ts --date 2026-10-01 --days 1
 *   加 --render-only 只用歷史重產頁面；--backfill 每批 25 場補產業／方向／語氣後重產頁面
 *   加 --no-video 不轉影音、--no-llm 只抓不判讀、--redo 已判讀的也重做
 */
import "dotenv/config";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ffmpegPath from "ffmpeg-static";
import { extractText } from "unpdf";
import { twDate, twIso } from "./lib/time";
import { renderInvestorConfPage } from "./lib/investor-conf-page";
import { fetchFugleArticle } from "./lib/investor-conf-fugle";
import {
  ARTICLE_WAIT_STATUS, LEGACY_ARTICLE_WAIT_STATUS, STATEMENTDOG_DESCRIPTION,
  isArticleWaitStatus, readStatementdogCache,
} from "./lib/investor-conf-statementdog";

const ROOT = process.cwd();
const WORK_DIR = resolve(ROOT, "data/cache/investor-conf");
const HISTORY_DIR = resolve(ROOT, "data/investor-conf-history");
const OVERVIEW_DIR = resolve(ROOT, "data/investor-conf-overview");
const PAGE_DAYS = Math.max(1, Number(process.env.INVESTOR_CONF_PAGE_DAYS ?? 90));
// 預設停用：181 次外部評論有 177 次查不到市場預期。需要時設 INVESTOR_CONF_MAX_EXTERNAL=N 手動開啟。
const MAX_EXTERNAL = Math.max(0, Number(process.env.INVESTOR_CONF_MAX_EXTERNAL ?? 0));
const OUT_LATEST = resolve(ROOT, "data/investor-conf-latest.json");
const OUT_HTML = resolve(ROOT, "data/investor-conf.html");
const PROMPT_FILE = resolve(ROOT, "scripts/prompts/investor-conf-reader-codex.md");
const SCHEMA_FILE = resolve(ROOT, "scripts/schemas/codex-investor-conf.schema.json");
// 總覽與外部評論要跨場比較、上網查證，用最強模型；逐場判讀的輸入已是財報狗／富果整理，用較省額度的模型。
const MODEL = process.env.INVESTOR_CONF_MODEL ?? "gpt-6.2-sol";
const READ_MODEL = process.env.INVESTOR_CONF_READ_MODEL ?? "gpt-6.1-terra";
// 設 1 時保留逐場 prompt（data/cache/investor-conf/prompts-keep/），供換模型時比對。
const KEEP_PROMPTS = process.env.INVESTOR_CONF_KEEP_PROMPTS === "1";
const EFFORT = process.env.INVESTOR_CONF_REASONING_EFFORT ?? "medium";
const CONCURRENCY = Number(process.env.INVESTOR_CONF_CONCURRENCY ?? 3);
const CODEX_TIMEOUT_MS = Number(process.env.INVESTOR_CONF_TIMEOUT_SECONDS ?? 600) * 1000;
const MAX_VIDEOS = Number(process.env.INVESTOR_CONF_MAX_VIDEOS ?? 12); // Groq 免費額度有限，一次最多轉幾支，剩的下次轉
const fugleWaitDays = Number(process.env.INVESTOR_CONF_FUGLE_WAIT_DAYS || 2);
const FUGLE_WAIT_DAYS = Number.isSafeInteger(fugleWaitDays) && fugleWaitDays >= 0 ? fugleWaitDays : 2;
const RECENT_DAYS = 7;
const DECK_CHARS = 30_000;
const TRANSCRIPT_CHARS = 40_000;
const IMAGE_HEAVY_CHARS_PER_PAGE = 120;
const UPCOMING_DAYS = 7;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const MOPS = "https://mopsov.twse.com.tw";
const GROQ_KEY = process.env.GROQ_API_KEY ?? "";
const GROQ_MODEL = process.env.KOL_GROQ_MODEL || "whisper-large-v3-turbo";
const GROQ_PROMPT = "以下是台灣上市櫃公司法人說明會的繁體中文逐字稿，內容會提到營收、毛利率、營業利益率、EPS、資本支出、產能利用率、年增率、季增率。";
const DAY_MS = 86_400_000;
// 每日報告在背景啟動、不等它；跑太久（例如 Groq 一直限速）就停在這裡，剩下的下次接著做
const MAX_MINUTES = Number(process.env.INVESTOR_CONF_MAX_MINUTES ?? 180);
const LOCK_FILE = resolve(WORK_DIR, "run.pid");

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const flag = (name: string) => process.argv.includes(name);
const DAYS = Math.max(1, Number(arg("--days") ?? RECENT_DAYS));
const NO_VIDEO = flag("--no-video");
const NO_LLM = flag("--no-llm");
const REDO = flag("--redo");

export type Market = "sii" | "otc" | "rotc";
const MARKET_LABEL: Record<Market, string> = { sii: "上市", otc: "上櫃", rotc: "興櫃" };

export interface ConfRow {
  key: string; // 代號-日期
  code: string;
  name: string;
  market: Market;
  date: string; // YYYY-MM-DD
  time: string;
  place: string;
  summary: string; // 擇要訊息
  fileZh: string | null;
  fileEn: string | null;
  videoUrl: string | null; // 影音資訊網址（可能是公司網頁，不一定是影片）
  note: string;
}

export interface ConfAnalysis {
  industry?: string;
  subIndustry?: string;
  direction?: "利多" | "利空" | "中性";
  headline: string;
  score: number;
  verdict: "重點關注" | "值得留意" | "一般" | "可略過";
  reason: string;
  keyNumbers: { label: string; value: string }[];
  guidance: string;
  drivers: string[];
  risks: string[];
  qaHighlights: string[];
  tone: "轉佳" | "持平" | "轉差" | "無法判斷";
  evidence: string;
}

export interface ConfExternal {
  summary: string;
  vsExpectation: "優於預期" | "符合預期" | "低於預期" | "無資料";
  reactions: string[];
  sources: { title: string; url: string; date: string }[];
  searchedAt: string;
}

export interface ConfOverview {
  date: string;
  from: string;
  generatedAt: string;
  model: string;
  inputHash: string;
  conclusion: string;
  industries: { industry: string; view: "轉強" | "持平" | "轉弱" | "分歧"; companies: string[]; insight: string }[];
}

export interface ConfResult extends ConfRow {
  deck: { file: string; pages: number; chars: number; imageHeavy: boolean } | null;
  transcript: { minutes: number; chars: number; source?: "statementdog" | "fugle" | "video"; url?: string } | null; // 舊快取無 source 視為 video
  videoStatus: string; // ok / 無影片 / 非直接影片連結 / 失敗原因
  context: { revenue: string | null; move: string | null };
  analysis: ConfAnalysis | null;
  external?: ConfExternal;
  externalError?: string;
  analysisError?: string;
  analyzedAt?: string;
  model?: string;
  /** 判讀時用到的資料等級（evidenceRank），之後補到更多資料（簡報上傳、影音轉好）就重判 */
  analyzedEvidence?: number;
  firstSeen?: string; // 第一次出現在一覽表的執行時間
  deckStatus?: string; // ok / 尚未上傳 / 下載失敗
  state?: "done" | "partial" | "pending";
  pendingNote?: string; // 還缺什麼、下次會補什麼
}

export interface InvestorConfLatest {
  generatedAt: string;
  date: string;
  from: string;
  model: string;
  run: { startedAt: string; finishedAt: string | null; newKeys: string[] };
  items: ConfResult[];
  upcoming: (ConfRow & { attention?: boolean; futuresSmall?: boolean; previous?: { date: string; score: number; tone: string } })[];
  archive: ConfResult[];
  overview: ConfOverview | null;
  overviews: ConfOverview[];
  pageDays: number;
}

const log = (msg: string) => console.log(`[investor-conf] ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
// 背景執行時，月營收等檔案可能正被主流程改寫；讀到一半的就當作沒有
const readJson = <T>(p: string, fallback: T): T => {
  try {
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as T) : fallback;
  } catch {
    return fallback;
  }
};
/** 先寫暫存檔再改名：發佈腳本隨時可能來讀，不能讓它讀到寫一半的檔案 */
const writeAtomic = (p: string, data: string) => {
  writeFileSync(`${p}.tmp`, data);
  renameSync(`${p}.tmp`, p);
};

const decode = (s: string) =>
  s
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();

async function post(url: string, body: Record<string, string>, attempts = 3): Promise<Response> {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded", Referer: `${MOPS}/mops/web/t100sb02_1` },
        body: new URLSearchParams(body).toString(),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) return res;
      throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      if (i >= attempts) throw e;
      await sleep(2000 * i);
    }
  }
}

/**
 * 大檔下載：MOPS 簡報只有 30~50KB/s、又不給 Content-Length，一份 5MB 的簡報要兩三分鐘，
 * 固定總逾時會誤殺。改成「60 秒沒收到資料才放棄」，總時間另設上限。
 */
async function download(url: string, init: RequestInit, dest: string | null, maxMs = 20 * 60_000): Promise<Uint8Array> {
  const ctrl = new AbortController();
  const hardStop = setTimeout(() => ctrl.abort(new Error("下載超過總時間上限")), maxMs);
  let idle = setTimeout(() => ctrl.abort(new Error("60 秒沒有收到資料")), 60_000);
  try {
    const res = await fetch(url, { ...init, headers: { "User-Agent": UA, ...(init.headers ?? {}) }, signal: ctrl.signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const chunks: Uint8Array[] = [];
    const out = dest ? createWriteStream(dest) : null;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(idle);
      idle = setTimeout(() => ctrl.abort(new Error("60 秒沒有收到資料")), 60_000);
      if (out) {
        if (!out.write(chunk)) await new Promise<void>((r) => out.once("drain", () => r()));
      } else chunks.push(chunk);
    }
    if (out) await new Promise<void>((r, j) => out.end((e?: Error | null) => (e ? j(e) : r())));
    return out ? new Uint8Array() : new Uint8Array(Buffer.concat(chunks));
  } finally {
    clearTimeout(hardStop);
    clearTimeout(idle);
  }
}

/**
 * 證交所影音主機：影片可能超過 1GB，長連線常在中途被切斷（undici 回 "terminated"）。
 * 它支援 Range，所以 50MB 一段下載，哪段斷了只重抓那段。
 */
async function downloadRanged(url: string, dest: string, label: string): Promise<void> {
  const CHUNK = 50 * 1024 * 1024;
  const head = await fetch(url, { headers: { "User-Agent": UA, Range: "bytes=0-0" }, signal: AbortSignal.timeout(30_000) });
  const total = Number(head.headers.get("content-range")?.split("/")[1] ?? 0);
  await head.body?.cancel();
  if (!total) return void (await download(url, {}, dest)); // 不支援 Range 就整檔抓
  if (total > 3 * 1024 ** 3) throw new Error(`影片 ${(total / 1024 ** 3).toFixed(1)}GB 太大，略過`);
  const out = createWriteStream(dest);
  try {
    for (let start = 0; start < total; start += CHUNK) {
      const end = Math.min(total, start + CHUNK) - 1;
      for (let attempt = 1; ; attempt++) {
        try {
          const buf = await download(url, { headers: { Range: `bytes=${start}-${end}` } }, null, 5 * 60_000);
          if (buf.length !== end - start + 1) throw new Error(`只收到 ${buf.length} bytes`);
          if (!out.write(buf)) await new Promise<void>((r) => out.once("drain", () => r()));
          break;
        } catch (e) {
          if (attempt >= 4) throw e;
          log(`  影音 ${label} 第 ${Math.round(start / CHUNK) + 1} 段中斷（${(e as Error).message}），重試`);
          await sleep(2000 * attempt);
        }
      }
    }
  } finally {
    await new Promise<void>((r) => out.end(() => r()));
  }
}

// ───────────── 1. 一覽表 ─────────────

function parseList(html: string, market: Market): ConfRow[] {
  const rows: ConfRow[] = [];
  for (const m of html.matchAll(/<tr[^>]*data-type='body'[^>]*>([\s\S]*?)<\/tr>/g)) {
    const tds = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((x) => x[1]);
    if (tds.length < 11) continue;
    const roc = decode(tds[2]).match(/(\d+)\/(\d+)\/(\d+)/);
    if (!roc) continue;
    const date = `${Number(roc[1]) + 1911}-${roc[2].padStart(2, "0")}-${roc[3].padStart(2, "0")}`;
    const file = (td: string) => td.match(/fileName\.value="([^"]+\.pdf)"/i)?.[1] ?? null;
    // 影音欄同時有「同步收看網址」與「影音資訊網址」，只取後者
    const media = tds[9].split(/影音資訊網址/)[1] ?? "";
    const videoUrl = media.match(/href='([^']+)'/)?.[1] ?? null;
    const code = decode(tds[0]);
    rows.push({
      key: `${code}-${date}`,
      code,
      name: decode(tds[1]),
      market,
      date,
      time: decode(tds[3]),
      place: decode(tds[4]),
      summary: decode(tds[5]),
      fileZh: file(tds[6]),
      fileEn: file(tds[7]),
      videoUrl,
      note: decode(tds[10]),
    });
  }
  return rows;
}

async function fetchList(months: string[], report = log): Promise<ConfRow[]> {
  const all: ConfRow[] = [];
  for (const ym of months) {
    const [y, m] = ym.split("-").map(Number);
    for (const market of ["sii", "otc", "rotc"] as Market[]) {
      const res = await post(`${MOPS}/mops/web/ajax_t100sb02_1`, {
        encodeURIComponent: "1", step: "1", firstin: "1", off: "1", TYPEK: market, year: String(y - 1911), month: String(m).padStart(2, "0"), co_id: "",
      });
      const rows = parseList(await res.text(), market);
      report(`一覽表 ${ym} ${MARKET_LABEL[market]}：${rows.length} 場`);
      all.push(...rows);
      await sleep(800);
    }
  }
  // 同一家同一天偶爾重複公告（更正），留後面那筆
  return [...new Map(all.map((r) => [r.key, r])).values()];
}

// ───────────── 2. 簡報 ─────────────

async function readDeck(row: ConfRow): Promise<{ meta: ConfResult["deck"]; text: string }> {
  for (const file of [row.fileZh, row.fileEn].filter((f): f is string => !!f)) {
    const cache = resolve(WORK_DIR, "decks", `${file}.txt`);
    if (existsSync(cache)) {
      const saved = JSON.parse(readFileSync(cache, "utf8"));
      return { meta: saved.meta, text: saved.text };
    }
    try {
      const t0 = Date.now();
      const buf = await download(`${MOPS}/server-java/FileDownLoad`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ step: "9", functionName: "t100sb02_1", fileName: file, filePath: "/home/html/nas/STR/" }).toString(),
      }, null);
      if (String.fromCharCode(...buf.slice(0, 4)) !== "%PDF") throw new Error(`不是 PDF（${buf.length} bytes）`);
      const mb = buf.length / 1048576; // unpdf 會把 buffer 轉移給 worker，之後 length 變 0，先記下來
      // PDF 不落地：抽完文字就丟，只快取文字
      const { totalPages, text } = await extractText(buf, { mergePages: false });
      const pages = (text as string[]).map((t, i) => `【第 ${i + 1} 頁】\n${t.replace(/[ \t]+/g, " ").trim()}`);
      const joined = pages.join("\n\n");
      const chars = (text as string[]).reduce((n, t) => n + t.replace(/\s+/g, "").length, 0);
      const meta = { file, pages: totalPages, chars, imageHeavy: chars / Math.max(1, totalPages) < IMAGE_HEAVY_CHARS_PER_PAGE };
      writeFileSync(cache, JSON.stringify({ meta, text: joined }));
      log(`  簡報 ${file}：${mb.toFixed(1)}MB／${Math.round((Date.now() - t0) / 1000)}s，${totalPages} 頁、${chars} 字${meta.imageHeavy ? "（多為圖片）" : ""}`);
      return { meta, text: joined };
    } catch (e) {
      log(`  [warn] 簡報 ${file} 下載／解析失敗：${(e as Error).message}`);
    }
  }
  return { meta: null, text: "" };
}

// ───────────── 3. 影音 ─────────────

function runFfmpeg(args: string[]): Promise<string> {
  return new Promise((ok, fail) => {
    if (!ffmpegPath) return fail(new Error("找不到 ffmpeg-static 執行檔"));
    const p = spawn(ffmpegPath as unknown as string, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err = (err + d).slice(-20_000)));
    const timer = setTimeout(() => p.kill("SIGKILL"), 30 * 60_000);
    p.on("close", (code) => {
      clearTimeout(timer);
      code === 0 ? ok(err) : fail(new Error(`ffmpeg exit ${code}: ${err.split("\n").filter(Boolean).slice(-2).join(" ")}`));
    });
  });
}

let groqExhausted = false;

async function groqTranscribe(file: string): Promise<string> {
  if (groqExhausted) throw new Error("Groq 額度已用完，下次執行再轉");
  const data = readFileSync(file);
  for (let attempt = 0; ; attempt++) {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(data)]), "audio.mp3");
    form.append("model", GROQ_MODEL);
    form.append("language", "zh");
    form.append("response_format", "text");
    form.append("prompt", GROQ_PROMPT);
    const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${GROQ_KEY}` },
      body: form,
    });
    if (res.ok) return (await res.text()).trim();
    const wait = Number(res.headers.get("retry-after") ?? 0);
    if (res.status === 429 && attempt < 2 && wait > 0 && wait <= 120) {
      log(`  Groq 限速，等 ${wait}s`);
      await sleep(wait * 1000);
      continue;
    }
    if (res.status === 429) groqExhausted = true;
    throw new Error(`Groq HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}

// 本機轉文字（同 fetch-kol-feeds.ts 的 KOL_TRANSCRIBE_CMD：$1 = 音檔、$2 = 輸出文字檔）。
// Groq 免費額度是每小時音訊秒數，常被 KOL 與法說會吃滿；滿了就改本機轉，慢但不用等下次。
const LOCAL_CMD = process.env.KOL_TRANSCRIBE_CMD && process.env.KOL_TRANSCRIBE_CMD !== "off" ? process.env.KOL_TRANSCRIBE_CMD : "";

function localTranscribe(file: string): Promise<string> {
  const out = file.replace(/\.mp3$/, ".txt");
  return new Promise((done, fail) => {
    const child = spawn("sh", ["-c", LOCAL_CMD, "conf-transcribe", file, out], { stdio: "ignore" });
    child.on("error", fail);
    child.on("close", (code) => {
      if (code === 0 && existsSync(out)) {
        const text = readFileSync(out, "utf8").trim();
        rmSync(out, { force: true });
        done(text);
      } else fail(new Error(`本機轉文字失敗（exit ${code}）`));
    });
  });
}

async function transcribePart(file: string): Promise<string> {
  if (GROQ_KEY && !groqExhausted) {
    try {
      return await groqTranscribe(file);
    } catch (e) {
      if (!groqExhausted || !LOCAL_CMD) throw e;
      log("  Groq 額度已滿，改用本機轉文字");
    }
  }
  if (!LOCAL_CMD) throw new Error("Groq 額度已用完，下次執行再轉");
  return localTranscribe(file);
}

const isDirectVideo = (url: string | null) => !!url && /^https?:\/\/[^?#]+\.(mp4|m4a|mp3|m3u8)(\?|$)/i.test(url);
const youtubeId = (url: string | null) =>
  url?.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|live\/|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/)?.[1] ?? null;
/** 轉得了的影音：證交所主機上的影片檔，或 YouTube。其他（公司官網、證交所 WebPortal 頁面）不轉。 */
const canTranscribe = (url: string | null) => isDirectVideo(url) || !!youtubeId(url);

// YouTube：同 fetch-kol-feeds.ts，用 player API（ANDROID client）拿字幕軌與音訊串流，不依賴 yt-dlp。
const YT_ANDROID_UA = "com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip";

async function youtubePlayer(videoId: string): Promise<any> {
  const res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": YT_ANDROID_UA },
    body: JSON.stringify({ context: { client: { clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 30, hl: "zh-TW" } }, videoId }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`YouTube player HTTP ${res.status}`);
  return res.json();
}

/** 中文字幕軌（人工優先，其次中文 ASR）。沒有就回空字串，改走音訊轉文字。 */
async function youtubeCaptions(player: any): Promise<string> {
  const tracks: { baseUrl: string; languageCode: string; kind?: string }[] = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  const rank = (t: { languageCode: string; kind?: string }) => (t.kind === "asr" ? 10 : 0) + Math.max(0, ["zh-TW", "zh-Hant", "zh", "zh-HK", "zh-CN", "zh-Hans"].indexOf(t.languageCode));
  const track = tracks.filter((t) => t.languageCode.startsWith("zh")).sort((a, b) => rank(a) - rank(b))[0];
  if (!track) return "";
  const cap = await fetch(`${track.baseUrl.replace(/&fmt=[^&]*/, "")}&fmt=json3`);
  if (!cap.ok) throw new Error(`caption HTTP ${cap.status}`);
  const lines: string[] = [];
  for (const ev of (await cap.json()).events ?? []) {
    const line = (ev.segs ?? []).map((seg: { utf8?: string }) => seg.utf8 ?? "").join("").replace(/\s+/g, " ").trim();
    if (line && lines[lines.length - 1] !== line) lines.push(line);
  }
  return lines.join(" ");
}

const YTDLP = process.env.KOL_YTDLP || "yt-dlp";

/** yt-dlp 抓最小的音訊軌到 tmp，再改名成 dest。 */
function ytDlpAudio(videoId: string, tmp: string, dest: string): Promise<void> {
  return new Promise((ok, fail) => {
    const p = spawn(YTDLP, ["-q", "--no-progress", "-f", "worstaudio", "--js-runtimes", "node", "--ffmpeg-location", String(ffmpegPath),
      "-o", resolve(tmp, "yt.%(ext)s"), `https://www.youtube.com/watch?v=${videoId}`], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    p.on("error", (e) => fail(new Error(`yt-dlp 無法執行：${e.message}`)));
    const timer = setTimeout(() => p.kill("SIGKILL"), 15 * 60_000);
    p.on("close", (code) => {
      clearTimeout(timer);
      const file = readdirSync(tmp).find((f) => f.startsWith("yt.") && !f.endsWith(".part"));
      if (code !== 0 || !file) return fail(new Error(`yt-dlp exit ${code}: ${err.trim().split("\n").pop()}`));
      renameSync(resolve(tmp, file), dest);
      ok();
    });
  });
}

/** 最小的音訊串流，10MB 一段 Range 下載（一次抓整檔會被限速），寫到 dest。 */
async function youtubeAudio(player: any, dest: string): Promise<void> {
  const formats: { url: string; mimeType: string; contentLength?: string }[] = (player?.streamingData?.adaptiveFormats ?? [])
    .filter((f: { url?: string; mimeType: string }) => f.url && f.mimeType.startsWith("audio/"))
    .sort((a: { contentLength?: string }, b: { contentLength?: string }) => Number(a.contentLength ?? Infinity) - Number(b.contentLength ?? Infinity));
  if (!formats.length) throw new Error("YouTube 沒有可下載的音訊串流");
  let lastErr: Error | null = null;
  for (const fmt of formats) {
    try {
      const total = Number(fmt.contentLength);
      const out = createWriteStream(dest);
      for (let start = 0; start < total; start += 10 * 1024 * 1024) {
        const end = Math.min(total, start + 10 * 1024 * 1024) - 1;
        const res = await fetch(fmt.url, { headers: { Range: `bytes=${start}-${end}`, "User-Agent": YT_ANDROID_UA }, signal: AbortSignal.timeout(120_000) });
        if (!res.ok) throw new Error(`audio HTTP ${res.status}`);
        out.write(Buffer.from(await res.arrayBuffer()));
      }
      await new Promise<void>((r, j) => out.end((e?: Error | null) => (e ? j(e) : r())));
      return;
    } catch (e) {
      lastErr = e as Error;
    }
  }
  throw lastErr;
}

export async function transcribe(row: ConfRow, claimVideo = () => true, date = twDate()): Promise<{ meta: ConfResult["transcript"]; text: string; status: string }> {
  const cache = resolve(WORK_DIR, "transcripts", `${row.key}.json`);
  // Groq 額度滿時保留抽好的音檔；採用第三方整理或完成轉錄後清掉。
  const pending = resolve(WORK_DIR, "audio-pending", row.key);
  const statementdog = row.date >= addDays(date, -(RECENT_DAYS - 1)) && row.date <= date
    ? readStatementdogCache(row.code, row.date)
    : null;
  if (statementdog) {
    const meta: NonNullable<ConfResult["transcript"]> = {
      minutes: 0, chars: statementdog.text.replace(/\s/g, "").length, source: "statementdog", url: statementdog.url,
    };
    writeAtomic(cache, JSON.stringify({ meta, text: statementdog.text }));
    rmSync(pending, { recursive: true, force: true });
    log(`  財報狗整理 ${row.key}：${meta.chars} 字`);
    return { meta, text: statementdog.text, status: "ok" };
  }
  if (existsSync(cache)) {
    const saved = JSON.parse(readFileSync(cache, "utf8"));
    return { meta: saved.meta, text: saved.text, status: "ok" };
  }
  const fugle = await fetchFugleArticle(row.code, row.date);
  if (fugle) {
    const meta: NonNullable<ConfResult["transcript"]> = { minutes: 0, chars: fugle.text.replace(/\s+/g, "").length, source: "fugle", url: fugle.url };
    writeFileSync(cache, JSON.stringify({ meta, text: fugle.text }));
    rmSync(pending, { recursive: true, force: true });
    log(`  富果整理 ${row.key}：${meta.chars} 字`);
    return { meta, text: fugle.text, status: "ok" };
  }
  const daysSince = (Date.parse(twDate()) - Date.parse(row.date)) / DAY_MS;
  if (daysSince < FUGLE_WAIT_DAYS) {
    log(`  ${row.key}：${ARTICLE_WAIT_STATUS}（${FUGLE_WAIT_DAYS} 天內不轉影音）`);
    return { meta: null, text: "", status: ARTICLE_WAIT_STATUS };
  }
  log(`  財報狗與富果皆無 ${row.key}，改轉影音`);
  if (!row.videoUrl) return { meta: null, text: "", status: "無影片" };
  if (!canTranscribe(row.videoUrl)) return { meta: null, text: "", status: "影音在公司網頁，未轉" };
  if (NO_VIDEO) return { meta: null, text: "", status: "本次未轉" };
  if (!claimVideo()) return { meta: null, text: "", status: "本次轉檔數已滿，下次轉" };
  if (!GROQ_KEY && !LOCAL_CMD) return { meta: null, text: "", status: "未設定 GROQ_API_KEY" };
  if (groqExhausted && !LOCAL_CMD) return { meta: null, text: "", status: "Groq 額度已滿，下次轉" };
  const url = row.videoUrl.replace(/^http:\/\/irconference\./, "https://irconference.");
  const tmp = resolve(WORK_DIR, "audio-tmp", row.key); // 影片暫存，用完即刪
  const listParts = () => (existsSync(pending) ? readdirSync(pending).filter((f) => f.endsWith(".mp3")).sort() : []);
  let keepAudio = false;
  try {
    let minutes = existsSync(resolve(pending, "minutes")) ? Number(readFileSync(resolve(pending, "minutes"), "utf8")) : 0;
    if (!listParts().length) {
      // ffmpeg-static 是靜態編譯，無法解析 DNS（讀網址會 segfault），所以先把影片抓到暫存檔。
      // 抽成 16kHz 單聲道 32kbps，20 分鐘一段約 4.8MB，遠低於 Groq 25MB 上限。
      mkdirSync(tmp, { recursive: true });
      mkdirSync(pending, { recursive: true });
      const t0 = Date.now();
      const video = resolve(tmp, "video");
      const ytId = youtubeId(row.videoUrl);
      if (ytId) {
        // YouTube 有中文字幕就直接用，省一次 Groq；沒有才抓音訊
        const player = await youtubePlayer(ytId);
        const ytMinutes = Math.round(Number(player?.videoDetails?.lengthSeconds ?? 0) / 60);
        const captions = await youtubeCaptions(player).catch(() => "");
        if (captions) {
          const meta = { minutes: ytMinutes, chars: captions.replace(/\s+/g, "").length };
          writeFileSync(cache, JSON.stringify({ meta, text: captions }));
          log(`  影音 ${row.key}：YouTube 字幕 ${ytMinutes} 分鐘、${meta.chars} 字`);
          return { meta, text: captions, status: "ok" };
        }
        // player API 的音訊網址現在多半回 403（要 PO token），退回 yt-dlp（同 fetch-kol-feeds.ts 的 KOL_YTDLP）
        await youtubeAudio(player, video).catch(async (e) => {
          log(`  影音 ${row.key}：YouTube API 音訊失敗（${(e as Error).message}），改用 yt-dlp`);
          await ytDlpAudio(ytId, tmp, video);
        });
      } else {
        await downloadRanged(url, video, row.key);
      }
      const mb = statSync(video).size / 1048576;
      const err = await runFfmpeg([
        "-hide_banner", "-nostdin", "-i", video, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k",
        "-f", "segment", "-segment_time", "1200", "-reset_timestamps", "1", resolve(pending, "part%03d.mp3"),
      ]);
      rmSync(tmp, { recursive: true, force: true });
      const dur = err.match(/Duration: (\d+):(\d+):(\d+)/);
      minutes = dur ? Number(dur[1]) * 60 + Number(dur[2]) + Math.round(Number(dur[3]) / 60) : 0;
      writeFileSync(resolve(pending, "minutes"), String(minutes));
      log(`  影音 ${row.key}：影片 ${mb.toFixed(0)}MB、${minutes} 分鐘，下載＋抽音軌 ${Math.round((Date.now() - t0) / 1000)}s，${listParts().length} 段送 Groq`);
    } else log(`  影音 ${row.key}：用上次留下的音檔（${minutes} 分鐘）送 Groq`);
    const texts: string[] = [];
    for (const p of listParts()) texts.push(await transcribePart(resolve(pending, p)));
    const text = texts.join("\n");
    const meta = { minutes, chars: text.replace(/\s+/g, "").length };
    writeFileSync(cache, JSON.stringify({ meta, text }));
    return { meta, text, status: "ok" };
  } catch (e) {
    const msg = (e as Error).message;
    keepAudio = (groqExhausted || !!LOCAL_CMD) && listParts().length > 0;
    log(`  [warn] 影音 ${row.key} 轉文字失敗：${msg}${keepAudio ? "（音檔留到下次）" : ""}`);
    return { meta: null, text: "", status: keepAudio ? "Groq 額度已滿，下次轉" : `失敗：${msg.slice(0, 80)}` };
  } finally {
    // 影片一律刪；音檔轉完（或失敗原因不是額度）也刪，只留逐字稿
    rmSync(tmp, { recursive: true, force: true });
    if (!keepAudio) rmSync(pending, { recursive: true, force: true });
  }
}

// ───────────── 4. 市場脈絡 ─────────────

function loadContext() {
  // 月營收：revenue-history 涵蓋全部上市櫃（興櫃沒有）；有在動能名單上的再補上它的標籤（連續成長、創新高…）
  const revDir = resolve(ROOT, "data/revenue-history");
  const revFiles = existsSync(revDir) ? readdirSync(revDir).filter((f) => /^\d{4}-\d{2}\.json$/.test(f)).sort() : [];
  // 月初只有部分公司公布上月營收（10 日截止），所以每檔取「它自己最新有資料的那個月」
  const months = revFiles.slice(-4).map((f) => readJson<{ month: string; stocks: Record<string, any> }>(resolve(revDir, f), { month: "", stocks: {} }));
  const momentum = readJson<{ entries?: any[] }>(resolve(ROOT, "data/revenue-momentum-latest.json"), {});
  const flags = new Map((momentum.entries ?? []).map((e) => [String(e.code), (e.flags ?? []) as string[]]));
  const pct = (a: number, b: number) => (b > 0 ? `${a >= b ? "+" : ""}${((a / b - 1) * 100).toFixed(0)}%` : "—");
  const revMap = new Map<string, string>();
  for (let i = months.length - 1; i >= 0; i--) {
    for (const [code, x] of Object.entries(months[i].stocks ?? {})) {
      if (revMap.has(code)) continue;
      const p = months[i - 1]?.stocks?.[code];
      const parts = [`${months[i].month} 月營收 ${Math.round(x.rev / 1000).toLocaleString()} 百萬元`, `YoY ${pct(x.rev, x.prevY)}`];
      if (p?.rev) parts.push(`MoM ${pct(x.rev, p.rev)}`);
      if (x.cumPrevY) parts.push(`累計 YoY ${pct(x.cum, x.cumPrevY)}`);
      revMap.set(code, [...parts, ...(flags.get(code) ?? [])].join("，"));
    }
  }
  const market = readJson<{ tradingDate?: string; gainers?: any[]; losers?: any[] }>(resolve(ROOT, "data/market-latest.json"), {});
  const moveMap = new Map<string, string>();
  for (const [list, label] of [[market.gainers, "漲幅"], [market.losers, "跌幅"]] as const) {
    for (const s of list ?? []) moveMap.set(String(s.code), `${market.tradingDate} ${label}前 100（${s.pct > 0 ? "+" : ""}${s.pct}%）`);
  }
  return { tradingDate: market.tradingDate, revMap, moveMap };
}

// ───────────── 5. Codex 判讀 ─────────────

function runAnalysisModel(promptFile: string, outFile: string, schema = SCHEMA_FILE, search = false, effort = EFFORT, model = MODEL): Promise<void> {
  return new Promise((ok, fail) => {
    const claude = process.env.REPORT_CLAUDE_WORKERS === "1";
    const p = spawn(
      claude ? process.execPath : "codex",
      claude ? ["--import", "tsx", resolve(ROOT, "scripts/claude-report-worker.ts"), model, schema, outFile, search ? "search" : "read"] :
      [...(search ? ["--search"] : []), "exec", "--ephemeral", "--color", "never", "--sandbox", "read-only", "-c", `model_reasoning_effort="${effort}"`,
        "--output-schema", schema, "-o", outFile, "-m", model, "-C", ROOT, "-"],
      { stdio: ["pipe", "ignore", "pipe"] },
    );
    p.on("error", fail);
    p.stdin.on("error", fail);
    let err = "";
    p.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
    p.stdin.end(readFileSync(promptFile));
    const timer = setTimeout(() => p.kill("SIGKILL"), CODEX_TIMEOUT_MS);
    p.on("close", (code) => {
      clearTimeout(timer);
      code === 0 && existsSync(outFile) ? ok() : fail(new Error(`${model} exit ${code}: ${err.trim().split("\n").slice(-2).join(" ")}`));
    });
  });
}

async function analyze(item: ConfResult, deckText: string, transcript: string, previous?: ConfResult): Promise<boolean> {
  const tmp = resolve(WORK_DIR, "prompts");
  const promptFile = resolve(tmp, `${item.key}.md`);
  const outFile = resolve(tmp, `${item.key}.out.json`);
  const source = item.transcript?.source;
  const article = source === "statementdog" ? STATEMENTDOG_DESCRIPTION :
    source === "fugle" ? "富果法說整理（第三方 AI 摘要，非逐字稿）" : "";
  const info = {
    公司: `${item.code} ${item.name}（${MARKET_LABEL[item.market]}）`,
    日期: `${item.date} ${item.time}`,
    地點: item.place,
    擇要訊息: item.summary,
    簡報: item.deck ? `${item.deck.file}，${item.deck.pages} 頁${item.deck.imageHeavy ? "，多為圖片、文字很少" : ""}` : "無",
    法說內容: article ? `${article}：${item.transcript?.url}` : item.transcript ? `有逐字稿，約 ${item.transcript.minutes} 分鐘` : `無（${item.videoStatus}）`,
    最新月營收: item.context.revenue ?? "無資料（興櫃或尚未公布）",
    當日股價: item.context.move ?? "不在最近交易日漲跌幅前 100",
  };
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n…（以下截斷）` : s);
  writeFileSync(
    promptFile,
    [
      readFileSync(PROMPT_FILE, "utf8"),
      "## 基本資訊\n```json\n" + JSON.stringify(info, null, 1) + "\n```",
      "## 上一次法說會判讀\n" + (previous?.analysis ? JSON.stringify({ date: previous.date, headline: previous.analysis.headline, guidance: previous.analysis.guidance, tone: previous.analysis.tone }) : "無"),
      `## 簡報文字\n<<<DECK\n${deckText ? clip(deckText, DECK_CHARS) : "（無）"}\nDECK>>>`,
      `## ${article ? `${article}\n來源：${item.transcript?.url}` : "影音逐字稿"}\n<<<TRANSCRIPT\n${transcript ? clip(transcript, TRANSCRIPT_CHARS) : "（無）"}\nTRANSCRIPT>>>`,
    ].join("\n\n"),
  );
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      rmSync(outFile, { force: true });
      const t0 = Date.now();
      await runAnalysisModel(promptFile, outFile, SCHEMA_FILE, false, EFFORT, READ_MODEL);
      item.analysis = JSON.parse(readFileSync(outFile, "utf8"));
      item.analyzedAt = twIso();
      item.model = READ_MODEL;
      delete item.analysisError;
      log(`  判讀 ${item.key} ${item.name}：${item.analysis!.score} 分 ${item.analysis!.verdict}（${Math.round((Date.now() - t0) / 1000)}s）`);
      break;
    } catch (e) {
      item.analysisError = (e as Error).message.slice(0, 200);
      log(`  [warn] 判讀 ${item.key} 第 ${attempt} 次失敗：${item.analysisError}`);
    }
  }
  if (KEEP_PROMPTS) {
    const keep = resolve(WORK_DIR, "prompts-keep");
    mkdirSync(keep, { recursive: true });
    copyFileSync(promptFile, resolve(keep, `${item.key}.md`));
    if (item.analysis) writeFileSync(resolve(keep, `${item.key}.${READ_MODEL}.json`), JSON.stringify(item.analysis, null, 1));
  }
  rmSync(promptFile, { force: true });
  rmSync(outFile, { force: true });
  return !item.analysisError;
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift()!);
  }));
}

// ───────────── main ─────────────

// 保留舊判讀的 0–3 等級；財報狗即使沒有簡報，也優先於富果或影音加簡報。
export const evidenceRank = (r: Pick<ConfResult, "deck" | "transcript">) =>
  (r.deck ? 1 : 0) + (r.transcript?.source === "statementdog" ? 4 : r.transcript ? 2 : 0);

/** 同時最多 n 個；先呼叫的先跑（呼叫順序＝優先順序） */
function limiter(n: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((r) => queue.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

/** 一場法說會目前的狀態，以及還缺什麼（頁面上「下次更新會補上」的說明） */
function refreshState(it: ConfResult, waitingDeck: boolean, retryArticles = true) {
  const missing: string[] = [];
  if (waitingDeck) missing.push("簡報還沒上傳");
  else if (!it.deck && it.deckStatus?.startsWith("下載失敗")) missing.push("簡報下載失敗，下次重試");
  if (!it.transcript && isArticleWaitStatus(it.videoStatus)) {
    it.videoStatus = ARTICLE_WAIT_STATUS;
    if (retryArticles) missing.push(ARTICLE_WAIT_STATUS);
  } else if (canTranscribe(it.videoUrl) && !it.transcript) missing.push(it.videoStatus === "處理中" || !it.videoStatus ? "影音轉文字中" : `影音：${it.videoStatus}`);
  else if (!it.transcript && retryArticles) missing.push(ARTICLE_WAIT_STATUS);
  if (!it.analysis) missing.unshift(it.analysisError ? "判讀失敗，下次重試" : "尚未判讀");
  else if (it.transcript?.source === "statementdog" && evidenceRank(it) > (it.analyzedEvidence ?? 0)) {
    missing.unshift("財報狗整理待重新判讀");
  }
  it.state = !it.analysis ? "pending" : missing.length ? "partial" : "done";
  it.pendingNote = missing.join("；");
}

function acquireLock(): boolean {
  if (existsSync(LOCK_FILE)) {
    const pid = Number(readFileSync(LOCK_FILE, "utf8"));
    try {
      process.kill(pid, 0);
      return false; // 上一次還在跑
    } catch {
      // 上次異常結束留下的鎖
    }
  }
  writeFileSync(LOCK_FILE, String(process.pid));
  const release = () => {
    try {
      if (readFileSync(LOCK_FILE, "utf8") === String(process.pid)) rmSync(LOCK_FILE);
    } catch {}
  };
  process.on("exit", release);
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(1));
  return true;
}

/** 所有月份都讀入，跨月比較、封存頁面與補資料共用。 */
function loadMonths<T>(dir: string): Map<string, Record<string, T>> {
  return new Map((existsSync(dir) ? readdirSync(dir) : []).filter((f) => /^\d{4}-\d{2}\.json$/.test(f))
    .map((f) => [f.slice(0, 7), readJson<Record<string, T>>(resolve(dir, f), {})]));
}

function rowsInWindow(list: ConfRow[], history: ConfRow[], from: string, date: string) {
  const rows = new Map<string, ConfRow>();
  for (const row of [...history, ...list]) {
    if (row.date >= from && row.date <= date) rows.set(row.key, row);
  }
  return [...rows.values()].sort((a, b) => b.date.localeCompare(a.date) || a.code.localeCompare(b.code));
}

/** 只查公開資訊觀測站一覽表及本機歷史，不啟動法說判讀流程。 */
export async function listRecentConferences(date = twDate()): Promise<ConfRow[]> {
  const from = addDays(date, -(RECENT_DAYS - 1));
  const months = [...new Set([from.slice(0, 7), date.slice(0, 7)])];
  const history = loadMonths<ConfResult>(HISTORY_DIR);
  const list = await fetchList(months, (msg) => console.error(`[investor-conf] ${msg}`)).catch((error) => {
    console.error(`[investor-conf] 一覽表取得失敗，沿用歷史：${(error as Error).message}`);
    return [];
  });
  return rowsInWindow(list, months.flatMap((ym) => Object.values(history.get(ym) ?? {})), from, date);
}

async function structured<T>(name: string, input: unknown, search = false, effort = EFFORT): Promise<T> {
  const prompt = resolve(WORK_DIR, "prompts", `${name}.md`);
  const out = resolve(WORK_DIR, "prompts", `${name}.out.json`);
  try {
    writeAtomic(prompt, readFileSync(resolve(ROOT, `scripts/prompts/investor-conf-${name}-codex.md`), "utf8") + "\n\n## 輸入資料\n" + JSON.stringify(input));
    rmSync(out, { force: true });
    await runAnalysisModel(prompt, out, resolve(ROOT, `scripts/schemas/codex-investor-conf-${name}.schema.json`), search, effort);
    return JSON.parse(readFileSync(out, "utf8")) as T;
  } finally {
    rmSync(prompt, { force: true });
    rmSync(out, { force: true });
  }
}

async function buildOverview(date: string, all: ConfResult[]) {
  const from = addDays(date, -6);
  // 只送 score ≥ 4：全部場次（~290）會讓總覽撞 CODEX_TIMEOUT_MS
  const rows = all.filter((x) => x.analysis && x.analysis.score >= 4 && x.date >= from && x.date <= date).sort((a, b) => a.key.localeCompare(b.key));
  if (!rows.length) return;
  const input = rows.map((x) => ({ key: x.key, analyzedAt: x.analyzedAt, code: x.code, name: x.name, date: x.date,
    industry: x.analysis!.industry, subIndustry: x.analysis!.subIndustry, score: x.analysis!.score, direction: x.analysis!.direction, tone: x.analysis!.tone,
    headline: x.analysis!.headline, guidance: x.analysis!.guidance, drivers: x.analysis!.drivers.slice(0, 2), risks: x.analysis!.risks.slice(0, 2) }));
  const inputHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const file = resolve(OVERVIEW_DIR, `${date.slice(0, 7)}.json`);
  const saved = readJson<Record<string, ConfOverview>>(file, {});
  if (saved[date]?.inputHash === inputHash) { log("產業總覽輸入未變，沿用既有結果"); return; }
  try {
    log(`產業總覽：${rows.length} 場`);
    const result = await structured<Pick<ConfOverview, "conclusion" | "industries">>("overview", { date, from, items: input });
    saved[date] = { ...result, date, from, generatedAt: twIso(), model: MODEL, inputHash };
    mkdirSync(OVERVIEW_DIR, { recursive: true });
    writeAtomic(file, JSON.stringify(saved, null, 1));
  } catch (e) { log(`[warn] 產業總覽失敗：${(e as Error).message}`); }
}

async function main() {
  for (const d of ["decks", "transcripts", "prompts", "audio-tmp", "audio-pending"]) mkdirSync(resolve(WORK_DIR, d), { recursive: true });
  mkdirSync(HISTORY_DIR, { recursive: true });
  if (!acquireLock()) {
    log("上一次的法說會判讀還在背景執行，這次不重複啟動");
    return;
  }
  const startedAt = twIso();
  const deadline = Date.now() + MAX_MINUTES * 60_000;
  const expired = () => Date.now() > deadline;
  const ctx = loadContext();
  const date = (flag("--render-only") || flag("--backfill") ? ctx.tradingDate : arg("--date") ?? ctx.tradingDate) ?? twDate();
  const from = addDays(date, -(DAYS - 1));
  const until = addDays(date, UPCOMING_DAYS);
  const months = [...new Set([from, date, until].map((d) => d.slice(0, 7)))];
  log(`日期 ${from} ~ ${date}，即將舉行看到 ${until}；逐場判讀 ${READ_MODEL}、總覽 ${MODEL}（${EFFORT}）；最多跑 ${MAX_MINUTES} 分鐘`);

  const histories = loadMonths<ConfResult>(HISTORY_DIR);
  const allHistory = () => [...histories.values()].flatMap((h) => Object.values(h));
  const history = (ym: string) => {
    if (!histories.has(ym)) histories.set(ym, {});
    return histories.get(ym)!;
  };
  const renderOnly = flag("--render-only") || flag("--backfill");
  if (flag("--backfill")) {
    const missing = allHistory().filter((x) => x.analysis && !x.analysis.industry);
    for (let i = 0; i < missing.length; i += 25) {
      const batch = missing.slice(i, i + 25);
      log(`補資料 ${i + 1}～${i + batch.length} / ${missing.length}`);
      try {
        const result = await structured<{ items: { key: string; industry: string; subIndustry: string; direction: NonNullable<ConfAnalysis["direction"]>; tone: ConfAnalysis["tone"] }[] }>("backfill",
          batch.map((x) => ({ key: x.key, headline: x.analysis!.headline, reason: x.analysis!.reason, guidance: x.analysis!.guidance,
            drivers: x.analysis!.drivers, risks: x.analysis!.risks, summary: x.summary, tone: x.analysis!.tone, evidence: x.analysis!.evidence })), false, "low");
        // 整批驗證後才寫回，避免漏項或重複 key 造成靜默部分更新。
        if (result.items.length !== batch.length || new Set(result.items.map((x) => x.key)).size !== batch.length || result.items.some((x) => !batch.some((b) => b.key === x.key))) throw new Error("補資料 key 不完整");
        for (const row of result.items) {
          const item = batch.find((x) => x.key === row.key)!;
          Object.assign(item.analysis!, { industry: row.industry, subIndustry: row.subIndustry, direction: row.direction, tone: row.tone });
        }
        for (const [ym, h] of histories) writeAtomic(resolve(HISTORY_DIR, `${ym}.json`), JSON.stringify(h, null, 1));
      } catch (e) { log(`[warn] 補資料失敗：${(e as Error).message}`); }
    }
    await buildOverview(date, allHistory());
  }
  const previousLatest = readJson<Partial<InvestorConfLatest>>(OUT_LATEST, {});
  const list: ConfRow[] = renderOnly ? [...new Map([...allHistory(), ...(previousLatest.upcoming ?? [])].map((x) => [x.key, x])).values()] : await fetchList(months);
  // 一覽表的月份要補零（month=9 回「查無資料」，09 才有）；歷史仍保留，一覽表撈不到的場次從歷史補回視窗
  const fromList = new Set(list.map((r) => r.key));
  // 新的日期先做：今天的法說會優先，舊的多半已經判讀過、只是在補影音
  const inWindow = rowsInWindow(list, months.flatMap((ym) => Object.values(history(ym))), from, date);
  const upcoming = list.filter((r) => r.date > date && r.date <= until).sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
  log(`期間內 ${inWindow.length} 場（其中 ${inWindow.filter((r) => !fromList.has(r.key)).length} 場來自歷史）、未來 ${UPCOMING_DAYS} 天 ${upcoming.length} 場`);

  const newKeys: string[] = [];
  const items: ConfResult[] = inWindow.map((row) => {
    const prev = history(row.date.slice(0, 7))[row.key];
    if (renderOnly && prev) return prev;
    if (!prev) newKeys.push(row.key);
    const { key, code, name, market, date, time, place, summary, fileZh, fileEn, videoUrl, note } = row;
    const item: ConfResult = {
      key, code, name, market, date, time, place, summary, fileZh, fileEn, videoUrl, note,
      external: prev?.external,
      externalError: prev?.externalError,
      deck: prev?.deck ?? null,
      transcript: prev?.transcript ?? null,
      videoStatus: prev?.transcript ? "ok" : isArticleWaitStatus(prev?.videoStatus ?? "") ? ARTICLE_WAIT_STATUS : row.videoUrl ? "處理中" : "無影片",
      deckStatus: prev?.deck ? "ok" : undefined,
      context: { revenue: ctx.revMap.get(row.code) ?? null, move: ctx.moveMap.get(row.code) ?? null },
      analysis: prev?.analysis ?? null,
      analysisError: prev?.analysisError,
      analyzedAt: prev?.analyzedAt,
      model: prev?.model,
      analyzedEvidence: prev?.analyzedEvidence ?? (prev?.analysis ? evidenceRank(prev) : undefined),
      firstSeen: prev?.firstSeen ?? startedAt,
    };
    refreshState(item, false);
    return item;
  });

  let finishedAt: string | null = null;
  const flush = () => {
    for (const it of items) history(it.date.slice(0, 7))[it.key] = it;
    // 離開回補窗口後，不再因等待第三方文章維持 partial。
    for (const it of allHistory()) {
      if (it.date < from && (it.pendingNote?.includes(ARTICLE_WAIT_STATUS) || it.pendingNote?.includes(LEGACY_ARTICLE_WAIT_STATUS))) {
        refreshState(it, false, false);
      }
    }
    if (!renderOnly) for (const [ym, h] of histories) writeAtomic(resolve(HISTORY_DIR, `${ym}.json`), JSON.stringify(h, null, 1));
    const sorted = [...items].sort((a, b) => (b.analysis?.score ?? 0) - (a.analysis?.score ?? 0) || b.date.localeCompare(a.date) || a.code.localeCompare(b.code));
    const pageFrom = addDays(date, -(PAGE_DAYS - 1));
    const keys = new Set(items.map((x) => x.key));
    const archive = allHistory().filter((x) => x.date >= pageFrom && x.date <= date && !keys.has(x.key));
    const overviews = [...loadMonths<ConfOverview>(OVERVIEW_DIR).values()].flatMap((h) => Object.values(h))
      .filter((x) => x.date >= pageFrom && x.date <= date).sort((a, b) => b.date.localeCompare(a.date));
    const futures = readJson<{ stocks?: Record<string, { small?: boolean }> }>(resolve(ROOT, "data/stock-futures-list.json"), {}).stocks ?? {};
    const next = upcoming.map((u) => {
      const prev = allHistory().filter((x) => x.code === u.code && x.date < u.date && x.analysis).sort((a, b) => b.date.localeCompare(a.date))[0];
      return { ...u, attention: u.code in futures || (prev?.analysis?.score ?? 0) >= 4, futuresSmall: futures[u.code]?.small === true,
        previous: prev?.analysis ? { date: prev.date, score: prev.analysis.score, tone: prev.analysis.tone } : undefined };
    }).sort((a, b) => Number(b.attention) - Number(a.attention) || a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
    const latest: InvestorConfLatest = { generatedAt: twIso(), date, from, model: MODEL, run: { startedAt, finishedAt, newKeys }, items: sorted, upcoming: next,
      archive, overviews, overview: overviews[0] ?? null, pageDays: PAGE_DAYS };
    writeAtomic(OUT_LATEST, JSON.stringify(latest, null, 1));
    writeAtomic(OUT_HTML, renderInvestorConfPage(latest));
  };
  if (renderOnly) {
    finishedAt = twIso();
    flush();
    log(`僅重產頁面：${items.length} 場近期、${allHistory().filter((x) => x.date >= addDays(date, -(PAGE_DAYS - 1)) && x.date < from).length} 場封存；HTML ${statSync(OUT_HTML).size} bytes`);
    return;
  }
  flush(); // 先出一版：清單與上次的判讀，讓主流程發佈時至少有今天的法說會名單

  // 每場各自一條：簡報 → 判讀 → 影音 → 重判。簡報（MOPS 很慢）、影音（Groq 限速）、codex 各有自己的併發上限。
  const limitDeck = limiter(4);
  const limitVideo = limiter(2);
  const limitLLM = limiter(CONCURRENCY);
  let videoSlots = MAX_VIDEOS;
  let analyzedCount = 0;
  const redone = new Set<string>();

  const maybeAnalyze = async (it: ConfResult, deckText: string, transcript: string, waitingDeck: boolean) => {
    const rank = evidenceRank(it);
    const firstRedo = REDO && !redone.has(it.key);
    const improved = !it.analysis || rank > (it.analyzedEvidence ?? 0);
    // 簡報還沒上傳、也沒有影音的，先等，不要只憑擇要訊息判讀；超過兩天還沒有才用擇要訊息
    if (NO_LLM || expired() || (!firstRedo && !improved) || (rank === 0 && waitingDeck)) return;
    redone.add(it.key);
    const analyzed = await limitLLM(() => expired() ? Promise.resolve(false) : analyze(it, deckText, transcript,
      allHistory().filter((x) => x.code === it.code && x.date < it.date && x.analysis).sort((a, b) => b.date.localeCompare(a.date))[0]));
    if (analyzed) {
      it.analyzedEvidence = rank;
      analyzedCount++;
    }
  };

  await Promise.all(items.map(async (it) => {
    const row = inWindow.find((r) => r.key === it.key)!;
    const recent = row.date >= addDays(date, -1);
    const trP = limitVideo(() => expired()
      ? Promise.resolve({ meta: it.transcript, text: "", status: it.transcript ? "ok" : "超過執行時間，下次轉" })
      : transcribe(row, () => videoSlots-- > 0, date));
    let trDone: Awaited<typeof trP> | null = null;
    void trP.then((t) => (trDone = t));

    const deck = expired() ? { meta: it.deck, text: "" } : await limitDeck(() => readDeck(row));
    it.deck = deck.meta;
    const waitingDeck = !deck.meta && !row.fileZh && !row.fileEn && recent;
    it.deckStatus = deck.meta ? "ok" : row.fileZh || row.fileEn ? "下載失敗" : "尚未上傳";
    // 影音若已經好了（有快取）就一起判讀，省一次 codex
    await sleep(0);
    const tr0 = trDone as Awaited<typeof trP> | null;
    if (tr0) {
      it.transcript = tr0.meta;
      it.videoStatus = tr0.status;
    }
    if (tr0 || !it.transcript) await maybeAnalyze(it, deck.text, tr0?.text ?? "", waitingDeck);
    refreshState(it, waitingDeck);
    flush();

    const tr = await trP;
    it.transcript = tr.meta;
    it.videoStatus = tr.status;
    if (!tr0 && tr.meta) await maybeAnalyze(it, deck.text, tr.text, waitingDeck);
    refreshState(it, waitingDeck);
    flush();
  }));

  if (!NO_LLM) {
    const candidates = items.filter((x) => x.analysis && (!x.external || REDO) &&
      (x.analysis.score >= 4 || (x.analysis.score >= 3 && ["轉佳", "轉差"].includes(x.analysis.tone))))
      .sort((a, b) => b.date.localeCompare(a.date) || a.code.localeCompare(b.code)).slice(0, MAX_EXTERNAL);
    for (const it of candidates) {
      if (expired()) break;
      log(`外部評論 ${it.key} ${it.name}`);
      try {
        const result = await structured<Omit<ConfExternal, "searchedAt">>("external", { code: it.code, name: it.name, date: it.date,
          headline: it.analysis!.headline, guidance: it.analysis!.guidance, keyNumbers: it.analysis!.keyNumbers }, true);
        it.external = { ...result, searchedAt: twIso() };
        delete it.externalError;
      } catch (e) { it.externalError = (e as Error).message.slice(0, 200); log(`[warn] 外部評論 ${it.key}：${it.externalError}`); }
      flush();
    }
    // 即使處理窗口已逾時，也完成一次七天內的產業彙整。
    await buildOverview(date, allHistory());
  }
  finishedAt = twIso();
  flush();
  const pending = items.filter((x) => x.state !== "done").length;
  log(`完成：${items.length} 場（這次新增 ${newKeys.length}），本次判讀 ${analyzedCount} 次，${items.filter((x) => (x.analysis?.score ?? 0) >= 4).length} 場 ≥ 4 分${pending ? `，${pending} 場還缺資料、下次補` : ""}${expired() ? "（已達執行時間上限）" : ""}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
