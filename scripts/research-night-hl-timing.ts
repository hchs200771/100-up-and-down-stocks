/** 台指期夜盤高低點研究。用法：npx tsx scripts/research-night-hl-timing.ts */
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DATA = join(ROOT, "data/backtest/night-hl-timing");
const RAW = join(DATA, "raw");
const CHARTS = join(ROOT, "research/factor-lab/charts/2026-12-03-night-hl-timing");
const SOURCE = "https://github.com/jason43314-crypto/taiwan-futures-1min-ohlc";
const RAW_URL = "https://raw.githubusercontent.com/jason43314-crypto/taiwan-futures-1min-ohlc/main";
const FIRST_NIGHT = "2017-05-15";
// Public files through 2020 use 04:58 as their regular last bar start.
const FIRST_NIGHT_WITH_0459 = "2020-12-31";
const START = 15 * 60, END = 5 * 60, DAY = 24 * 60;
const MINUTES = DAY - START + END;
const MIN_BARS = 600;
const DAY_CLOSE = 13 * 60 + 44;
const WIDTHS = [5, 15, 30, 60];
const KINDS = ["high", "low", "either"] as const;
type Kind = typeof KINDS[number];

interface Bar { minute: number; open: number; high: number; low: number; close: number }
interface Night {
  date: string;
  bars: Bar[];
  source: "public" | "local";
}
interface Extreme { minute: number; price: number }
interface Observation extends Night {
  high: Extreme;
  low: Extreme;
  dst: boolean;
  usOpen: number;
  close: number | null;
  direction: "up" | "down" | "flat" | null;
  gap: number | null;
}

const clockMinute = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const offset = (minute: number) => (minute - START + DAY) % DAY;
const clock = (minute: number) => {
  const time = (minute + START) % DAY;
  return `${String(Math.floor(time / 60)).padStart(2, "0")}:${String(time % 60).padStart(2, "0")}`;
};
const span = (minute: number, width: number) => `${clock(minute)}–${clock(minute + width)}`;
const dateShift = (date: string, days: number) =>
  new Date(Date.parse(date + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10);
const inRange = (value: number, start: number, end: number) => value >= start && value < end;
const dayRange = (minute: number) => inRange(minute, 8 * 60 + 45, DAY_CLOSE + 1);

async function downloadPublicFile(year: number) {
  const name = `data_TXFR1_${year}.sql`;
  const target = join(RAW, name);
  if (existsSync(target)) {
    console.log(`[night-hl] 快取 ${name}`);
    return target;
  }
  const tmp = `${target}.${randomUUID()}.part`;
  try {
    const response = await fetch(`${RAW_URL}/${name}`, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok || !response.body) throw new Error(`${name}: HTTP ${response.status}`);
    await writeFile(tmp, Buffer.from(await response.arrayBuffer()));
    await rename(tmp, target);
    console.log(`[night-hl] 下載 ${name}`);
  } finally {
    await rm(tmp, { force: true });
  }
  return target;
}

function addBar(bars: Bar[], bar: Bar, source: string) {
  if (bars[bar.minute]) throw new Error(`${source}: duplicate minute ${bar.minute}`);
  if ([bar.open, bar.high, bar.low, bar.close].some(price => !Number.isFinite(price) || price <= 0))
    throw new Error(`${source}: invalid OHLC`);
  bars[bar.minute] = bar;
}

async function loadPublic() {
  const nights = new Map<string, Night>();
  const dayDates = new Set<string>();
  const dayCloses = new Map<string, number>();
  const excluded = { stub0500: 0, syntheticDay: 0, syntheticNight: 0 };
  let lastNightTimestamp = "";
  for (let year = 2017; year <= 2026; year++) {
    const file = await downloadPublicFile(year);
    let copying = false, finished = false, rows = 0;
    for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
      if (line === "\\." && copying) {
        finished = true;
        break;
      }
      if (!copying) {
        copying = line.startsWith("COPY ") && line.endsWith("FROM stdin;");
        continue;
      }
      const [stamp, product, open, high, low, close, , , synthetic] = line.split("\t");
      if (product !== "TXFR1" || (synthetic !== "t" && synthetic !== "f"))
        throw new Error(`${file}: unexpected COPY row ${rows + 1}`);
      rows++;
      const date = stamp.slice(0, 10);
      const minute = clockMinute(stamp.slice(11, 16));
      if (minute === END) {
        excluded.stub0500++;
        continue;
      }
      if (dayRange(minute)) {
        if (synthetic === "t") {
          excluded.syntheticDay++;
          continue;
        }
        dayDates.add(date);
        if (minute === DAY_CLOSE) dayCloses.set(date, Number(close));
      }
      if (offset(minute) >= MINUTES) continue;
      const nightDate = minute < END ? dateShift(date, -1) : date;
      if (nightDate < FIRST_NIGHT) continue;
      if (stamp > lastNightTimestamp) lastNightTimestamp = stamp;
      let night = nights.get(nightDate);
      if (!night) {
        night = { date: nightDate, bars: [], source: "public" };
        nights.set(nightDate, night);
      }
      if (synthetic === "t") {
        excluded.syntheticNight++;
        continue;
      }
      addBar(night.bars, { minute: offset(minute), open: +open, high: +high, low: +low, close: +close }, stamp);
    }
    if (!finished || !rows) throw new Error(`${file}: missing or incomplete COPY block`);
  }
  return { nights, dayDates, dayCloses, excluded, lastNightTimestamp };
}

async function loadLocal() {
  const directory = join(ROOT, "data/tx-intraday-history");
  const nights = new Map<string, Bar[]>();
  const dayDates = new Set<string>();
  let stub0500 = 0;
  for (const file of (await readdir(directory)).filter(file => /^\d{4}-\d{2}-\d{2}\.csv$/.test(file)).sort()) {
    const date = file.slice(0, 10);
    const [header, ...lines] = (await readFile(join(directory, file), "utf8")).trim().split(/\r?\n/);
    if (header !== "session,time,open,high,low,close,volume") throw new Error(`${file}: unexpected CSV header`);
    const bars: Bar[] = [];
    let hasNight = false;
    for (const line of lines) {
      const [session, time, open, high, low, close] = line.split(",");
      const minute = clockMinute(time);
      if (session === "day") {
        dayDates.add(date);
      } else if (session === "night") {
        hasNight = true;
        if (minute === END) stub0500++;
        else if (offset(minute) < MINUTES)
          addBar(bars, { minute: offset(minute), open: +open, high: +high, low: +low, close: +close }, file);
      }
    }
    if (hasNight) nights.set(date, bars);
  }
  return { nights, dayDates, stub0500 };
}

function extremes(bars: Bar[]) {
  let high: Extreme = { price: -Infinity, minute: -1 };
  let low: Extreme = { price: Infinity, minute: -1 };
  for (const bar of bars) {
    if (!bar) continue;
    if (bar.high > high.price) high = { price: bar.high, minute: bar.minute };
    if (bar.low < low.price) low = { price: bar.low, minute: bar.minute };
  }
  return { high, low };
}

function countBars(bars: Bar[]) {
  return bars.reduce(count => count + 1, 0);
}

function rejection(night: Night) {
  const { bars } = night;
  const lastMinute = MINUTES - (night.source === "public" && night.date < FIRST_NIGHT_WITH_0459 ? 2 : 1);
  if (countBars(bars) < MIN_BARS) return "fewerThan600";
  if (!bars[0] || !bars[lastMinute]) return "missingEndpoint";
  return null;
}

function priceMatch(a: Bar[], b: Bar[]) {
  let shared = 0, exact = 0, maxAbsOhlcDiff = 0;
  let spreadSum = 0, spreadSquares = 0;
  for (const bar of a) {
    if (!bar) continue;
    const other = b[bar.minute];
    if (!other) continue;
    shared++;
    const diff = Math.max(...(["open", "high", "low", "close"] as const).map(key => Math.abs(bar[key] - other[key])));
    if (diff === 0) exact++;
    maxAbsOhlcDiff = Math.max(maxAbsOhlcDiff, diff);
    const spread = bar.close - other.close;
    spreadSum += spread;
    spreadSquares += spread ** 2;
  }
  // Two contract months can track the same night with an almost constant price offset.
  const closeSpreadStd = shared ? Math.sqrt(Math.max(0, spreadSquares / shared - (spreadSum / shared) ** 2)) : null;
  return { shared, exact, maxAbsOhlcDiff, closeSpreadStd };
}

function alignLocal(publicData: Awaited<ReturnType<typeof loadPublic>>, local: Awaited<ReturnType<typeof loadLocal>>) {
  const lastPublicNight = [...publicData.nights.keys()].sort().at(-1)!;
  const calendar = [...new Set([...publicData.dayDates, ...local.dayDates, ...local.nights.keys()])].sort();
  const previousDay = new Map(calendar.slice(1).map((date, i) => [date, calendar[i]]));
  const overlap = [];
  const overlapExcluded = [];
  const matches = [];
  const tail: Night[] = [];
  for (const [fileDate, bars] of local.nights) {
    const expected = previousDay.get(fileDate);
    if (!expected) throw new Error(`No previous trading day for local CSV ${fileDate}`);
    if (expected > lastPublicNight) {
      tail.push({ date: expected, bars, source: "local" });
      continue;
    }
    // Verify the calendar rule against same-minute prices on nearby public nights,
    // including the file date itself and both sides of weekends/holidays.
    const candidates = [];
    for (let delta = -10; delta <= 2; delta++) {
      const date = dateShift(fileDate, delta);
      const remote = publicData.nights.get(date);
      if (remote) candidates.push({ date, ...priceMatch(bars, remote.bars) });
    }
    const remote = publicData.nights.get(expected);
    const localRejection = rejection({ date: expected, source: "local", bars });
    const publicRejection = remote ? rejection(remote) : "missingNight";
    if (!remote || localRejection || publicRejection) {
      overlapExcluded.push({ fileDate, expected, local: localRejection, public: publicRejection });
      continue;
    }
    const comparable = candidates.filter(row => row.shared >= MIN_BARS);
    const exact = [...comparable].sort((a, b) => b.exact - a.exact);
    const shape = comparable.sort((a, b) => a.closeSpreadStd! - b.closeSpreadStd!);
    const exactMatch = exact[0]?.exact > (exact[1]?.exact ?? 0);
    const best = exactMatch ? exact[0] : shape[0];
    if (!best || best.date !== expected || (!exactMatch && best.closeSpreadStd === shape[1]?.closeSpreadStd))
      throw new Error(`${fileDate}: OHLC match does not confirm previous trading day ${expected}: ${JSON.stringify({ exact: exact.slice(0, 2), shape: shape.slice(0, 2) })}`);
    matches.push({ fileDate, nightDate: expected, matchBy: exactMatch ? "exactOHLC" : "closeSpreadStd", ...best });
    const left = extremes(remote.bars), right = extremes(bars);
    overlap.push({
      fileDate, nightDate: expected,
      highBucketMatch: Math.floor(left.high.minute / 5) === Math.floor(right.high.minute / 5),
      lowBucketMatch: Math.floor(left.low.minute / 5) === Math.floor(right.low.minute / 5),
      highAbsDiff: Math.abs(left.high.price - right.high.price),
      lowAbsDiff: Math.abs(left.low.price - right.low.price),
      maxAbsOhlcDiff: best.maxAbsOhlcDiff,
    });
  }
  if (!overlap.length) throw new Error("No complete overlapping nights to verify the local CSV date rule");
  const n = overlap.length;
  const countHigh = overlap.filter(item => item.highBucketMatch).length;
  const countLow = overlap.filter(item => item.lowBucketMatch).length;
  const countBoth = overlap.filter(item => item.highBucketMatch && item.lowBucketMatch).length;
  const validation = {
    rule: "Local file date is the trading date after the night start. Candidates within ten days before to two days after the filename date need 600 shared minutes. Rank by exact OHLC matches, then use centered close-price differences if there is no unique leader.",
    n, countHigh, countLow, countBoth,
    highPct: percentage(countHigh, n), lowPct: percentage(countLow, n), bothPct: percentage(countBoth, n),
    maxHighAbsDiff: Math.max(...overlap.map(item => item.highAbsDiff)),
    maxLowAbsDiff: Math.max(...overlap.map(item => item.lowAbsDiff)),
    maxAbsOhlcDiff: Math.max(...overlap.map(item => item.maxAbsOhlcDiff)),
    overlapExcluded, matches, nights: overlap,
  };
  return { lastPublicNight, tail, validation };
}

const newYork = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "shortOffset" });
function observe(night: Night, dayClose: number | undefined): Observation {
  const nyOffset = newYork.formatToParts(new Date(`${night.date}T13:30:00Z`)).find(part => part.type === "timeZoneName")?.value;
  if (nyOffset !== "GMT-4" && nyOffset !== "GMT-5") throw new Error(`Unexpected New York offset: ${nyOffset}`);
  const dst = nyOffset === "GMT-4";
  const open = night.bars[0].open;
  const close = night.bars[MINUTES - 1]?.close ?? null;
  return {
    ...night, ...extremes(night.bars), dst, usOpen: offset(dst ? 21 * 60 + 30 : 22 * 60 + 30),
    close, direction: close === null ? null : close > open ? "up" : close < open ? "down" : "flat",
    gap: dayClose ? (open - dayClose) / dayClose : null,
  };
}

const percentage = (count: number, n: number) => n ? 100 * count / n : null;

function windowCounts(rows: Observation[], bounds: (row: Observation) => [number, number]) {
  const counts = { high: 0, low: 0, either: 0 };
  for (const row of rows) {
    const [start, end] = bounds(row);
    const high = inRange(row.high.minute, start, end), low = inRange(row.low.minute, start, end);
    counts.high += Number(high);
    counts.low += Number(low);
    counts.either += Number(high || low);
  }
  return Object.fromEntries(KINDS.map(kind => [kind, { count: counts[kind], pct: percentage(counts[kind], rows.length) }])) as
    Record<Kind, { count: number; pct: number | null }>;
}

function binomialTails(n: number, probability: number) {
  const mode = Math.floor((n + 1) * probability);
  const weights = new Float64Array(n + 1);
  // Relative to the most likely count, so the calculation need not start at a tiny probability.
  weights[mode] = 1;
  for (let k = mode; k > 0; k--)
    weights[k - 1] = weights[k] * k / (n - k + 1) * (1 - probability) / probability;
  for (let k = mode; k < n; k++)
    weights[k + 1] = weights[k] * (n - k) / (k + 1) * probability / (1 - probability);
  for (let k = n - 1; k >= 0; k--) weights[k] += weights[k + 1];
  return weights.map(weight => weight / weights[0]);
}

function distribution(rows: Observation[], width: number) {
  const bucketCount = MINUTES / width;
  const counts = Array.from({ length: bucketCount }, () => ({ high: 0, low: 0, either: 0 }));
  for (const row of rows) {
    const high = Math.floor(row.high.minute / width), low = Math.floor(row.low.minute / width);
    counts[high].high++;
    counts[low].low++;
    counts[high].either++;
    if (high !== low) counts[low].either++;
  }
  const p = width / MINUTES;
  const tails = binomialTails(rows.length, p);
  const eitherTails = binomialTails(rows.length, 2 * p);
  const familySize = KINDS.length * WIDTHS.reduce((sum, length) => sum + MINUTES / length, 0);
  return counts.map((count, i) => ({
    startMinute: i * width, time: span(i * width, width),
    ...Object.fromEntries(KINDS.map(kind => {
      // The sum of the high and low probabilities bounds their union without assuming independence.
      const pValue = (kind === "either" ? eitherTails : tails)[count[kind]];
      const adjustedP = Math.min(1, pValue * familySize);
      return [kind, {
        count: count[kind], pct: percentage(count[kind], rows.length), baselinePct: 100 * p * (kind === "either" ? 2 : 1),
        pValue, adjustedP, significant: rows.length > 0 && adjustedP < 0.05,
      }];
    })) as Record<Kind, { count: number; pct: number | null; baselinePct: number; pValue: number; adjustedP: number; significant: boolean }>,
  }));
}

function relativeDistribution(summer: Observation[], winter: Observation[]) {
  const earliest = -offset(22 * 60 + 30);
  const latest = MINUTES - offset(21 * 60 + 30);
  return Array.from({ length: (latest - earliest) / 5 }, (_, i) => {
    const start = earliest + i * 5;
    const describe = (rows: Observation[], open: number) =>
      inRange(start + open, 0, MINUTES) ? windowCounts(rows, row => [row.usOpen + start, row.usOpen + start + 5]) : null;
    return {
      startMinute: start,
      summer: describe(summer, offset(21 * 60 + 30)),
      winter: describe(winter, offset(22 * 60 + 30)),
    };
  });
}

function buySlots(rows: Observation[], width: number) {
  const slots = Array.from({ length: MINUTES / width }, () => ({ returnN: 0, rangeN: 0, position: 0, returnBp: 0 }));
  for (const row of rows) {
    const range = row.high.price - row.low.price;
    for (const [i, slot] of slots.entries()) {
      const start = i * width;
      for (let minute = start + width - 1; minute >= start; minute--) {
        const bar = row.bars[minute];
        if (!bar) continue;
        if (row.close !== null) {
          slot.returnN++;
          slot.returnBp += (row.close / bar.close - 1) * 10_000;
        }
        if (range > 0) {
          slot.rangeN++;
          slot.position += (bar.close - row.low.price) / range;
        }
        break;
      }
    }
  }
  return slots.map((slot, i) => ({
    startMinute: i * width,
    time: span(i * width, width),
    returnN: slot.returnN,
    rangeN: slot.rangeN,
    position: slot.rangeN ? slot.position / slot.rangeN : null,
    returnBp: slot.returnN ? slot.returnBp / slot.returnN : null,
  }));
}

function analyze(rows: Observation[]) {
  const distributions = Object.fromEntries(WIDTHS.map(width => [width, distribution(rows, width)]));
  const top10 = Object.fromEntries(KINDS.map(kind => [kind, [...distributions[5]]
    .sort((a, b) => b[kind].count - a[kind].count).slice(0, 10)])) as Record<Kind, ReturnType<typeof distribution>>;
  const summer = rows.filter(row => row.dst), winter = rows.filter(row => !row.dst);
  const season = (sample: Observation[]) => {
    const open = sample[0].usOpen;
    const buckets = distribution(sample, 5);
    const nearOpen = buckets.filter(row => inRange(row.startMinute, open - 30, open + 30));
    const getPeak = (kind: Kind) => {
      const peak = [...nearOpen].sort((a, b) => b[kind].count - a[kind].count)[0];
      return { time: peak.time, fromOpenMinutes: peak.startMinute - open, ...peak[kind] };
    };
    return {
      n: sample.length, cashOpen: clock(open), dataRelease: clock(open - 60),
      peaks: { high: getPeak("high"), low: getPeak("low"), either: getPeak("either") },
      first15FromOpen: windowCounts(sample, row => [row.usOpen, row.usOpen + 15]),
      first15FromData: windowCounts(sample, row => [row.usOpen - 60, row.usOpen - 45]),
      buckets,
    };
  };
  const opening15 = (): [number, number] => [0, 15];
  const fixedWindows = [
    { name: "15:00–15:05", start: 0, length: 5 },
    { name: "15:00–15:15", start: 0, length: 15 },
    { name: "04:00–05:00", start: MINUTES - 60, length: 60 },
    ...top10.either.slice(0, 3).filter(bucket => bucket.startMinute !== 0)
      .map(bucket => ({ name: bucket.time, start: bucket.startMinute, length: 5 })),
  ];
  const years = [...new Set(rows.map(row => row.date.slice(0, 4)))];
  const yearly = years.map(year => {
    const sample = rows.filter(row => row.date.startsWith(year));
    return {
      year, n: sample.length,
      windows: [
        ...fixedWindows.map(win => ({
          name: win.name, ...windowCounts(sample, () => [win.start, win.start + win.length]),
        })),
        { name: "美股開盤前後各 30 分鐘", ...windowCounts(sample, row => [row.usOpen - 30, row.usOpen + 30]) },
        { name: "美股開盤後 15 分鐘", ...windowCounts(sample, row => [row.usOpen, row.usOpen + 15]) },
      ],
    };
  });
  const direction = Object.fromEntries((["up", "down", "flat"] as const).map(direction => {
    const sample = rows.filter(row => row.direction === direction);
    return [direction, {
      n: sample.length,
      first5: windowCounts(sample, () => [0, 5]), first15: windowCounts(sample, opening15),
      buckets: distribution(sample, 5),
    }];
  })) as Record<NonNullable<Observation["direction"]>, { n: number; first5: ReturnType<typeof windowCounts>; first15: ReturnType<typeof windowCounts>; buckets: ReturnType<typeof distribution> }>;
  const gaps = {
    up: rows.filter(row => row.gap !== null && row.gap >= 0.003),
    down: rows.filter(row => row.gap !== null && row.gap <= -0.003),
    flat: rows.filter(row => row.gap !== null && Math.abs(row.gap) < 0.003),
  };
  const gap = {
    missing: rows.filter(row => row.gap === null).length,
    groups: Object.fromEntries(Object.entries(gaps).map(([name, sample]) => [name, { n: sample.length, first15: windowCounts(sample, opening15) }])),
  };
  return {
    distributions, top10, dst: {
      summer: season(summer), winter: season(winter), relative: relativeDistribution(summer, winter),
    },
    yearly, direction, gap, nightsWith0459: rows.filter(row => row.close !== null).length,
    buy: { 5: buySlots(rows, 5), 15: buySlots(rows, 15) },
    windows: {
      first5: windowCounts(rows, () => [0, 5]), first15: windowCounts(rows, opening15),
      lastHour: windowCounts(rows, () => [MINUTES - 60, MINUTES]),
      nearUsOpen: windowCounts(rows, row => [row.usOpen - 30, row.usOpen + 30]),
    },
  };
}

const colors = { high: "#c55", low: "#2679c8", third: "#27956b", fourth: "#8062a7" };
const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
interface Series { name: string; color: string; values: (number | null)[]; dashed?: boolean; step?: number }

async function chart(file: string, title: string, labels: string[], series: Series[], unit: string, tickStep: number, decimals = 0) {
  const width = 960, height = 500, left = 76, right = 918, top = 108, bottom = 425;
  const values = series.flatMap(item => item.values.filter(value => value !== null));
  const min = Math.floor(Math.min(...values) / tickStep) * tickStep;
  const max = Math.max(min + tickStep, Math.ceil(Math.max(...values) / tickStep) * tickStep);
  const x = (i: number) => left + i * (right - left) / Math.max(labels.length - 1, 1);
  const y = (value: number) => bottom - (value - min) * (bottom - top) / (max - min);
  const label = (x: number, y: number, value: string, anchor = "start", color = "#333", size = 12) =>
    `<text x="${x}" y="${y}" text-anchor="${anchor}" fill="${color}" font-size="${size}">${escape(value)}</text>`;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" font-family="system-ui,sans-serif" role="img">`,
    `<title>${escape(title)}</title><rect width="${width}" height="${height}" fill="white"/>`,
    label(480, 28, title, "middle", "#333", 19),
    label(left, 91, unit),
  ];
  for (let v = min; v <= max + tickStep / 100; v += tickStep) {
    const yy = y(v);
    parts.push(`<path d="M${left} ${yy}H${right}" stroke="#e5e7eb"/>`, label(left - 9, yy + 4, v.toFixed(decimals), "end"));
  }
  const spacing = Math.max(1, Math.ceil(labels.length / 15));
  for (let i = 0; i < labels.length; i += spacing) parts.push(label(x(i), bottom + 25, labels[i], "middle"));
  for (const [j, item] of series.entries()) {
    const columns = series.length > 4 ? 3 : 4;
    const lx = left + (j % columns) * (right - left) / columns;
    const ly = 51 + Math.floor(j / columns) * 19;
    const at = (i: number) => i * (item.step ?? 1);
    const dash = item.dashed ? ' stroke-dasharray="5 4"' : "";
    parts.push(`<path d="M${lx} ${ly}h22" stroke="${item.color}" stroke-width="2"${dash}/>`,
      label(lx + 30, ly + 4, item.name, "start", item.color));
    let penDown = false;
    const path = item.values.map((value, i) => {
      if (value === null) {
        penDown = false;
        return "";
      }
      const point = `${penDown ? "L" : "M"}${x(at(i)).toFixed(2)} ${y(value).toFixed(2)}`;
      penDown = true;
      return point;
    }).join("");
    parts.push(`<path d="${path}" fill="none" stroke="${item.color}" stroke-width="2"${dash}/>`);
    if (!item.dashed) {
      for (const [i, value] of item.values.entries()) {
        if (value === null) continue;
        parts.push(`<circle cx="${x(at(i)).toFixed(2)}" cy="${y(value).toFixed(2)}" r="${labels.length > 60 ? 1.6 : 3}" fill="${item.color}"><title>${escape(`${labels[at(i)]}｜${item.name} ${value.toFixed(decimals + 2)}`)}</title></circle>`);
      }
    }
  }
  await writeFile(join(CHARTS, file), parts.join("\n") + "\n</svg>\n");
}

async function draw(stats: ReturnType<typeof analyze>, n: number) {
  await mkdir(CHARTS, { recursive: true });
  const all = stats.distributions[5];
  const seasons = [
    { name: "夏令最高點", color: colors.high, values: stats.dst.summer.buckets.map(row => row.high.pct) },
    { name: "夏令最低點", color: colors.low, values: stats.dst.summer.buckets.map(row => row.low.pct) },
    { name: "冬令最高點", color: colors.high, values: stats.dst.winter.buckets.map(row => row.high.pct), dashed: true },
    { name: "冬令最低點", color: colors.low, values: stats.dst.winter.buckets.map(row => row.low.pct), dashed: true },
  ];
  const nearOpen = stats.dst.relative.filter(row => inRange(row.startMinute, -120, 120));
  const yearWindows = [...new Set([
    "15:00–15:05", "15:00–15:15", "美股開盤前後各 30 分鐘", "04:00–05:00",
    ...stats.top10.either.slice(0, 3).map(bucket => bucket.time),
  ])];
  const yearColors = [colors.high, colors.fourth, colors.third, colors.low, "#ad6c1c", "#556475", "#a64982"];
  const positions = stats.buy[5].map(row => row.position);
  const returns = stats.buy[5].map(row => row.returnBp);
  await Promise.all([
    chart("01-night-distribution.svg", `夜盤最高點與最低點的五分鐘分布（${n.toLocaleString("en-US")} 晚）`,
      all.map(row => clock(row.startMinute)), [
        { name: "最高點", color: colors.high, values: all.map(row => row.high.pct) },
        { name: "最低點", color: colors.low, values: all.map(row => row.low.pct) },
        { name: "均勻基準", color: "#777", values: all.map(row => row.high.baselinePct), dashed: true },
      ], "占夜盤樣本（%）", 2),
    chart("02-dst-clock.svg", "夏令與冬令的最高點、最低點（台灣時鐘）",
      all.map(row => clock(row.startMinute)), seasons, "占各組夜盤樣本（%）", 2),
    chart("03-dst-relative.svg", "換成距離美股開盤的分鐘數後，兩季高低點何時出現？",
      nearOpen.map(row => row.startMinute > 0 ? `+${row.startMinute}` : String(row.startMinute)),
      seasons.map((item, i) => ({
        ...item, values: nearOpen.map(row => row[i < 2 ? "summer" : "winter"]?.[i % 2 === 0 ? "high" : "low"].pct ?? null),
      })), "占各組夜盤樣本（%）｜第 0 分鐘為美股開盤", 0.5, 1),
    chart("04-yearly-windows.svg", "逐年有多少晚在指定時段出現任一極值？",
      stats.yearly.map(row => `${row.year} 年`),
      yearWindows.map((name, i) => ({
        name, color: yearColors[i], values: stats.yearly.map(row => row.windows.find(win => win.name === name)!.either.pct),
      })), "占同年夜盤樣本（%）", 5),
    chart("05-buy-position.svg", "各時段最後一根分鐘行情的收盤價，平均位於夜盤區間哪裡？",
      all.map(row => clock(row.startMinute)), [
        { name: "五分鐘時段", color: colors.low, values: positions },
        { name: "十五分鐘時段", color: colors.third, values: stats.buy[15].map(row => row.position), step: 3 },
      ], "平均區間位置（0 為最低價，1 為最高價）", 0.005, 3),
    chart("06-buy-return.svg", "各時段收盤買進，持有到夜盤收盤的平均報酬",
      all.map(row => clock(row.startMinute)), [
        { name: "五分鐘時段", color: colors.low, values: returns },
        { name: "十五分鐘時段", color: colors.third, values: stats.buy[15].map(row => row.returnBp), step: 3 },
      ], "平均報酬（基點，1 基點＝0.01%，未扣成本）", 1),
  ]);
}

async function main() {
  await mkdir(RAW, { recursive: true });
  const [publicData, local] = await Promise.all([loadPublic(), loadLocal()]);
  const { lastPublicNight, tail, validation } = alignLocal(publicData, local);
  const drops = [];
  const rows: Observation[] = [];
  const lastBarByYear = new Map<string, Record<string, number>>();
  for (const night of [...publicData.nights.values(), ...tail].sort((a, b) => a.date.localeCompare(b.date))) {
    if (night.source === "public") {
      const year = night.date.slice(0, 4);
      const counts = lastBarByYear.get(year) ?? {};
      const end = night.bars.length ? clock(night.bars.length - 1) : "noRealBars";
      counts[end] = (counts[end] ?? 0) + 1;
      lastBarByYear.set(year, counts);
    }
    const reason = rejection(night);
    if (reason) {
      drops.push({ date: night.date, source: night.source, reason, bars: countBars(night.bars), first: night.bars.find(Boolean)?.minute ?? null, last: night.bars.length ? night.bars.length - 1 : null });
      continue;
    }
    rows.push(observe(night, publicData.dayCloses.get(night.date)));
  }
  const stats = analyze(rows);
  const results = {
    source: SOURCE,
    n: rows.length,
    firstNight: rows[0].date,
    lastNight: rows.at(-1)!.date,
    publicN: rows.filter(row => row.source === "public").length,
    lastPublicNight, lastPublicTimestamp: publicData.lastNightTimestamp,
    appendedDates: rows.filter(row => row.source === "local").map(row => row.date),
    session: {
      firstBarStart: "15:00", lastBarStart: "04:59", minutes: MINUTES, minBars: MIN_BARS,
      publicFirstNightWith0459: FIRST_NIGHT_WITH_0459, previousPublicLastBarStart: "04:58",
    },
    drops, excludedBars: { ...publicData.excluded, localStub0500: local.stub0500 },
    publicLastBarByYear: Object.fromEntries(lastBarByYear),
    validation, ...stats,
  };
  await draw(stats, rows.length);
  await writeFile(join(DATA, "results.json"), JSON.stringify(results, null, 2) + "\n");
  console.log(`[night-hl] ${results.firstNight} ～ ${results.lastNight}，${results.n} 晚，排除 ${drops.length} 晚，接續 ${results.appendedDates.length} 晚`);
  console.log(`[night-hl] 重疊 ${validation.n} 晚，高點 ${validation.countHigh}/${validation.n}，低點 ${validation.countLow}/${validation.n}，最大 OHLC 價差 ${validation.maxAbsOhlcDiff} 點`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
