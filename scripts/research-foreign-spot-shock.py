#!/usr/bin/env python3
"""Listed foreign spot shocks; Python standard library, existing caches only.
Run: python3 scripts/research-foreign-spot-shock.py
No network requests, old-history backfill, production pipeline or publishing.
"""
import calendar
import concurrent.futures
import datetime as dt
import hashlib
import json
import math
import random
import statistics as st
import time
from collections import Counter, defaultdict
from html import escape
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OLD = ROOT / 'data/backtest/foreign-futures'
CACHE = ROOT / 'data/backtest/foreign-spot-shock'
ID = '2026-11-09-foreign-spot-shock'
CHARTS = ROOT / 'research/factor-lab/charts' / ID
START = '2018-06-01'
ASOF = '2026-11-09'
BOOT = 1000
BLOCK = 20
HORIZONS = (1, 5, 10, 20, 60)
PERIODS = ('P1', 'P2', 'ALL')
SUM_COLUMNS = frozenset((*range(5, 10), *range(15, 20), 21))


def cached(path):
    """Read the full-response {url,response} caches used by the futures study.

    Deliberately cache-only: missing data raises instead of making an HTTP call.
    """
    return json.loads(path.read_text())['response']


def number(s):
    return float(str(s).replace(',', ''))


def acquire():
    CACHE.mkdir(parents=True, exist_ok=True)
    paths = sorted(OLD.glob('TaiwanStockPrice-TAIEX-*.json'))
    paths += sorted(OLD.glob('TaiwanStockTotalInstitutionalInvestors-all-*.json'))
    paths += sorted(OLD.glob('twse-turnover-*.json')) + sorted(CACHE.glob('fmtqik-*.json'))
    fingerprint = hashlib.sha256(b''.join(p.name.encode() + p.read_bytes() for p in paths)).hexdigest()
    manifest = CACHE / 'acquisition.json'
    if manifest.exists() and (CACHE / 'daily.json').exists():
        meta = json.loads(manifest.read_text())
        if meta.get('fingerprint') == fingerprint and meta.get('policy') == 'existing-only-v2':
            print('acquisition cached; HTTP requests: 0', flush=True)
            return json.loads((CACHE / 'daily.json').read_text()), meta
    prices, spot = {}, {}
    for path in paths:
        if path.name.startswith('TaiwanStockPrice-'):
            for r in cached(path)['data']:
                if START <= r['date'] <= ASOF:
                    prices[r['date']] = dict(r)
        elif path.name.startswith('TaiwanStockTotalInstitutionalInvestors-'):
            for r in cached(path)['data']:
                if r['name'] == 'Foreign_Investor' and START <= r['date'] <= ASOF:
                    assert r['date'] not in spot, ('duplicate foreign flow', r['date'])
                    spot[r['date']] = r['buy'] - r['sell']
    repairs, checks = [], []
    for path in paths:
        if not path.name.startswith(('twse-turnover-', 'fmtqik-')):
            continue
        for r in cached(path).get('data', []):
            y, m, d = map(int, r[0].split('/'))
            date = f'{y+1911:04}-{m:02}-{d:02}'
            if date in prices:
                official = number(r[2])
                if prices[date]['Trading_money'] <= 0:
                    repairs.append({'date': date, 'from': prices[date]['Trading_money'], 'to': official})
                    prices[date]['Trading_money'] = official
                checks.append({'date': date, 'difference': prices[date]['Trading_money']-official})
    assert prices and spot, 'Missing existing FinMind cache'
    asof = min(max(prices), max(spot))
    missing = sorted(d for d in prices if d <= asof and d not in spot)
    assert not missing, ('Missing spot dates; cannot compress calendar', missing)
    data = []
    for date, r in sorted(prices.items()):
        if date > asof:
            continue
        assert r['close'] > 0 and r['min'] > 0 and r['Trading_money'] > 0, r
        data.append({'date': date, 'close': r['close'], 'low': r['min'],
                     'turnover': r['Trading_money'], 'spot': spot[date]})
    meta = {'policy': 'existing-only-v2', 'fingerprint': fingerprint, 'start': data[0]['date'],
            'asof': asof, 'n': len(data), 'httpRequests': 0, 'longHistory': False,
            'historyNote': '依使用者指示只用 2018-06 起既有 FinMind 快取，不向 TWSE 回補或交叉抓取。',
            'flowDefinition': '上市 Foreign_Investor（外資及陸資），排除 Foreign_Dealer_Self 及其他自營商',
            'turnoverDefinition': '上市證券成交值含 ETF；FinMind Trading_money，零值只以既有 FMTQIK 快取修復',
            'turnoverRepairs': repairs, 'turnoverChecks': checks,
            'sourceFiles': [str(p.relative_to(ROOT)) for p in paths],
            'sources': ['https://api.finmindtrade.com/api/v4/data',
                        'https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK']}
    (CACHE / 'daily.json').write_text(json.dumps(data, ensure_ascii=False))
    manifest.write_text(json.dumps(meta, ensure_ascii=False, indent=2))
    print(f'acquired {len(data)} days {data[0]["date"]}–{asof}; HTTP requests: 0', flush=True)
    return data, meta


def avg(v):
    return sum(v)/len(v) if v else None


def quantile(v, q):
    if not v:
        return None
    v = sorted(v)
    p = (len(v)-1)*q
    i = int(p)
    return v[i] + (v[min(i+1, len(v)-1)]-v[i])*(p-i)


def interval(v):
    return [quantile(v, .025), quantile(v, .975)] if v else [None, None]


def summary(v):
    return {'n': len(v), 'sampleStatus': '樣本不足' if len(v) < 8 else '可描述',
            'mean': avg(v), 'median': st.median(v) if v else None,
            'winRate': sum(x > 0 for x in v)/len(v) if v else None}


def prepare(data):
    months = defaultdict(list)
    for i, r in enumerate(data):
        months[r['date'][:7]].append(i)
    # Calendar proxies, explicitly not an authoritative historical event list.
    msci, settlement = set(), set()
    for month, indices in months.items():
        year, m = map(int, month.split('-'))
        # Do not call an incomplete last month a month-end.
        last_weekday = calendar.monthrange(year, m)[1]
        while dt.date(year, m, last_weekday).weekday() >= 5:
            last_weekday -= 1
        complete = data[indices[-1]]['date'][8:] >= f'{last_weekday:02}' or month < data[-1]['date'][:7]
        if m in (2, 5, 8, 11) and complete:
            msci.update(indices[-3:])
        third_wed = next(d for d in range(15, 22) if dt.date(year, m, d).weekday() == 2)
        candidates = [i for i in indices if int(data[i]['date'][8:]) >= third_wed]
        if candidates:
            settlement.add(candidates[0])
    for i, r in enumerate(data):
        r['index'] = i
        r['period'] = 'P1' if r['date'] < '2023-01-01' else 'P2'
        r['flags'] = (["MSCI月底附近代理"] if i in msci else []) + (["期貨結算日代理"] if i in settlement else [])
        if r['date'][5:7] in ('07', '08'):
            r['flags'].append('除息旺季')
        r['pre20Return'] = r['close']/data[i-20]['close']-1 if i >= 20 else None
        # Strictly trailing denominator excludes today's turnover.
        r['normalized'] = r['spot']/avg([v['turnover'] for v in data[i-20:i]]) if i >= 20 else None
        r['outcomes'] = {}
        for h in HORIZONS:
            if i+h >= len(data):
                continue
            r['outcomes'][f'return{h}'] = data[i+h]['close']/r['close']-1
            if h != 1:
                future = data[i+1:i+h+1]
                r['outcomes'][f'flow{h}Yi'] = sum(v['spot'] for v in future)/1e8
                r['outcomes'][f'buyDays{h}'] = sum(v['spot'] > 0 for v in future)/h
                r['outcomes'][f'sellDays{h}'] = sum(v['spot'] < 0 for v in future)/h
        if i+20 < len(data):
            peak, drawdown = r['close'], 0
            for v in data[i+1:i+21]:
                peak = max(peak, v['close'])
                drawdown = min(drawdown, v['close']/peak-1)
            r['outcomes']['maxDrawdown20'] = drawdown
            r['outcomes']['breakLow20'] = float(min(v['low'] for v in data[i+1:i+21]) < r['low'])
    return data


def signal(data, mode, n, threshold, side):
    events, candidates, last = [], [], -10000
    key = 'spot' if mode == 'raw' else 'normalized'
    for i in range(n+(20 if mode == 'normalized' else 0), len(data)):
        value = side*data[i][key]
        denominator = max([side*r[key] for r in data[i-n:i]] + [0])
        if value <= 0 or denominator <= 0 or value/denominator < threshold:
            continue
        event = {'index': i, 'ratio': value/denominator}
        candidates.append(event)
        if i-last > 20:
            events.append(event)
            last = i
    return events, {r['index'] for r in candidates}


@lru_cache(maxsize=4)
def block_draws(key, count):
    rng = random.Random(int(hashlib.sha256(key.encode()).hexdigest()[:16], 16))
    return [list(Counter(rng.randrange(count) for _ in range(count)).items()) for _ in range(BOOT)]


def packed_blocks(blocks):
    """Pack 22 sufficient statistics into carry-free integer lanes.

    Nonnegative fixed-point sums (1e-10 precision) let Python's C bigint
    arithmetic aggregate every column at once. 80 bits per lane includes room
    for every block being drawn on every resample. Counts stay exact.
    """
    packed = []
    for b in blocks:
        value = 0
        for j, x in enumerate(b):
            n = round(x*1e10) if j in SUM_COLUMNS else int(x)
            assert 0 <= n < (1 << 80)//(len(blocks)+1), (j, x)
            value |= n << (80*j)
        packed.append(value)
    return packed


def bootstrap_metric(data, eligible, events, controls, metric, bins, key):
    """Paired 20-day calendar block bootstrap with re-estimated control means.

    Resample nonoverlapping blocks (fixed period origin), jointly for events and
    controls, preserving within-block dependence. Recompute event quintile mix
    and matched control means every draw. Empty event/stratum draws are omitted.
    """
    ev = [i for i in events if metric in data[i]['outcomes']]
    co = [i for i in controls if metric in data[i]['outcomes']]
    all_days = [i for i in eligible if metric in data[i]['outcomes']]
    groups = [[i for i in co if bins[i] == q] for q in range(5)]
    means = [avg([data[i]['outcomes'][metric] for i in g]) for g in groups]
    matched_events = [i for i in ev if means[bins[i]] is not None]
    matched_values = [means[bins[i]] for i in matched_events]
    residuals = [data[i]['outcomes'][metric]-means[bins[i]] for i in matched_events]
    out = {'event': summary([data[i]['outcomes'][metric] for i in ev]),
           'allDays': summary([data[i]['outcomes'][metric] for i in all_days]),
           'nonEvent': summary([data[i]['outcomes'][metric] for i in co]),
           'matched': summary(matched_values), 'excessMatched': summary(residuals),
           'matchedPoolN': [len(g) for g in groups], 'unmatchedEvents': len(ev)-len(matched_events)}
    out['excessAll'] = out['event']['mean']-out['allDays']['mean'] if ev and all_days else None
    if not ev:
        out['event']['ci95'] = [None, None]
        out['excessMatched']['ci95'] = [None, None]
        out['ci95ExcessAll'] = [None, None]
        return out, {'event': [], 'excessMatched': []}
    origin = min(i for i, r in enumerate(data) if r['period'] == data[eligible[0]]['period']) if key.startswith(('P1', 'P2')) else 0
    # Whole period calendar, including days removed by mechanical filters.
    end = max(eligible)
    count = (end-origin)//BLOCK+1
    # Shift outcomes nonnegative for packed fixed-point sums.
    offset_value = min(data[i]['outcomes'][metric] for i in all_days)
    # [event count/sum by quintile, control count/sum by quintile, all count/sum]
    blocks = [[0.0]*22 for _ in range(count)]
    for indices, offset in ((ev, 0), (co, 10)):
        for i in indices:
            q = bins[i]
            b = blocks[(i-origin)//BLOCK]
            b[offset+q] += 1
            b[offset+5+q] += data[i]['outcomes'][metric]-offset_value
    for i in all_days:
        b = blocks[(i-origin)//BLOCK]
        b[20] += 1
        b[21] += data[i]['outcomes'][metric]-offset_value
    packed = packed_blocks(blocks)
    mask = (1 << 80)-1
    draws_event, draws_excess, draws_all = [], [], []
    for weights in block_draws(key, count):
        packed_total = sum(packed[b]*w for b, w in weights)
        totals = []
        for j in range(22):
            value = (packed_total >> (80*j)) & mask
            totals.append(value/1e10 if j in SUM_COLUMNS else value)
        en = sum(totals[:5])
        if not en:
            draws_event.append(None)
            draws_excess.append(None)
            draws_all.append(None)
            continue
        em = sum(totals[5:10])/en
        draws_event.append(em+offset_value)
        draws_all.append(em-totals[21]/totals[20] if totals[20] else None)
        if any(totals[q] and not totals[10+q] for q in range(5)):
            draws_excess.append(None)
        else:
            matched = sum(totals[q]*totals[15+q]/totals[10+q] for q in range(5) if totals[q])/en
            draws_excess.append(em-matched)
    out['event']['ci95'] = interval([x for x in draws_event if x is not None])
    out['excessMatched']['ci95'] = interval([x for x in draws_excess if x is not None])
    out['ci95ExcessAll'] = interval([x for x in draws_all if x is not None])
    out['bootstrapValid'] = sum(x is not None for x in draws_excess)
    return out, {'event': draws_event, 'excessMatched': draws_excess}


def analyze(data, selection=None):
    task_path = CACHE / ('analysis-' + selection[0] + '-N' + str(selection[1]) + '.json') if selection else None
    task_key = hashlib.sha256(Path(__file__).read_bytes()+(CACHE / 'daily.json').read_bytes()).hexdigest()
    if task_path and task_path.exists():
        prior = json.loads(task_path.read_text())
        if prior.get('key') == task_key:
            print(f'task cached: {selection}', flush=True)
            return prior['groups'], prior['cases']
    results, cases = [], []
    total, started = 0, time.monotonic()
    for mode in ('raw', 'normalized'):
        for n in (40, 60, 120):
            if selection is not None and (mode, n) != selection:
                continue
            for threshold in (1.5, 2, 3):
                for side in (1, -1):
                    events, candidates = signal(data, mode, n, threshold, side)
                    # Controls exclude ALL threshold crossings, even those suppressed
                    # by cooldown, for this same direction/specification.
                    for clean in (False, True):
                        spec = f'{mode}-N{n}-x{threshold:g}-{"buy" if side == 1 else "sell"}-{"clean" if clean else "all"}'
                        entry = {'id': spec, 'mode': mode, 'lookback': n, 'threshold': threshold,
                                 'side': 'buy' if side == 1 else 'sell', 'excludeMechanical': clean,
                                 'periods': {}, 'periodDifference': {}}
                        replicates = {}
                        for period in PERIODS:
                            eligible = [i for i in range(n+(20 if mode == 'normalized' else 0), len(data))
                                        if (period == 'ALL' or data[i]['period'] == period)
                                        and (not clean or not data[i]['flags'])]
                            event_indices = [e['index'] for e in events if e['index'] in set(eligible)]
                            controls = [i for i in eligible if i not in candidates]
                            # Retrospective matching strata, never used to trigger signals.
                            values = [data[i]['pre20Return'] for i in eligible]
                            cuts = [quantile(values, q/5) for q in range(1, 5)]
                            bins = {i: sum(data[i]['pre20Return'] > c for c in cuts) for i in eligible}
                            metrics = [f'return{h}' for h in HORIZONS] + ['maxDrawdown20', 'breakLow20']
                            metrics += [f'{prefix}{h}' for h in (5, 10, 20, 60)
                                        for prefix in ('flow', 'sameDays')]
                            # Map direction-neutral output names to the stored outcomes.
                            table, reps = {}, {}
                            for metric in metrics:
                                source = metric.replace('flow', 'flow')+'Yi' if metric.startswith('flow') else metric
                                if metric.startswith('sameDays'):
                                    source = metric.replace('sameDays', 'buyDays' if side == 1 else 'sellDays')
                                stat, boot = bootstrap_metric(data, eligible, event_indices, controls, source, bins, period+spec)
                                table[metric] = stat
                                reps[metric] = boot
                            entry['periods'][period] = {'nEvents': len(event_indices),
                                'sampleStatus': '樣本不足' if len(event_indices) < 8 else '可描述',
                                'events': [{'date': data[e['index']]['date'], 'ratio': e['ratio'],
                                            'flags': data[e['index']]['flags']} for e in events if e['index'] in set(event_indices)],
                                'quintileCuts': cuts, 'metrics': table}
                            replicates[period] = reps
                        for metric in entry['periods']['P1']['metrics']:
                            delta = {}
                            for target in ('event', 'excessMatched'):
                                a = entry['periods']['P1']['metrics'][metric][target]
                                b = entry['periods']['P2']['metrics'][metric][target]
                                draws = [y-x for x, y in zip(replicates['P1'][metric][target], replicates['P2'][metric][target])
                                         if x is not None and y is not None]
                                delta[target] = {'P2minusP1': b['mean']-a['mean'] if a['mean'] is not None and b['mean'] is not None else None,
                                                 'ci95': interval(draws), 'nP1': a['n'], 'nP2': b['n'],
                                                 'sampleStatus': '樣本不足' if min(a['n'], b['n']) < 8 else '可描述',
                                                 'bootstrapValid': len(draws)}
                            entry['periodDifference'][metric] = delta
                        results.append(entry)
                        total += 1
                        print(f'[{total}/12 in task] {spec}: P1/P2/ALL n=' + '/'.join(str(entry['periods'][p]['nEvents']) for p in PERIODS)
                              + f'; elapsed {time.monotonic()-started:.0f}s', flush=True)
                    if n == 60 and threshold == 2 and side == -1:
                        for e in events:
                            r = data[e['index']]
                            cases.append({'mode': mode, 'period': r['period'], 'date': r['date'],
                                          'amountYi': r['spot']/1e8, 'ratio': e['ratio'], 'flags': r['flags'],
                                          'is2026Selloff': r['date'].startswith('2026') and r['pre20Return'] < 0,
                                          'pre20Return': r['pre20Return'],
                                          'outcomes': {k: r['outcomes'].get(k) for h in (5, 20, 60)
                                                       for k in (f'return{h}', f'flow{h}Yi')}})
    case_groups = {p: [r for r in cases if p == 'ALL' or r['period'] == p] for p in PERIODS}
    if task_path:
        task_path.write_text(json.dumps({'key': task_key, 'groups': results, 'cases': case_groups}, ensure_ascii=False, allow_nan=False))
    return results, case_groups


def pct(x):
    return 'NA' if x is None else f'{x*100:+.2f}%'


def amount(x):
    return 'NA' if x is None else f'{x:+.1f}'


def ci_text(ci, percentage=True):
    if ci[0] is None:
        return 'CI 無法估計'
    fmt = pct if percentage else lambda x: f'{x:+.1f}'
    return f'95% CI [{fmt(ci[0])}, {fmt(ci[1])}]，' + ('含 0' if ci[0] <= 0 <= ci[1] else '不含 0')


def report(results, meta):
    main = next(r for r in results if r['id'] == 'raw-N60-x2-sell-all')
    notes = []
    for p, name in (('P1', 'P1（2018–2022）'), ('P2', 'P2（2023 起）')):
        t = main['periods'][p]['metrics']
        f, ret = t['flow20'], t['return20']
        notes.append(f'{name}：N60、賣超 ≥2 倍，20 日完整樣本 n={ret["event"]["n"]}，'
                     f'之後外資累計平均 {amount(f["event"]["mean"])} 億，餘震相對配對基準 {amount(f["excessMatched"]["mean"])} 億'
                     f'（{ci_text(f["excessMatched"]["ci95"], False)}）；指數平均 {pct(ret["event"]["mean"])}，'
                     f'配對超額 {pct(ret["excessMatched"]["mean"])}（{ci_text(ret["excessMatched"]["ci95"])}）。'
                     + ('樣本不足，不能下定論。' if ret['event']['n'] < 8 else ''))
    d = main['periodDifference']
    notes.append(f'兩期差異：20 日價格超額 P2−P1={pct(d["return20"]["excessMatched"]["P2minusP1"])}'
                 f'（{ci_text(d["return20"]["excessMatched"]["ci95"])}）；'
                 f'20 日外資累計超額差 {amount(d["flow20"]["excessMatched"]["P2minusP1"])} 億'
                 f'（{ci_text(d["flow20"]["excessMatched"]["ci95"], False)}）。'
                 '任一期樣本不足時，不把差值當作慣性改變的證據。')
    t = main['periods']['ALL']['metrics']['return20']
    notes.append(f'合併：20 日完整樣本 n={t["event"]["n"]}，平均報酬 {pct(t["event"]["mean"])}、'
                 f'配對超額 {pct(t["excessMatched"]["mean"])}（{ci_text(t["excessMatched"]["ci95"])}）。'
                 '門檻全期固定；先看分期，再看合併，沒有挑選最佳參數。')
    norm = next(r for r in results if r['id'] == 'normalized-N60-x2-sell-all')
    notes.append('成交值標準化 N60、賣超 ≥2 倍：' + '；'.join(
        f'{p} n={norm["periods"][p]["metrics"]["return20"]["event"]["n"]}，20 日配對超額 '
        f'{pct(norm["periods"][p]["metrics"]["return20"]["excessMatched"]["mean"])}'
        f'（{ci_text(norm["periods"][p]["metrics"]["return20"]["excessMatched"]["ci95"])}）' for p in PERIODS) + '。')
    loose = next(r for r in results if r['id'] == 'raw-N40-x1.5-sell-all')
    notes.append('固定的較寬鬆門檻 N40、賣超≥1.5倍：' + '；'.join(
        f'{p} n={loose["periods"][p]["metrics"]["return20"]["event"]["n"]}，20日價格配對超額 '
        f'{pct(loose["periods"][p]["metrics"]["return20"]["excessMatched"]["mean"])}'
        f'（{ci_text(loose["periods"][p]["metrics"]["return20"]["excessMatched"]["ci95"])}）' for p in PERIODS)
        + '。這是事先固定的敏感度規格，未按績效挑選門檻。')
    diff = loose['periodDifference']
    notes.append(f'較寬鬆門檻的兩期比較：20日價格配對超額 P2−P1='
                 f'{pct(diff["return20"]["excessMatched"]["P2minusP1"])}'
                 f'（{ci_text(diff["return20"]["excessMatched"]["ci95"])}）；'
                 + '；'.join(f'{p} 20日外資配對超額 '
                            f'{amount(loose["periods"][p]["metrics"]["flow20"]["excessMatched"]["mean"])} 億'
                            f'（{ci_text(loose["periods"][p]["metrics"]["flow20"]["excessMatched"]["ci95"], False)}）'
                            for p in ('P1', 'P2'))
                 + f'；流量超額 P2−P1={amount(diff["flow20"]["excessMatched"]["P2minusP1"])} 億'
                 f'（{ci_text(diff["flow20"]["excessMatched"]["ci95"], False)}）。'
                 '兩期價格差異沒有排除0，且各期完整樣本均少於8，不能認定慣性改變。')
    notes.append('2026年大額賣超不等於過去60日最大值的2倍；未達門檻的下殺日另列背景表，不冒充事件。')
    return notes


def charts(results):
    CHARTS.mkdir(parents=True, exist_ok=True)
    for metric, filename, title, scale, unit in (
        ('return20', '01-return20-excess.svg', 'N60 ≥2倍：20日價格配對超額', 100, '%'),
        ('flow20', '02-flow20-excess.svg', 'N60 ≥2倍：20日外資累計配對超額', 1, '億')):
        rows = []
        for mode in ('raw', 'normalized'):
            for side in ('sell', 'buy'):
                group = next(r for r in results if r['id'] == f'{mode}-N60-x2-{side}-all')
                for p in PERIODS:
                    s = group['periods'][p]['metrics'][metric]['excessMatched']
                    rows.append((f'{"金額" if mode == "raw" else "標準化"} {"賣" if side == "sell" else "買"} {p}', s))
        values = [v*scale for _, s in rows for v in s['ci95'] if v is not None]
        extent = max([abs(v) for v in values]+[1])*1.12
        def x(v):
            return 525+v*scale/extent*260
        svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="650" viewBox="0 0 1080 650">',
               '<rect width="1080" height="650" fill="#101827"/>',
               '<g font-family="sans-serif" fill="#e5e7eb">',
               f'<text x="30" y="38" font-size="23">{escape(title)}</text>',
               '<text x="30" y="67" font-size="14">20交易日區塊 bootstrap 95% CI；n&lt;8 樣本不足；不含股息與成本</text>',
               '<line x1="525" x2="525" y1="90" y2="590" stroke="#718096"/>']
        for j, (label, s) in enumerate(rows):
            y = 110+j*40
            svg.append(f'<text x="25" y="{y+5}" font-size="15">{escape(label)}</text>')
            if s['mean'] is None:
                svg.append(f'<text x="820" y="{y+5}">n=0 樣本不足</text>')
                continue
            color = '#fbbf24' if s['n'] < 8 else '#60a5fa'
            lo, hi = s['ci95']
            if lo is not None:
                svg.append(f'<line x1="{x(lo):.1f}" x2="{x(hi):.1f}" y1="{y}" y2="{y}" stroke="{color}" stroke-width="3"/>')
            svg.append(f'<circle cx="{x(s["mean"]):.1f}" cy="{y}" r="5" fill="{color}"/>')
            svg.append(f'<text x="815" y="{y+5}" font-size="14">{s["mean"]*scale:+.2f}{unit} n={s["n"]}'
                       + (' 樣本不足' if s['n'] < 8 else '') + '</text>')
        svg.append(f'<text x="30" y="625" font-size="14">各組分開冷卻；配對控制事件前20日報酬五分位。零線右側代表高於配對基準，單位 {unit}。</text></g></svg>')
        (CHARTS / filename).write_text('\n'.join(svg))


def main():
    data, meta = acquire()
    prepare(data)
    analysis_key = hashlib.sha256(Path(__file__).read_text().split('\ndef pct(')[0].encode()+meta['fingerprint'].encode()).hexdigest()
    results_path = CACHE / 'results.json'
    previous = json.loads(results_path.read_text()) if results_path.exists() else {}
    if previous.get('analysisCacheKey') == analysis_key:
        results, cases = previous['groups'], previous['sellRatio2N60Cases']
        print('analysis cached; reuse deterministic bootstrap results', flush=True)
    else:
        # Ordinary CPU processes, not agents; each processes one mode/lookback.
        tasks = [(mode, n) for mode in ('raw', 'normalized') for n in (40, 60, 120)]
        with concurrent.futures.ProcessPoolExecutor(max_workers=3) as pool:
            futures = [pool.submit(analyze, data, task) for task in tasks]
            results, cases = [], {p: [] for p in PERIODS}
            for future in futures:
                groups, case_part = future.result()
                results.extend(groups)
                for period in PERIODS:
                    cases[period].extend(case_part[period])
    # Keep recent selloff context even when no 2026 day reaches the 2x threshold.
    context = []
    for mode in ('raw', 'normalized'):
        key = 'spot' if mode == 'raw' else 'normalized'
        ev, _ = signal(data, mode, 60, 2, -1)
        counted = {e['index'] for e in ev}
        recent = sorted((r for r in data if r['date'].startswith('2026') and r['spot'] < 0), key=lambda r: r['spot'])[:10]
        for r in sorted(recent, key=lambda r: r['date']):
            i = r['index']
            ratio = -r[key]/max(-v[key] for v in data[i-60:i])
            context.append({'period': 'P2', 'mode': mode, 'date': r['date'], 'amountYi': r['spot']/1e8,
                            'ratio': ratio, 'qualifiesRatio2': ratio >= 2, 'countedAfterCooldown': i in counted,
                            'is2026Selloff': True, 'flags': r['flags'],
                            'outcomes': {k: r['outcomes'].get(k) for h in (5, 20, 60) for k in (f'return{h}', f'flow{h}Yi')}})
    notes = report(results, meta)
    methods = {
        'signal': '同方向當日金額 / 過去 N 日同方向最大金額；過去視窗不含當日。標準化先逐日除以前20日平均成交值（不含當日）。',
        'timing': '用完整日買賣超與收盤資料定義 t 日事件；官方完整法人淨額通常盤後才可得，t 收盤起算僅為事件研究，不是可於同一收盤成交的策略。',
        'cooldown': '每一模式/N/倍數/方向獨立冷卻；觸發後 t+1 至 t+20 不重複，t+21 可再觸發。跨期計算；排除機械日之前先冷卻。',
        'matching': '各規格各期按前20日收盤報酬五分位配對；每事件取相同分位所有非事件日的平均，等權平均事件超額。非事件排除該方向所有達門檻日（含冷卻壓掉的日子）。ALL 另按全期分位配對。分位為事後控制，不參與訊號。',
        'baselines': '全部可計算訊號的交易日（含事件）及同前20日報酬分位的非事件日；依每個 horizon 完整可觀察天數取樣。',
        'flow': 't+1 至 t+h 累計外資淨額，單位億元；同向天數比例以淨額嚴格正/負計，零不算同向。',
        'price': 't 收盤到 t+h 收盤；20日最大回撤為包含 t 收盤的收盤峰谷跌幅（負數）；破低為 t+1..t+20 指數日低點嚴格低於 t 日低點。',
        'bootstrap': f'{BOOT}次20交易日非重疊日曆區塊重抽，事件與控制共同抽樣，每次重算分位內基準及事件權重；每期自起點分塊，含暖身與被排除日；固定種子。空事件或必要配對桶為空的抽樣略過，逐格列有效次數。P2−P1 用兩期獨立抽樣差值。',
        'mechanical': 'MSCI代理=2/5/8/11月最後3個台股交易日；期貨結算代理=第三個星期三，休市順延到下一交易日；7/8月全月為除息旺季。非逐年核對官方實際生效名單。clean只排除事件/基準起始日，未刪掉未來路徑。',
        'mechanicalSources': ['https://www.msci.com/eqb/methodology/meth_docs/MSCI_GIMIMethodology_Feb2023.pdf',
                              'https://www.taifex.com.tw/cht/2/tX?menuid1=12'],
        'periods': {'P1': '2018-06~2022-12', 'P2': '2023-01~最新', 'ALL': '合併'},
        'limitations': ['只用2018-06起既有快取，沒有更早空頭。', 'n<8標樣本不足；CI不含0也不能彌補稀疏樣本。',
                       '20日區塊無法完整涵蓋60日報酬重疊，長期CI可能偏窄；固定分位切點未估計切點不確定性。',
                       '36組訊號及機械日篩選共72組，未校正多重測試；本研究為探索性描述，無因果推論。',
                       '樣本尾端未完成報酬為null，不補零；每期按事件日期分組，P1未來路徑可跨入P2。',
                       '現貨流量含陸資，不含外資自營商；指數為價格指數，不含股息與成本。'],
        'units': '報酬/回撤/比例為小數；flow為新台幣億元；勝率為數值>0比例（回撤通常為0，破低為破低機率）。'}
    output = {'id': ID, 'analysisCacheKey': analysis_key, 'metadata': meta, 'methods': methods, 'conclusions': notes,
              'groups': results, 'sellRatio2N60Cases': cases,
              'selloff2026Context': {p: context if p in ('P2', 'ALL') else [] for p in PERIODS}}
    (CACHE / 'results.json').write_text(json.dumps(output, ensure_ascii=False, indent=2, allow_nan=False))
    charts(results)
    exp_path = ROOT / 'research/factor-lab/experiments.json'
    experiments = json.loads(exp_path.read_text())
    main_group = next(r for r in results if r['id'] == 'raw-N60-x2-sell-all')
    entry = {'id': ID, 'date': '2026-11-09', 'category': '籌碼／外資現貨',
             'title': '外資現貨極端買賣超後，會有餘震嗎？',
             'question': '相對前40/60/120日同方向最大金額的1.5/2/3倍事件，外資會續買賣嗎？控制先前漲跌後，大盤還有方向優勢嗎？',
             'verdict': '有條件', 'verdictNote': '先看分期：嚴格2倍門檻近年沒有事件，無法檢驗慣性是否改變。',
             'summary': ' '.join(notes[:4]), 'method': ' '.join(methods[k] for k in ('signal', 'timing', 'cooldown', 'matching', 'bootstrap')),
             'stats': [{'label': f'{p} 金額N60≥2倍賣超後20日',
                        'value': pct(main_group['periods'][p]['metrics']['return20']['excessMatched']['mean']),
                        'tone': '', 'note': f'n={main_group["periods"][p]["metrics"]["return20"]["event"]["n"]}；'
                        + ci_text(main_group['periods'][p]['metrics']['return20']['excessMatched']['ci95'])} for p in PERIODS],
             'findings': notes, 'caveats': methods['limitations'] + [meta['historyNote'], methods['mechanical']],
             'nextIdeas': ['未來資料以相同門檻持續驗證；取得官方機械日名單再縮小代理排除範圍。'],
             'source': {'script': 'scripts/research-foreign-spot-shock.py', 'results': 'data/backtest/foreign-spot-shock/results.json'},
             'charts': [{'file': '01-return20-excess.svg', 'caption': '兩期與合併的20日價格配對超額與95% CI；黃點為樣本不足。'},
                        {'file': '02-flow20-excess.svg', 'caption': '兩期與合併的20日外資累計配對超額與95% CI；負數代表相對基準更偏賣。'}]}
    exp_path.write_text(json.dumps([entry]+[r for r in experiments if r['id'] != ID], ensure_ascii=False, indent=2)+'\n')
    print('\n主要結果（預先指定金額 N60、賣超≥2倍，非最佳化）：', flush=True)
    for note in notes:
        print(note, flush=True)
    print(f'完成：{CACHE / "results.json"}；72組×3期；HTTP requests: 0', flush=True)


if __name__ == '__main__':
    main()
