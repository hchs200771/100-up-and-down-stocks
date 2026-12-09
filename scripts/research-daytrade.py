#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""TWSE day-trade research, standard library only. python3 -I scripts/research-daytrade.py.

Fetch is sequential, resumable, date-validated, with rate-limit backoff. Analysis never
fills missing trading-day observations; all rolling windows use the official calendar.
Returns are percent (not basis points). Intervals resample whole calendar months.
"""
import argparse
from bisect import bisect_right
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from html import escape
import importlib.util
import json
import math
import os
from pathlib import Path
import random
import statistics as st
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / 'data/backtest/daytrade'
RAW = BASE / 'twtb4u'
SOURCE = ROOT / 'data/backtest/intraday-pattern'
CHARTS = ROOT / 'research/factor-lab/charts/2026-11-13-daytrade'
END = date(2026, 11, 13)
DRAWS, SEED = 2000, 20261113
LABELS = ['偏低', '普通', '偏高']
METRICS = ['high_first_pct', 'high_before_1030_pct', 'low_after_1300_pct',
           'ret_1030_mean_pct', 'ret_1230_mean_pct', 'negative_1230_pct']
URL = 'https://www.twse.com.tw/exchangeReport/'


def save(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2, allow_nan=False) + '\n')
    tmp.replace(path)


def num(x):
    return float(str(x).replace(',', '').replace('%', '').strip())


def daily_data():
    rows = json.loads((SOURCE / 'taiex-daily.json').read_text())['data']
    daily = {r['date']: float(r['close']) for r in rows}
    p = BASE / 'daily-extension.json'
    if p.exists():
        daily.update(json.loads(p.read_text()))
    return daily


def table(raw):
    # Older TWSE payloads expose fields/data at the root; newer ones use tables.
    tables = raw.get('tables') or [raw]
    for t in tables:
        fields = [str(f).replace(' ', '').replace('\n', '').replace('％', '%') for f in t.get('fields', [])]
        if not t.get('data'):
            continue
        volume = next((i for i, f in enumerate(fields) if '股數' in f and '占市場比重' in f), None)
        buying = next((i for i, f in enumerate(fields) if '買進' in f and '占市場比重' in f), None)
        if volume is not None and buying is not None:
            v, b = num(t['data'][0][volume]), num(t['data'][0][buying])
            if not (0 <= v <= 100 and 0 <= b <= 100):
                raise ValueError('ratio outside [0,100]')
            return dict(ratio=v, buy_ratio=b, fields=fields)
    raise ValueError('missing aggregate day-trade fields')


def eligibility_only(raw):
    """A non-session probe may return OK and an eligible-security list, no totals.

    Accept only this exact structural variant, and only outside the known trading
    calendar (or for the not-yet-published final session). Never infer zero volume.
    """
    tables = raw.get('tables', [])
    return (raw.get('stat') == 'OK' and bool(tables)
            and all(not t or ('當日沖銷交易標的' in t.get('title', '')
                    and len(t.get('fields', [])) == 3
                    and any('暫停' in f for f in t.get('fields', []))) for t in tables))



def request(endpoint, stamp, validate):
    url = f'{URL}{endpoint}?response=json&date={stamp}&selectType=All'
    last = None
    for attempt in range(6):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json'})
            with urllib.request.urlopen(req, timeout=60) as res:
                body = res.read()
            if not body.lstrip().startswith(b'{'):
                raise ValueError('HTML/blocked non-JSON response')
            raw = json.loads(body)
            validate(raw)
            return raw
        except (ValueError, OSError, urllib.error.URLError) as exc:
            last = str(exc)
            if attempt == 5:
                break
            delay = min(180 * 2 ** attempt, 900)
            print(f'WARN {endpoint} {stamp} attempt {attempt+1}: {last}; backoff {delay}s', flush=True)
            time.sleep(delay)
    raise RuntimeError(last)


def fetch():
    BASE.mkdir(parents=True, exist_ok=True)
    RAW.mkdir(parents=True, exist_ok=True)
    # Exclusive PID lock prevents accidentally launching a second rate-limited fetch.
    lock = BASE / 'fetch.lock'
    try:
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        pid = int(lock.read_text())
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            lock.unlink()
            return fetch()
        raise RuntimeError(f'fetch already running (pid {pid})')
    os.write(fd, str(os.getpid()).encode())
    os.close(fd)
    failures, empty, downloaded, cached = [], [], 0, 0
    try:
        daily = daily_data()
        known_end = max(json.loads((SOURCE / 'taiex-daily.json').read_text())['data'], key=lambda r: r['date'])['date']
        # Obtain official close series without altering the user's FinMind cache.
        extension_path = BASE / 'daily-extension.json'
        extension = json.loads(extension_path.read_text()) if extension_path.exists() else {}
        for month in ['20261001', '20261101']:
            p = BASE / 'fmtqik' / f'{month}.json'
            def valid_daily(raw):
                if raw.get('stat') != 'OK' or not raw.get('data'):
                    raise ValueError('FMTQIK missing daily closes')
            try:
                if p.exists() and month[:6] != END.strftime('%Y%m'):
                    raw = json.loads(p.read_text())
                    valid_daily(raw)
                else:
                    raw = request('FMTQIK', month, valid_daily)
                    save(p, raw)
                    time.sleep(2.5)
                idx = next(i for i, f in enumerate(raw['fields']) if '發行量加權股價指數' in f)
                for row in raw['data']:
                    y, m, d = map(int, row[0].split('/'))
                    ds = date(y + 1911 if y < 1911 else y, m, d).isoformat()
                    if known_end < ds <= END.isoformat():
                        extension[ds] = num(row[idx])
            except (ValueError, RuntimeError, KeyError) as exc:
                failures.append(dict(source='FMTQIK', date=month, reason=str(exc)))
        save(BASE / 'daily-extension.json', extension)
        daily.update(extension)
        required = {d for d in daily if '2020-01-02' <= d <= END.isoformat()}
        probes = set()
        d = date.fromisoformat(known_end) + timedelta(days=1)
        while d <= END:
            probes.add(d.isoformat())  # Include weekends/holidays so latest date isn't assumed.
            d += timedelta(days=1)
        targets = sorted(required | probes)
        for k, ds in enumerate(targets):
            stamp = ds.replace('-', '')
            p = RAW / f'{stamp}.json'
            try:
                raw = json.loads(p.read_text()) if p.exists() else None
                if ds == END.isoformat() and raw is not None and (raw.get('stat') != 'OK' or eligibility_only(raw)):
                    raw = None  # A previously unfinished session may now be available.
                if raw is not None:
                    if raw.get('stat') == 'OK':
                        if raw.get('date') != stamp:
                            raise ValueError('cached date mismatch')
                        if not (eligibility_only(raw) and (ds not in required or ds == END.isoformat())):
                            table(raw)
                    elif ds in required and ds != END.isoformat():
                        raise ValueError('empty response on known trading day')
                    cached += 1
                else:
                    def valid(raw):
                        if raw.get('stat') == 'OK':
                            if raw.get('date') != stamp:
                                raise ValueError('response date mismatch')
                            if not (eligibility_only(raw) and (ds not in required or ds == END.isoformat())):
                                table(raw)
                        elif (ds in required and ds != END.isoformat()) or '沒有符合' not in str(raw.get('stat', '')):
                            raise ValueError(f"unexpected stat: {raw.get('stat')}")
                    raw = request('TWTB4U', stamp, valid)
                    save(p, raw)
                    downloaded += 1
                    time.sleep(2.5)
                if raw.get('stat') != 'OK' or eligibility_only(raw):
                    empty.append(ds)
            except (ValueError, RuntimeError, OSError) as exc:
                # Quarantine invalid caches; retry on next invocation.
                if p.exists():
                    p.rename(p.with_suffix('.invalid'))
                failures.append(dict(date=ds, reason=str(exc)))
                print(f'FAIL {ds}: {exc}', flush=True)
            if k % 10 == 0 or k == len(targets)-1:
                status = dict(at=datetime.now(timezone.utc).isoformat(), completed=k+1, total=len(targets),
                              downloaded=downloaded, cached=cached, empty_dates=empty, failures=failures)
                save(BASE / 'fetch-status.json', status)
                print(f'FETCH {k+1}/{len(targets)} cache={cached} new={downloaded} empty={len(empty)} failures={len(failures)} through={ds}', flush=True)
        return failures
    finally:
        lock.unlink(missing_ok=True)


def mean(xs):
    return st.mean(xs) if xs else None


def quantile(xs, p):
    a = sorted(xs)
    if not a:
        return None
    k = (len(a)-1)*p
    lo, hi = math.floor(k), math.ceil(k)
    return a[lo] + (a[hi]-a[lo])*(k-lo)


def interval(xs):
    a = [x for x in xs if x is not None and math.isfinite(x)]
    return dict(low=quantile(a, .025), high=quantile(a, .975), valid_draws=len(a))


def tercile(v, cuts):
    return LABELS[0 if v <= cuts[0] else 1 if v <= cuts[1] else 2]


def ratios(dates):
    values, issues, schemas, unavailable_payloads = {}, [], defaultdict(list), []
    for p in sorted(RAW.glob('*.json')):
        try:
            raw = json.loads(p.read_text())
            if raw.get('stat') != 'OK' or eligibility_only(raw):
                unavailable_payloads.append(p.stem)
                continue
            if raw.get('date') != p.stem:
                raise ValueError('cached date mismatch')
            r = table(raw)
            ds = f'{p.stem[:4]}-{p.stem[4:6]}-{p.stem[6:8]}'
            values[ds] = {k: r[k] for k in ['ratio', 'buy_ratio']}
            schemas[tuple(r['fields'])].append(ds)
        except (OSError, ValueError, KeyError, TypeError, IndexError) as exc:
            issues.append(dict(file=p.name, reason=str(exc)))
    missing = [d for d in dates if d >= '2020-01-02' and d not in values]
    last_available = max(values) if values else '0000-00-00'
    unavailable = [d for d in missing if d == END.isoformat() and d > last_available]
    missing = [d for d in missing if d not in unavailable]
    audit = dict(valid_dates=len(values), start=min(values) if values else None,
                 end=max(values) if values else None, missing_trading_dates=missing,
                 unavailable_after_latest=unavailable, nonaggregate_raw_dates=unavailable_payloads,
                 parse_failures=issues, schemas=[dict(fields=list(f), dates=len(ds), first=min(ds), last=max(ds))
                                               for f, ds in schemas.items()])
    return values, audit


def rolling_features(dates, values, field):
    xs = [values.get(d, {}).get(field) for d in dates]
    avg20 = [mean(xs[i-19:i+1]) if i >= 19 and all(v is not None for v in xs[i-19:i+1]) else None
             for i in range(len(xs))]
    result = {}
    for i, d in enumerate(dates):
        if xs[i] is None:
            continue
        row = dict(value=xs[i], avg20=avg20[i])
        if i >= 60 and all(v is not None for v in xs[i-60:i]):
            row['relative'] = xs[i] / mean(xs[i-60:i])
        for key, series in [('percentile', xs), ('avg20_percentile', avg20)]:
            past = series[i-250:i]
            if i >= 250 and series[i] is not None and all(v is not None for v in past):
                # Midrank ties, strictly past reference observations; output 0..100.
                row[key] = 100*(sum(v < series[i] for v in past) + .5*sum(v == series[i] for v in past))/250
        result[d] = row
    return result


def intraday_rows(daily):
    # Import the exact established loader (09:00:05–13:25, first extrema, >=3100 prints).
    spec = importlib.util.spec_from_file_location('hl_timing', ROOT / 'scripts/research-intraday-hl-timing.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    sessions, audit = module.load_sessions()
    dates = sorted(daily)
    prev = {d: daily[dates[i-1]] for i, d in enumerate(dates) if i}
    rows = []
    for x in sessions:
        if not '2021-01-04' <= x['date'] <= '2026-10-22':
            continue
        def price(t):
            return x['points'][x['times'][bisect_right(x['times'], t)-1]]
        r1030, r1230 = [(x['close']/price(t)-1)*100 for t in [37800, 45000]]
        rows.append(dict(date=x['date'], month=x['date'][:7],
                         high_first_pct=100*int(x['high_time'] < x['low_time']),
                         high_before_1030_pct=100*int(x['high_time'] < 37800),
                         low_after_1300_pct=100*int(x['low_time'] >= 46800),
                         ret_1030_mean_pct=r1030, ret_1230_mean_pct=r1230,
                         negative_1230_pct=100*int(r1230 < 0),
                         morning_pct=(price(37800)/x['open']-1)*100,
                         range_pct=(x['high']-x['low'])/prev[x['date']]*100,
                         gap_pct=x['gap']*100,
                         gap_group='跳空開高' if x['gap'] >= .005 else '跳空開低' if x['gap'] <= -.005 else '平開'))
    return rows, audit


def describe(rows, metrics=METRICS):
    out = dict(days=len(rows))
    for k in metrics:
        out[k] = mean([r[k] for r in rows if r.get(k) is not None])
        out[k + '_days'] = sum(r.get(k) is not None for r in rows)
    for k in ['ret_1030_mean_pct', 'ret_1230_mean_pct', 'forward20_pct', 'forward60_pct']:
        if k in metrics:
            vals = [r[k] for r in rows if r.get(k) is not None]
            out[k.replace('_mean', '') + '_median'] = st.median(vals) if vals else None
    return out


def aggregate(rows, metrics):
    return [(sum(r[k] for r in rows if r.get(k) is not None), sum(r.get(k) is not None for r in rows)) for k in metrics]


def bootstrap_groups(rows, group_key, names, metrics, baseline=False):
    """Paired resampling of the same months for all groups and the all-day baseline.

    Fixed full-sample tercile boundaries are held constant in the bootstrap.
    Empty groups in a draw yield null, never a fabricated zero.
    """
    months = sorted({r['month'] for r in rows})
    by_month = defaultdict(list)
    for r in rows:
        by_month[r['month']].append(r)
    aggs = {name: [aggregate([r for r in by_month[m] if name == '全部' or r[group_key] == name], metrics)
                   for m in months] for name in ['全部'] + names}
    draws = {name: [[] for _ in metrics] for name in ['全部'] + names}
    contrasts = {name: [[] for _ in metrics] for name in names} if baseline else {'偏高−偏低': [[] for _ in metrics]}
    rng = random.Random(SEED)
    for _ in range(DRAWS):
        weights = Counter(rng.randrange(len(months)) for _ in months)
        estimates = {}
        for name, data in aggs.items():
            est = []
            for k in range(len(metrics)):
                total = sum(data[i][k][0]*w for i, w in weights.items())
                count = sum(data[i][k][1]*w for i, w in weights.items())
                est.append(total/count if count else None)
            estimates[name] = est
            for k, v in enumerate(est):
                draws[name][k].append(v)
        for name, data in contrasts.items():
            a, b = (estimates[name], estimates['全部']) if baseline else (estimates['偏高'], estimates['偏低'])
            for k, (av, bv) in enumerate(zip(a, b)):
                data[k].append(av-bv if av is not None and bv is not None else None)
    summaries = {name: describe([r for r in rows if name == '全部' or r[group_key] == name], metrics)
                 for name in ['全部'] + names}
    for name in summaries:
        summaries[name]['month_bootstrap95'] = {k: interval(draws[name][i]) for i, k in enumerate(metrics)}
    diffs = {}
    for name, data in contrasts.items():
        a, b = (summaries[name], summaries['全部']) if baseline else (summaries['偏高'], summaries['偏低'])
        diffs[name] = {k: dict(estimate=a[k]-b[k] if a[k] is not None and b[k] is not None else None,
                              **interval(data[i])) for i, k in enumerate(metrics)}
    return dict(groups=summaries, differences=diffs, months=len(months), draws=DRAWS)


def solve(matrix, vector):
    """Partial-pivot Gaussian elimination; singular bootstrap draws are discarded."""
    a = [list(row)+[v] for row, v in zip(matrix, vector)]
    size = len(a)
    for j in range(size):
        pivot = max(range(j, size), key=lambda i: abs(a[i][j]))
        if abs(a[pivot][j]) < 1e-10:
            return None
        a[j], a[pivot] = a[pivot], a[j]
        scale = a[j][j]
        a[j] = [v/scale for v in a[j]]
        for i in range(size):
            if i != j:
                scale = a[i][j]
                a[i] = [v-scale*w for v, w in zip(a[i], a[j])]
    return [r[-1] for r in a]


def ols(rows):
    predictors = ['intercept', 'relative', 'morning_pct', 'range_pct']
    outcomes = ['ret_1230_mean_pct', 'ret_1030_mean_pct']
    by_month = defaultdict(list)
    for r in rows:
        by_month[r['month']].append(r)
    matrices, vectors = [], []
    for month in sorted(by_month):
        xs = [[1, r['relative'], r['morning_pct'], r['range_pct']] for r in by_month[month]]
        matrices.append([[sum(x[j]*x[k] for x in xs) for k in range(4)] for j in range(4)])
        vectors.append([[sum(x[j]*r[y] for x, r in zip(xs, by_month[month])) for j in range(4)] for y in outcomes])
    def estimate(weights):
        matrix = [[sum(matrices[i][j][k]*w for i, w in weights.items()) for k in range(4)] for j in range(4)]
        return [solve(matrix, [sum(vectors[i][o][j]*w for i, w in weights.items()) for j in range(4)]) for o in range(2)]
    full = estimate({i: 1 for i in range(len(matrices))})
    samples = [[[] for _ in range(4)] for _ in outcomes]
    rng = random.Random(SEED)
    for _ in range(DRAWS):
        est = estimate(Counter(rng.randrange(len(matrices)) for _ in matrices))
        for o in range(2):
            for j in range(4):
                samples[o][j].append(est[o][j] if est[o] else None)
    return dict(days=len(rows), specification='return_pct = intercept + relative + morning_return_pct + day_range_pct',
                coefficient_unit='percentage points return per +1 predictor; relative +1 means an additional 100% of its trailing mean',
                outcomes={y: {k: dict(estimate=full[o][j] if full[o] else None, **interval(samples[o][j]))
                              for j, k in enumerate(predictors)} for o, y in enumerate(outcomes)})


def h1(rows, features, dates):
    prior = {d: dates[i-1] for i, d in enumerate(dates) if i}
    out = {}
    for mode in ['same_day', 'previous_day']:
        joined = []
        for r in rows:
            source_date = r['date'] if mode == 'same_day' else prior.get(r['date'])
            f = features.get(source_date, {})
            if 'relative' in f:
                joined.append(dict(r, relative=f['relative']))
        if len(joined) < 30:
            out[mode] = dict(days=len(joined), insufficient=True)
            continue
        cuts = [quantile([r['relative'] for r in joined], q) for q in [1/3, 2/3]]
        range_cuts = [quantile([r['range_pct'] for r in joined], q) for q in [1/3, 2/3]]
        for r in joined:
            r['tercile'] = tercile(r['relative'], cuts)
            r['range_group'] = tercile(r['range_pct'], range_cuts)
        base = bootstrap_groups(joined, 'tercile', LABELS, METRICS)
        # Same global relative-ratio cut points across range and gap strata.
        strata = {}
        for key in ['range_group', 'gap_group']:
            strata[key] = {}
            for name in sorted({r[key] for r in joined}):
                group = [r for r in joined if r[key] == name]
                strata[key][name] = bootstrap_groups(group, 'tercile', LABELS, METRICS)
        out[mode] = dict(days=len(joined), start=joined[0]['date'], end=joined[-1]['date'],
                         relative_cuts=cuts, range_cuts_pct=range_cuts, **base,
                         stratified=strata, ols=ols(joined))
    return out


H2_METRICS = ['forward20_pct', 'forward60_pct', 'drawdown5_20_pct', 'near_high3_pct']
PCT_NAMES = ['近一年低檔', '中間', '近一年高檔']


def pct_bucket(v):
    return PCT_NAMES[0] if v <= 10 else PCT_NAMES[2] if v >= 90 else PCT_NAMES[1]


def max_drawdown(values):
    peak, worst = values[0], 0
    for v in values[1:]:
        peak = max(peak, v)
        worst = min(worst, v/peak-1)
    return worst*100


def market_rows(dates, daily):
    rows = {}
    closes = [daily[d] for d in dates]
    for i, d in enumerate(dates):
        if d < '2021-01-01' or i < 249:
            continue
        high = max(closes[i-249:i+1])
        row = dict(date=d, month=d[:7], distance_high_pct=(closes[i]/high-1)*100,
                   near_high3_pct=100*int(closes[i] >= .97*high))
        for n in [20, 60]:
            row[f'forward{n}_pct'] = (closes[i+n]/closes[i]-1)*100 if i+n < len(dates) else None
        row['drawdown5_20_pct'] = 100*int(max_drawdown(closes[i:i+21]) <= -5) if i+20 < len(dates) else None
        row['decline10_60'] = max_drawdown(closes[i:i+61]) <= -10 if i+60 < len(dates) else None
        row['max_drawdown60_pct'] = max_drawdown(closes[i:i+61]) if i+60 < len(dates) else None
        # Also disclose loss from the event-day close, a stricter alternative to peak drawdown.
        row['min_return60_pct'] = (min(closes[i+1:i+61])/closes[i]-1)*100 if i+60 < len(dates) else None
        rows[d] = row
    return rows


def correlation(a, b):
    if len(a) < 3:
        return None
    ma, mb = st.mean(a), st.mean(b)
    va, vb = sum((v-ma)**2 for v in a), sum((v-mb)**2 for v in b)
    return sum((v-ma)*(w-mb) for v, w in zip(a, b))/math.sqrt(va*vb) if va*vb else None


def h2(features, market, dates):
    out = {}
    for key in ['percentile', 'avg20_percentile']:
        joined = [dict(r, percentile=features[d][key], bucket=pct_bucket(features[d][key]))
                  for d, r in market.items() if key in features.get(d, {})]
        if len(joined) < 30:
            out[key] = dict(days=len(joined), insufficient=True)
            continue
        out[key] = dict(start=joined[0]['date'], end=joined[-1]['date'], days=len(joined),
                        **bootstrap_groups(joined, 'bucket', PCT_NAMES, H2_METRICS, baseline=True))
    events = {'high': [], 'low': []}
    streaks = {'high': 0, 'low': 0}
    for d in dates:
        v = features.get(d, {}).get('avg20_percentile')
        if v is None:
            streaks = {'high': 0, 'low': 0}
            continue
        for side in ['high', 'low']:
            extreme = v >= 90 if side == 'high' else v <= 10
            if extreme and streaks[side] >= 20 and d in market:
                events[side].append(dict(market[d], percentile=v, preceding_nonextreme_days=streaks[side]))
            streaks[side] = 0 if extreme else streaks[side]+1
    index = {d: i for i, d in enumerate(dates)}
    for side, ev in list(events.items()):
        # Trigger events can still overlap in their 60-day outcomes. Disclose a
        # greedily spaced 60-session subset rather than calling them independent cycles.
        spaced, last = [], -10000
        for r in ev:
            i = index[r['date']]
            if i-last >= 60:
                spaced.append(r['date'])
                last = i
        events[side] = dict(count=len(ev), complete60_days=sum(r['forward60_pct'] is not None for r in ev),
                            events=ev, nonoverlap60_count=len(spaced), nonoverlap60_dates=spaced,
                            nonoverlap60_complete_count=sum(market[d]['forward60_pct'] is not None for d in spaced),
                            nonoverlap60_complete_dates=[d for d in spaced if market[d]['forward60_pct'] is not None])
    lag_rows = []
    for lag in range(-20, 21):
        pairs = []
        for d, r in market.items():
            i = index[d] + lag
            if 0 <= i < len(dates):
                p = features.get(d, {}).get('avg20_percentile')
                other = market.get(dates[i])
                if p is not None and other is not None:
                    pairs.append((p, other['distance_high_pct']))
        lag_rows.append(dict(lag=lag, days=len(pairs), correlation=correlation([a for a, b in pairs], [b for a, b in pairs])))
    out['events'] = events
    out['lead_lag'] = dict(definition='corr(ratio_avg20_percentile[t], TAIEX_distance_from_250day_high[t+lag]); positive lag means ratio leads index',
                           values=lag_rows, maximum=max(lag_rows, key=lambda r: r['correlation'] if r['correlation'] is not None else -2))
    return out


def svg_start(title):
    return [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 500" font-family="system-ui,sans-serif" font-size="12" fill="#333"><rect width="960" height="500" fill="white"/><title>{escape(title)}</title>',
            f'<text x="480" y="25" text-anchor="middle" font-size="18">{escape(title)}</text>']


def text(x, y, value, anchor='start', color='#333'):
    return f'<text x="{x:.2f}" y="{y:.2f}" text-anchor="{anchor}" fill="{color}">{escape(str(value))}</text>'


def svg_save(filename, parts):
    CHARTS.mkdir(parents=True, exist_ok=True)
    (CHARTS / filename).write_text(''.join(parts)+'</svg>\n', encoding='utf-8')


def grid(parts, low, high, unit):
    if high <= low:
        high = low+1
    y = lambda v: 395 - (v-low)/(high-low)*305
    parts.append(text(70, 75, unit))
    for i in range(6):
        v = low+(high-low)*i/5
        parts.append(f'<line x1="70" y1="{y(v):.2f}" x2="890" y2="{y(v):.2f}" stroke="#ddd"/>')
        parts.append(text(62, y(v)+4, f'{v:.2f}', 'end'))
    if low <= 0 <= high:
        parts.append(f'<line x1="70" y1="{y(0):.2f}" x2="890" y2="{y(0):.2f}" stroke="#777"/>')
    return y


def grouped_chart(filename, title, groups, series, unit, whiskers=False, baseline=None, footer=''):
    parts = svg_start(title)
    values = [0]
    for name, k, color in series:
        for label, r in groups:
            if r.get(k) is not None:
                values.append(r[k])
                ci = r.get('month_bootstrap95', {}).get(k, {})
                if whiskers:
                    values.extend(v for v in [ci.get('low'), ci.get('high')] if v is not None)
        if baseline and baseline.get(k) is not None:
            values.append(baseline[k])
    low, high = min(values), max(values)
    pad = max((high-low)*.15, .03)
    y = grid(parts, low-pad if low < 0 else 0, high+pad, unit)
    width = 820/len(groups)
    bar_width = min(55, width/(len(series)+2))
    for j, (name, k, color) in enumerate(series):
        parts.append(text(100+j*275, 53, name, color=color))
        if baseline and baseline.get(k) is not None:
            v = baseline[k]
            parts.append(f'<line x1="70" y1="{y(v):.2f}" x2="890" y2="{y(v):.2f}" stroke="{color}" stroke-dasharray="5 4"/>')
            parts.append(text(885, y(v)-5, f'全部日 {v:+.2f}%', 'end', color))
        for i, (label, r) in enumerate(groups):
            v = r.get(k)
            if v is None:
                continue
            x = 70+(i+.5)*width+(j-(len(series)-1)/2)*(bar_width+12)
            yy, zero = y(v), y(0)
            parts.append(f'<rect x="{x-bar_width/2:.2f}" y="{min(yy,zero):.2f}" width="{bar_width:.2f}" height="{max(abs(yy-zero),.5):.2f}" fill="{color}"><title>{escape(label)} {escape(name)} {v:.4f}%</title></rect>')
            ci = r.get('month_bootstrap95', {}).get(k, {})
            if whiskers and ci.get('low') is not None:
                a, b = y(ci['low']), y(ci['high'])
                parts.append(f'<path d="M{x:.2f} {a:.2f}V{b:.2f}M{x-5:.2f} {a:.2f}H{x+5:.2f}M{x-5:.2f} {b:.2f}H{x+5:.2f}" fill="none" stroke="#333"/>')
            label_y = min(yy, y(ci['high']))-8 if whiskers and ci.get('high') is not None else yy-8 if v >= 0 else yy+18
            parts.append(text(x, label_y, f'{v:+.3f}' if low < 0 else f'{v:.1f}', 'middle', color))
    for i, (label, r) in enumerate(groups):
        x = 70+(i+.5)*width
        parts.append(text(x, 422, label, 'middle'))
        parts.append(text(x, 441, f"{r['days']} 個交易日", 'middle'))
    parts.append(text(70, 478, footer))
    svg_save(filename, parts)


def charts(out, dates, daily, features):
    parts = svg_start('加權指數與當沖成交股數占市場比重：2020年至最新')
    ds = [d for d in dates if d >= '2020-01-02']
    left = [daily[d] for d in ds]
    right = [features[d]['avg20'] for d in ds if features.get(d, {}).get('avg20') is not None]
    yl = grid(parts, math.floor(min(left)/1000)*1000, math.ceil(max(left)/1000)*1000, '加權指數（點，左軸）')
    rlow, rhigh = math.floor(min(right)/5)*5, math.ceil(max(right)/5)*5
    yr = lambda v: 395-(v-rlow)/(rhigh-rlow)*305
    parts.append(text(890, 75, '當沖占比20日平均（%，右軸）', 'end', '#c55'))
    for i in range(6):
        v = rlow+(rhigh-rlow)*i/5
        parts.append(text(900, yr(v)+4, f'{v:.1f}', color='#c55'))
    for series, color in [(daily, '#2679c8'), ({d: f['avg20'] for d, f in features.items()}, '#c55')]:
        segments, segment = [], []
        for i, d in enumerate(ds):
            v = series.get(d)
            if v is None:
                if segment:
                    segments.append(segment)
                    segment = []
                continue
            x, yy = 70+i*820/(len(ds)-1), (yl(v) if color == '#2679c8' else yr(v))
            segment.append(f'{x:.2f},{yy:.2f}')
        if segment:
            segments.append(segment)
        for seg in segments:
            parts.append(f'<polyline fill="none" stroke="{color}" stroke-width="1.5" points="{" ".join(seg)}"/>')
    for year in sorted({d[:4] for d in ds}):
        i = next(i for i, d in enumerate(ds) if d.startswith(year))
        parts.append(text(70+i*820/(len(ds)-1), 425, year, 'middle'))
    parts.append(text(70, 478, f'官方每日收盤；當沖占比平均含當日及前19個交易日；雙軸尺度不同。最新指數 {ds[-1]}。'))
    svg_save('01-ratio-vs-taiex.svg', parts)
    same = out['primary']['h1']['same_day']
    groups = [(name, same['groups'][name]) for name in LABELS]
    grouped_chart('02-intraday-by-tercile.svg', '相對當沖占比分組：盤中高低點出現時段', groups,
                  [('先高後低', 'high_first_pct', '#2679c8'), ('高點在10:30前', 'high_before_1030_pct', '#c55'),
                   ('低點在13:00起', 'low_after_1300_pct', '#27956b')], '交易日機率（%）',
                  footer='相對占比＝當日占比÷之前60日平均；三等分；09:00:05–13:25:00，極值同價取首次。')
    grouped_chart('03-afternoon-return.svg', '相對當沖占比分組：午後至13:25的平均指數報酬', groups,
                  [('12:30→13:25', 'ret_1230_mean_pct', '#2679c8'), ('10:30→13:25', 'ret_1030_mean_pct', '#c55')],
                  '平均報酬（%）', whiskers=True,
                  footer='細線為按月份整批重抽2000次的95%區間；同日占比收盤後才知道；未扣成本。')
    market = out['primary']['h2']['percentile']
    grouped_chart('04-forward-return-by-percentile.svg', '當沖占比近一年百分位：往後20／60交易日平均指數報酬',
                  [(name, market['groups'][name]) for name in PCT_NAMES],
                  [('往後20交易日', 'forward20_pct', '#2679c8'), ('往後60交易日', 'forward60_pct', '#c55')],
                  '平均報酬（%）', whiskers=True, baseline=market['groups']['全部'],
                  footer='低檔≤第10百分位；高檔≥第90百分位；參照之前250日；虛線為同樣本全部日；期末未滿者不計。')


def fmt(v, digits=2, signed=False):
    return '資料不足' if v is None else format(v, f'+.{digits}f' if signed else f'.{digits}f')


def ci_text(r, unit='個百分點'):
    return f"{fmt(r['estimate'], 3, True)}{unit}（按月份重抽的95%區間 {fmt(r['low'], 3, True)}至{fmt(r['high'], 3, True)}{unit}）"


def draft(out):
    a = out['primary']['h1']['same_day']
    pred = out['primary']['h1']['previous_day']
    m = out['primary']['h2']['percentile']
    ma = out['primary']['h2']['avg20_percentile']
    lo, hi = a['groups']['偏低'], a['groups']['偏高']
    delta = a['differences']['偏高−偏低']
    high, low, base = [m['groups'][name] for name in ['近一年高檔', '近一年低檔', '全部']]
    ol = a['ols']['outcomes']['ret_1230_mean_pct']['relative']
    ol1030 = a['ols']['outcomes']['ret_1030_mean_pct']['relative']
    secondary_market = out['secondary_buy_amount']['h2']['percentile']
    gap_groups = a['stratified']['gap_group']
    h1_supported = delta['high_first_pct']['low'] > 0 and delta['ret_1230_mean_pct']['high'] < 0 and ol['high'] < 0
    h2_supported = (m['differences']['近一年高檔']['forward60_pct']['high'] < 0
                    and m['differences']['近一年低檔']['forward60_pct']['low'] > 0)
    assoc = (any(delta[k]['low'] > 0 for k in ['high_first_pct', 'high_before_1030_pct', 'low_after_1300_pct'])
             or any(delta[k]['high'] < 0 for k in ['ret_1230_mean_pct', 'ret_1030_mean_pct'])
             or m['differences']['近一年高檔']['near_high3_pct']['low'] > 0
             or m['differences']['近一年高檔']['forward60_pct']['high'] < 0
             or m['differences']['近一年低檔']['forward60_pct']['low'] > 0)
    verdict = '成立' if h1_supported and h2_supported else '有條件' if h1_supported or h2_supported or assoc else '不成立'
    events = out['primary']['h2']['events']
    lag = out['primary']['h2']['lead_lag']['maximum']
    amount_delta = out['secondary_buy_amount']['h1']['same_day']['differences']['偏高−偏低']['ret_1230_mean_pct']
    findings = [
        f"H1盤中形狀：相對占比偏高有{hi['days']}個交易日，先高後低機率{fmt(hi['high_first_pct'])}%；偏低有{lo['days']}個交易日，機率{fmt(lo['high_first_pct'])}%。偏高減偏低的機率差為{ci_text(delta['high_first_pct'])}。",
        f"H1午後報酬：偏高日12:30至13:25平均報酬{fmt(hi['ret_1230_mean_pct'], 3, True)}%，偏低日{fmt(lo['ret_1230_mean_pct'], 3, True)}%；兩組差{ci_text(delta['ret_1230_mean_pct'])}。10:30至13:25平均報酬差{ci_text(delta['ret_1030_mean_pct'])}。",
        f"控制早盤報酬與當日振幅後，相對當沖占比每增加1倍基準，12:30至13:25報酬的迴歸差為{ci_text(ol)}；10:30至13:25則為{ci_text(ol1030)}。振幅與當日占比都含午後資訊，這是描述性調整，不能證明當沖造成收盤賣壓。",
        f"事前預測：用前一交易日相對占比分組，今天12:30至13:25平均報酬的偏高減偏低差為{ci_text(pred['differences']['偏高−偏低']['ret_1230_mean_pct'])}。改以當沖買進金額占比衡量，同日偏高減偏低差為{ci_text(amount_delta)}。",
        f"H2當下位置：當沖占比近一年高檔共{high['days']}個交易日，指數距250日收盤高點3%以內的機率為{fmt(high['near_high3_pct'])}%；低檔{fmt(low['near_high3_pct'])}%，全部日{fmt(base['near_high3_pct'])}%。接近高點不等於即將反轉。",
        f"H2後續報酬：高檔日往後20／60個交易日平均報酬為{fmt(high['forward20_pct'], 2, True)}%／{fmt(high['forward60_pct'], 2, True)}%；低檔為{fmt(low['forward20_pct'], 2, True)}%／{fmt(low['forward60_pct'], 2, True)}%；全部日為{fmt(base['forward20_pct'], 2, True)}%／{fmt(base['forward60_pct'], 2, True)}%。高檔日60日報酬減全部日為{ci_text(m['differences']['近一年高檔']['forward60_pct'])}。",
        f"往後20個交易日內，從期間累積收盤高點回落至少5%的機率：高檔{fmt(high['drawdown5_20_pct'])}%、低檔{fmt(low['drawdown5_20_pct'])}%、全部日{fmt(base['drawdown5_20_pct'])}%。不是單純跌破訊號日收盤5%。",
        f"20日平均占比首次進高檔、且此前連續至少20個交易日未在高檔，共{events['high']['count']}次；低檔同法共{events['low']['count']}次。再間隔至少60個交易日且有完整後續資料，只剩高檔{events['high']['nonoverlap60_complete_count']}次、低檔{events['low']['nonoverlap60_complete_count']}次，仍不能視為獨立景氣循環。",
        f"20日平均占比百分位與指數距高點的相關性，在位移{lag['lag']:+d}個交易日時最高，相關係數{fmt(lag['correlation'], 3)}（正位移表示當沖領先；負位移表示落後）。最高值落在前後20個交易日搜尋範圍的邊界，不能定位實際領先期或證明頭部轉折。",
        f"平滑後再分組：20日平均當沖占比高檔日的60日平均報酬為{fmt(ma['groups']['近一年高檔']['forward60_pct'], 2, True)}%，低檔為{fmt(ma['groups']['近一年低檔']['forward60_pct'], 2, True)}%；完整事件日期、控制分組與區間見結果檔。"
    ]
    findings.insert(2, '依振幅分低／中／高三組，偏高占比日減偏低占比日的12:30至13:25平均報酬差，三組的95%區間都包含零；沒有一致的午後賣壓。依開盤分組，先高後低的機率差依序為：' + '；'.join(
        f"{name}（{gap_groups[name]['groups']['全部']['days']}個交易日）{ci_text(gap_groups[name]['differences']['偏高−偏低']['high_first_pct'])}"
        for name in ['平開', '跳空開高', '跳空開低']) + '。盤中形狀的方向會隨跳空方向改變。')
    findings.append(f"金額指標的穩健性檢查：以當沖買進金額占比分組，高檔／低檔日往後60個交易日平均報酬為{fmt(secondary_market['groups']['近一年高檔']['forward60_pct'], 2, True)}%／{fmt(secondary_market['groups']['近一年低檔']['forward60_pct'], 2, True)}%；高檔減全部日為{ci_text(secondary_market['differences']['近一年高檔']['forward60_pct'])}，低檔減全部日為{ci_text(secondary_market['differences']['近一年低檔']['forward60_pct'])}。股數指標的後續強弱差異未在金額指標重現，不宜反過來當成追漲策略。")
    explanation = ('H1的盤中方向在控制後仍有支持。' if h1_supported else 'H1未同時通過盤中形狀、午後報酬與控制後方向的檢查。') + ('H2的高檔反轉與低檔反彈都有支持。' if h2_supported else 'H2未同時支持高檔後跌、低檔後漲，不能據此辨識頭底。')
    if verdict == '有條件':
        explanation = '只支持部分盤中形狀的關聯；沒有支持一致的尾盤賣壓，也不能用當沖占比辨識頭底。'
    coverage = out['coverage']
    return dict(id='2026-11-13-daytrade', date='2026-11-13', category='盤中時段／當沖',
                title='當沖會讓大盤早高尾低嗎？當沖占比能辨識頭底嗎？',
                question='當沖客早上買進等上漲、收盤前必須賣出，所以當沖占比高的大盤日會早盤上漲、尾盤走低嗎？市場熱、當沖占比高是否接近頭部，當沖占比低是否接近底部？',
                verdict=verdict, verdictNote=explanation,
                summary=f"盤中檢查{a['days']}個交易日；市場位置檢查{m['days']}個交易日。"+explanation,
                method=(
                    f"當沖占比＝證交所當日沖銷總成交股數占全市場成交股數的百分比；次要檢查改用當沖買進成交金額占比。"
                    f"相對當沖占比＝當日占比÷之前60個交易日平均（平均不含當日）。"
                    f"盤中樣本依相對值由小到大分成天數相近的三組：偏低≤{a['relative_cuts'][0]:.6f}倍，普通>{a['relative_cuts'][0]:.6f}倍且≤{a['relative_cuts'][1]:.6f}倍，偏高>{a['relative_cuts'][1]:.6f}倍；控制分組仍沿用同一界線。"
                    f"盤中沿用09:00:05至13:25:00的5秒指數；高低點同價取首次；平開為相對昨收介於−0.5%與+0.5%之間，達+0.5%歸跳空開高、達−0.5%歸跳空開低。"
                    f"振幅＝盤中高低點差÷昨收；低振幅≤{a['range_cuts_pct'][0]:.6f}%，中振幅介於兩界線之間，高振幅>{a['range_cuts_pct'][1]:.6f}%，等於上界歸中組。"
                    f"市場高檔指今日當沖占比高於之前250個交易日中約九成的日子（第90百分位以上，位於最高約10%）；低檔指低於約九成的日子（第10百分位以下，位於最低約10%）；兩者之間為中間組；相同方法另檢查含今日及前19個交易日的20日平均占比。"
                    f"百分位同值取中間名次。"
                    f"250日高點為含當日的250日最高收盤；後續報酬用官方收盤。"
                    f"資料涵蓋{coverage['ratio']['start']}至{coverage['ratio']['end']}；往後報酬不足20或60個交易日者，各自排除並揭露分母。"
                    f"區間以整個月份為單位重抽{DRAWS}次，固定亂數種子{SEED}，取中間95%的結果；機率差單位為百分點。"
                ),
                stats=[dict(label='盤中樣本', value=f"{a['days']}個交易日"),
                       dict(label='偏高日12:30至13:25平均報酬', value=f"{fmt(hi['ret_1230_mean_pct'], 3, True)}%"),
                       dict(label='高檔日往後60交易日平均報酬', value=f"{fmt(high['forward60_pct'], 2, True)}%", note=f"有完整後續資料{high['forward60_pct_days']}個交易日"),
                       dict(label='低檔日往後60交易日平均報酬', value=f"{fmt(low['forward60_pct'], 2, True)}%", note=f"有完整後續資料{low['forward60_pct_days']}個交易日")],
                findings=findings,
                caveats=['證交所未拆先買後賣與先賣後買；多單尾盤賣出與空單尾盤買回的壓力可能互抵，不能把總當沖量都視為尾盤賣壓。',
                         '當日占比收盤後才知道；同日分組只能研究關聯，前一日數值可事前知道，但本研究分組界線依全樣本估計，尚未做樣本外校準、交易成本與可執行績效檢驗。',
                         '暖身後約五年多，獨立頭底循環很少；相鄰20／60日報酬互相重疊，月份重抽保留月內依賴，但60日效果跨月，區間仍可能偏窄；沒有校正多重比較。',
                         '只檢查上市市場總當沖與加權指數，含不同證券的組成變化；不能直接外推個股或推論交易者買賣動機。',
                         '證交所說明當沖資料在成交日後兩個交易日內可能修訂；最新兩日為抓取當時的版本。',
                         '13:25視為連續交易收盤，不含13:30集合競價；市場層次則使用官方每日收盤。當日振幅是事後控制，可能阻斷或引入關聯，不能取代因果辨識。',
                         f"有效當沖資料{coverage['ratio']['valid_dates']}個交易日，歷史缺漏{len(coverage['ratio']['missing_trading_dates'])}日；最新尚無彙總的交易日：{'、'.join(coverage['ratio']['unavailable_after_latest']) or '沒有'}。官方指數收盤至{coverage['daily_end']}。可用樣本、缺檔與欄位版本逐項列在結果檔；尚未走完的後續期間不當成零報酬或未跌。"],
                nextIdeas=['延長資料期間；拆分個股與證券類型，搭配可辨識方向的逐筆或分時當沖資料，才更接近檢驗尾盤平倉機制。'],
                source=dict(script='scripts/research-daytrade.py', results='data/backtest/daytrade/results.json'),
                charts=[dict(file=f, caption=c) for f, c in [
                    ('01-ratio-vs-taiex.svg', '2020年至最新的指數與20日平均當沖占比；兩軸單位不同。'),
                    ('02-intraday-by-tercile.svg', '三組盤中形狀機率與各組交易日數。'),
                    ('03-afternoon-return.svg', '三組午後平均報酬，細線為按月份重抽的95%區間。'),
                    ('04-forward-return-by-percentile.svg', '高低檔後20／60日平均報酬；虛線為全部日基準。')]])


def analyze():
    daily = daily_data()
    dates = sorted(d for d in daily if d <= END.isoformat())
    values, ratio_audit = ratios(dates)
    if not values:
        raise ValueError('No valid ratio cache; run --fetch-only first')
    print(f'ANALYZE ratio {len(values)} dates; missing {len(ratio_audit["missing_trading_dates"])}', flush=True)
    rows, intraday_audit = intraday_rows(daily)
    print(f'ANALYZE intraday {len(rows)} dates loaded', flush=True)
    market = market_rows(dates, daily)
    out = dict(generated_at=datetime.now(timezone.utc).isoformat(),
               method=dict(source_url=URL+'TWTB4U?response=json&date=YYYYMMDD&selectType=All',
                           daily_extension_url=URL+'FMTQIK?response=json&date=YYYYMM01',
                           primary='當日沖銷交易總成交股數占市場比重%',
                           secondary='當日沖銷交易總買進成交金額占市場比重%',
                           bootstrap='calendar-month cluster resampling, paired contrasts, fixed tercile cuts',
                           draws=DRAWS, seed=SEED, units='returns in percent, probability in percent, probability differences in percentage points',
                           missing='no filling; require full consecutive-calendar rolling windows',
                           gaps='flat strictly between -0.5% and +0.5%, exact boundaries assigned to gap groups',
                           drawdown='running closing high includes event day; full next 20/60 trading sessions required'),
               coverage=dict(ratio=ratio_audit, intraday=intraday_audit,
                             daily_start=dates[0], daily_end=dates[-1],
                             ratio_without_daily=sorted(set(values)-set(dates))))
    features_primary = None
    for field, key in [('ratio', 'primary'), ('buy_ratio', 'secondary_buy_amount')]:
        features = rolling_features(dates, values, field)
        if field == 'ratio':
            features_primary = features
        print(f'ANALYZE {field} H1 bootstrap', flush=True)
        one = h1(rows, features, dates)
        print(f'ANALYZE {field} H2 bootstrap', flush=True)
        two = h2(features, market, dates)
        out[key] = dict(h1=one, h2=two)
    status_path = BASE / 'fetch-status.json'
    if status_path.exists():
        out['coverage']['fetch_status'] = json.loads(status_path.read_text())
    save(BASE / 'results.json', out)
    if out['primary']['h1']['same_day'].get('insufficient') or out['primary']['h2']['percentile'].get('insufficient'):
        print('Analysis partial: insufficient H1/H2 sample for charts/draft', flush=True)
        return
    charts(out, dates, daily, features_primary)
    save(BASE / 'draft-entry.json', draft(out))
    print(f'COMPLETE {BASE / "results.json"}; draft-entry.json; four SVG charts', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    flags = parser.add_mutually_exclusive_group()
    flags.add_argument('--fetch-only', action='store_true')
    flags.add_argument('--analyze-only', action='store_true')
    args = parser.parse_args()
    if not args.analyze_only:
        fetch()
    if not args.fetch_only:
        analyze()


if __name__ == '__main__':
    main()
