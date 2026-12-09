#!/usr/bin/env python3
"""TX / OTC versus TAIEX research, Python stdlib only.

Run: python3 -I scripts/research-intraday-hl-otc-tx.py [--fetch]
Only --fetch adds missing raw TWSE cache files; existing caches are never replaced.
Percentages are percentage points, ties use the first observation.
"""
import argparse
import csv
import gzip
import importlib.util
import json
import math
import statistics as st
import sys
import time
import urllib.request
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('timing', ROOT / 'scripts/research-intraday-hl-timing.py')
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
CACHE, CHARTS = base.CACHE, base.CHARTS
OUT = ROOT / 'data/backtest/intraday-hl-timing/otc-tx-results.json'
FULL_BUCKETS = [(31500, 32400, '08:45–09:00')] + base.BUCKETS + [(48300, 49500, '13:25–13:45')]


def seconds(value):
    parts = list(map(int, value.split(':')))
    return parts[0]*3600 + parts[1]*60 + (parts[2] if len(parts) > 2 else 0)


def span(rows):
    dates = sorted(x['date'] for x in rows)
    return dict(n=len(dates), start=dates[0] if dates else None, end=dates[-1] if dates else None)


def stats(values):
    return dict(mean_pct=st.mean(values), median_pct=st.median(values)) if values else dict(mean_pct=None, median_pct=None)


def wilson(k, n):
    if not n:
        return None
    z = 1.959963984540054
    p, den = k/n, 1+z*z/n
    center = (p+z*z/(2*n))/den
    half = z*math.sqrt(p*(1-p)/n+z*z/(4*n*n))/den
    return [100*(center-half), 100*(center+half)]


def bucket(t, buckets):
    return next(label for a, b, label in buckets if a <= t < b or t == b == buckets[-1][1])


def session(date, rows):
    # rows: time, open, high, low, close, sorted chronologically.
    high, low = max(x[2] for x in rows), min(x[3] for x in rows)
    return dict(date=date, open=rows[0][1], close=rows[-1][4], high=high, low=low,
                high_time=next(x[0] for x in rows if x[2] == high),
                low_time=next(x[0] for x in rows if x[3] == low),
                range_pct=100*(high-low)/rows[0][1])


def summarize(days, buckets=base.BUCKETS):
    out = span(days)
    if not days:
        return out
    hc = Counter(bucket(x['high_time'], buckets) for x in days)
    lc = Counter(bucket(x['low_time'], buckets) for x in days)
    n = len(days)
    out.update(buckets=[dict(bucket=label, minutes=(b-a)/60, high_count=hc[label], low_count=lc[label],
                             high_pct=100*hc[label]/n, low_pct=100*lc[label]/n) for a, b, label in buckets],
               high_before_low_pct=100*sum(x['high_time'] < x['low_time'] for x in days)/n,
               range_open_pct=stats([x['range_pct'] for x in days]))
    for side, counts in [('high', hc), ('low', lc)]:
        out[side+'_first_bucket_pct'] = 100*counts[buckets[0][2]]/n
        out[side+'_last_bucket_pct'] = 100*counts[buckets[-1][2]]/n
        out[side+'_first_bucket_wilson95_pct'] = wilson(counts[buckets[0][2]], n)
    return out


def paired(a, b):
    diffs = [x-y for x, y in zip(a, b)]
    wins, losses = sum(d > 0 for d in diffs), sum(d < 0 for d in diffs)
    n = wins+losses
    p = min(1., 2*sum(math.comb(n, k) for k in range(min(wins, losses)+1))/2**n) if n else 1.
    return dict(n=len(diffs), first=stats(a), second=stats(b),
                mean_diff_percentage_points=st.mean(diffs) if diffs else None,
                first_greater_count=wins, first_greater_pct=100*wins/len(diffs) if diffs else None,
                equal_count=len(diffs)-n, sign_test_n=n, sign_test_two_sided_p=p,
                ratio_of_means=st.mean(a)/st.mean(b) if b and st.mean(b) else None,
                ratio_of_medians=st.median(a)/st.median(b) if b and st.median(b) else None)


def load_tx(audit):
    out = {}
    for path in sorted((ROOT / 'data/tx-intraday-history').glob('*.csv')):
        try:
            with path.open() as f:
                rows = sorted((seconds(r['time']), *[float(r[k]) for k in ('open', 'high', 'low', 'close')])
                              for r in csv.DictReader(f) if r['session'] == 'day' and 31500 <= seconds(r['time']) <= 49500)
            if len({r[0] for r in rows}) != len(rows) or len(rows) < 290:
                raise ValueError('日盤不足290筆或有重複時間')
            out[path.stem] = rows
        except (ValueError, KeyError, OSError) as e:
            audit['tx_skipped'].append(dict(file=path.name, reason=str(e)))
    return out


def fetch_missing(dates, audit):
    attempted = False
    for d in dates:
        path = CACHE / 'taiex-5s' / (d.replace('-', '')+'.json.gz')
        if path.exists():
            continue
        if attempted:
            time.sleep(3)
        attempted = True
        url = 'https://www.twse.com.tw/rwd/zh/TAIEX/MI_5MINS_INDEX?date='+d.replace('-', '')+'&response=json'
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
            with urllib.request.urlopen(req, timeout=60) as response:
                raw = json.load(response)
            if not raw.get('data') or '發行量加權股價指數' not in raw.get('fields', []):
                raise ValueError('TWSE 無有效資料')
            if raw.get('date') != d.replace('-', ''):
                raise ValueError('TWSE 回傳日期不符')
            path.parent.mkdir(parents=True, exist_ok=True)
            with gzip.open(path, 'wt', encoding='utf-8') as f:
                json.dump(raw, f, ensure_ascii=False)
            audit['fetched'].append(d)
            print('補齊加權快取：'+d, flush=True)
        except (OSError, ValueError) as e:
            audit['fetch_errors'].append(dict(date=d, reason=str(e)))
            print('加權下載警告：'+d+' '+str(e), flush=True)


def load_taiex(dates, audit):
    cash, daily, cash_0905 = {}, {}, {}
    for d in dates:
        path = CACHE / 'taiex-5s' / (d.replace('-', '')+'.json.gz')
        try:
            with gzip.open(path, 'rt', encoding='utf-8') as f:
                raw = json.load(f)
            ti, pi = raw['fields'].index('時間'), raw['fields'].index('發行量加權股價指數')
            points = {seconds(r[ti]): base.number(r[pi]) for r in raw['data']}
            rows = [(t, v, v, v, v) for t, v in sorted(points.items()) if base.S0 <= t <= base.S1]
            if len(rows) < 3100:
                raise ValueError('加權連續交易不足3100筆')
            cash[d] = session(d, rows)
            cash_0905[d] = session(d, [r for r in rows if r[0] >= 32700])
            full = [(t, v, v, v, v) for t, v in sorted(points.items()) if base.S0 <= t <= 48600]
            if 48600 not in points:
                raise ValueError('缺13:30收盤')
            daily[d] = session(d, full)
        except (OSError, ValueError, KeyError, EOFError) as e:
            audit['taiex_skipped'].append(dict(date=d, reason=str(e)))
    return cash, daily, cash_0905


def load_daily(name):
    rows = json.loads((CACHE / name).read_text())['data']
    by_date = {r['date']: r for r in rows}
    dates = sorted(by_date)
    prev = {d: float(by_date[dates[i-1]]['close']) for i, d in enumerate(dates) if i}
    return by_date, prev


def daily_compare(otc, taiex, oprev, tprev, start):
    dates = sorted(d for d in otc.keys() & taiex.keys() & oprev.keys() & tprev.keys() if d >= start)
    rows = []
    for d in dates:
        a, b = otc[d], taiex[d]
        rows.append(dict(date=d, otc_range_pct=100*(a['max']-a['min'])/oprev[d],
                         taiex_range_pct=100*(b['max']-b['min'])/tprev[d]))
    out = dict(**span(rows), range_previous_close_pct=paired([r['otc_range_pct'] for r in rows], [r['taiex_range_pct'] for r in rows]))
    for name, data in [('otc', otc), ('taiex', taiex)]:
        xs = [data[d] for d in dates]
        out[name] = dict(open_equals_high_pct=100*sum(abs(x['open']/x['max']-1) <= .0001 for x in xs)/len(xs),
                         open_equals_low_pct=100*sum(abs(x['open']/x['min']-1) <= .0001 for x in xs)/len(xs),
                         mean_absolute_close_open_pct=st.mean(100*abs(x['close']/x['open']-1) for x in xs)) if xs else {}
    return out, rows


def otc_intraday(audit):
    pairs = []
    for path in sorted((ROOT / 'data/otc-intraday-history').glob('*.csv')):
        try:
            with path.open() as f:
                rows = list(csv.DictReader(f))
            # End-labelled closes at 09:01..13:25, compared to simultaneous TAIEX closes.
            points = {seconds(r['time']): (base.number(r['otc']), base.number(r['taiex'])) for r in rows
                      if 32400 < seconds(r['time']) <= 48300}
            if len(points) < 250 or min(points) != 32460 or max(points) != 48300:
                raise ValueError('缺開收盤分鐘或有效分鐘不足250')
            series = [session(path.stem, [(t, v[i], v[i], v[i], v[i]) for t, v in sorted(points.items())]) for i in (0, 1)]
            pairs.append(series)
        except (OSError, ValueError, KeyError) as e:
            audit['otc_skipped'].append(dict(file=path.name, reason=str(e)))
    out = dict(**span([p[0] for p in pairs]), status='ready' if len(pairs) >= 20 else 'collecting',
               method='同時點1分鐘收盤價；時間是分鐘結束，非分鐘高低；至少250筆且有09:01與13:25。')
    if len(pairs) >= 20:
        out.update(otc=summarize([p[0] for p in pairs]), taiex=summarize([p[1] for p in pairs]),
                   paired_range_open_pct=paired([p[0]['range_pct'] for p in pairs], [p[1]['range_pct'] for p in pairs]))
    return out


def panel(parts, x0, width, title, labels, series, ymax, bottom=385, top=100):
    parts.append(base.text(x0+width/2, 78, title, 'middle'))
    y = lambda v: bottom-v/ymax*(bottom-top)
    for k in range(5):
        v = ymax*k/4
        parts.append(f'<line x1="{x0}" y1="{y(v)}" x2="{x0+width}" y2="{y(v)}" stroke="#ddd"/>')
        parts.append(base.text(x0-7, y(v)+4, f'{v:.1f}', 'end'))
    step = width/max(1, len(labels))
    bar = min(22, step*.32)
    for i, label in enumerate(labels):
        center = x0+(i+.5)*step
        for j, (name, values, color) in enumerate(series):
            value = values[i]
            x = center+(j-(len(series)-1)/2)*(bar+2)-bar/2
            parts.append(f'<rect x="{x:.2f}" y="{y(value):.2f}" width="{bar:.2f}" height="{bottom-y(value):.2f}" fill="{color}"><title>{base.escape(name)} {base.escape(label)}：{value:.2f}%</title></rect>')
            parts.append(base.text(x+bar/2, y(value)-5, f'{value:.1f}', 'middle', color))
        for j, line in enumerate(label.split('–')):
            parts.append(base.text(center, bottom+20+j*16, line, 'middle'))


def charts(out):
    CHARTS.mkdir(parents=True, exist_ok=True)
    a = out['tx_vs_taiex']
    parts = base.svg_start(f"台指期與加權：同日盤中高低點時段（{a['n']}日）")
    parts += [base.text(80, 52, '交易日占比（%）'), base.text(560, 52, '台指期', color='#c55'), base.text(680, 52, '加權', color='#2679c8')]
    for i, side in enumerate(['high_pct', 'low_pct']):
        series = [(name, [b[side] for b in a[key].get('buckets', [])], color) for name, key, color in [('台指期', 'tx_cash_aligned', '#c55'), ('加權', 'taiex_cash_aligned', '#2679c8')]]
        labels = [b['bucket'] for b in a['tx_cash_aligned'].get('buckets', [])]
        ymax = max(10, math.ceil(max([v for _, vs, _ in series for v in vs], default=0)/10)*10)
        panel(parts, 55+i*475, 405, '全日高點' if i == 0 else '全日低點', labels, series, ymax)
    parts.append(base.text(55, 462, '現貨對齊：台指期09:00–13:24起始分鐘；加權09:00:05–13:25；同價取首次。'))
    parts.append(base.text(55, 483, '桶寬不同：前兩桶15分鐘，中間30分鐘，末桶25分鐘；台指期分鐘高低價，加權每5秒取樣。'))
    (CHARTS/'04-tx-vs-taiex.svg').write_text(''.join(parts)+'</svg>\n', encoding='utf-8')
    parts = base.svg_start('櫃買、台指期與加權：同日平均振幅比較')
    parts += [base.text(70, 52, '平均振幅（%）'), base.text(390, 52, '櫃買／台指期', color='#c55'), base.text(630, 52, '加權', color='#2679c8')]
    years = out['otc_vs_taiex_daily']['by_year']
    years = [r for r in years if r['year'] >= '2021']
    series = [(name, [r['range_previous_close_pct'][key]['mean_pct'] for r in years], color) for name, key, color in [('櫃買', 'first', '#c55'), ('加權', 'second', '#2679c8')]]
    ymax = max(1, math.ceil(max(v for _, vs, _ in series for v in vs)))
    panel(parts, 60, 540, '櫃買與加權：各年（除以前收）', [r['year'] for r in years], series, ymax)
    c = out['tx_daily_range_check']
    p = c['range_open_pct']
    panel(parts, 695, 220, f"台指期與加權：{c['n']}日", ['同日樣本'],
          [('台指期', [p['first']['mean_pct'] or 0], '#c55'), ('加權', [p['second']['mean_pct'] or 0], '#2679c8')],
          max(1, math.ceil(max(p['first']['mean_pct'] or 0, p['second']['mean_pct'] or 0))))
    parts.append(base.text(60, 460, '左：日線（最高−最低）／前收；右：台指期完整日盤、加權含收盤撮合，均除以各自開盤。'))
    parts.append(base.text(60, 482, '右側不含夜盤；台指期包含基差變動，且交易時間比現貨長。各組比較皆採同日樣本。'))
    (CHARTS/'05-range-compare.svg').write_text(''.join(parts)+'</svg>\n', encoding='utf-8')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fetch', action='store_true', help='補齊TX日期缺少的TWSE原始快取，每次請求間隔3秒')
    args = parser.parse_args()
    audit = dict(tx_skipped=[], taiex_skipped=[], otc_skipped=[], fetched=[], fetch_errors=[])
    tx = load_tx(audit)
    if args.fetch:
        fetch_missing(sorted(tx), audit)
    cash, cash_daily, cash_0905 = load_taiex(sorted(tx), audit)
    dates = sorted(tx.keys() & cash.keys())
    tc = [session(d, [r for r in tx[d] if 32400 <= r[0] < 48300]) for d in dates]
    tf = [session(d, tx[d]) for d in dates]
    cc = [cash[d] for d in dates]
    a = dict(**span(tc), dates=dates, tx_cash_aligned=summarize(tc), taiex_cash_aligned=summarize(cc),
             tx_full_day=summarize(tf, FULL_BUCKETS),
             paired_range_open_pct=paired([r['range_pct'] for r in tc], [r['range_pct'] for r in cc]))
    for side in ['high', 'low']:
        a[side+'_bucket_agreement_pct'] = 100*sum(bucket(x[side+'_time'], base.BUCKETS) == bucket(y[side+'_time'], base.BUCKETS) for x, y in zip(tc, cc))/len(dates) if dates else None
    a['per_day'] = [dict(date=x['date'], tx_range_pct=x['range_pct'], taiex_range_pct=y['range_pct'],
                         tx_high_bucket=bucket(x['high_time'], base.BUCKETS), taiex_high_bucket=bucket(y['high_time'], base.BUCKETS),
                         tx_low_bucket=bucket(x['low_time'], base.BUCKETS), taiex_low_bucket=bucket(y['low_time'], base.BUCKETS))
                    for x, y in zip(tc, cc)]
    ref = json.loads(base.OUT.read_text())
    first = ref['groups']['全部']['buckets'][0]
    a['taiex_full_history_reference'] = dict(n=ref['n'], start=ref['start'], end=ref['end'], source=str(base.OUT.relative_to(ROOT)),
        high_first_bucket_pct=first['high_pct'], low_first_bucket_pct=first['low_pct'],
        high_first_bucket_wilson95_pct=wilson(first['high_count'], ref['n']), low_first_bucket_wilson95_pct=wilson(first['low_count'], ref['n']))
    otc, oprev = load_daily('tpex-daily.json')
    taiex, tprev = load_daily('taiex-daily.json')
    recent, _ = daily_compare(otc, taiex, oprev, tprev, '2021-01-04')
    long, rows = daily_compare(otc, taiex, oprev, tprev, '2005-01-01')
    yearly = []
    for year in sorted({r['date'][:4] for r in rows}):
        details, _ = daily_compare({d:r for d,r in otc.items() if d.startswith(year)}, taiex, oprev, tprev, year+'-01-01')
        yearly.append(dict(year=year, **details))
    cdates = [d for d in dates if d in cash_daily]
    c = dict(**span([cash_daily[d] for d in cdates]), dates=cdates,
             method='台指期08:45–13:45日盤；加權09:00:05–13:30含收盤撮合；(高−低)/各自開盤，無夜盤；包含基差與交易時長差異。',
             range_open_pct=paired([session(d, tx[d])['range_pct'] for d in cdates], [cash_daily[d]['range_pct'] for d in cdates]),
             per_day=[dict(date=d, tx_range_pct=session(d, tx[d])['range_pct'], taiex_range_pct=cash_daily[d]['range_pct']) for d in cdates])
    # Also report the identical previous-close normalization as part B wherever
    # official daily previous closes and the immediately preceding TX session exist.
    txdates = sorted(tx)
    prevtx = {d:tx[txdates[i-1]][-1][4] for i,d in enumerate(txdates) if i}
    pd = [d for d in cdates if d in prevtx and d in tprev and d in taiex]
    c['official_daily_previous_close_check'] = dict(**span([dict(date=d) for d in pd]), dates=pd,
        range_previous_close_pct=paired([100*(session(d,tx[d])['high']-session(d,tx[d])['low'])/prevtx[d] for d in pd],
                                       [100*(taiex[d]['max']-taiex[d]['min'])/tprev[d] for d in pd]),
        method='同B除以前收；台指期前一個可用完整日盤收盤，加權官方日線前收；僅官方日線涵蓋日期。')
    out = dict(generated_at=datetime.now(timezone.utc).isoformat(), audit=audit,
        methods=dict(timing='同價取首次；台指期至少290根日盤分鐘；現貨對齊以09:00首根開盤為分母，加權以09:00:05為開盤；加權至少3100筆。',
                     sampling='台指期分鐘內高低價對加權5秒取樣，非完全相同觀測頻率；完整日盤最後桶為13:25–13:45。',
                     daily='日線(最高−最低)/前收×100；first=櫃買、second=加權；比值為平均值或中位數之比。',
                     bias='兩個現貨指數皆有未開盤成分沿用昨收的開盤偏差；無法僅由振幅或時段分布推論散戶／投機者因果。',
                     inference='Wilson雙側95%區間；符號檢定雙側精確二項，排除相等日；樣本很短，未調整日期間依賴。'),
        tx_vs_taiex=a, otc_vs_taiex_daily=dict(since_2021=recent, since_2005=long, by_year=yearly),
        tx_daily_range_check=c, otc_intraday=otc_intraday(audit))
    tx_0905 = [session(d, [r for r in tx[d] if 32700 <= r[0] < 48300]) for d in dates]
    out['open_0905'] = dict(**span(tx_0905), dates=dates,
        method='同原TX／加權交集日期；09:05起重算，同價取首次；TX起始分鐘09:05–13:24的高低價，分母為09:05開盤；加權09:05–13:25每5秒，分母為09:05或之後首筆；首桶09:05–09:15（不含），末桶13:00–13:25（含）。',
        tx=base.window_metrics(tx_0905, 32700),
        taiex=base.window_metrics([cash_0905[d] for d in dates], 32700))
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
    charts(out)
    print(f"TX／加權同日：{a['start']}～{a['end']}，{a['n']}日")
    for name, s in [('TX', out['open_0905']['tx']), ('加權', out['open_0905']['taiex'])]:
        print(f"09:05起{name}：09:15前高／低 {s['high_first_window_pct']:.1f}%／{s['low_first_window_pct']:.1f}%；13:00後高／低 {s['high_last_window_pct']:.1f}%／{s['low_last_window_pct']:.1f}%；平均振幅 {s['mean_range_pct']:.2f}%")
    for name,key in [('TX現貨對齊','tx_cash_aligned'),('加權現貨對齊','taiex_cash_aligned'),('TX完整日盤','tx_full_day')]:
        s = a[key]
        if s['n']:
            print(f"{name}：首桶高／低 {s['high_first_bucket_pct']:.1f}%／{s['low_first_bucket_pct']:.1f}%；末桶高／低 {s['high_last_bucket_pct']:.1f}%／{s['low_last_bucket_pct']:.1f}%；先高後低 {s['high_before_low_pct']:.1f}%；平均振幅 {s['range_open_pct']['mean_pct']:.2f}%")
    p = a['paired_range_open_pct']
    print(f"現貨對齊TX振幅較大 {p['first_greater_count']}/{p['n']}日；符號檢定 p={p['sign_test_two_sided_p']:.4g}")
    for name,s in [('2021起',recent),('2005起',long)]:
        p = s['range_previous_close_pct']
        print(f"櫃買／加權{name}：{s['n']}日，平均振幅 {p['first']['mean_pct']:.2f}%／{p['second']['mean_pct']:.2f}%；比值 {p['ratio_of_means']:.2f}，櫃買較大 {p['first_greater_pct']:.1f}%")
    print(f"櫃買盤中：{out['otc_intraday']['n']}日，{out['otc_intraday']['status']}")
    print(f"下載 {len(audit['fetched'])} 檔；失敗 {len(audit['fetch_errors'])}；略過TX {len(audit['tx_skipped'])}／加權 {len(audit['taiex_skipped'])}")
    print('結果：', OUT.relative_to(ROOT))
    print('圖表：04-tx-vs-taiex.svg、05-range-compare.svg（', CHARTS.relative_to(ROOT), '）')


if __name__ == '__main__':
    main()
