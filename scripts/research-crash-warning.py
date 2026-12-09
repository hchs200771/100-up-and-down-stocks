#!/usr/bin/env python3
"""Build the crash-warning results and SVGs, using only the Python standard library.

Run: python3 scripts/research-crash-warning.py [--offline]
The frozen snapshot reads existing COT files without modifying them.
"""
from argparse import ArgumentParser
from bisect import bisect_left, bisect_right
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
from io import BytesIO
from math import isfinite, log, prod
from pathlib import Path
from random import Random
from statistics import fmean
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen
from zipfile import ZipFile
from zoneinfo import ZoneInfo
import importlib.util
import json

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / "data/backtest/crash-warning"
CHARTS = ROOT / "research/factor-lab/charts/2026-11-22-crash-warning"
START, SPLIT, ASOF = date(2005, 1, 1), date(2016, 1, 1), date(2026, 11, 22)
LAST_CLOSE = date(2026, 11, 20)
DAY = timedelta(days=1)
DRAWS, SEED, MIN_GAP = 2000, 20261122, 6
MOM_URL = ("https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/ftp/"
           "F-F_Momentum_Factor_daily_CSV.zip")
LABELS = {
    "UMD5": "UMD 5 日", "UMD20": "UMD 20 日", "MTUM": "MTUM／SPY 5 日",
    "ES_long": "ES 偏多", "ES_short": "ES 偏空",
    "NQ_long": "NQ 偏多", "NQ_short": "NQ 偏空", "VIX_short": "VIX 偏空",
}
MARKETS = {"SPX": "標普 500", "TAIEX": "台灣加權"}
TEST_KEYS = ("hit20", "hit60", "prePeak20", "prePeak60", "precision60")
PERIODS = {"all": (START, ASOF), "2005–2015": (START, SPLIT - DAY),
           "2016–ASOF": (SPLIT, ASOF)}
COLORS = ("#397fc3", "#8057be", "#239882", "#cf7628", "#be5d80",
          "#386c99", "#94702e", "#8c65ad")


def load_cot_module():
    spec = importlib.util.spec_from_file_location(
        "cot_leveraged_funds", ROOT / "scripts/research-cot-leveraged-funds.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


COT = load_cot_module()


def snapshot(name, urls, parse, offline):
    path = CACHE / name
    if path.exists():
        data = path.read_bytes()
        source = urls[0]
        if name.endswith(".json"):
            source, response = json.loads(data)
        else:
            response = data
        rows = parse(response)
    elif offline:
        raise FileNotFoundError(path)
    else:
        errors = []
        for url in urls:
            try:
                request = Request(url, headers={"User-Agent": "Mozilla/5.0"})
                with urlopen(request, timeout=30) as response:
                    data = response.read()
                if name.endswith(".json"):
                    response = json.loads(data)
                    data = json.dumps([url, response], separators=(",", ":")).encode()
                else:
                    response = data
                rows = parse(response)
            except (OSError, ValueError, KeyError, IndexError, TypeError) as err:
                errors.append(f"{url}: {err}")
                continue
            path.write_bytes(data)
            source = url
            break
        else:
            raise RuntimeError("\n".join(errors))
    return rows, {"url": source, "cache": str(path.relative_to(ROOT)),
                  "sha256": sha256(data).hexdigest(), "first": min(rows),
                  "last": max(rows), "rows": len(rows)}


def yahoo(symbol, first, adjusted, offline):
    def epoch(day):
        return int(datetime.combine(day, datetime.min.time(), timezone.utc).timestamp())

    def parse(payload):
        chart = payload["chart"]["result"][0]
        meta, indicators = chart["meta"], chart["indicators"]
        if meta["symbol"] != symbol or meta["dataGranularity"] != "1d":
            raise ValueError(f"Unexpected Yahoo metadata for {symbol}")
        stamps = chart["timestamp"]
        closes = indicators["adjclose"][0]["adjclose"] if adjusted else indicators["quote"][0]["close"]
        tz = ZoneInfo(meta["exchangeTimezoneName"])
        dates = [datetime.fromtimestamp(t, tz).date() for t in stamps]
        if (len(dates) != len(closes) or dates != sorted(set(dates))
                or not first <= dates[0] <= first + 7 * DAY or dates[-1] != LAST_CLOSE):
            raise ValueError(f"Incomplete or unsorted Yahoo series for {symbol}")
        return {d: v for d, v in zip(dates, closes)
                if v is not None or symbol == "^TWII"}

    query = urlencode({"interval": "1d", "period1": epoch(first), "period2": epoch(ASOF + DAY)})
    urls = [f"https://{host}.finance.yahoo.com/v8/finance/chart/{quote(symbol)}?{query}"
            for host in ("query1", "query2")]
    return snapshot(f"yahoo-{symbol.lstrip('^')}-{ASOF}.json", urls, parse, offline)


def taiwan_calendar(offline):
    # The existing FinMind snapshot begins on June 1, 2006.
    end = COT.PRICE_START - DAY
    query = urlencode({"dataset": "TaiwanStockPrice", "data_id": "TAIEX",
                       "start_date": START, "end_date": end})

    def parse(payload):
        rows = {date.fromisoformat(r["date"]): float(r["close"]) for r in payload["data"]}
        if payload["status"] != 200 or len(rows) != len(payload["data"]) or (
                min(rows), max(rows)) != (date(2005, 1, 3), date(2006, 5, 30)):
            raise ValueError("Incomplete early FinMind TAIEX calendar")
        return rows

    early, source = snapshot(f"finmind-TAIEX-{end}.json",
                             [f"https://api.finmindtrade.com/api/v4/data?{query}"], parse, offline)
    path = COT.CACHE / f"finmind-TAIEX-{COT.PRICE_END}.json"
    cached = json.loads(path.read_text())
    late = {date.fromisoformat(r["date"]): float(r["close"]) for r in cached["response"]["data"]}
    if (min(late), max(late)) != (COT.PRICE_START, LAST_CLOSE):
        raise ValueError("Incomplete existing FinMind TAIEX calendar")
    return early | late, [source, {"url": cached["url"], "cache": str(path.relative_to(ROOT)),
                                  "sha256": sha256(path.read_bytes()).hexdigest(),
                                  "first": min(late), "last": max(late), "rows": len(late)}]


def french(offline):
    def parse(data):
        with ZipFile(BytesIO(data)) as archive:
            body = archive.read(archive.namelist()[0]).decode("utf-8-sig")
        rows = {}
        keys = []
        for line in body.splitlines():
            key, _, value = line.partition(",")
            if len(key) == 8 and key.isdigit():
                d = date(int(key[:4]), int(key[4:6]), int(key[6:]))
                if date(2001, 1, 1) <= d <= ASOF:
                    keys.append(d)
                    value = float(value)
                    if value in (-99.99, -999) or not isfinite(value) or value <= -100:
                        raise ValueError(f"Invalid daily UMD value on {d}")
                    rows[d] = value / 100
        if keys != sorted(set(keys)) or len(rows) < 6000:
            raise ValueError("Incomplete French daily momentum history")
        return rows

    return snapshot(f"french-umd-{ASOF}.zip", [MOM_URL], parse, offline)


def threshold_states(dates, values, minimum_days, first):
    """Compare the current return to a linear quantile of strictly prior returns."""
    states = {}
    for i, day in enumerate(dates):
        if day < first or (day - dates[0]).days < minimum_days:
            continue
        day_of_month = 28 if (day.month, day.day) == (2, 29) else day.day
        cutoff = date(day.year - 3, day.month, day_of_month)
        start = bisect_left(dates, cutoff, 0, i)
        threshold = COT.quantile(sorted(values[start:i]), .05)
        states[day] = values[i] <= threshold
    return states


def build_signals(us, mtum, spy, umd):
    if set(mtum) != {d for d in us if d >= min(mtum)} or set(spy) != set(us):
        raise ValueError("ETF series must cover all US trading sessions after inception")
    if {d for d in umd if d >= START} != {d for d in us if d <= max(umd)}:
        raise ValueError("UMD trading dates do not match the US calendar in the evaluation window")
    states, sources = {}, {}
    dates, values = list(umd), list(umd.values())
    for span in (5, 20):
        cum = [prod(1 + value for value in values[i-span+1:i+1]) - 1
               for i in range(span - 1, len(dates))]
        states[f"UMD{span}"] = threshold_states(dates[span-1:], cum, 1095, START)

    dates = list(mtum)
    ratio = [log(mtum[d] / spy[d]) for d in dates]
    relative = [ratio[i] - ratio[i - 5] for i in range(5, len(dates))]
    states["MTUM"] = threshold_states(dates[5:], relative, 365, date(2014, 1, 1))

    us_days = list(us)
    for contract in COT.CONTRACTS:
        path = COT.CACHE / f"cftc-{contract}-{COT.ASOF}.json"
        if not path.is_file():
            raise FileNotFoundError(path)
        rows, source = COT.get_contract(contract)
        COT.signals(rows)
        sources[contract] = source | {"sha256": sha256(path.read_bytes()).hexdigest(),
                                     "first": rows[0]["date"], "last": rows[-1]["date"],
                                     "rows": len(rows)}
        releases = {}
        # A full 156 reports must have entered the trailing percentile window.
        # On a catch-up day, use the most recent report released on that session.
        for row in rows[COT.WINDOW - 1:]:
            j = bisect_right(us_days, row["releaseCutoff"])
            if row["historyPublic"] and j < len(us_days):
                releases[us_days[j]] = row["percentile"]
        if contract != "VIX":
            states[f"{contract}_long"] = {d: p >= 90 for d, p in sorted(releases.items())}
        states[f"{contract}_short"] = {d: p <= 10 for d, p in sorted(releases.items())}
    return states, sources


def alarm_indices(states, us_index):
    alarms, previous, outside = set(), None, None
    for day, active in states.items():
        i = us_index[day]
        # Between report releases, the last known COT zone remains in force.
        if active and previous is False and (outside is None or i - outside >= MIN_GAP - 1):
            alarms.add(i)
        if previous and not active:
            outside = i
        previous = active
    return alarms


def drawdowns(closes):
    """Start the running high at the first sample close. Ties do not reset a cycle."""
    cycles, depth = [], []
    peak = trough = 0
    crossings = {}
    for i, close in enumerate(closes):
        if close > closes[peak]:
            if 5 in crossings:
                cycles.append(dict(peak=peak, trough=trough, recovery=i, crossings=crossings))
            peak = trough = i
            crossings = {}
        if close < closes[trough]:
            trough = i
        depth.append(100 * (close / closes[peak] - 1))
        for pct in (5, 10, 20):
            if pct not in crossings and close <= closes[peak] * (100 - pct) / 100:
                crossings[pct] = i
    if 5 in crossings:
        cycles.append(dict(peak=peak, trough=trough, recovery=None, crossings=crossings))
    return cycles, depth


def dated_cycle(cycle, dates, closes):
    peak, trough = cycle["peak"], cycle["trough"]
    return {"peak": dates[peak], "trough": dates[trough],
            "drawdownPct": 100 * (closes[trough] / closes[peak] - 1),
            "recovery": dates[cycle["recovery"]] if cycle["recovery"] is not None else None,
            "crossings": {pct: dates[i] for pct, i in cycle["crossings"].items()}}


def mean(values):
    return fmean(values) if values else None


def distribution(values):
    ordered = sorted(values)
    return {"n": len(ordered), "min": ordered[0] if ordered else None,
            "p25": quantile(ordered, .25), "median": quantile(ordered, .5),
            "p75": quantile(ordered, .75), "max": ordered[-1] if ordered else None}


def random_schedules(candidates, count, seed):
    """Draw uniformly from legal subsets using prefix counts, without rejection."""
    source = [us for us, _ in candidates]
    target = [i for _, i in candidates]
    compatible = [min(bisect_right(source, us - MIN_GAP), bisect_left(target, i))
                  for us, i in candidates]
    ways = [[1] * (len(candidates) + 1)]
    for k in range(1, count + 1):
        row = [0]
        for j in compatible:
            row.append(row[-1] + ways[k-1][j])
        ways.append(row)
    rng = Random(seed)
    for _ in range(DRAWS):
        bound, picks = len(candidates), []
        rank = rng.randrange(ways[count][bound])
        for k in range(count, 0, -1):
            j = bisect_right(ways[k], rank, 0, bound + 1) - 1
            picks.append(target[j])
            rank -= ways[k][j]
            bound = compatible[j]
        yield picks


def event_codes(events, length, horizon):
    any_hit, early = [0] * length, [0] * length
    for j, (peak, cross) in enumerate(events):
        for i in range(cross - horizon, cross):
            any_hit[i] |= 1 << j
            if i < peak:
                early[i] |= 1 << j
    return any_hit, early


def with_rates(picks, codes, next_cross, mature):
    counts = {key: 0 for key in TEST_KEYS}
    masks = {key: 0 for key in TEST_KEYS if key != "precision60"}
    eligible = 0
    for i in picks:
        for key, mask in codes.items():
            masks[key] |= mask[i]
        if i <= mature:
            eligible += 1
            counts["precision60"] += next_cross[i]
    for key, mask in masks.items():
        counts[key] = bin(mask).count("1")
    return counts, eligible


def quantile(ordered, p):
    return COT.quantile(ordered, p) if ordered else None


def statistic(num, den, draws):
    rate = num / den if den else None
    valid = sorted(draws)
    return {"n": num, "denominator": den, "rate": rate,
            "randomMean": mean(valid), "randomP025": quantile(valid, .025),
            "randomP975": quantile(valid, .975), "randomDraws": len(valid),
            "p": ((1 + len(valid) - bisect_left(valid, rate)) / (len(valid) + 1)
                  if valid and rate is not None else None)}


def assess(candidates, picks, days, closes, cycles, pct, start, end, coverage, seed):
    length = len(days)
    first, last = coverage
    crossings = [(c["peak"], c["crossings"][pct]) for c in cycles if pct in c["crossings"]]
    # Hit denominators require a completely observed lookback in the signal's period.
    # A crossing on the session immediately after coverage ends has a complete lookback.
    evaluated = {h: [(peak, cross) for peak, cross in crossings
                     if start <= days[cross] <= end and cross - h >= first and cross <= last + 1]
                 for h in (20, 60)}
    codes, denominators = {}, {}
    for h, events in evaluated.items():
        hit, early = event_codes(events, length, h)
        codes[f"hit{h}"], codes[f"prePeak{h}"] = hit, early
        denominators[f"hit{h}"] = denominators[f"prePeak{h}"] = len(events)
    next_cross = [0] * length
    for _, cross in crossings:
        for i in range(max(0, cross - 60), cross):
            next_cross[i] = 1
    mature = length - 61
    observed, precision_den = with_rates(picks, codes, next_cross, mature)
    denominators["precision60"] = precision_den
    draws = {key: [] for key in TEST_KEYS}
    if picks and any(denominators.values()):
        for sample in random_schedules(candidates, len(picks), seed):
            counts, eligible = with_rates(sample, codes, next_cross, mature)
            for key in TEST_KEYS:
                den = eligible if key == "precision60" else denominators[key]
                if den:
                    draws[key].append(counts[key] / den)
    metrics = {key: statistic(observed[key], denominators[key], draws[key]) for key in TEST_KEYS}
    details = {}
    for h, events in evaluated.items():
        matched = []
        for peak, cross in events:
            alarms = [i for i in picks if cross - h <= i < cross]
            matched.append({"peak": days[peak], "crossing": days[cross],
                            "alarms": [{"date": days[i], "sessionsToCrossing": cross-i,
                                        "sessionsToPeak": peak-i,
                                        "timing": ("beforePeak" if i < peak else
                                                   "onPeak" if i == peak else "afterPeak")}
                                       for i in alarms]})
        pairs = [alarm for event in matched for alarm in event["alarms"]]
        details[str(h)] = {
            "events": matched,
            "leadToCrossing": distribution([a["sessionsToCrossing"] for a in pairs]),
            "leadToPeak": distribution([a["sessionsToPeak"] for a in pairs]),
            "prePeakLeadToPeak": distribution([a["sessionsToPeak"] for a in pairs
                                               if a["timing"] == "beforePeak"]),
            "eventsWithOnOrAfterPeak": sum(any(a["timing"] != "beforePeak" for a in e["alarms"])
                                           for e in matched),
            "eventsWithOnlyOnOrAfterPeak": sum(bool(e["alarms"]) and
                                                all(a["timing"] != "beforePeak" for a in e["alarms"])
                                                for e in matched),
        }
    base_days = range(first, min(last, mature) + 1)
    return {"metrics": metrics, "windows": details,
            "falseAlarmRate": 1 - metrics["precision60"]["rate"] if precision_den else None,
            "unconditionalWithinSignalPeriod60": {"days": len(base_days),
                                                  "rate": mean([next_cross[i] for i in base_days])}}


def forward_returns(picks, closes):
    out = {}
    for h in (20, 60):
        mature = [i for i in picks if i + h < len(closes)]
        returns = [100 * (closes[i + h] / closes[i] - 1) for i in mature]
        mae = [min(0, 100 * (min(closes[i+1:i+h+1]) / closes[i] - 1)) for i in mature]
        out[str(h)] = {"alarms": len(mature), "meanReturnPct": mean(returns),
                       "meanMaxAdverseExcursionPct": mean(mae),
                       "worstMaxAdverseExcursionPct": min(mae, default=None)}
    return out


def local_episode(peak, trough, closes):
    crossings = {}
    for pct in (5, 10, 20):
        for i in range(peak + 1, trough + 1):
            if closes[i] <= closes[peak] * (100 - pct) / 100:
                crossings[pct] = i
                break
    return dict(peak=peak, trough=trough, crossings=crossings, recovery=None)


def episodes_to_check(days, closes, cycles):
    def window(start, end):
        first, last = bisect_left(days, start), bisect_right(days, end)
        peak, best_peak, trough = first, first, first
        worst = 1
        for i in range(first, last):
            if closes[i] > closes[peak]:
                peak = i
            if closes[i] / closes[peak] < worst:
                worst, best_peak, trough = closes[i] / closes[peak], peak, i
        return local_episode(best_peak, trough, closes)

    peak = trough = 0
    latest = None
    falling = False
    for i, close in enumerate(closes):
        if falling:
            if close < closes[trough]:
                trough = i
            if close >= closes[trough] * 1.05:
                latest = local_episode(peak, trough, closes)
                peak = i
                falling = False
        else:
            if close > closes[peak]:
                peak = i
            if close <= closes[peak] * .95:
                trough = i
                falling = True
    if falling:
        latest = local_episode(peak, trough, closes)
    episodes = {"2024-07/08": window(date(2024, 7, 1), date(2024, 8, 31)),
                "2025-02/04": window(date(2025, 2, 1), date(2025, 4, 30))}
    if cycles:
        episodes["latestRunningPeak5"] = cycles[-1]
    if latest:
        episodes["latestLocalSwing5"] = latest
    return episodes


def describe_episode(episode, days, closes, cycles, alarm_lists, availability):
    result = dated_cycle(episode, days, closes)
    peak, trough = episode["peak"], episode["trough"]
    result["countedCrossingsInWindow"] = {
        pct: [days[cross] for cycle in cycles if (cross := cycle["crossings"].get(pct)) is not None
              and peak <= cross <= trough] for pct in (10, 20)}
    result["alarms"] = {
        key: {"observableFrom": days[availability[key][0]],
              "observableThrough": days[availability[key][1]],
              "beforePeak60": [days[i] for i in picks if peak - 60 <= i < peak],
              "peakThroughTrough": [days[i] for i in picks if peak <= i <= trough],
              "beforeLocal10Cross": [days[i] for i in picks
                                     if peak <= i < episode["crossings"].get(10, peak)]}
        for key, picks in alarm_lists.items()}
    return result


def evaluate_market(market, prices, us, states, alarms, market_i):
    days, closes = list(prices), list(prices.values())
    us_days = list(us)
    cycles, depth = drawdowns(closes)
    alarm_lists, availability, signals = {}, {}, {}
    troughs = [cycle["trough"] for cycle in cycles if 20 in cycle["crossings"]]
    for s, (key, zone) in enumerate(states.items()):
        candidates = []
        for day in zone:
            i = bisect_left(days, day) if market == "SPX" else bisect_right(days, day)
            if i < len(days):
                candidates.append((us[day], i))
        picks = [i for u, i in candidates if u in alarms[key]]
        if len(set(picks)) != len(picks):
            raise ValueError(f"Multiple {key} alarms mapped to one {market} session")
        alarm_lists[key] = picks
        first, last = candidates[0][1], candidates[-1][1]
        # Weekly positions remain in effect until a new report becomes available.
        if key.startswith(("ES_", "NQ_", "VIX_")):
            last = len(days) - 1
        availability[key] = first, last
        periods = {}
        for p, (period, (start, end)) in enumerate(PERIODS.items()):
            start_i, end_i = bisect_left(days, start), bisect_right(days, end) - 1
            eligible = [(u, i) for u, i in candidates if start_i <= i <= end_i]
            observed = [i for i in picks if start_i <= i <= end_i]
            coverage = max(first, start_i), min(last, end_i)
            seed = SEED + market_i * 10000 + s * 100 + p
            periods[period] = {"alarmCount": len(observed), "candidateDates": len(eligible),
                               "forward": forward_returns(observed, closes),
                               "thresholds": {str(pct): assess(eligible, observed, days, closes, cycles,
                                                              pct, start, end, coverage, seed)
                                              for pct in (10, 20)}}
        consistency = {}
        for pct in ("10", "20"):
            early, late = (periods[p]["thresholds"][pct]["metrics"] for p in list(PERIODS)[1:])
            flags = {}
            for key_metric in TEST_KEYS:
                a, b = early[key_metric], late[key_metric]
                gaps = [m["rate"] - m["randomMean"] if m["randomMean"] is not None else None
                        for m in (a, b)]
                flags[key_metric] = {"excessRates": gaps,
                                     "direction": (None if None in gaps else
                                                   "bothAbove" if min(gaps) > 1e-12 else
                                                   "bothBelow" if max(gaps) < -1e-12 else
                                                   "mixedOrTied")}
            consistency[pct] = flags
        signals[key] = {"firstObservable": days[first], "lastObservable": days[last],
                        "firstSourceDate": us_days[candidates[0][0]],
                        "lastSourceDateMapped": us_days[candidates[-1][0]],
                        "alarms": [days[i] for i in picks], "periods": periods,
                        "splitConsistency": consistency}
        if key in ("UMD5", "UMD20"):
            rebound_days = {i for t in troughs for i in range(t + 1, t + 61)}
            rebound = [days[i] for i in picks if i in rebound_days]
            opportunity_days = {i for _, i in candidates}
            signals[key]["rebound"] = {"alarms": len(picks), "within60": len(rebound),
                                       "outside60": len(picks) - len(rebound),
                                       "fractionWithin60": len(rebound) / len(picks),
                                       "fractionOutside60": 1 - len(rebound) / len(picks),
                                       "candidateDaysWithin60": len(opportunity_days & rebound_days),
                                       "candidateDays": len(opportunity_days),
                                       "datesWithin60": rebound, "troughDates": [days[t] for t in troughs]}
    unconditional = {}
    for pct in (10, 20):
        possible = {i for cycle in cycles if pct in cycle["crossings"]
                    for cross in [cycle["crossings"][pct]] for i in range(max(0, cross-60), cross)}
        mature = len(days) - 60
        unconditional[str(pct)] = {"days": mature, "crossingWithin60": sum(i < mature for i in possible),
                                   "rate": sum(i < mature for i in possible) / mature}
    return {"first": days[0], "last": days[-1], "sessions": len(days),
            "cycles": [dated_cycle(c, days, closes) for c in cycles],
            "currentRunningDrawdownPct": depth[-1],
            "unconditionalWithin60": unconditional, "signals": signals,
            "episodes": {key: describe_episode(e, days, closes, cycles, alarm_lists, availability)
                         for key, e in episodes_to_check(days, closes, cycles).items()}}, depth


def adjust_tests(markets):
    primary, test_count = [], 0
    for market in markets.values():
        for signal in market["signals"].values():
            for period_key, period in signal["periods"].items():
                for pct, value in period["thresholds"].items():
                    for metric in value["metrics"].values():
                        if metric["p"] is not None:
                            test_count += 1
                            if period_key == "all" and pct == "10":
                                primary.append(metric)
    maximum = 0
    for i, metric in enumerate(sorted(primary, key=lambda m: m["p"])):
        maximum = max(maximum, min(1, metric["p"] * (len(primary) - i)))
        metric["pHolmPrimary"] = maximum
    return {"testsRun": test_count, "primaryTests": len(primary),
            "exploratoryTests": test_count - len(primary),
            "primaryTestsHolmPAtMost05": sum(m["pHolmPrimary"] <= .05 for m in primary)}


def save_svg(parts, name):
    (CHARTS / name).write_text("\n".join([*parts, "</svg>", ""]), encoding="utf-8")


def timeline(market, result, prices, depth):
    data = list(prices)
    width, height = 900, 434
    left, right, top, bottom = 135, 878, 54, 234
    start, end = data[0], data[-1]
    x = lambda d: left + (d - start).days / (end - start).days * (right - left)
    y = lambda pct: top - pct / 65 * (bottom - top)
    parts = COT.svg(width, height, f"{MARKETS[market]}｜回撤（%）與警報日期")
    for pct in (0, -10, -20, -40, -60):
        parts += [COT.line(left, y(pct), right, y(pct), opacity=.2),
                  COT.label(left - 12, y(pct) + 4, f"{pct}%", "end")]
    points = " ".join(f"{x(d):.1f},{y(v):.1f}" for d, v in zip(data, depth))
    parts.append(f'<polyline points="{points}" fill="none" stroke="currentColor" stroke-width="1.1"/>')
    for cycle in result["cycles"]:
        if 10 in cycle["crossings"]:
            d = cycle["crossings"][10]
            parts.append(COT.dot(x(d), y(depth[bisect_left(data, d)]), "#cf7628", 3.5))
    for row, (key, label) in enumerate(LABELS.items()):
        mid = 256 + row * 18
        parts += [COT.label(left - 12, mid + 4, label, "end", 12),
                  COT.line(left, mid, right, mid, opacity=.1)]
        series = result["signals"][key]
        parts.append(COT.line(x(series["firstObservable"]), mid, x(series["lastObservable"]), mid,
                              COLORS[row], .35, 1.5))
        parts.extend(COT.line(x(d), mid-5, x(d), mid+5, COLORS[row], .8) for d in series["alarms"])
    for year in range(2005, 2027, 3):
        parts.append(COT.label(x(max(start, date(year, 1, 1))), 412, str(year), "middle", 12))
    save_svg(parts, "01-spx-timeline.svg" if market == "SPX" else "02-taiex-timeline.svg")


def bars(markets, precision=False):
    title = "60 日警報精確率｜實測 vs 隨機" if precision else "60 日事件命中率｜實測 vs 隨機"
    parts = COT.svg(900, 410, title)
    legend = [(50, COLORS[0], "實測"), (150, "currentColor", "隨機平均")]
    if precision:
        parts.append(COT.label(305, 54, "虛線＝全期任一交易日基準", size=12))
    else:
        legend.append((268, COLORS[2], "實測中早於高點的命中"))
    for x, color, label in legend:
        parts.extend([COT.line(x, 50, x+17, 50, color, .5 if color == "currentColor" else 1, 6),
                      COT.label(x+22, 54, label, size=12)])
    for col, (market, result) in enumerate(markets.items()):
        left = 133 + col * 442
        right = left + 280
        maximum = .30 if precision else 1
        x = lambda p: left + p / maximum * (right - left)
        parts.append(COT.label((left+right)/2, 85, MARKETS[market], "middle", 15))
        for p in ((0, .05, .10, .15, .20, .25, .30) if precision else (0, .25, .5, .75, 1)):
            parts += [COT.line(x(p), 107, x(p), 371, opacity=.13),
                      COT.label(x(p), 391, f"{100*p:.0f}%", "middle", 12)]
        if precision:
            baseline = x(result["unconditionalWithin60"]["10"]["rate"])
            parts.append(f'<path d="M {baseline:.1f} 107 V 371" stroke="currentColor" '
                         'stroke-width="1.5" stroke-dasharray="3 3" opacity=".55"/>')
        for row, (key, label) in enumerate(LABELS.items()):
            y = 121 + row * 33
            metrics = result["signals"][key]["periods"]["all"]["thresholds"]["10"]["metrics"]
            metric = metrics["precision60" if precision else "hit60"]
            parts.append(COT.label(left - 9, y+2, label, "end", 12))
            for dy, value, color, opacity in (
                (-5, metric["rate"], COLORS[0], .9), (4, metric["randomMean"], "currentColor", .35),
                (-5, None if precision else metrics["prePeak60"]["rate"], COLORS[2], 1),
            ):
                if value:
                    parts.append(COT.line(left, y+dy, x(value), y+dy, color, opacity, 7))
            parts.append(COT.label(right + 8, y+1, f'{metric["n"]}/{metric["denominator"]}', size=11))
    save_svg(parts, "04-precision-vs-random.svg" if precision else "03-hit-vs-random.svg")


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--offline", action="store_true", help="Require all cached input files.")
    offline = parser.parse_args().offline
    CACHE.mkdir(parents=True, exist_ok=True)
    CHARTS.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor() as pool:
        tasks = {
            "SPX": pool.submit(yahoo, "^GSPC", START, False, offline),
            "TAIEX": pool.submit(yahoo, "^TWII", START, False, offline),
            "MTUM": pool.submit(yahoo, "MTUM", date(2013, 4, 16), True, offline),
            "SPY": pool.submit(yahoo, "SPY", START, True, offline),
            "UMD": pool.submit(french, offline),
            "FinMind": pool.submit(taiwan_calendar, offline),
        }
        series, sources = {}, {}
        for key, task in tasks.items():
            series[key], sources[key] = task.result()
    yahoo_taiwan = {d: v for d, v in series["TAIEX"].items() if v is not None}
    finmind = series["FinMind"]
    max_difference = max(abs(yahoo_taiwan[d] - finmind[d]) for d in yahoo_taiwan.keys() & finmind.keys())
    if max_difference > .02:
        raise ValueError(f"Yahoo/FinMind maximum close discrepancy is {max_difference} points")
    sources["TAIEX"].update({"maxAbsoluteDifferenceIndexPoints": max_difference,
                             "finmindFills": sorted(finmind.keys() - yahoo_taiwan.keys()),
                             "yahooOnlyRemoved": sorted(yahoo_taiwan.keys() - finmind.keys())})
    series["TAIEX"] = {d: yahoo_taiwan.get(d, finmind[d]) for d in finmind}
    for key in ("SPX", "TAIEX", "MTUM", "SPY"):
        series[key] = dict(sorted(series[key].items()))
        if any(not isfinite(v) or v <= 0 for v in series[key].values()):
            raise ValueError(f"Invalid closing price for {key}")
    states, sources["COT"] = build_signals(series["SPX"], series["MTUM"], series["SPY"], series["UMD"])
    us = {day: i for i, day in enumerate(series["SPX"])}
    alarms = {key: alarm_indices(zone, us) for key, zone in states.items()}
    markets = {}
    for market_i, key in enumerate(MARKETS):
        print(f"Evaluating {key} with {DRAWS} random schedules per comparison", flush=True)
        markets[key], depth = evaluate_market(key, series[key], us, states, alarms, market_i)
        timeline(key, markets[key], series[key], depth)
    bars(markets)
    bars(markets, precision=True)
    results = {"start": START, "asof": ASOF, "lastIndexClose": LAST_CLOSE, "sources": sources,
               "method": {
                   "events": "Strict new running highs reset cycles from the first sample close. "
                             "One first crossing per threshold per cycle.",
                   "timing": "Signals are marked at the US close, except COT marks use the first US "
                             "session after the estimated release. All signals map strictly to the "
                             "next date on the Taiwan calendar. UMD uses reconstructed factor dates.",
                   "alarmRearm": "After 5 consecutive US sessions outside the zone. "
                                 "A first observed in-zone reading is left censored.",
                   "random": "Uniform over subsets of eligible observations with the observed alarm "
                             "count, minimum 6 US sessions between dates and distinct target dates. "
                             "COT candidates are effective report dates. One-sided tests for improvement.",
                   "resampleCount": DRAWS, "baseSeed": SEED,
                   "periods": "Split by crossing date for hits, alarm date for precision and returns. "
                              "Hit windows must lie in the signal's split coverage. Forward outcomes "
                              "may cross the split boundary and require a complete horizon.",
                   "thresholds": [10, 20], "hitHorizons": [20, 60], "precisionHorizon": 60,
                   "rebound": "Historical label: sessions 1–60 after trough of a running-high cycle "
                              "that first crossed −20%. Open cycles use their as-of trough.",
                   "episodes": "Named windows use their largest local closing decline. The latest local "
                               "swing starts at a high since the last 5% post-trough rebound and reaches "
                               "a 5% decline; it is descriptive. The latest running-peak cycle is separate.",
               }, "multipleComparisons": adjust_tests(markets), "markets": markets}
    COT.write_json(CACHE / "results.json", json.loads(json.dumps(results, default=date.isoformat)))
    print(f"Wrote {CACHE.relative_to(ROOT)}/results.json and four SVG charts")


if __name__ == "__main__":
    main()
