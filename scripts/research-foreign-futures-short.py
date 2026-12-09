#!/usr/bin/env python3
"""Foreign TX positions versus TAIEX: reproducible descriptive/event study.

Python standard library only. Frozen as-of date, immutable raw-response caches,
no production imports/writes. All returns are decimal; currency is TWD unless
a key specifies units. Run: python3 scripts/research-foreign-futures-short.py
Zigzag labels are retrospective evaluation targets, NEVER signal inputs.
"""
import concurrent.futures
import hashlib
import json
import math
import random
import statistics as st
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections import defaultdict
from html import escape
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / 'data/backtest/foreign-futures'
CHARTS = ROOT / 'research/factor-lab/charts/2026-11-06-foreign-futures-short'
ASOF = '2026-11-06'
START = '2018-06-05'
BOOT = 1000
PERIODS = {'P1': (START, '2022-12-30'), 'P2': ('2023-01-03', ASOF),
           'P2b': ('2024-01-01', ASOF)}
HORIZONS = (5, 10, 20, 60)
COLORS = ['#2f7fd8', '#d38428', '#8b68c9', '#189b8e']


def read_url(url):
    request = urllib.request.Request(url, headers={'User-Agent': 'stock-research/1.0'})
    with urllib.request.urlopen(request, timeout=90) as response:
        return json.load(response)


def cached(name, url, finmind=False):
    """Same read-through JSON cache pattern as research-taiex-factors.py.

    Retain full response, URL and a fixed query end date; never cache errors.
    Empty TMF pre-launch responses are valid and retained.
    """
    path = CACHE / name
    if not path.exists():
        for attempt in range(3):
            try:
                payload = read_url(url)
                if finmind and (payload.get('status') != 200 or not isinstance(payload.get('data'), list)):
                    raise ValueError(str(payload)[:250])
                path.write_text(json.dumps({'url': url, 'response': payload}, ensure_ascii=False))
                print('cached', name, flush=True)
                break
            except Exception:
                if attempt == 2:
                    raise
                time.sleep(2 ** attempt)
    return json.loads(path.read_text())['response']


def fm(dataset, data_id, year):
    query = {'dataset': dataset, 'start_date': f'{year}-01-01',
             'end_date': min(ASOF, f'{year}-12-31')}
    if data_id:
        query['data_id'] = data_id
    url = 'https://api.finmindtrade.com/api/v4/data?' + urllib.parse.urlencode(query)
    return cached(f'{dataset}-{data_id or "all"}-{year}.json', url, True)['data']


def acquire():
    CACHE.mkdir(parents=True, exist_ok=True)
    CHARTS.mkdir(parents=True, exist_ok=True)
    requests = [('TaiwanStockPrice', 'TAIEX', y) for y in range(2017, 2027)]
    requests += [('TaiwanFuturesInstitutionalInvestors', k, y)
                 for k in ('TX', 'MTX', 'TMF') for y in range(2018 if k != 'TMF' else 2024, 2027)]
    requests += [(k, v, y) for k, v in [('TaiwanStockTotalInstitutionalInvestors', ''),
                                        ('TaiwanFuturesDaily', 'TX')] for y in range(2018, 2027)]
    result = defaultdict(list)
    # Concurrent HTTP requests, not agents. Small pool respects free API limits.
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        futures = {pool.submit(fm, *r): r for r in requests}
        for future in concurrent.futures.as_completed(futures):
            dataset, key, _ = futures[future]
            result[(dataset, key)].extend(future.result())
    verification = []
    missing_months={r['date'][:7].replace('-','') for r in result[('TaiwanStockPrice','TAIEX')] if r['Trading_money']<=0}
    for month in sorted({'201806','202212','202611'}|missing_months):
        url = f'https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date={month}01&response=json'
        verification.append(cached(f'twse-turnover-{month}.json', url))
    return result, verification


def avg(v):
    return st.mean(v) if v else None


def summary(v):
    return {'n': len(v), 'smallSample': len(v) < 5, 'mean': avg(v),
            'median': st.median(v) if v else None,
            'winRate': sum(x > 0 for x in v) / len(v) if v else None}


def percentile(v, x):
    # Midrank: a new minimum in a 250-observation inclusive window is 0.2%.
    return 100 * (sum(z < x for z in v) + .5 * sum(z == x for z in v)) / len(v)


def corr(x, y):
    if len(x) < 3:
        return None
    mx, my = avg(x), avg(y)
    xx, yy = sum((v - mx)**2 for v in x), sum((v - my)**2 for v in y)
    return sum((a - mx) * (b - my) for a, b in zip(x, y)) / math.sqrt(xx * yy) if xx * yy else None


def regression(x, y):
    if len(x) < 3 or st.pvariance(x) == 0:
        return {'n': len(x), 'slope': None, 'intercept': None, 'r2': None}
    mx, my = avg(x), avg(y)
    slope = sum((a - mx) * (b - my) for a, b in zip(x, y)) / sum((a - mx)**2 for a in x)
    return {'n': len(x), 'slope': slope, 'intercept': avg(y) - slope * avg(x), 'r2': corr(x, y)**2}


def quantile(v, q):
    if not v:
        return None
    v = sorted(v)
    p = (len(v) - 1) * q
    a = int(p)
    return v[a] + (v[min(a + 1, len(v) - 1)] - v[a]) * (p - a)


def ci(v):
    return [quantile(v, .025), quantile(v, .975)] if v else [None, None]


def rng(key):
    return random.Random(int(hashlib.sha256(key.encode()).hexdigest()[:16], 16))


def dd_bucket(dd):
    return 0 if dd < .05 else 1 if dd < .10 else 2 if dd < .20 else 3


def prepare(raw, verification):
    prices = sorted((dict(r) for r in raw[('TaiwanStockPrice', 'TAIEX')]), key=lambda r: r['date'])
    prices = [r for r in prices if 0 < r['close'] and r['date'] <= ASOF]
    assert len({r['date'] for r in prices}) == len(prices)
    positions = {}
    for key in ('TX', 'MTX', 'TMF'):
        rows = [r for r in raw[('TaiwanFuturesInstitutionalInvestors', key)]
                if r['institutional_investors'] == '外資']
        assert len({r['date'] for r in rows}) == len(rows), key
        positions[key] = {r['date']: r for r in rows}
    spot = {r['date']: r['buy'] - r['sell'] for r in raw[('TaiwanStockTotalInstitutionalInvestors', '')]
            if r['name'] == 'Foreign_Investor'}
    oi = defaultdict(float)
    oi_keys = set()
    for r in raw[('TaiwanFuturesDaily', 'TX')]:
        if r['trading_session'] == 'position' and '/' not in r['contract_date']:
            key = (r['date'], r['contract_date'])
            assert key not in oi_keys, key
            oi_keys.add(key)
            oi[r['date']] += r['open_interest']
    check,repairs = [],[]
    bydate = {r['date']: r for r in prices}
    for response in verification:
        assert response.get('stat') == 'OK', response
        for r in response['data']:
            y, m, d = map(int, r[0].split('/'))
            date = f'{y + 1911:04}-{m:02}-{d:02}'
            if date in bydate:
                official = float(r[2].replace(',', ''))
                original=bydate[date]['Trading_money']
                if original<=0 and official>0:
                    repairs.append({'date':date,'original':original,'repaired':official,'source':'TWSE FMTQIK'})
                    bydate[date]['Trading_money']=official
                check.append({'date': date, 'finmindRaw':original,'valueUsed':bydate[date]['Trading_money'], 'twse': official,
                              'repaired':original<=0 and official>0, 'match':bydate[date]['Trading_money']==official})
    assert check and all(r['match'] for r in check), 'Trading_money validation failed'
    assert all(r['Trading_money']>0 for r in prices), 'Unrepaired nonpositive turnover'
    closes = [r['close'] for r in prices]
    data = []
    mcap_ratio = 31.83e12 / 10642.86  # 2017 end TWSE annual report, approximate TWD market cap.
    tmf_start = min(positions['TMF']) if positions['TMF'] else None
    missing = defaultdict(list)
    for j, p in enumerate(prices):
        date = p['date']
        if date < START:
            continue
        row = {'date': date, 'close': p['close'], 'low': p['min'], 'tradingMoney': p['Trading_money'],
               'previousClose':closes[j-1], 'previousCloseDate':prices[j-1]['date'],
               'return1': p['close'] / closes[j - 1] - 1,
               'return20': p['close'] / closes[j - 20] - 1,
               'drawdown250': 1 - p['close'] / max(closes[j - 249:j + 1]),
               'rangePosition250': (p['close'] - min(closes[j - 249:j + 1])) /
               (max(closes[j - 249:j + 1]) - min(closes[j - 249:j + 1])),
               'mcap': p['close'] * mcap_ratio}
        row['turnoverMean20'] = avg([x['Trading_money'] for x in prices[j - 19:j + 1]])
        for key in ('TX', 'MTX', 'TMF'):
            r = positions[key].get(date)
            if r:
                row[key + '_net'] = r['long_open_interest_balance_volume'] - r['short_open_interest_balance_volume']
                if key == 'TX':
                    row.update(net=row[key + '_net'], gross_short=r['short_open_interest_balance_volume'],
                               gross_long=r['long_open_interest_balance_volume'])
            elif key == 'TMF' and tmf_start and date < tmf_start:
                row[key + '_net'] = 0  # nonexistent contract, NOT missing post-launch data
            else:
                row[key + '_net'] = None
                missing[key].append(date)
        if 'net' not in row:
            raise ValueError('Missing TX on index trading day: ' + date)
        row['net_eq'] = (row['net'] + row['MTX_net'] / 4 + row['TMF_net'] / 40
                         if row['MTX_net'] is not None and row['TMF_net'] is not None else None)
        row['nominal'] = row['net'] * 200 * row['close']
        row['nominalMcap'] = row['nominal'] / row['mcap']
        row['marketOI'] = oi.get(date)
        row['shortOIShare'] = row['gross_short'] / oi[date] if oi.get(date) else None
        row['spot'] = spot.get(date)
        if row['spot'] is None:
            missing['spot'].append(date)
        row['spotYi'] = row['spot'] / 1e8 if row['spot'] is not None else None
        row['spotTurnover'] = row['spot'] / row['turnoverMean20'] if row['spot'] is not None else None
        row['spotMcap'] = row['spot'] / row['mcap'] if row['spot'] is not None else None
        row['ddBucket'] = dd_bucket(row['drawdown250'])
        data.append(row)
    for i, row in enumerate(data):
        for field in ('net', 'gross_short', 'gross_long', 'net_eq'):
            for h in (1, 5, 20):
                row[f'd{h}_{field}'] = row[field] - data[i - h][field] if i >= h and row[field] is not None and data[i - h][field] is not None else None
        row['netPct250'] = percentile([r['net'] for r in data[i - 249:i + 1]], row['net']) if i >= 249 else None
        row['zDnet5'] = None
        if i >= 254:
            v = [r['d5_net'] for r in data[i - 249:i + 1]]
            sd = st.pstdev(v)
            row['zDnet5'] = (row['d5_net'] - avg(v)) / sd if sd else None
        v = [r['spotTurnover'] for r in data[max(0, i - 4):i + 1]]
        row['spot5SumDailyTurnover20Ratios'] = sum(v) if i >= 4 and all(x is not None for x in v) else None
        past5=data[max(0,i-4):i+1]
        row['spot5Turnover'] = (sum(x['spot'] for x in past5)/sum(x['tradingMoney'] for x in past5)
                                if i>=4 and all(x['spot'] is not None for x in past5) else None)
        row['spotExtreme'] = False
        if i >= 253 and row['spot5Turnover'] is not None:
            v = [r['spot5Turnover'] for r in data[i - 249:i + 1]]
            if all(x is not None for x in v):
                row['spotExtreme'] = row['spot5Turnover'] < 0 and percentile(v, row['spot5Turnover']) <= 10
    for date, expected in [('2026-11-05', -95651), ('2026-08-03', -90038)]:
        found = next((r['net'] for r in data if r['date'] == date), None)
        assert found == expected, (date, found, expected)
    metadata = {'missing': dict(missing), 'tmfFirstDate': tmf_start, 'turnoverValidation': check, 'turnoverRepairs':repairs,
                'turnoverDefinition':'TWSE FMTQIK listed-market securities turnover, includes ETFs etc.; not TWSE+TPEx nor stocks-only. Zero FinMind values repaired using official same-date amounts, raw caches unchanged.',
                'mcapSource': {'method': 'estimated_index_times_initial_mcap_over_index',
                'anchorDate': '2017-12-29', 'anchorMcapTWD': 31.83e12, 'anchorIndex': 10642.86,
                'url': 'https://www.twse.com.tw/downloads/zh/about/company/annual_107.pdf',
                'approximate': True, 'warning': 'Fixed divisor ignores listings, capital changes and float drift. mcap ratios are rescaled raw contracts/spot divided by index; NOT independent evidence.',
                'attempts': ['TWSE OpenAPI swagger: no historical aggregate mcap endpoint',
                'TWSE statistics/FRSR001: 404', 'TWSE monthly statistics page: download interface, no direct historical JSON located in bounded search']}}
    return data, metadata


def in_period(data, i, phase, end=None, begin=None):
    lo, hi = PERIODS[phase]
    return (0 <= (begin if begin is not None else i) and
            (end if end is not None else i) < len(data) and
            lo <= data[begin if begin is not None else i]['date'] and
            data[end if end is not None else i]['date'] <= hi)


def clustered_corr(pairs, key):
    """Pairs = (month, x, y), resample whole calendar months."""
    groups = defaultdict(list)
    for month, x, y in pairs:
        groups[month].append((x, y))
    moments = []
    for v in groups.values():
        moments.append((len(v), sum(x for x,y in v), sum(y for x,y in v),
                        sum(x*x for x,y in v), sum(y*y for x,y in v), sum(x*y for x,y in v)))
    generator, draws = rng(key), []
    for _ in range(BOOT):
        # One shared resample for ALL moments (preserves the joint distribution).
        sample = generator.choices(moments, k=len(moments))
        if not sample:
            continue
        nn, sx, sy, sxx, syy, sxy = [sum(v[j] for v in sample) for j in range(6)]
        den = (sxx - sx*sx/nn) * (syy - sy*sy/nn)
        if den > 0:
            draws.append((sxy - sx*sy/nn) / math.sqrt(den))
    return {'n': len(pairs), 'months': len(groups), 'r': corr([x for _,x,y in pairs], [y for _,x,y in pairs]),
            'ci95': ci(draws), 'ciMethod': 'calendar_month_cluster_percentile_bootstrap'}


def analysis_a(data):
    output = {}
    for phase in PERIODS:
        idx = [i for i in range(len(data)) if in_period(data, i, phase)]
        fields = ('net', 'gross_short', 'gross_long', 'net_eq')
        levels = {}
        for field in fields:
            valid = [i for i in idx if data[i][field] is not None]
            levels[field] = {'n': len(valid), 'logIndex': corr([data[i][field] for i in valid], [math.log(data[i]['close']) for i in valid]),
                             'rangePosition250': corr([data[i][field] for i in valid], [data[i]['rangePosition250'] for i in valid])}
        changes = {}
        for h in (1, 5, 20):
            changes[str(h)] = {}
            for field in fields:
                valid = [i for i in idx if in_period(data, i, phase, begin=i-h) and data[i][f'd{h}_{field}'] is not None]
                pairs = [(data[i]['date'][:7], data[i][f'd{h}_{field}'], data[i]['close']/data[i-h]['close']-1) for i in valid]
                changes[str(h)][field] = clustered_corr(pairs, phase+str(h)+field)
                if h == 20:
                    nonoverlap = valid[::20]
                    changes[str(h)][field]['nonoverlap'] = {'n': len(nonoverlap), 'r': corr(
                        [data[i][f'd{h}_{field}'] for i in nonoverlap], [data[i]['close']/data[i-h]['close']-1 for i in nonoverlap])}
        buckets = {}
        for name, labels, classify in (
            ('return20', ['<-3%', '-3%..+3%', '>+3%'], lambda r: 0 if r['return20'] < -.03 else 2 if r['return20'] > .03 else 1),
            ('drawdown250', ['0..5%', '5..10%', '10..20%', '>20%'], lambda r: r['ddBucket'])):
            buckets[name] = []
            for b, label in enumerate(labels):
                valid = [i for i in idx if classify(data[i]) == b and in_period(data, i, phase, end=i+20)]
                buckets[name].append({'bucket': label, 'n': len(valid),
                    'forward20DeltaNet': avg([data[i+20]['net']-data[i]['net'] for i in valid]),
                    'forward20DeltaGrossShort': avg([data[i+20]['gross_short']-data[i]['gross_short'] for i in valid]),
                    'smallSample': len(valid)<5})
        lead = []
        for k in range(-20, 21, 5):
            valid = [i for i in idx if in_period(data, i, phase, begin=min(i-5,i+k-5), end=max(i,i+k))]
            lead.append({'k': k, **clustered_corr([(data[i]['date'][:7], data[i]['d5_net'],
                          data[i+k]['close']/data[i+k-5]['close']-1) for i in valid], phase+'lead'+str(k))})
        rolling = []
        for i in idx:
            valid = list(range(i-119, i+1))
            if valid[0] >= 1:
                rolling.append({'date': data[i]['date'], 'r': corr([data[j]['d1_net'] for j in valid], [data[j]['return1'] for j in valid])})
        output[phase] = {'n': len(idx), 'levels': levels, 'changes': changes, 'buckets': buckets,
                         'leadLag': lead, 'rolling120': rolling,
                         'levelWarning': 'Levels, especially logIndex, can be spurious under shared trends.',
                         'leadLagConvention': 'k>0: position change precedes return; k<0: position change follows return. Both windows end at their indicated t.'}
    return output


SCALES = {'per100Yi': ('spot', 1e10), 'per1pctTurnover20': ('spotTurnover', .01),
          'per001pctMcap': ('spotMcap', .0001)}


def analysis_b(data):
    daily = {}
    groups = {**PERIODS, **{str(y): (f'{y}-01-01', f'{y}-12-31') for y in range(2018, 2027)}}
    for phase, (lo, hi) in groups.items():
        valid = [r for r in data if lo <= r['date'] <= hi and r['spot'] is not None]
        daily[phase] = {name: regression([r[field]/unit for r in valid], [r['return1'] for r in valid])
                        for name,(field,unit) in SCALES.items()}
    windows = []
    for i in range(5, len(data)):
        rows = data[i-5:i+1]
        if any(r['spot'] is None for r in rows):
            continue
        windows.append({'start': rows[0]['date'], 'end': rows[-1]['date'], 'previousCloseDate': rows[0]['previousCloseDate'],
                        'previousClose': rows[0]['previousClose'], 'endClose': data[i]['close'],
                        'return': data[i]['close']/rows[0]['previousClose']-1,
                        **{name: sum(r[field]/unit for r in rows) for name,(field,unit) in SCALES.items()}})
    recent = next(w for w in windows if w['start']=='2026-10-29' and w['end']=='2026-11-05')
    compare = {}
    for phase in PERIODS:
        lo, hi = PERIODS[phase]
        history = [w for w in windows if lo <= w['start'] and w['end'] <= hi and w['end'] < recent['start']]
        scales = {}
        for name in SCALES:
            fit = regression([w[name] for w in history], [w['return'] for w in history])
            predicted = fit['intercept']+fit['slope']*recent[name] if fit['slope'] is not None else None
            scales[name] = {'sellingMagnitudePercentile': percentile([-w[name] for w in history], -recent[name]) if history else None,
                            'fit': fit, 'expectedReturn': predicted,
                            'actualMinusExpected': recent['return']-predicted if predicted is not None else None,
                            'outsideTrainingRange': bool(history and not min(w[name] for w in history) <= recent[name] <= max(w[name] for w in history))}
        compare[phase] = {'historicalWindows': len(history),
                         'returnLowerTailPercentile': percentile([w['return'] for w in history], recent['return']) if history else None,
                         'scales': scales}
    history = [w for w in windows if w['end'] < recent['start']]
    compare['ALL'] = {'historicalWindows': len(history),
                     'returnLowerTailPercentile': percentile([w['return'] for w in history],recent['return']),
                     'scales': {name: {'sellingMagnitudePercentile':percentile([-w[name] for w in history],-recent[name]),
                                      'fit':regression([w[name] for w in history],[w['return'] for w in history])} for name in SCALES}}
    for name, item in compare['ALL']['scales'].items():
        f = item['fit']
        item['expectedReturn'] = f['intercept']+f['slope']*recent[name]
        item['actualMinusExpected'] = recent['return']-item['expectedReturn']
        item['outsideTrainingRange'] = not min(w[name] for w in history)<=recent[name]<=max(w[name] for w in history)
    return {'dailyRegressions': daily, 'recent6': {**recent, 'spotYi':recent['per100Yi']*100},
            'historical6Comparison': compare, 'all6DayWindows': windows,
            'units': 'y=decimal daily/6-day return; x=100億 TWD, 1 percentage point of trailing20 mean turnover, or 0.01 percentage point mcap. Six-day x sums daily normalized flows.',
            'fitWarning': 'Contemporaneous association, not causal impact. Historical 6-day fit excludes windows overlapping current six days. Windows overlap; R2 descriptive.'}


def zigzag(data, threshold):
    """Close-only directional change, low confirmed by >=threshold rebound.

    First incomplete upswing is left-censored. Confirmed downturns and the
    latest unconfirmed downturn are retained; current low never marked final.
    """
    c = [r['close'] for r in data]
    peak = trough = 0
    down = False
    segments = []
    for i in range(1, len(c)):
        if not down:
            if c[i] >= c[peak]:
                peak = i
            elif c[i] <= c[peak]*(1-threshold):
                down, trough = True, i
        else:
            if c[i] <= c[trough]:
                trough = i
            elif c[i] >= c[trough]*(1+threshold):
                segments.append((peak, trough, i, False))
                down, peak = False, i
    if down:
        segments.append((peak, trough, None, True))
    elif peak < len(c)-1:
        trough = min(range(peak, len(c)), key=lambda j:c[j])
        segments.append((peak, trough, None, True))
    out = []
    for p,l,confirmation,ongoing in segments:
        # Literal decline interval is high..low. Also expose high..confirmation
        # and fixed low +/-20 to avoid artificially forcing all lag values <=0.
        end = confirmation if confirmation is not None else len(c)-1
        decline_min = min(range(p,l+1), key=lambda j:data[j]['net'])
        episode_min = min(range(p,end+1), key=lambda j:data[j]['net'])
        window_min = min(range(max(p,l-20), min(len(c),l+21)), key=lambda j:data[j]['net'])
        def minrow(j):
            return {'date': data[j]['date'], 'net': data[j]['net'], 'lagTradingDays': j-l}
        out.append({'peakDate':data[p]['date'], 'lowDate':data[l]['date'], 'peakIndex':p, 'lowIndex':l,
                    'confirmationDate':data[confirmation]['date'] if confirmation is not None else None,
                    'ongoing':ongoing, 'phase':[k for k in PERIODS if in_period(data,l,k)],
                    'drawdown':c[l]/c[p]-1, 'durationTradingDays':l-p,
                    'peakNet':data[p]['net'], 'lowNet':data[l]['net'],
                    'declineMinimumNet':minrow(decline_min), 'throughConfirmationMinimumNet':minrow(episode_min),
                    'lowPlusMinus20MinimumNet':{**minrow(window_min), 'rightCensored':l+20>=len(c)},
                    'return20':c[l+20]/c[l]-1 if l+20<len(c) else None,
                    'return60':c[l+60]/c[l]-1 if l+60<len(c) else None})
    return out


def pop_sd(values):
    # Stable two-pass variance, faster than Fraction-based statistics on ints.
    mu=sum(values)/len(values)
    return math.sqrt(sum((x-mu)**2 for x in values)/len(values))


def build_signals(data, position='net'):
    names = ['S1', 'S2_z1.0', 'S2_z1.5', 'S2_z2.0', 'S3', 'S4', 'S5', 'S6']
    raw = {k: [] for k in names}
    for i,r in enumerate(data):
        if i < 254 or r[position] is None:
            continue
        window = [v[position] for v in data[i-249:i+1]]
        if any(x is None for x in window):
            continue
        pct = percentile(window,r[position])
        delta5 = r[position]-data[i-5][position]
        v5 = [data[j][position]-data[j-5][position] if data[j][position] is not None and data[j-5][position] is not None else None for j in range(i-249,i+1)]
        if any(x is None for x in v5):
            continue
        sd5=pop_sd(v5)
        z = (delta5-sum(v5)/len(v5))/sd5 if sd5 else 0
        r20 = data[i-19:i+1]
        net20 = [v[position] for v in r20]
        # S3 strict lower close than preceding 19 sessions; current net above
        # inclusive 20-session minimum by >=0.5 contemporaneous std deviation.
        sigma = pop_sd(net20)
        s3 = r['close'] < min(v['close'] for v in r20[:-1]) and sigma>0 and r[position] > min(net20) and r[position]-min(net20)>=.5*sigma
        # S4 chronology: extreme five-day sale ending t-2, THEN two buys.
        s4 = data[i-2]['spotExtreme'] and all(data[j]['spot'] is not None and data[j]['spot']>0 for j in (i-1,i))
        conditions = {'S1':pct<=10 and r['drawdown250']>=.08, 'S3':s3, 'S4':s4,
                      'S5':r['drawdown250']>=.08 and z>=1.5 and any(data[j]['spotExtreme'] for j in range(i-9,i+1)),
                      'S6':r[position]<min(window[:-1]) and r['drawdown250']>=.10 and r['return1']<=-.02}
        conditions.update({f'S2_z{cut:.1f}':r['drawdown250']>=.08 and z>=cut for cut in (1,1.5,2)})
        for name,value in conditions.items():
            if value:
                raw[name].append(i)
    # Global cooldown, never reset at phase boundaries. >=20 sessions apart.
    cooled = {}
    for name, values in raw.items():
        kept = []
        for i in values:
            if not kept or i-kept[-1]>=20:
                kept.append(i)
        cooled[name] = kept
    return raw, cooled


def forward(data, i, h):
    # Entry t+1 close; hold h sessions; exits t+1+h close.
    return data[i+1+h]['close']/data[i+1]['close']-1


def excess_bootstrap(data, signals, baseline, h, key):
    """Resample months jointly, preserving serial dependence within month.

    In every draw re-estimate four bucket means, weighted by the signal's
    resampled bucket distribution. Includes overlap with signals in baseline.
    This coarse adjustment does not control for volatility/trends/regime.
    """
    buckets = defaultdict(list)
    for i in baseline:
        buckets[data[i]['ddBucket']].append(forward(data,i,h))
    signal_returns = [forward(data,i,h) for i in signals]
    matched = avg([avg(buckets[data[i]['ddBucket']]) for i in signals])
    overall = avg([forward(data,i,h) for i in baseline])
    point = avg(signal_returns)
    groups = defaultdict(lambda: [[0.,0.] for _ in range(8)])
    for group, indices in ((0,baseline),(4,signals)):
        for i in indices:
            cell = groups[data[i]['date'][:7]][group+data[i]['ddBucket']]
            cell[0] += forward(data,i,h)
            cell[1] += 1
    months = list(groups.values())
    generator, uncond_draw, matched_draw = rng(key), [], []
    if signals:
        for _ in range(BOOT):
            sample = generator.choices(months,k=len(months))
            sums = [sum(m[b][0] for m in sample) for b in range(8)]
            counts = [sum(m[b][1] for m in sample) for b in range(8)]
            ns, nb = sum(counts[4:]), sum(counts[:4])
            if not ns or not nb:
                continue
            sr = sum(sums[4:])/ns
            uncond_draw.append(sr-sum(sums[:4])/nb)
            if all(not counts[b+4] or counts[b] for b in range(4)):
                mb = sum(counts[b+4]*(sums[b]/counts[b] if counts[b] else 0) for b in range(4))/ns
                matched_draw.append(sr-mb)
    return {'allBaseline':overall, 'matchedDrawdownBaseline':matched,
            'allExcess':point-overall if point is not None and overall is not None else None,
            'matchedExcess':point-matched if point is not None and matched is not None else None,
            'allExcessCI95':ci(uncond_draw), 'matchedExcessCI95':ci(matched_draw),
            'bootstrapValidDraws':len(matched_draw), 'baselineN':len(baseline),
            'baselineBucketCounts':{str(b):len(v) for b,v in buckets.items()}}


def evaluate(data, signals, phase, events, key):
    selected = [i for i in signals if in_period(data,i,phase)]
    out = {'signalCount':len(selected), 'smallSample':len(selected)<5,
           'signalDates':[data[i]['date'] for i in selected], 'horizons':{}}
    for h in HORIZONS:
        # Full 250+5 futures history for equal baseline eligibility; outcomes
        # must finish IN phase (purge boundary-crossing training outcomes).
        baseline = [i for i in range(254,len(data)-h-1) if in_period(data,i,phase,end=i+1+h)]
        baseline_set = set(baseline)
        eligible = [i for i in selected if i in baseline_set]
        out['horizons'][str(h)] = {**summary([forward(data,i,h) for i in eligible]),
            **excess_bootstrap(data,eligible,baseline,h,key+phase+str(h)),
            'observations':[{'date':data[i]['date'],'entryDate':data[i+1]['date'],
                             'exitDate':data[i+1+h]['date'],'return':forward(data,i,h),
                             'ddBucket':data[i]['ddBucket']} for i in eligible]}
    eligible20 = [i for i in selected if in_period(data,i,phase,end=i+21)]
    maes = [min(0,min(r['low'] for r in data[i+2:i+22])/data[i+1]['close']-1) for i in eligible20]
    out['mae20'] = {**summary(maes), 'worst':min(maes) if maes else None, 'p05':quantile(maes,.05), 'definition':'minimum intraday LOW over 20 sessions AFTER t+1 close, clipped at zero',
                    'falseSignalRateFurtherDrop5pct':sum(x<=-.05 for x in maes)/len(maes) if maes else None,
                    'observations':[{'date':data[i]['date'],'mae':x} for i,x in zip(eligible20,maes)]}
    timings = {}
    for threshold, eventlist in events.items():
        lows = [e['lowIndex'] for e in eventlist if not e['ongoing'] and phase in e['phase']]
        pairs = []
        for i in selected:
            if lows:
                low = min(lows,key=lambda j:abs(i-j))
                pairs.append({'signalDate':data[i]['date'], 'lowDate':data[low]['date'],
                              'sessionsSignalMinusLow':i-low, 'signalPriceVsLow':data[i]['close']/data[low]['close']-1})
        caught = sum(any(abs(i-low)<=10 for i in selected) for low in lows)
        timings[threshold] = {'confirmedLows':len(lows),'smallSampleLowCount':len(lows)<5,'caughtWithin10':caught,
                             'captureRate':caught/len(lows) if lows else None,
                             'meanSessionsSignalMinusLow':avg([p['sessionsSignalMinusLow'] for p in pairs]),
                             'medianSessionsSignalMinusLow':st.median([p['sessionsSignalMinusLow'] for p in pairs]) if pairs else None,
                             'meanSignalPriceVsLow':avg([p['signalPriceVsLow'] for p in pairs]), 'pairs':pairs}
    out['timing'] = timings
    return out


def signal_analysis(data, events):
    results, allsignals = {}, {}
    for position in ('net','net_eq'):
        raw, cooled = build_signals(data,position)
        allsignals[position] = cooled
        results[position] = {'rawDates':{k:[data[i]['date'] for i in v] for k,v in raw.items()},
                             'signals':{k:{phase:evaluate(data,v,phase,events,position+k) for phase in PERIODS} for k,v in cooled.items()}}
        print('signal study completed:',position,flush=True)
    oos = []
    # Predeclared model selection: best matched 20-day excess with n>=5.
    # Selection uses ONLY train phase outcomes. Never optimize on test data.
    for position in ('net','net_eq'):
        for train,test in (('P1','P2'),('P2','P1')):
            scores = []
            for name,phases in results[position]['signals'].items():
                cell = phases[train]['horizons']['20']
                scores.append({'signal':name,'n':cell['n'],'score':cell['matchedExcess'],
                               'eligible':cell['n']>=5 and cell['matchedExcess'] is not None})
            valid = [x for x in scores if x['eligible']]
            best = max(valid,key=lambda x:x['score'])['signal'] if valid else None
            oos.append({'position':position,'train':train,'test':test,'ranking':scores,'selected':best,
                        'testResults':results[position]['signals'][best][test] if best else None,
                        'chronologicalOutOfSample':train=='P1',
                        'warning':None if train=='P1' else 'Reverse-period transfer is NOT chronological out-of-sample.'})
    return {'byPosition':results,'outOfSample':oos,'parameterTrials':{
        'signalSpecifications':8,'s2Thresholds':[1,1.5,2],'positionVariants':2,
        'totalSignalPositionCombinations':16,'zigzagEvaluationThresholds':[.10,.07],
        'forwardHorizons':list(HORIZONS),'selectionObjective':'20-day same-drawdown excess, training n>=5; all eight specifications including S6 ranked as requested; S6 remains a state descriptor, not a buy recommendation',
        'totalSelectionCandidatesPerDirection':16,
        'warning':'Predeclared thresholds; no extra search. Multiple comparisons NOT multiplicity-adjusted.'}}, allsignals


class SVG:
    """Small hand-written SVG renderer; native currentColor, no background."""
    def __init__(self, title, subtitle=''):
        self.parts = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 820 420" font-family="system-ui, sans-serif" font-size="12" fill="currentColor">']
        self.text(410,25,title,anchor='middle',size=16,weight=600)
        self.text(410,45,subtitle,anchor='middle',size=10)

    def text(self,x,y,text,anchor='start',size=12,color='currentColor',weight=400):
        self.parts.append(f'<text x="{x:.2f}" y="{y:.2f}" text-anchor="{anchor}" font-size="{size}" font-weight="{weight}" fill="{color}">{escape(str(text))}</text>')

    def line(self,x1,y1,x2,y2,color='currentColor',opacity=.2,dash=''):
        self.parts.append(f'<line x1="{x1:.2f}" y1="{y1:.2f}" x2="{x2:.2f}" y2="{y2:.2f}" stroke="{color}" opacity="{opacity}" stroke-dasharray="{dash}"/>')

    def panel(self,series,box=(65,70,665,270),xlabels=None,formatter=None,zero=False):
        x0,y0,w,h = box
        values = [v for _,points,_ in series for _,v in points if v is not None]
        if not values:
            self.text(x0,y0+30,'無足夠樣本')
            return None
        xs = [x for _,points,_ in series for x,v in points if v is not None]
        xmin,xmax = min(xs),max(xs)
        ymin,ymax = min(values),max(values)
        if zero:
            ymin,ymax = min(0,ymin),max(0,ymax)
        spread = ymax-ymin or 1
        ymin -= .1*spread
        ymax += .1*spread
        fx = lambda x:x0+(x-xmin)/(xmax-xmin or 1)*w
        fy = lambda y:y0+h-(y-ymin)/(ymax-ymin)*h
        for j in range(5):
            v = ymin+(ymax-ymin)*j/4
            y = fy(v)
            self.line(x0,y,x0+w,y)
            label = formatter(v) if formatter else f'{v:.2f}'
            self.text(x0-7,y+4,label,anchor='end',size=10)
        if ymin<0<ymax:
            self.line(x0,fy(0),x0+w,fy(0),opacity=.55)
        if xlabels:
            for x,label in xlabels:
                self.text(fx(x),y0+h+17,label,anchor='middle',size=10)
        else:
            for x in (xmin,xmax):
                self.text(fx(x),y0+h+17,str(x),anchor='middle',size=10)
        label_positions=[]
        for name,points,color in series:
            segments, current = [], []
            for x,v in points:
                if v is None:
                    if current:segments.append(current)
                    current=[]
                else:
                    current.append((fx(x),fy(v)))
            if current:segments.append(current)
            for seg in segments:
                path=' '.join(f'{x:.2f},{y:.2f}' for x,y in seg)
                self.parts.append(f'<polyline points="{path}" fill="none" stroke="{color}" stroke-width="1.5"/>')
                if len(seg)==1:
                    self.parts.append(f'<circle cx="{seg[0][0]:.2f}" cy="{seg[0][1]:.2f}" r="3" fill="{color}"/>')
            if segments:
                x,y=segments[-1][-1]
                label_y=y
                while any(abs(label_y-used)<14 for used in label_positions):
                    label_y+=14
                label_y=min(y0+h,max(y0+10,label_y))
                label_positions.append(label_y)
                self.line(x,y,x0+w+5,label_y,color=color,opacity=.8)
                self.text(x0+w+7,label_y+4,name,color=color,size=11)
        return fx,fy

    def write(self,name):
        self.parts.append('</svg>')
        content=''.join(self.parts)
        ET.fromstring(content)
        (CHARTS/name).write_text(content)


def make_charts(data,a,b,s,events):
    dates=[r['date'] for r in data]
    n=len(data)
    years=[(i,d[:4]) for i,d in enumerate(dates) if i==0 or d[:4]!=dates[i-1][:4]]
    boundaries=[(next(i for i,r in enumerate(data) if r['date']>=date),name) for date,name in [('2023-01-03','P2'),('2024-01-01','P2b')]]
    chart=SVG('2024 年後，外資台指期淨空口數擴大','P1：2018–2022；P2：2023 起；P2b：2024 起；虛線為分界')
    for points,title,box,fmt in [([(i,math.log(r['close'])) for i,r in enumerate(data)],'加權指數（對數）',(65,65,645,125),lambda v:f'{math.exp(v)/1000:.0f}千'),
                                ([(i,r['net']/10000) for i,r in enumerate(data)],'TX 淨部位',(65,235,645,115),lambda v:f'{v:.1f}萬口')]:
        transform=chart.panel([(title,points,COLORS[0])],box,years,fmt)
        fx,_=transform
        for i,name in boundaries:
            chart.line(fx(i),box[1],fx(i),box[1]+box[3],opacity=.6,dash='4 3')
            chart.text(fx(i)+3,box[1]+12,name,size=10)
    chart.text(65,393,f"最新 {dates[-1]}：指數 {data[-1]['close']:,.2f}；TX 淨部位 {data[-1]['net']:,} 口",size=11)
    chart.write('01-index-net.svg')

    chart=SVG('相同口數在高指數下具有較大名目金額','市值採固定期初比例估算；佔市值比不能作為獨立驗證')
    chart.panel([('淨部位名目',[(i,r['nominal']/1e12) for i,r in enumerate(data)],COLORS[0])],(75,65,620,120),years,lambda v:f'{v:.2f}兆')
    chart.panel([('名目／估計市值',[(i,r['nominalMcap']*100) for i,r in enumerate(data)],COLORS[1])],(75,235,620,115),years,lambda v:f'{v:.2f}%')
    reference=min((r for r in data if r['date']<='2022-12-30'),key=lambda r:abs(r['net']+30000))
    chart.text(65,390,f"{reference['date']}：{reference['net']:,}口，名目 {reference['nominal']/1e12:.3f}兆，佔估計市值 {reference['nominalMcap']:.3%}",size=10)
    chart.text(65,407,f"{dates[-1]}：{data[-1]['net']:,}口，名目 {data[-1]['nominal']/1e12:.3f}兆，佔估計市值 {data[-1]['nominalMcap']:.3%}",size=10)
    chart.write('02-notional-mcap.svg')

    chart=SVG('淨部位變動與報酬的相關性隨時間改變','120 交易日 Pearson r；當日 Δnet 對當日指數報酬；非預測力')
    rolling={r['date']:r['r'] for phase in a.values() for r in phase['rolling120']}
    chart.panel([('120 日相關',[(i,rolling.get(d)) for i,d in enumerate(dates)],COLORS[0])],xlabels=years,zero=True)
    chart.text(65,393,'滾動視窗可以跨階段；階段統計另於 results.json 列出。',size=11)
    chart.write('03-rolling-correlation.svg')

    chart=SVG('回撤 10–20% 後：P1 淨空回補，P2 淨空增加','正 Δnet 表示淨空減少；負 Δgross_short 表示空方未平倉減少；重疊樣本屬描述統計')
    for field,box,label in [('forward20DeltaNet',(75,70,615,115),'Δnet'),('forward20DeltaGrossShort',(75,235,615,115),'Δgross_short')]:
        series=[]
        for j,phase in enumerate(PERIODS):
            series.append((phase+' '+label,[(i,r[field]/10000 if r[field] is not None else None) for i,r in enumerate(a[phase]['buckets']['drawdown250'])],COLORS[j]))
        chart.panel(series,box,[(i,v) for i,v in enumerate(['0–5%','5–10%','10–20%','>20%'])],lambda v:f'{v:.1f}萬口',zero=True)
    chart.text(75,397,'各桶 n 與小樣本標記請見 results.json；後續 20 日需仍落在同階段。',size=11)
    chart.write('04-drawdown-buckets.svg')

    chart=SVG('兩階段的部位變化皆與前五日報酬負相關','5 日 Δnet(t) 對 5 日報酬(t+k)；k>0 表示部位領先；k<0 表示部位跟隨')
    chart.panel([(phase,[(r['k'],r['r']) for r in a[phase]['leadLag']],COLORS[j]) for j,phase in enumerate(PERIODS)],
                xlabels=[(k,str(k)) for k in range(-20,21,5)],zero=True)
    chart.text(65,393,'橫軸：交易日位移 k；縱軸：Pearson r。月區塊 bootstrap CI 見 results.json。',size=11)
    chart.write('05-lead-lag.svg')

    chart=SVG('成交值標準化後，P2 的賣超關聯斜率高於 P1','當日報酬對買賣超的 OLS 斜率；正斜率表示賣超伴隨下跌，不能解讀成因果衝擊')
    chart.panel([('每 1% 成交值',[(y,b['dailyRegressions'][str(y)]['per1pctTurnover20']['slope']*100) for y in range(2018,2027)],COLORS[0])],
                (75,65,615,120),[(y,str(y)) for y in range(2018,2027)],lambda v:f'{v:.2f}pp',zero=True)
    chart.panel([('每 0.01% 市值',[(y,b['dailyRegressions'][str(y)]['per001pctMcap']['slope']*100) for y in range(2018,2027)],COLORS[1])],
                (75,235,615,115),[(y,str(y)) for y in range(2018,2027)],lambda v:f'{v:.2f}pp',zero=True)
    chart.text(75,395,'2018 年從 6/05 起；2026 年至 11/05；市值為估計值。',size=11)
    chart.write('06-spot-impact.svg')

    names=list(s['byPosition']['net']['signals'])
    chart=SVG('同回撤基準下的訊號超額報酬與不確定區間','20 日、t+1 收盤進場；月區塊 bootstrap 95% CI；空心標記表示 n<5；不含成本')
    cells=[s['byPosition']['net']['signals'][name][p]['horizons']['20'] for name in names for p in ('P1','P2')]
    vals=[v*100 for c in cells for v in c['matchedExcessCI95'] if v is not None]+[0]
    lo,hi=min(vals)-1,max(vals)+1
    fy=lambda v:335-(v-lo)/(hi-lo)*260
    fx=lambda i:95+i*88
    for j in range(5):
        v=lo+(hi-lo)*j/4
        chart.line(60,fy(v),770,fy(v))
        chart.text(52,fy(v)+4,f'{v:.1f}pp',anchor='end',size=10)
    chart.line(60,fy(0),770,fy(0),opacity=.6)
    for i,name in enumerate(names):
        for j,p in enumerate(('P1','P2')):
            c=s['byPosition']['net']['signals'][name][p]['horizons']['20']
            x=fx(i)+(j-.5)*18
            estimate=c['matchedExcess']
            if estimate is None:
                chart.text(x,330,'無',anchor='middle',size=9)
                continue
            lower,upper=c['matchedExcessCI95']
            if lower is not None:
                chart.line(x,fy(lower*100),x,fy(upper*100),color=COLORS[j],opacity=1)
                chart.line(x-4,fy(lower*100),x+4,fy(lower*100),color=COLORS[j],opacity=1)
                chart.line(x-4,fy(upper*100),x+4,fy(upper*100),color=COLORS[j],opacity=1)
            chart.parts.append(f'<circle cx="{x:.2f}" cy="{fy(estimate*100):.2f}" r="4" fill="{COLORS[j] if c["n"]>=5 else "none"}" stroke="{COLORS[j]}"/>')
            chart.text(fx(i),350+j*12,f'{p} n={c["n"]}',anchor='middle',size=8,color=COLORS[j])
        chart.text(fx(i),381,name.replace('S2_z','S2/'),anchor='middle',size=10)
    chart.text(65,398,'P1（藍）',color=COLORS[0],size=11)
    chart.text(160,398,'P2（橙）；P2b 與 TX 等值版本完整數字見 results.json',color=COLORS[1],size=11)
    chart.write('07-signal-excess.svg')

    chart=SVG('淨部位最負日多半早於指數低點','10% zigzag；在低點前後 20 個交易日內找淨部位最負日；負數＝早於低點')
    es=events['10pct']
    all_lags=[e['lowPlusMinus20MinimumNet']['lagTradingDays'] for e in es]
    lower,upper=min(all_lags+[0])-5,max(all_lags+[0])+5
    fy=lambda v:330-(v-lower)/(upper-lower)*255
    for j in range(5):
        v=lower+(upper-lower)*j/4
        chart.line(65,fy(v),770,fy(v))
        chart.text(58,fy(v)+4,f'{v:.0f}日',anchor='end',size=10)
    chart.line(65,fy(0),770,fy(0),opacity=.6)
    for i,e in enumerate(es):
        x=80+i*675/max(1,len(es)-1)
        lag=e['lowPlusMinus20MinimumNet']['lagTradingDays']
        chart.parts.append(f'<circle cx="{x:.2f}" cy="{fy(lag):.2f}" r="4" fill="{"none" if e["ongoing"] else COLORS[0]}" stroke="{COLORS[0]}"/>')
        chart.text(x,fy(lag)-8,f'{lag:+d}',anchor='middle',size=10)
        chart.text(x,350,e['lowDate'][2:],anchor='middle',size=8)
        if e['ongoing']:
            chart.text(x,367,'進行中',anchor='middle',size=10)
    chart.text(65,397,'低點與確認日只作事後評估；進行中事件不計入訊號捕捉率。7% 結果見 results.json。',size=11)
    chart.write('08-zigzag-net-lag.svg')



def validate_signals(data,cooled,signal_results):
    checks=[]
    for position in ('net','net_eq'):
        date_indices={r['date']:i for i,r in enumerate(data)}
        full_raw={k:[date_indices[d] for d in dates] for k,dates in signal_results['byPosition'][position]['rawDates'].items()}
        full_kept=cooled[position]
        for cutoff in (650,1200,1750):
            prefix_raw,prefix_kept=build_signals(data[:cutoff],position)
            assert prefix_raw=={k:[i for i in v if i<cutoff] for k,v in full_raw.items()}
            assert prefix_kept=={k:[i for i in v if i<cutoff] for k,v in full_kept.items()}
            checks.append({'position':position,'throughDate':data[cutoff-1]['date'],'prefixInvariant':True})
        assert all(all(b-a>=20 for a,b in zip(v,v[1:])) for v in full_kept.values())
    return {'requiredSpotChecks':[{'date':d,'expected':x,'actual':next(r['net'] for r in data if r['date']==d)}
            for d,x in [('2026-11-05',-95651),('2026-08-03',-90038)]],
            'signalPrefixChecks':checks,'cooldownPassed':True,
            'svgXMLParseCount':len(list(CHARTS.glob('*.svg')))}


def main():
    started=time.monotonic()
    raw,verification=acquire()
    data,meta=prepare(raw,verification)
    print(f"DATA {data[0]['date']}..{data[-1]['date']}, {len(data)} sessions; checks passed",flush=True)
    a=analysis_a(data)
    print('A completed: correlations / asymmetry / lead-lag',flush=True)
    b=analysis_b(data)
    print('B completed: regressions / six-session comparisons',flush=True)
    events={name:zigzag(data,threshold) for name,threshold in [('10pct',.10),('7pct',.07)]}
    signals,cooled=signal_analysis(data,events)
    phase_stats={}
    for phase in PERIODS:
        rows=[r for i,r in enumerate(data) if in_period(data,i,phase)]
        phase_stats[phase]={'start':rows[0]['date'],'end':rows[-1]['date'],'n':len(rows),
            'fields':{k:summary([r[k] for r in rows if r[k] is not None]) for k in (
                'net','gross_short','gross_long','net_eq','nominal','nominalMcap','shortOIShare','netPct250','spotYi','spotTurnover','spotMcap')},
            'zigzag':{threshold:{'confirmedN':len([e for e in es if phase in e['phase'] and not e['ongoing']]),
                'smallSample':len([e for e in es if phase in e['phase'] and not e['ongoing']])<5,
                'declineLag':summary([e['declineMinimumNet']['lagTradingDays'] for e in es if phase in e['phase'] and not e['ongoing']]),
                'throughConfirmationLag':summary([e['throughConfirmationMinimumNet']['lagTradingDays'] for e in es if phase in e['phase'] and not e['ongoing']])} for threshold,es in events.items()}}
    make_charts(data,a,b,signals,events)
    files=sorted(str(p.relative_to(ROOT)) for p in CACHE.glob('*.json') if p.name!='results.json')
    charts=sorted(str(p.relative_to(ROOT)) for p in CHARTS.glob('*.svg'))
    reference=min((r for r in data if r['date']<='2022-12-30'),key=lambda r:abs(r['net']+30000))
    audits=validate_signals(data,cooled,signals)
    output={'schemaVersion':1,'asOf':ASOF,'dataRange':[data[0]['date'],data[-1]['date']],
        'priceWarmupStart':'2017-01-03', 'validation':audits,
        'positionComparability':{'reference':{k:reference[k] for k in ('date','close','net','nominal','nominalMcap','shortOIShare')},
            'current':{k:data[-1][k] for k in ('date','close','net','nominal','nominalMcap','shortOIShare')},
            'contractRatio':data[-1]['net']/reference['net'], 'notionalRatio':data[-1]['nominal']/reference['nominal'],
            'referenceSelection':'P1 observation nearest to -30000 net contracts; not an optimized outcome selection.'},'phaseDefinitions':PERIODS,'metadata':meta,
        'methods':{'returns':'Simple price returns, decimal units; index excludes dividends, fees and slippage.',
            'entry':'t+1 close; horizon h exits t+1+h close; censored/phase-crossing outcomes excluded per horizon.',
            'cooldown':'Global per specification, retained dates separated by >=20 index sessions; phase boundaries do not reset.',
            'warmup':'Signals and baseline start after 250 valid 5-session position changes (index 254). Price drawdown/range warmup from 2017.',
            'rolling':'250 inclusive trailing observations; population standard deviation; percentile midrank 0..100; no future inputs.',
            'bootstrap':f'{BOOT} deterministic calendar-month cluster resamples, joint signal and benchmark resampling, percentile 95% CI; sparse signals and cross-month serial dependence limit precision.',
            'drawdownMatch':'Four bins: [0,5%), [5,10%), [10,20%), [20,infinity)%; daily benchmark weighted to signal bucket mix. Not a full causal adjustment.',
            'S3':'Strict close low versus preceding 19 closes; net above inclusive 20-day low by >=0.5 times inclusive 20-day population std.',
            'S4':'Five-day SUM(spot)/SUM(actual market turnover), negative and trailing250 bottom decile on t-2; spot>0 on t-1 AND t. Daily B normalization separately uses trailing20 mean turnover.',
            'S5':'S2(1.5), plus a five-day sale extreme ending within [t-9,t]; S4 two-buy condition is not required.',
            'S6':'Strict new 250-session net minimum (ties excluded); drawdown>=10%; daily return<=-2%; descriptive state, not assumed entry edge.',
            'netEquivalent':'TX + MTX/4 + TMF/40; TMF zero before first listing observation, missing after listing never filled.',
            'zigzag':'Close-only peak-to-trough; confirm low at rebound >=7/10%. Current segment provisional. Decline minimum interval high..low; additional high..confirmation and low±20 intervals allow positive lags.',
            'timing':'Nearest CONFIRMED low in same phase, retrospective only, signed signal-minus-low sessions and signal close/low close-1; no maximum distance cutoff. Capture: at least one retained signal within +/-10 sessions.',
            'mae':'Intraday lows during sessions t+2..t+21 divided by entry t+1 close; false signal if <=-5%; full 20-day availability required.',
            'causality':'All A/B statistics describe association; do not identify a causal effect or establish who moves prices.'},
        'phaseStatistics':phase_stats,'A':a,'B':b,'C':{'zigzag':events,**signals},
        'current':{**data[-1],
                   'prior249Minimum':min(data[-250:-1],key=lambda r:r['net'])['net'],
                   'prior249MinimumDate':min(data[-250:-1],key=lambda r:r['net'])['date'],
                   'strict250NewNetLow':data[-1]['net']<min(r['net'] for r in data[-250:-1]),
                   'rawSignalsToday':{p:[k for k,dates in signals['byPosition'][p]['rawDates'].items() if data[-1]['date'] in dates] for p in ('net','net_eq')},
                   'cooldownSignalsToday':{p:[k for k,indices in cooled[p].items() if len(data)-1 in indices] for p in ('net','net_eq')}},
        'daily':data,'files':{'script':'scripts/research-foreign-futures-short.py',
                            'result':'data/backtest/foreign-futures/results.json','rawCaches':files,'charts':charts}}
    result=CACHE/'results.json'
    result.write_text(json.dumps(output,ensure_ascii=False,indent=2,allow_nan=False)+'\n')
    print('WROTE',result,flush=True)
    print('SVG XML parse:',len(charts),'passed',flush=True)
    print('RESULT SHA256',hashlib.sha256(result.read_bytes()).hexdigest(),flush=True)
    print(f'COMPLETED in {time.monotonic()-started:.1f}s',flush=True)


if __name__=='__main__':
    main()
