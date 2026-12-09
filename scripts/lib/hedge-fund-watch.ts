const DAY = 86_400_000;
const US_TIME = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export const COT_CONTRACTS = {
  ES: { code: "13874A", name: "標普 500", aliases: ["E-MINI S&P 500 STOCK INDEX", "E-MINI S&P 500"] },
  NQ: { code: "209742", name: "那斯達克 100", aliases: ["NASDAQ-100 STOCK INDEX (MINI)", "NASDAQ MINI"] },
  VIX: { code: "1170E1", name: "VIX", aliases: ["VIX FUTURES"] },
};
export type Contract = keyof typeof COT_CONTRACTS;
export const CONTRACTS = Object.keys(COT_CONTRACTS) as Contract[];
export const COT_ZONES = {
  levelLow: "極端偏空", levelHigh: "極端偏多", changeLow: "四週驟降", changeHigh: "四週驟升",
};
type CotFlag = keyof typeof COT_ZONES;

export function shiftDay(day: string, n: number): string {
  return new Date(Date.parse(day) + n * DAY).toISOString().slice(0, 10);
}

export function yearsBefore(day: string, n: number): string {
  const suffix = day.slice(4);
  return `${Number(day.slice(0, 4)) - n}${suffix === "-02-29" ? "-02-28" : suffix}`;
}

const weekday = (day: string) => new Date(day).getUTCDay();
const nthWeekday = (year: number, month: string, dow: number, nth: number) => {
  const first = `${year}-${month}-01`;
  return shiftDay(first, (dow - weekday(first) + 7) % 7 + (nth - 1) * 7);
};
const observed = (day: string) => shiftDay(day, weekday(day) === 6 ? -1 : weekday(day) === 0 ? 1 : 0);

// Gregorian Easter computus. NYSE closes on the Friday before Easter.
function goodFriday(year: number): string {
  const lunar = year % 19;
  const century = Math.floor(year / 100);
  const leap = year % 100;
  const corrected = (19 * lunar + century - Math.floor(century / 4)
    - Math.floor((century - Math.floor((century + 8) / 25) + 1) / 3) + 15) % 30;
  const offset = (32 + 2 * (century % 4) + 2 * Math.floor(leap / 4) - corrected - leap % 4) % 7;
  const correction = Math.floor((lunar + 11 * corrected + 22 * offset) / 451);
  return shiftDay(`${year}-03-22`, corrected + offset - 7 * correction - 2);
}

function usHolidays(year: number): Set<string> {
  const newYear = `${year}-01-01`;
  const june = year >= 2022 ? [observed(`${year}-06-19`)] : [];
  return new Set([
    weekday(newYear) === 6 ? newYear : observed(newYear),
    nthWeekday(year, "01", 1, 3), nthWeekday(year, "02", 1, 3), goodFriday(year),
    shiftDay(`${year}-05-31`, -((weekday(`${year}-05-31`) + 6) % 7)),
    ...june, observed(`${year}-07-04`), nthWeekday(year, "09", 1, 1),
    nthWeekday(year, "11", 4, 4), observed(`${year}-12-25`),
    "2025-01-09", // Jimmy Carter national day of mourning
  ]);
}

export function isUsSession(day: string): boolean {
  return weekday(day) >= 1 && weekday(day) <= 5 && !usHolidays(Number(day.slice(0, 4))).has(day);
}

export function usSessionOffset(day: string, offset: number): string {
  const step = Math.sign(offset);
  for (let count = 0; count < Math.abs(offset);) {
    day = shiftDay(day, step);
    if (isUsSession(day)) count++;
  }
  return day;
}

export function usClock(now: Date) {
  const [day, time] = US_TIME.format(now).split(" ");
  const year = Number(day.slice(0, 4));
  const early = [`${year}-07-03`, `${year}-12-24`, shiftDay(nthWeekday(year, "11", 4, 4), 1)].includes(day);
  const lastClose = isUsSession(day) && time >= (early ? "13:00" : "16:00") ? day : usSessionOffset(day, -1);
  return { day, time, lastClose };
}

export function quantile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const i = (sorted.length - 1) * p;
  const low = Math.floor(i);
  return sorted[low] + (sorted[Math.ceil(i)] - sorted[low]) * (i - low);
}

function ranks(reference: number[], value: number) {
  return {
    less: reference.filter((x) => x < value).length,
    equal: reference.filter((x) => x === value).length,
  };
}

// COT and FINRA rank a current observation already included in the window.
export function windowPercentile(reference: number[], value: number): number | null {
  if (reference.length < 2) return null;
  const { less, equal } = ranks(reference, value);
  return 100 * (less + (equal - 1) / 2) / (reference.length - 1);
}

export function alarmIndices(states: boolean[]): number[] {
  const alarms: number[] = [];
  let previous: boolean;
  let outside: number;
  states.forEach((inZone, i) => {
    if (inZone && previous === false && (outside === undefined || i - outside >= 5)) alarms.push(i);
    if (previous && !inZone) outside = i;
    previous = inZone;
  });
  return alarms;
}

export const WARNING_SESSIONS = 60;
const NEW_ALARM_SESSIONS = 5;
export function warningWindow(sessions: string[], alarmDate: string | null) {
  const alarmIndex = alarmDate ? sessions.indexOf(alarmDate) : -1;
  if (alarmIndex < 0) return { active: false, daysSince: null, through: null };
  const daysSince = sessions.length - 1 - alarmIndex;
  const remaining = WARNING_SESSIONS - daysSince;
  return {
    active: remaining >= 0,
    daysSince,
    through: sessions[alarmIndex + WARNING_SESSIONS] ?? usSessionOffset(sessions.at(-1), remaining),
  };
}

export interface RelativeClose { date: string; mtum: number; spy: number }
export function computeMomentum(closes: RelativeClose[]) {
  const series = closes.map(({ date, mtum, spy }) => ({ date, ratio: Math.log(mtum / spy) }));
  const returns = series.slice(5).map(({ date, ratio }, i) => ({ date, value: ratio - series[i].ratio }));
  let start = 0;
  const states = [];
  for (const [i, row] of returns.entries()) {
    if (row.date < "2014-01-01" || row.date < shiftDay(returns[0].date, 365)) continue;
    const cutoff = yearsBefore(row.date, 3);
    while (returns[start].date < cutoff) start++;
    const reference = returns.slice(start, i).map(({ value }) => value);
    const threshold = quantile(reference, .05);
    const { less, equal } = ranks(reference, row.value);
    states.push({
      date: row.date, returnPct: row.value * 100, thresholdPct: threshold * 100,
      percentile: 100 * (less + equal / 2) / reference.length, inZone: row.value <= threshold,
    });
  }
  const current = states.at(-1);
  if (!current) throw new Error("Yahoo adjusted close history is too short");
  const alarmDates = alarmIndices(states.map(({ inZone }) => inZone)).map((i) => states[i].date);
  const lastAlarm = alarmDates.at(-1) ?? null;
  const cutoff = yearsBefore(current.date, 2);
  const alarms = new Set(alarmDates);
  let lastAlarmIndex = -1;
  const sessionHistory: MomentumSession[] = [];
  for (const [i, { date }] of series.entries()) {
    if (alarms.has(date)) lastAlarmIndex = i;
    if (date >= cutoff) {
      sessionHistory.push({ date, daysSince: lastAlarmIndex < 0 ? null : i - lastAlarmIndex });
    }
  }
  return {
    ...current, ...warningWindow(series.map(({ date }) => date), lastAlarm), lastAlarm,
    alarms: alarmDates.filter((day) => day >= cutoff).reverse(),
    sessionHistory,
  };
}
export type Momentum = ReturnType<typeof computeMomentum>;

// Publication overrides in the live query lookback, from research-cot-leveraged-funds.py.
const RELEASE_OVERRIDES: Record<string, string> = {
  "2023-01-31": "2023-02-24", "2023-02-07": "2023-03-03", "2023-02-14": "2023-03-08",
  "2023-02-21": "2023-03-10", "2023-02-28": "2023-03-14", "2023-03-07": "2023-03-16",
  "2023-03-14": "2023-03-21", "2025-01-07": "2025-01-13",
  "2025-09-30": "2025-11-19", "2025-10-07": "2025-11-21", "2025-10-14": "2025-11-25",
  "2025-10-21": "2025-12-02", "2025-10-28": "2025-12-05", "2025-11-04": "2025-12-09",
  "2025-11-10": "2025-12-10", "2025-11-18": "2025-12-12", "2025-11-25": "2025-12-15",
  "2025-12-02": "2025-12-17", "2025-12-09": "2025-12-19", "2025-12-16": "2025-12-23",
  "2025-12-23": "2025-12-29", "2025-12-30": "2026-01-05",
  "2026-06-16": "2026-06-22", "2026-06-30": "2026-07-06", "2026-11-10": "2026-11-16",
};

const monday = (day: string) => shiftDay(day, -((weekday(day) + 6) % 7));

export function cotRelease(day: string): string {
  if (RELEASE_OVERRIDES[day]) return RELEASE_OVERRIDES[day];
  const friday = shiftDay(monday(day), 4);
  const release = [friday, shiftDay(day, 3)].sort().at(-1);
  const year = Number(friday.slice(0, 4));
  const fixed = [`${year}-01-01`, `${year + 1}-01-01`, `${year}-07-04`, `${year}-11-11`, `${year}-12-25`];
  if (year >= 2021) fixed.push(`${year}-06-19`);
  const holidays = [...fixed.map(observed), nthWeekday(year, "11", 4, 4)];
  return holidays.some((date) => date >= shiftDay(release, -2) && date <= release)
    ? shiftDay(monday(release), 7) : release;
}

export interface CotRow { date: string; long: number; short: number; openInterest: number }
export function cotNet({ long, short, openInterest }: CotRow): number {
  return (long - short) / openInterest;
}

export function computeCot(rows: CotRow[]) {
  const nets = rows.map(cotNet);
  const byWeek = new Map(rows.map(({ date }, i) => [monday(date), nets[i]]));
  const changes = rows.map(({ date }, i) => {
    const previous = byWeek.get(shiftDay(monday(date), -28));
    return previous === undefined ? null : nets[i] - previous;
  });
  let previous: CotFlag[] = [];
  const readings = rows.map(({ date }, i) => {
    const start = Math.max(0, i - 155);
    const netWindow = nets.slice(start, i + 1);
    const changeWindow = changes.slice(start, i + 1).filter((x): x is number => x !== null);
    const percentile = netWindow.length >= 104 ? windowPercentile(netWindow, nets[i]) : null;
    const change = changes[i];
    let changeZ: number | null = null;
    if (change !== null && changeWindow.length >= 104) {
      const mean = changeWindow.reduce((sum, x) => sum + x, 0) / changeWindow.length;
      const sd = Math.sqrt(changeWindow.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (changeWindow.length - 1));
      if (sd > 0) changeZ = (change - mean) / sd;
    }
    const zones: CotFlag[] = [];
    if (percentile !== null && percentile <= 10) zones.push("levelLow");
    if (percentile !== null && percentile >= 90) zones.push("levelHigh");
    if (changeZ !== null && changeZ <= -2) zones.push("changeLow");
    if (changeZ !== null && changeZ >= 2) zones.push("changeHigh");
    const events = zones.filter((zone) => !previous.includes(zone));
    previous = zones;
    return { date, netPct: nets[i] * 100, percentile, changePp: change === null ? null : change * 100, changeZ, zones, events };
  });
  const latest = readings.at(-1);
  if (!latest || latest.percentile === null) throw new Error("CFTC report history is too short");
  const releaseDate = cotRelease(latest.date);
  const cutoff = yearsBefore(latest.date, 3);
  return {
    ...latest, releaseDate, effectiveDate: usSessionOffset(releaseDate, 1),
    history: readings.filter(({ date, percentile }) => date >= cutoff && percentile !== null)
      .map(({ date, percentile }) => ({ date, percentile })),
  };
}

export type CotPosition = ReturnType<typeof computeCot>;
export interface FinraVolume { date: string; ratioPct: number; avg20Pct: number | null; percentile: number | null; days: number }
export interface Source<T> { value: T | null; stale: boolean }
const WATCH_STATUS = { red: "新亮燈", yellow: "警戒期", green: "平靜" } as const;
export type WatchLevel = keyof typeof WATCH_STATUS;
export const WATCH_LEVEL_LABELS = { red: "紅燈", yellow: "黃燈", green: "綠燈" } as const;
interface MomentumSession { date: string; daysSince: number | null }
interface LevelShares {
  from: string;
  through: string;
  sessions: number;
  pct: Record<WatchLevel, number>;
}
export interface WatchSnapshot {
  generatedAt: string;
  asOf: string;
  level: WatchLevel;
  status: typeof WATCH_STATUS[WatchLevel];
  lit: string[];
  incomplete: boolean;
  levelShares: LevelShares | null;
  momentum: Source<Momentum>;
  cot: Record<Contract, Source<CotPosition>>;
  finra: Source<FinraVolume>;
}

function watchLevel(daysSince: number | null, cotExtreme: boolean): WatchLevel {
  if (daysSince !== null && daysSince < NEW_ALARM_SESSIONS) return "red";
  if ((daysSince !== null && daysSince <= WARNING_SESSIONS) || cotExtreme) return "yellow";
  return "green";
}

export function computeWatchShares(
  sessions: MomentumSession[], cot: Record<Contract, CotPosition["history"]>,
): LevelShares | null {
  if (!sessions.length) return null;
  const histories = CONTRACTS.map((contract) => cot[contract].map(({ date, percentile }) => ({
    releaseDate: cotRelease(date), percentile,
  })).reverse());
  const counts = { red: 0, yellow: 0, green: 0 };
  for (const { date, daysSince } of sessions) {
    // The latest report already published that day supplies each contract's percentile.
    const readings = histories.map((history) => history.find(({ releaseDate }) => releaseDate <= date));
    if (readings.some((reading) => reading?.percentile == null)) return null;
    const extreme = readings.some(({ percentile }) => percentile <= 10 || percentile >= 90);
    counts[watchLevel(daysSince, extreme)]++;
  }
  const total = sessions.length;
  return {
    from: sessions[0].date, through: sessions.at(-1).date, sessions: total,
    pct: { red: 100 * counts.red / total, yellow: 100 * counts.yellow / total, green: 100 * counts.green / total },
  };
}

export function summarizeWatch(momentum: Source<Momentum>, cot: WatchSnapshot["cot"], session = momentum.value?.date) {
  const lit: string[] = [];
  const old = (stale: boolean) => stale ? "（沿用舊資料）" : "";
  for (const contract of CONTRACTS) {
    const source = cot[contract];
    const zone = source.value?.zones.find((flag) => flag === "levelHigh" || flag === "levelLow");
    if (zone) lit.push(`${COT_CONTRACTS[contract].name} 槓桿基金${COT_ZONES[zone]}${old(source.stale)}`);
  }
  const mtum = momentum.value;
  let daysSince = mtum?.daysSince ?? null;
  if (daysSince !== null && mtum.date < session) {
    for (let date = mtum.date; date < session;) {
      date = usSessionOffset(date, 1);
      daysSince++;
    }
  }
  const level = watchLevel(daysSince, lit.length > 0);
  if (daysSince !== null && daysSince <= WARNING_SESSIONS) {
    const reason = level === "red"
      ? `${mtum.lastAlarm.slice(5).replace("-", "/")} 新亮燈`
      : `警戒期至 ${mtum.through}`;
    lit.unshift(`MTUM/SPY ${reason}${old(momentum.stale)}`);
  }
  const incomplete = [momentum, ...Object.values(cot)].some(({ stale, value }) => stale || !value);
  return { level, status: WATCH_STATUS[level], lit, incomplete };
}
