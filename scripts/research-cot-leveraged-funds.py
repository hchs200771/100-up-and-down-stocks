#!/usr/bin/env python3
"""CFTC TFF leveraged-fund extremes versus forward index returns.

Run: python3 scripts/research-cot-leveraged-funds.py
The November 2026 research snapshot uses stdlib only, with read-through raw
caches under data/backtest/cot. Writes results.json and the Factor Lab SVGs.
"""
from bisect import bisect_right
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from html import escape
from itertools import product
from math import ceil, floor, isfinite
from pathlib import Path
from random import Random
from statistics import fmean, median, stdev
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo
import json
import time

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / "data/backtest/cot"
CHARTS = ROOT / "research/factor-lab/charts/2026-11-22-cot-leveraged-funds"
ASOF = date(2026, 11, 17)
PRICE_START = date(2006, 6, 1)
PRICE_END = date(2026, 11, 20)
REPORT_START = date(2006, 6, 13)
# The required warm-up history was first available on this date, not in 2008.
PUBLIC_HISTORY = date(2010, 12, 3)
SPLIT = date(2017, 1, 1)
CFTC = "https://publicreporting.cftc.gov/resource/gpe5-46if.json"
CFTC_ANNOUNCEMENTS = (
    "https://www.cftc.gov/MarketReports/CommitmentsofTraders/"
    "HistoricalSpecialAnnouncements/index.htm"
)
CONTRACTS = {
    "ES": ("13874A", ("E-MINI S&P 500 STOCK INDEX", "E-MINI S&P 500"), ("SPX", "TAIEX")),
    "NQ": ("209742", ("NASDAQ-100 STOCK INDEX (MINI)", "NASDAQ MINI"), ("NDX", "TAIEX")),
    "VIX": ("1170E1", ("VIX FUTURES",), ("SPX", "TAIEX")),
}
MARKETS = {"SPX": "^GSPC", "NDX": "^NDX", "TAIEX": "^TWII"}
SIGNALS = {
    "levelLow": "極端淨空", "levelHigh": "極端淨多",
    "changeLow": "淨部位驟降", "changeHigh": "淨部位驟升",
}
HORIZONS = (5, 20, 60)
WINDOW, MIN_WEEKS = 156, 104
BOOT, TAIL_BOOT, BLOCK, SEED = 1000, 20000, 13, 20261122
DAY = timedelta(days=1)
COLORS = ("#397fc3", "#cf7628", "#8057be", "#239882")

# Official catch-up dates. For the 2013 shutdown use November 8 as a
# conservative upper bound because the announcement gives only weekly targets.
PUBLICATION_OVERRIDES = {
    "2013-10-01": "2013-10-25",
    "2013-10-08": "2013-11-08", "2013-10-15": "2013-11-08",
    "2013-10-22": "2013-11-08", "2013-10-29": "2013-11-08",
    "2023-01-31": "2023-02-24", "2023-02-07": "2023-03-03",
    "2023-02-14": "2023-03-08", "2023-02-21": "2023-03-10",
    "2023-02-28": "2023-03-14", "2023-03-07": "2023-03-16",
    "2023-03-14": "2023-03-21", "2025-01-07": "2025-01-13",
    "2025-09-30": "2025-11-19", "2025-10-07": "2025-11-21",
    "2025-10-14": "2025-11-25", "2025-10-21": "2025-12-02",
    "2025-10-28": "2025-12-05", "2025-11-04": "2025-12-09",
    "2025-11-10": "2025-12-10", "2025-11-18": "2025-12-12",
    "2025-11-25": "2025-12-15", "2025-12-02": "2025-12-17",
    "2025-12-09": "2025-12-19", "2025-12-16": "2025-12-23",
    "2025-12-23": "2025-12-29", "2025-12-30": "2026-01-05",
    "2026-06-16": "2026-06-22", "2026-06-30": "2026-07-06",
    "2026-11-10": "2026-11-16",
}


def publication(report):
    override = PUBLICATION_OVERRIDES.get(report.isoformat())
    if override:
        return date.fromisoformat(override)
    if date(2018, 12, 24) <= report <= date(2019, 3, 5):
        week = (report - date(2018, 12, 24)).days // 7
        # February 1, then Tuesday and Friday until caught up (CFTC 7864-19).
        catchup = date(2019, 2, 1) + timedelta(days=7 * (week // 2) + 4 * (week % 2))
        return max(catchup, report + 3 * DAY)
    friday = report + (4 - report.weekday()) * DAY
    release = max(friday, report + 3 * DAY)
    thanksgiving = date(friday.year, 11, 1)
    thanksgiving += ((3 - thanksgiving.weekday()) % 7 + 21) * DAY
    fixed = (date(friday.year, 1, 1), date(friday.year + 1, 1, 1),
             date(friday.year, 7, 4), date(friday.year, 11, 11),
             date(friday.year, 12, 25))
    if friday.year >= 2021:
        fixed += (date(friday.year, 6, 19),)
    observed = [d + {5: -1, 6: 1}.get(d.weekday(), 0) * DAY for d in fixed]
    if any(release - 2 * DAY <= d <= release for d in (*observed, thanksgiving)):
        return release + (7 - release.weekday()) * DAY
    return release


def write_json(path, payload):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False) + "\n")
    temporary.replace(path)


def cached(filename, urls, parse):
    path = CACHE / filename
    if path.exists():
        record = json.loads(path.read_text())
        return parse(record["response"]), {"url": record["url"], "cache": str(path.relative_to(ROOT))}
    errors = []
    for attempt in range(2):
        for url in urls:
            try:
                request = Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
                with urlopen(request, timeout=25) as response:
                    payload = json.load(response)
                data = parse(payload)
            except (OSError, ValueError, KeyError, IndexError, TypeError) as error:
                errors.append(f"{url}: {error}")
                continue
            write_json(path, {"url": url, "response": payload})
            print(f"Cached {filename}", flush=True)
            return data, {"url": url, "cache": str(path.relative_to(ROOT))}
        if attempt == 0:
            time.sleep(2)
    raise RuntimeError("\n".join(errors))


def get_contract(contract):
    expected_code, aliases, _ = CONTRACTS[contract]
    exchange = "CBOE FUTURES EXCHANGE" if contract == "VIX" else "CHICAGO MERCANTILE EXCHANGE"
    names = tuple(f"{alias} - {exchange}" for alias in aliases)
    name_clause = ", ".join(f"'{name}'" for name in names)
    date_field = "report_date_as_yyyy_mm_dd"
    where = (f"market_and_exchange_names in ({name_clause}) AND "
             f"{date_field} between '{REPORT_START}T00:00:00' and '{ASOF}T00:00:00'")
    fields = (date_field, "market_and_exchange_names", "cftc_contract_market_code",
              "lev_money_positions_long", "lev_money_positions_short", "open_interest_all")
    limit = 3000  # One row per contract/report date; comfortably above ~1,070 rows.
    query = urlencode({"$where": where, "$select": ",".join(fields),
                       "$order": f"{date_field} ASC, cftc_contract_market_code ASC", "$limit": limit})

    def parse(payload):
        if not isinstance(payload, list) or not 1000 <= len(payload) < limit:
            raise ValueError("Missing or possibly truncated TFF rows")
        rows = []
        for item in payload:
            day, name, code, long, short, oi = (item[field] for field in fields)
            long, short, oi = int(long), int(short), int(oi)
            if name not in names or code != expected_code or not 0 <= min(long, short) <= max(long, short) <= oi or oi == 0:
                raise ValueError(f"Unexpected contract row {item}")
            rows.append({"date": date.fromisoformat(day[:10]), "name": name, "code": code,
                         "long": long, "short": short, "openInterest": oi, "net": (long - short) / oi})
        first = date(2006, 8, 29) if contract == "VIX" else REPORT_START
        dates = [row["date"] for row in rows]
        if dates != sorted(set(dates)) or dates[0] != first or dates[-1] != ASOF:
            raise ValueError(f"Missing endpoints, duplicate dates or out-of-order {contract} series")
        if {row["name"] for row in rows} != set(names):
            raise ValueError(f"Missing name segment in {contract}")
        return rows

    return cached(f"cftc-{contract}-{ASOF}.json", [f"{CFTC}?{query}"], parse)


def get_prices(market):
    def epoch(day):
        return int(datetime.combine(day, datetime.min.time(), timezone.utc).timestamp())

    def parse(payload):
        chart = payload["chart"]
        if chart["error"] is not None:
            raise ValueError(str(chart["error"]))
        series = chart["result"][0]
        meta = series["meta"]
        if meta["dataGranularity"] != "1d" or meta["symbol"] != MARKETS[market]:
            raise ValueError("Unexpected Yahoo symbol or granularity")
        tz = ZoneInfo(meta["exchangeTimezoneName"])
        closes = {}
        stamps, values = series["timestamp"], series["indicators"]["quote"][0]["close"]
        if len(stamps) != len(values):
            raise ValueError("Mismatched Yahoo timestamps and closes")
        for stamp, close in zip(stamps, values):
            day = datetime.fromtimestamp(stamp, tz).date()
            if day in closes or (close is not None and (not isfinite(close) or close <= 0)):
                raise ValueError(f"Invalid Yahoo close on {day}")
            closes[day] = close
        if min(closes) != PRICE_START or max(closes) != PRICE_END or len(closes) < 4900:
            raise ValueError("Incomplete daily Yahoo series")
        if market != "TAIEX" and None in closes.values():
            raise ValueError("Missing US daily close")
        return closes

    query = urlencode({"interval": "1d", "period1": epoch(PRICE_START), "period2": epoch(PRICE_END + DAY)})
    urls = [f"https://{host}.finance.yahoo.com/v8/finance/chart/{quote(MARKETS[market])}?{query}"
            for host in ("query1", "query2")]
    return cached(f"yahoo-{market}-{PRICE_END}.json", urls, parse)


def crosscheck_taiex(yahoo):
    query = urlencode({"dataset": "TaiwanStockPrice", "data_id": "TAIEX",
                       "start_date": PRICE_START, "end_date": PRICE_END})
    url = f"https://api.finmindtrade.com/api/v4/data?{query}"

    def parse(payload):
        if payload["status"] != 200:
            raise ValueError(payload["msg"])
        rows = payload["data"]
        prices = {date.fromisoformat(row["date"]): float(row["close"]) for row in rows}
        if (len(prices) != len(rows) or len(prices) < 4900 or min(prices) != PRICE_START
                or max(prices) != PRICE_END or any(not isfinite(v) or v <= 0 for v in prices.values())):
            raise ValueError("Incomplete FinMind daily series")
        return prices

    finmind, source = cached(f"finmind-TAIEX-{PRICE_END}.json", [url], parse)
    yahoo_valid = {day: value for day, value in yahoo.items() if value is not None}
    common = yahoo_valid.keys() & finmind.keys()
    largest_diff = max(abs(yahoo_valid[day] - finmind[day]) for day in common)
    if largest_diff > 0.02:
        raise ValueError(f"Yahoo/FinMind close discrepancy of {largest_diff:.4f} index points")
    source.update({"matchingDates": len(common), "maxAbsoluteDifferenceIndexPoints": largest_diff,
                   "finmindFills": sorted(finmind.keys() - yahoo_valid.keys()),
                   "yahooOnlyRemoved": sorted(yahoo_valid.keys() - finmind.keys()),
                   "yahooNullNonTradingDates": sorted(yahoo.keys() - yahoo_valid.keys() - finmind.keys())})
    return {day: yahoo_valid.get(day, close) for day, close in finmind.items()}, source


def signals(rows):
    net = [row["net"] for row in rows]
    weeks = [row["date"] - row["date"].weekday() * DAY for row in rows]
    by_week = dict(zip(weeks, net))
    changes = [value - by_week[week - 28 * DAY] if week - 28 * DAY in by_week else None
               for week, value in zip(weeks, net)]
    previous = set()
    for i, row in enumerate(rows):
        window = net[max(0, i - WINDOW + 1):i + 1]
        delta = changes[i]
        delta_window = [value for value in changes[max(0, i - WINDOW + 1):i + 1] if value is not None]
        percentile, z = None, None
        if len(window) >= MIN_WEEKS:
            # Average rank for ties, scaled from 0 (lowest) to 100 (highest).
            less = sum(value < net[i] for value in window)
            equal = sum(value == net[i] for value in window)
            percentile = 100 * (less + (equal - 1) / 2) / (len(window) - 1)
        if delta is not None and len(delta_window) >= MIN_WEEKS:
            sd = stdev(delta_window)
            z = (delta - fmean(delta_window)) / sd if sd else None
        flags = (percentile is not None and percentile <= 10,
                 percentile is not None and percentile >= 90,
                 z is not None and z <= -2, z is not None and z >= 2)
        zones = {signal for signal, active in zip(SIGNALS, flags) if active}
        release = publication(row["date"])
        row.update({"releaseCutoff": release, "percentile": percentile, "change4Weeks": delta,
                    "changeZ": z, "zones": sorted(zones), "events": sorted(zones - previous),
                    "historyPublic": release >= PUBLIC_HISTORY})
        previous = zones


def opportunities(rows, prices, horizon, signal):
    dates = sorted(prices)
    values = []
    for row in rows:
        metric = "percentile" if signal.startswith("level") else "changeZ"
        if not row["historyPublic"] or row[metric] is None:
            continue
        i = bisect_right(dates, row["releaseCutoff"])
        if i + horizon >= len(dates):
            continue
        entry, exit = dates[i], dates[i + horizon]
        ret = 100 * (prices[exit] / prices[entry] - 1)
        values.append((row["date"], entry, exit, ret, signal in row["events"]))
    return values


def quantile(ordered, probability):
    pos = (len(ordered) - 1) * probability
    low = floor(pos)
    return ordered[low] + (ordered[ceil(pos)] - ordered[low]) * (pos - low)


def bootstrap(values, event_flags, replicates):
    """Jointly resample signal and baseline in circular blocks of report weeks."""
    n = len(values)
    rng = Random(SEED)
    block = min(BLOCK, n)

    pairs = list(zip(values, event_flags)) * 2

    def totals(length):
        blocks = []
        for start in range(n):
            segment = pairs[start:start + length]
            blocks.append((sum(v for v, _ in segment), sum(v for v, hit in segment if hit),
                           sum(hit for _, hit in segment)))
        return blocks

    complete, remainder = divmod(n, block)
    blocks = totals(block)
    pools = [blocks] * complete
    if remainder:
        pools.append(totals(remainder))
    means, differences = [], []
    for _ in range(replicates):
        draw = [rng.choice(pool) for pool in pools]
        hits = sum(hit for _, _, hit in draw)
        if hits:
            avg = sum(v for _, v, _ in draw) / hits
            means.append(avg)
            differences.append(avg - sum(v for v, _, _ in draw) / n)
    return sorted(means), sorted(differences)


def centered_p(excess, draws):
    return (1 + sum(abs(x - excess) >= abs(excess) for x in draws)) / (1 + len(draws))


def statistics(opps, refine_tail=False):
    if not opps:
        return {"n": 0, "baselineN": 0}
    values = [r[3] for r in opps]
    flags = [r[4] for r in opps]
    events = [v for v, hit in zip(values, flags) if hit]
    baseline = fmean(values)
    result = {"n": len(events), "baselineN": len(values), "baselineMeanPct": baseline,
              "baselineMedianPct": median(values),
              "baselineWinRatePct": 100 * sum(v > 0 for v in values) / len(values),
              "firstReport": opps[0][0], "lastReport": opps[-1][0],
              "firstEntry": opps[0][1], "lastEntry": opps[-1][1],
              "distinctEntryDates": len({r[1] for r in opps})}
    if not events:
        return result
    average = fmean(events)
    excess = average - baseline
    means, diffs = bootstrap(values, flags, BOOT)
    p = centered_p(excess, diffs)
    # At 1,000 draws even the minimum attainable p is above 0.05/72.
    # Refine the tail where the initial estimate is close to that threshold.
    p_draws = len(diffs)
    if refine_tail and p <= .01:
        _, tail = bootstrap(values, flags, TAIL_BOOT)
        p, p_draws = centered_p(excess, tail), len(tail)
    error = stdev(diffs) if len(diffs) > 1 else 0
    result.update({"meanPct": average, "medianPct": median(events),
                   "winRatePct": 100 * sum(v > 0 for v in events) / len(events),
                   "excessPp": excess, "tStatExcess": excess / error if error else None,
                   "meanCI95Pct": [quantile(means, p) for p in (.025, .975)] if means else None,
                   "excessCI95Pp": [quantile(diffs, p) for p in (.025, .975)] if diffs else None,
                   "bootstrapValidDraws": len(diffs),
                   "bootstrapP": p, "bootstrapPValidDraws": p_draws,
                   "events": [{"report": r[0], "entry": r[1], "exit": r[2], "returnPct": r[3]}
                              for r in opps if r[4]]})
    return result


def tables(positions, prices):
    results = []
    for contract, (_, _, markets) in CONTRACTS.items():
        for market, horizon, signal in product(markets, HORIZONS, SIGNALS):
            opps = opportunities(positions[contract], prices[market], horizon, signal)
            periods = {"full": opps, "2008–2016": [r for r in opps if date(2008, 1, 1) <= r[0] < SPLIT],
                       "2017–ASOF": [r for r in opps if r[0] >= SPLIT]}
            stats = {period: statistics(weeks, refine_tail=period == "full")
                     for period, weeks in periods.items()}
            full = stats["full"]
            low, high = full["excessCI95Pp"]
            a, b = (stats[k].get("excessPp", 0) for k in ("2008–2016", "2017–ASOF"))
            consistent = (a > 0 and b > 0 and low > 0) or (a < 0 and b < 0 and high < 0)
            results.append({"contract": contract, "market": market, "days": horizon, "signal": signal,
                            "periods": stats, "consistent": consistent})
    for row in results:
        adjusted = min(1, row["periods"]["full"]["bootstrapP"] * len(results))
        row.update({"bonferroniP": adjusted, "survives": row["consistent"] and adjusted < .05})
    return results


def strategy_checks(results, prices):
    checks = []
    for row in results:
        if not row["survives"]:
            continue
        # Use the early period for direction, then check the late period only.
        # The selection of the signal itself has seen both periods.
        early = row["periods"]["2008–2016"]
        late = row["periods"]["2017–ASOF"]
        direction = 1 if early["excessPp"] > 0 else -1
        market = prices[row["market"]]
        trades = []
        for event in sorted(late["events"], key=lambda item: (item["entry"], item["report"])):
            if trades and event["entry"] < trades[-1]["exit"]:
                continue
            trades.append(event)
        start, end = late["firstEntry"], max(event["exit"] for event in late["events"])
        equity = 1.0
        for trade in trades:
            equity *= 1 + direction * trade["returnPct"] / 100
        checks.append({key: row[key] for key in ("contract", "market", "days", "signal", "survives")} |
                      {"side": "long" if direction == 1 else "short", "start": start, "end": end,
                       "trades": len(trades), "grossCompoundPct": 100 * (equity - 1),
                       "indexBuyHoldPct": 100 * (market[end] / market[start] - 1)})
    return checks


def svg(width, height, title):
    return [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" '
            f'font-family="system-ui,sans-serif" font-size="13" fill="currentColor" role="img">'
            f'<title>{escape(title)}</title>', label(width / 2, 29, title, align="middle", size=20)]


def label(x, y, value, align="start", size=13, color="currentColor"):
    return (f'<text x="{x:.1f}" y="{y:.1f}" text-anchor="{align}" font-size="{size}" '
            f'fill="{color}">{escape(str(value))}</text>')


def line(x1, y1, x2, y2, color="currentColor", opacity=1, width=1):
    return (f'<line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" '
            f'stroke="{color}" opacity="{opacity}" stroke-width="{width}"/>')


def dot(x, y, color, radius=3):
    return f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{radius}" fill="{color}"/>'


def save_svg(elements, filename):
    (CHARTS / filename).write_text("\n".join([*elements, "</svg>", ""]))


def history_chart(positions, spx):
    title = "CFTC 槓桿基金期貨部位與標普 500 指數"
    width, height = 1040, 875
    elements = svg(width, height, title)
    elements.append(label(width / 2, 50, "週報觀察日｜早期部位由 CFTC 事後補登｜灰線為完整歷史首次公開",
                          align="middle"))
    left, right = 135, 1005
    start, end = REPORT_START, ASOF

    def x(day):
        return left + (right - left) * (day - start).days / (end - start).days

    spx_days = sorted(spx)
    indices = [(row["date"], spx[spx_days[bisect_right(spx_days, row["date"]) - 1]])
               for row in positions["ES"]]
    panels = [("標普 500（點）", [(indices, COLORS[2])], [1000, 3000, 5000, 7000])]
    for contract, rows in positions.items():
        net = [(r["date"], 100 * r["net"]) for r in rows]
        percentile = [(r["date"], r["percentile"]) for r in rows if r["percentile"] is not None]
        lo = 20 * floor(min(v for _, v in net) / 20)
        hi = 20 * ceil(max(v for _, v in net) / 20)
        panels.extend([(f"{contract} 淨部位（%）", [(net, COLORS[0])], list(range(lo, hi + 1, 20))),
                       (f"{contract} 百分位", [(percentile, COLORS[1])], [0, 10, 50, 90, 100])])

    for i, (heading, series, ticks) in enumerate(panels):
        top, bottom = 70 + i * 110, 160 + i * 110
        low = min(ticks[0], *(v for rows, _ in series for _, v in rows))
        high = max(ticks[-1], *(v for rows, _ in series for _, v in rows))

        def y(value):
            return bottom - (bottom - top) * (value - low) / (high - low)

        elements.append(label(10, (top + bottom) / 2, heading))
        for tick in ticks:
            elements.extend([line(left, y(tick), right, y(tick), opacity=.16),
                             label(left - 7, y(tick) + 4, tick, align="end", size=10)])
        elements.append(line(x(PUBLIC_HISTORY), top, x(PUBLIC_HISTORY), bottom, opacity=.5))
        for year in range(2008, 2027, 2):
            at = x(date(year, 1, 1))
            elements.append(line(at, top, at, bottom, opacity=.1))
            if i == len(panels) - 1:
                elements.append(label(at, bottom + 22, year, align="middle"))
        for rows, color in series:
            points = " ".join(f"{x(d):.1f},{y(v):.1f}" for d, v in rows)
            elements.append(f'<polyline points="{points}" fill="none" stroke="{color}" stroke-width="1.3"/>')
    save_svg(elements, "01-position-history.svg")


def excess_chart(rows, contract):
    title = f"{contract} 訊號之後的超額報酬"
    width, height = 1040, 480
    elements = svg(width, height, title)
    elements.append(label(width / 2, 52, "平均報酬減去同期所有合格週的平均｜線段為 95% 信賴區間｜單位為百分點",
                          align="middle"))
    limits = [abs(v) for r in rows for v in r["periods"]["full"]["excessCI95Pp"]]
    bound = max(2, 2 * ceil(max(limits) / 2))
    left, panel_width = 174, 286
    for j, horizon in enumerate(HORIZONS):
        center = left + (j + .5) * panel_width
        scale = 110 / bound
        elements.append(label(center, 84, f"{horizon} 個交易日", align="middle", size=15))
        for tick in (-bound, -bound / 2, 0, bound / 2, bound):
            x = center + tick * scale
            elements.extend([line(x, 100, x, 424, opacity=.35 if tick == 0 else .12),
                             label(x, 445, f"{tick:g}", align="middle", size=11)])
        for i, (market, signal) in enumerate(product(CONTRACTS[contract][2], SIGNALS)):
            y = 129 + i * 36 + (20 if i >= 4 else 0)
            if j == 0:
                elements.append(label(12, y + 5, f"{market} · {SIGNALS[signal]}"))
            stats = next(r["periods"]["full"] for r in rows
                         if (r["market"], r["signal"], r["days"]) == (market, signal, horizon))
            lo, hi = (center + v * scale for v in stats["excessCI95Pp"])
            color = COLORS[list(SIGNALS).index(signal)]
            point = center + stats["excessPp"] * scale
            elements.extend([line(lo, y, hi, y, color, width=2), line(lo, y - 5, lo, y + 5, color),
                             line(hi, y - 5, hi, y + 5, color), dot(point, y, color, 4),
                             label(center + 120, y + 4, f'{stats["n"]} 次', size=10)])
    save_svg(elements, f"0{list(CONTRACTS).index(contract) + 2}-{contract.lower()}-excess.svg")


def split_chart(rows):
    title = "前後兩段的平均超額報酬"
    width, height = 1040, 860
    elements = svg(width, height, title)
    elements.extend([label(width / 2, 52, "前段窗口為 2008–2016 年，實際自 2010 年 12 月起｜後段自 2017 年起",
                           align="middle"),
                     dot(310, 76, COLORS[0], 4), label(324, 80, "前段"),
                     dot(420, 76, COLORS[1], 4), label(434, 80, "後段"),
                     label(530, 80, "＊前後同方向，且全期 95% 區間未跨 0")])
    periods = ("2008–2016", "2017–ASOF")
    bound = max(2, 2 * ceil(max(abs(row["periods"][p]["excessPp"])
                                for row in rows for p in periods) / 2))
    for j, (contract, market) in enumerate((c, m) for c in CONTRACTS for m in CONTRACTS[c][2]):
        x0, y0 = 10 + j % 2 * 515, 100 + j // 2 * 252
        center, halfwidth = x0 + 315, 162
        scale = halfwidth / bound
        elements.append(label(x0 + 10, y0 + 17, f"{contract} → {market}", size=15))
        for tick in (-bound, -bound / 2, 0, bound / 2, bound):
            x = center + tick * scale
            elements.extend([line(x, y0 + 24, x, y0 + 219, opacity=.35 if tick == 0 else .12),
                             label(x, y0 + 234, f"{tick:g}", align="middle", size=11)])
        for i, (horizon, signal) in enumerate(product(HORIZONS, SIGNALS)):
            row = next(r for r in rows if (r["contract"], r["market"], r["days"], r["signal"])
                       == (contract, market, horizon, signal))
            y = y0 + 35 + i * 16
            star = " ＊" if row["consistent"] else ""
            elements.append(label(x0 + 10, y + 4, f"{horizon} 日 · {SIGNALS[signal]}{star}", size=11))
            a, b = (center + row["periods"][p]["excessPp"] * scale for p in periods)
            elements.extend([line(a, y - 2, b, y + 2, opacity=.4), dot(a, y - 2, COLORS[0]),
                             dot(b, y + 2, COLORS[1])])
    elements.append(label(width / 2, height - 8, "平均報酬差（百分點）", align="middle"))
    save_svg(elements, "05-period-split.svg")


def date_json(value):
    if isinstance(value, date):
        return value.isoformat()
    raise TypeError(f"Unexpected JSON type {type(value)}")


def main():
    CACHE.mkdir(parents=True, exist_ok=True)
    CHARTS.mkdir(parents=True, exist_ok=True)
    positions, prices, sources = {}, {}, {"contracts": {}, "prices": {}}
    with ThreadPoolExecutor(max_workers=7) as pool:
        position_jobs = {k: pool.submit(get_contract, k) for k in CONTRACTS}
        price_jobs = {k: pool.submit(get_prices, k) for k in MARKETS}
        for key, future in position_jobs.items():
            positions[key], sources["contracts"][key] = future.result()
            signals(positions[key])
        for key, future in price_jobs.items():
            prices[key], sources["prices"][key] = future.result()
    prices["TAIEX"], sources["finmindCrossCheck"] = crosscheck_taiex(prices["TAIEX"])
    asof = max(rows[-1]["date"] for rows in positions.values())
    contract_info = {}
    for contract, rows in positions.items():
        names = {}
        for name in dict.fromkeys(row["name"] for row in rows):
            segment = [row for row in rows if row["name"] == name]
            names[name] = {"code": segment[0]["code"], "first": segment[0]["date"],
                           "last": segment[-1]["date"], "n": len(segment)}
        contract_info[contract] = {"reports": len(rows), "names": names,
                                   "netShortWeekPct": 100 * sum(r["net"] < 0 for r in rows) / len(rows),
                                   "latest": rows[-1], "dateGapsOver10Days": [
                                       [a["date"], b["date"]] for a, b in zip(rows, rows[1:])
                                       if (b["date"] - a["date"]).days > 10]}
    results = tables(positions, prices)
    document = {
        "asof": asof, "priceStart": PRICE_START, "priceEnd": PRICE_END,
        "sources": sources, "contracts": contract_info, "units": {
            "net": "fraction of open interest", "percentile": "rank on 0–100 scale",
            "returnPct": "percent", "excessPp": "percentage points"},
        "method": {
            "windowReports": WINDOW, "minimumReportsForLevelOrValidChanges": MIN_WEEKS,
            "signals": SIGNALS, "horizonsTradingDays": HORIZONS,
            "change": "Net minus net in the ISO week four calendar weeks earlier, when available. "
                      "Sample-standard-deviation z-score over valid changes in the trailing report window.",
            "publication": "First market close strictly after release cutoff. Normally report date +3 calendar days, "
                           "no earlier than Friday for Monday reports; known and estimated delays applied.",
            "publicationOverrides": PUBLICATION_OVERRIDES, "publicHistoryAvailableFrom": PUBLIC_HISTORY,
            "publicationSources": [CFTC_ANNOUNCEMENTS, "https://www.cftc.gov/PressRoom/PressReleases/5943-10",
                                   "https://www.cftc.gov/PressRoom/PressReleases/6745-13",
                                   "https://www.cftc.gov/PressRoom/PressReleases/7864-19",
                                   "https://www.cftc.gov/PressRoom/PressReleases/9147-25",
                                   "https://www.cftc.gov/MarketReports/CommitmentsofTraders/ReleaseSchedule/index.htm"],
            "baseline": "All eligible weekly observations for the same contract, market, horizon and metric, "
                        "including event weeks. Backlogs or market closures can give two reports the same entry date.",
            "periods": "Split on report date, with complete exits allowed beyond the period boundary. "
                       "Publication filter excludes all entries before the warm-up data became public.",
            "bootstrap": {"replicates": BOOT, "blockReportWeeks": BLOCK, "seed": SEED,
                          "tStatExcess": "Excess divided by the bootstrap standard error of excess",
                          "pDefinition": "Two-sided centered bootstrap, with a plus-one correction",
                          "pTailReplicates": TAIL_BOOT, "pTailRefinementThreshold": .01},
            "fullSampleTests": len(results), "splitEstimates": 2 * len(results),
            "bonferroniAlpha": .05 / len(results),
            "consistentDefinition": "Both split excess means have the same sign as the full-sample excess CI.",
            "survivesDefinition": "Consistent, with centered-bootstrap Bonferroni-adjusted p < 0.05.",
        },
        "tables": results,
        "strategyChecks": strategy_checks(results, prices),
    }
    write_json(CACHE / "results.json", json.loads(json.dumps(document, default=date_json)))
    history_chart(positions, prices["SPX"])
    for contract in CONTRACTS:
        excess_chart([r for r in results if r["contract"] == contract], contract)
    split_chart(results)
    print(f"COT as of {asof} · {len(results)} tests · "
          f"{sum(r['consistent'] for r in results)} consistent · "
          f"{sum(r['survives'] for r in results)} after Bonferroni")


if __name__ == "__main__":
    main()
