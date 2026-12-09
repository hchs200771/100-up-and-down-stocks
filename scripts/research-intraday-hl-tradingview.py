#!/usr/bin/env python3
"""Offline TradingView intraday high/low research (Python standard library only).

Run: python3 -I scripts/research-intraday-hl-tradingview.py
Validation runs before analysis; a failed gate writes diagnostics but no charts.
"""
import csv
import gzip
import json
import math
import statistics as st
from collections import Counter, defaultdict
from datetime import datetime, timezone, timedelta
from html import escape
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / 'data/backtest/intraday-hl-timing'
CHARTS = ROOT / 'research/factor-lab/charts/2026-11-13-intraday-hl-timing'
OUT = DATA / 'tradingview-results.json'
TZ = timezone(timedelta(hours=8))
NAMES = dict(otc='櫃買', taiex='加權', tx='台指期')
COLORS = dict(otc='#c55', taiex='#2679c8', tx='#61894b')


def clock(t):
    return f'{t//60:02}:{t%60:02}'


def seconds_to_minutes(s):
    h, m, *rest = map(int, s.split(':'))
    return h*60+m+(rest[0]/60 if rest else 0)


def buckets(res, full=False, start=540):
    edges = ([540, 555, 570] if res < 30 else [540, 570]) + list(range(600, 781, 30)) + [810]
    if full:
        edges = [525] + edges
        if res == 5:
            edges[-1:] = [805, 825]
        else:
            edges.append(825)
    elif start != 540:
        edges[0] = start
    return [(a, b, clock(a)+'–'+clock(b)) for a, b in zip(edges, edges[1:])]


def bucket(t, bs):
    return next(label for a, b, label in bs if a <= t < b)


def session(date, rows):
    high, low = max(r[2] for r in rows), min(r[3] for r in rows)
    return dict(date=date, open=rows[0][1], close=rows[-1][4], high=high, low=low,
                high_time=next(r[0] for r in rows if r[2] == high),
                low_time=next(r[0] for r in rows if r[3] == low),
                range_pct=100*(high-low)/rows[0][1])


def span(dates):
    return dict(n=len(dates), start=dates[0] if dates else None, end=dates[-1] if dates else None)


def stats(xs):
    return dict(mean=st.mean(xs), median=st.median(xs), max=max(xs)) if xs else None


def wilson(k, n):
    if not n:
        return None
    z = 1.959963984540054
    p, den = k/n, 1+z*z/n
    center = (p+z*z/(2*n))/den
    half = z*math.sqrt(p*(1-p)/n+z*z/(4*n*n))/den
    return [100*(center-half), 100*(center+half)]


def share(k, n):
    return dict(count=k, pct=100*k/n if n else None, wilson95_pct=wilson(k, n))


def load_tv(name, res):
    grouped, audit = defaultdict(dict), dict(file=f'{name}-{res}m.csv', duplicates=[], invalid=[])
    with (DATA/'tradingview'/audit['file']).open() as f:
        for i, r in enumerate(csv.DictReader(f), 2):
            dt = datetime.fromtimestamp(int(r['ts']), TZ)
            d, t = dt.date().isoformat(), dt.hour*60+dt.minute
            values = tuple(float(r[k]) for k in ('open', 'high', 'low', 'close'))
            if dt.second or not all(math.isfinite(v) and v > 0 for v in values) or not (values[2] <= min(values[0], values[3]) <= max(values[0], values[3]) <= values[1]):
                audit['invalid'].append(dict(line=i, date=d, time=clock(t)))
                continue
            if t in grouped[d]:
                audit['duplicates'].append(dict(date=d, time=clock(t)))
            grouped[d][t] = (t, *values)
    return {d: sorted(rs.values()) for d, rs in grouped.items()}, audit


def complete(raw, res, full=False):
    # Cash's final bar is 13:20 / 13:15 / 13:00, per the supplied exports.
    end = {5: 800, 15: 795, 30: 780}[res]
    expected = set(range(525 if full else 540, (825-res if full else end)+1, res))
    accepted, skipped, missing = {}, [], []
    for d, rows in sorted(raw.items()):
        selected = [r for r in rows if r[0] in expected]
        absent = sorted(expected-{r[0] for r in selected})
        unexpected = [clock(r[0]) for r in rows if min(expected) <= r[0] <= max(expected) and r[0] not in expected]
        # Keep the specified one-missing allowance, but require window endpoints.
        if len(absent) > 1 or min(expected) in absent or max(expected) in absent or unexpected:
            skipped.append(dict(date=d, missing=[clock(t) for t in absent], unexpected=unexpected))
        else:
            accepted[d] = selected
            if absent:
                missing.append(dict(date=d, missing=[clock(t) for t in absent]))
    return accepted, dict(expected_bars=len(expected), first_start=clock(min(expected)), last_start=clock(max(expected)),
                         accepted=len(accepted), accepted_with_one_missing=missing, skipped=skipped,
                         endpoint_rule='最多缺一根內部棒；首末棒必須存在，避免改變開收盤與跳空分母。')


def agreement(tv, ref, res, full=False):
    dates = sorted(tv.keys() & ref.keys())
    bs = buckets(res, full)
    rows = []
    for d in dates:
        a, b = session(d, tv[d]), session(d, ref[d])
        row = dict(date=d)
        for side in ('high', 'low'):
            # Cash exports collapse the final 13:25/13:30 observations into the
            # exported final bar for timing comparisons, without changing prices.
            t = math.floor(b[side+'_time']/res)*res
            if not full:
                t = min(t, max(r[0] for r in tv[d]))
            row[side] = dict(tv_value=a[side], reference_value=b[side],
                             diff_pct=100*(a[side]/b[side]-1), tv_bar=clock(a[side+'_time']),
                             reference_bar=clock(t), reference_time=clock(int(b[side+'_time'])),
                             bar_agrees=a[side+'_time'] == t,
                             bucket_agrees=bucket(a[side+'_time'], bs) == bucket(t, bs))
        rows.append(row)
    out = dict(**span(dates), per_day=rows)
    for side in ('high', 'low'):
        out[side] = dict(signed_diff_pct=stats([r[side]['diff_pct'] for r in rows]),
                         absolute_diff_pct=stats([abs(r[side]['diff_pct']) for r in rows]),
                         bar_agreement_pct=100*sum(r[side]['bar_agrees'] for r in rows)/len(rows) if rows else None,
                         bucket_agreement_pct=100*sum(r[side]['bucket_agrees'] for r in rows)/len(rows) if rows else None)
    out['passed'] = bool(rows) and all(out[s]['bucket_agreement_pct'] >= 90 for s in ('high', 'low'))
    return out


def validate(cash, tx):
    raw_cash, raw_tx, skipped_cash, skipped_tx = {}, {}, [], []
    for d in sorted(cash):
        path = ROOT/'data/backtest/intraday-pattern/taiex-5s'/(d.replace('-', '')+'.json.gz')
        if not path.exists():
            continue
        try:
            with gzip.open(path, 'rt', encoding='utf-8') as f:
                raw = json.load(f)
            ti, pi = raw['fields'].index('時間'), raw['fields'].index('發行量加權股價指數')
            points = {seconds_to_minutes(r[ti]): float(str(r[pi]).replace(',', '')) for r in raw['data']}
            rows = [(t, v, v, v, v) for t, v in sorted(points.items()) if 540 <= t <= 810]
            if len(rows) < 3100 or rows[0][0] != 540 or rows[-1][0] != 810:
                raise ValueError('缺首末筆或少於3100筆')
            raw_cash[d] = rows
        except (OSError, EOFError, ValueError, KeyError) as e:
            skipped_cash.append(dict(date=d, reason=str(e)))
    for d in sorted(tx):
        path = ROOT/'data/tx-intraday-history'/(d+'.csv')
        if not path.exists():
            continue
        with path.open() as f:
            rows = [(seconds_to_minutes(r['time']), *[float(r[k]) for k in ('open', 'high', 'low', 'close')])
                    for r in csv.DictReader(f) if r['session'] == 'day' and '08:45' <= r['time'] < '13:45']
        points = {r[0]: r for r in rows}
        if len(points) < 299 or 525 not in points or 824 not in points or len(points) != len(rows):
            skipped_tx.append(dict(date=d, reason='日盤少於299分鐘、重複分鐘或缺首末筆'))
            continue
        aggregated = []
        for t in range(525, 825, 5):
            rs = sorted(r for m, r in points.items() if t <= m < t+5)
            if len(rs) != 5:
                break
            aggregated.append((t, rs[0][1], max(r[2] for r in rs), min(r[3] for r in rs), rs[-1][4]))
        if len(aggregated) == 60:
            raw_tx[d] = aggregated
        else:
            skipped_tx.append(dict(date=d, reason='聚合5分鐘棒不完整'))
    a, b = agreement(cash, raw_cash, 5), agreement(tx, raw_tx, 5, True)
    without_stale = agreement(cash, {d: [r for r in rs if r[0] > 540] for d, rs in raw_cash.items()}, 5)
    # Compare every overlapping 5m high/low as well as daily extreme timing.
    pairs = [(r, {v[0]: v for v in raw_tx[d]}[r[0]]) for d in sorted(tx.keys() & raw_tx.keys()) for r in tx[d]]
    b['aggregated_bars'] = len(pairs)
    b['bar_high_low_exact_pct'] = 100*sum(a[2:4] == b[2:4] for a, b in pairs)/len(pairs) if pairs else None
    return dict(passed=a['passed'] and b['passed'], threshold_pct=90,
                gate='高與低各自的研究時段桶一致率均須≥90%，且必須有重疊樣本；精確K棒一致率另外揭露。',
                taiex_5m_vs_twse_5s=a, tx_5m_vs_aggregated_1m=b,
                taiex_5m_vs_twse_excluding_090000=without_stale,
                skipped_cash=skipped_cash, skipped_tx=skipped_tx,
                method='TWSE含09:00:00與13:30收盤；13:25以後時點映射至現貨最後一根輸出棒；TX取08:45–13:44分鐘並聚合5分。價差=(TradingView/快取−1)×100。')


def summarize(days, bs, first_bar):
    out = span([x['date'] for x in days])
    n = len(days)
    if not n:
        return out
    out['buckets'] = []
    for a, b, label in bs:
        row = dict(bucket=label, minutes=b-a)
        for side in ('high', 'low'):
            row[side] = share(sum(a <= x[side+'_time'] < b for x in days), n)
        out['buckets'].append(row)
    for side in ('high', 'low'):
        out[side] = dict(first_bucket=out['buckets'][0][side], last_bucket=out['buckets'][-1][side],
                         opening_bar=share(sum(x[side+'_time'] == first_bar for x in days), n),
                         rest_of_first_bucket=share(sum(bs[0][0] <= x[side+'_time'] < bs[0][1] and x[side+'_time'] != first_bar for x in days), n))
    out['high_before_low'] = share(sum(x['high_time'] < x['low_time'] for x in days), n)
    out['same_bar_high_low'] = share(sum(x['high_time'] == x['low_time'] for x in days), n)
    out['range_open_pct'] = stats([x['range_pct'] for x in days])
    out['per_day'] = days
    return out


def proportions(a, b):
    n = len(a)
    if not n:
        return dict(n=0)
    ka, kb = sum(a), sum(b)
    p = (ka+kb)/(2*n)
    se = math.sqrt(p*(1-p)*2/n)
    z = (ka/n-kb/n)/se if se else 0.
    yes_no = sum(x and not y for x, y in zip(a, b))
    no_yes = sum(y and not x for x, y in zip(a, b))
    m = yes_no+no_yes
    exact = min(1., 2*sum(math.comb(m, k) for k in range(min(yes_no, no_yes)+1))/2**m) if m else 1.
    chi = (abs(yes_no-no_yes)-1)**2/m if m and yes_no != no_yes else 0.
    return dict(n=n, otc=share(ka, n), taiex=share(kb, n), difference_percentage_points=100*(ka-kb)/n,
                two_proportion_z=dict(z=z, two_sided_p=math.erfc(abs(z)/math.sqrt(2)), assumption='將兩比例視為獨立，僅供參考；同日配對優先採McNemar。'),
                mcnemar=dict(otc_only=yes_no, taiex_only=no_yes, discordant_pairs=m,
                             exact_two_sided_p=exact, continuity_corrected_chi2=chi,
                             asymptotic_two_sided_p=math.erfc(math.sqrt(chi/2))))


def compare(a, b, bs):
    return {side+'_'+where: proportions([lo <= x[side+'_time'] < hi for x in a],
                                       [lo <= x[side+'_time'] < hi for x in b])
            for side in ('high', 'low') for where, (lo, hi, _) in [('first', bs[0]), ('last', bs[-1])]}


def panel(data, dates, res, start=540):
    bs = buckets(res, start=start)
    days = {name: [session(d, [r for r in rows[d] if r[0] >= start]) for d in dates] for name, rows in data.items()}
    out = dict(**span(dates), dates=dates,
               series={name: summarize(xs, bs, start) for name, xs in days.items()},
               otc_vs_taiex=compare(days['otc'], days['taiex'], bs))
    a, b = days['otc'], days['taiex']
    ratios = [x['range_pct']/y['range_pct'] for x, y in zip(a, b) if y['range_pct']]
    out['otc_taiex_range_ratio'] = dict(daily_ratios=stats(ratios),
        ratio_of_means=st.mean(x['range_pct'] for x in a)/st.mean(x['range_pct'] for x in b) if b else None,
        ratio_of_medians=st.median(x['range_pct'] for x in a)/st.median(x['range_pct'] for x in b) if b else None,
        otc_larger=share(sum(x['range_pct'] > y['range_pct'] for x, y in zip(a, b)), len(a)))
    return out


def gaps(raw, accepted):
    dates = sorted(raw)
    return {d: accepted[d][0][1]/raw[dates[i-1]][-1][4]-1 for i, d in enumerate(dates)
            if i and d in accepted and dates[i-1] in accepted}


def gap_analysis(raw, accepted, dates):
    gs = {name: gaps(raw[name, 15], accepted[name, 15]) for name in ('otc', 'taiex')}
    out = dict(method='各指數以自身09:00開盤/前一個CSV交易日最後一棒收盤−1分組；首日及前日不完整者排除。兩指數分組日可能不同，另提供相同分組日配對。', groups={})
    tests = [('開高≥0.5%', lambda g: g >= .005), ('平開（−0.5%<跳空<+0.5%）', lambda g: -.005 < g < .005), ('開低≤−0.5%', lambda g: g <= -.005)]
    for label, test in tests:
        members = {name: [d for d in dates if d in gs[name] and test(gs[name][d])] for name in gs}
        own = {name: summarize([session(d, accepted[name, 15][d]) for d in ds], buckets(15), 540) for name, ds in members.items()}
        same = sorted(set(members['otc']) & set(members['taiex']))
        out['groups'][label] = dict(own_gap_group=own, same_group_paired=panel({name: accepted[name, 15] for name in gs}, same, 15))
    return out


def svg_start(title, height):
    return [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 {height}" font-family="system-ui,sans-serif" font-size="12" fill="#333"><rect width="960" height="{height}" fill="white"/><title>{escape(title)}</title>',
            text(480, 27, title, 'middle', size=18)]


def text(x, y, value, anchor='start', color='#333', size=12):
    return f'<text x="{x}" y="{y}" text-anchor="{anchor}" fill="{color}" font-size="{size}">{escape(str(value))}</text>'


def plot(parts, x0, top, width, height, labels, series, title, unit='交易日占比（%）'):
    parts.append(text(x0+width/2, top-29, title, 'middle', size=14))
    parts.append(text(x0, top-10, unit))
    ymax = max(10 if unit.startswith('交易') else 1, math.ceil(max(v for _, vs, _ in series for v in vs)*1.15/(10 if unit.startswith('交易') else 1))*(10 if unit.startswith('交易') else 1))
    y = lambda v: top+height-v/ymax*height
    for k in range(5):
        v = ymax*k/4
        parts.append(f'<line x1="{x0}" y1="{y(v):.2f}" x2="{x0+width}" y2="{y(v):.2f}" stroke="#ddd"/>')
        parts.append(text(x0-5, y(v)+4, f'{v:g}', 'end'))
    step = width/len(labels)
    bw = min(22, step*.7/len(series))
    for i, label in enumerate(labels):
        center = x0+(i+.5)*step
        for j, (name, values, color) in enumerate(series):
            v = values[i]
            x = center+(j-(len(series)-1)/2)*(bw+1)-bw/2
            parts.append(f'<rect x="{x:.2f}" y="{y(v):.2f}" width="{bw:.2f}" height="{top+height-y(v):.2f}" fill="{color}"><title>{escape(name)} {escape(label)}：{v:.2f}%</title></rect>')
            if len(labels) <= 4:
                parts.append(text(x+bw/2, y(v)-5, f'{v:.1f}', 'middle', color))
        for j, line in enumerate(label.split('–')):
            parts.append(text(center, top+height+18+j*15, line, 'middle', size=10))


def charts(out):
    CHARTS.mkdir(parents=True, exist_ok=True)
    parts = svg_start('櫃買與加權：同日高低點時段（TradingView 分K）', 1040)
    parts += [text(650, 52, '櫃買', color=COLORS['otc']), text(740, 52, '加權', color=COLORS['taiex'])]
    for row, res in enumerate((5, 15, 30)):
        p = out['resolutions'][f'{res}m']['cash_pair']
        for col, side in enumerate(('high', 'low')):
            series = [(NAMES[name], [r[side]['pct'] for r in p['series'][name]['buckets']], COLORS[name]) for name in ('otc', 'taiex')]
            plot(parts, 55+col*475, 105+row*290, 405, 185,
                 [r['bucket'] for r in p['series']['otc']['buckets']], series,
                 f'{res}分K・{p["n"]}日・'+('全日高點' if side == 'high' else '全日低點'))
        parts.append(text(55, 355+row*290, f'{p["start"]}～{p["end"]}；櫃買／加權平均振幅比 {p["otc_taiex_range_ratio"]["ratio_of_means"]:.2f} 倍'))
    parts += [text(55, 965, '前兩桶各15分鐘（30分K首桶為30分鐘），中間每桶30分鐘，最後13:00–13:30。'),
              text(55, 989, '柱為交易日比例；桶寬不同，不能直接視為每分鐘發生率。最後一棒是否含收盤撮合見JSON驗證。'),
              text(55, 1013, '同價取第一根；各解析度使用自身同日交集，因此跨解析度差異也包含樣本期間差異。')]
    (CHARTS/'07-otc-vs-taiex-buckets.svg').write_text(''.join(parts)+'</svg>\n', encoding='utf-8')
    p = out['resolutions']['15m']['three_way_cash_aligned']
    parts = svg_start('櫃買、加權、台指期：對齊現貨時段比較', 880)
    parts.append(text(55, 55, f'15分K同日交集：{p["start"]}～{p["end"]}，{p["n"]}日；起始棒09:00–13:15'))
    for j, name in enumerate(('otc', 'taiex', 'tx')):
        parts.append(text(620+j*90, 78, NAMES[name], color=COLORS[name]))
    keys = [('high', 'first_bucket'), ('low', 'first_bucket'), ('high', 'last_bucket'), ('low', 'last_bucket')]
    plot(parts, 55, 130, 555, 190, ['首桶高點', '首桶低點', '末桶高點', '末桶低點'],
         [(NAMES[name], [p['series'][name][s][k]['pct'] for s, k in keys], COLORS[name]) for name in ('otc', 'taiex', 'tx')], '首桶09:00–09:15；末桶13:00–13:30')
    plot(parts, 700, 130, 215, 190, ['同日平均振幅'],
         [(NAMES[name], [p['series'][name]['range_open_pct']['mean']], COLORS[name]) for name in ('otc', 'taiex', 'tx')], '（最高−最低）／開盤', '平均振幅（%）')
    p5 = out['resolutions']['5m']['three_way_cash_aligned']
    sens = out['resolutions']['5m']['three_way_0905']
    for col, side in enumerate(('high', 'low')):
        values = [(NAMES[name], [p5['series'][name][side]['opening_bar']['pct'], p5['series'][name][side]['rest_of_first_bucket']['pct'], sens['series'][name][side]['first_bucket']['pct']], COLORS[name]) for name in ('otc', 'taiex', 'tx')]
        plot(parts, 55+col*475, 450, 405, 185, ['09:00首棒', '首桶其餘棒', '09:05重算首桶'], values,
             f'5分K・{p5["n"]}日・'+('高點開盤敏感度' if side == 'high' else '低點開盤敏感度'))
    parts += [text(55, 696, '09:05版本刪除09:00棒，重算極值與開盤分母；首桶縮為09:05–09:15。'),
              text(55, 721, f'5分K樣本：{p5["start"]}～{p5["end"]}；15分K第一桶只有09:00一棒，無法拆分桶內時序。'),
              text(55, 746, '現貨5分K最後起始棒13:20；台指期同步截止13:20。15分K兩者同步截止13:15。'),
              text(55, 771, '收盤撮合涵蓋差異、連續近月轉倉與基差都可能影響結果；完整日盤另列於JSON。'),
              text(55, 796, '信賴區間採Wilson 95%；櫃買／加權同日差異優先採精確McNemar檢定。'),
              text(55, 821, '不同棒高低點無法還原棒內先後；先高後低將同棒極值列為平手。多重比較未校正。'),
              text(55, 846, '短期樣本與日際相依限制推論；開盤分布與振幅不能證明投機者結構的因果關係。')]
    (CHARTS/'08-otc-taiex-tx-summary.svg').write_text(''.join(parts)+'</svg>\n', encoding='utf-8')


def main():
    raw, accepted, audit = {}, {}, {}
    for res in (5, 15, 30):
        for name in ('otc', 'taiex') + (('tx',) if res < 30 else ()):
            rows, load_audit = load_tv('txf1' if name == 'tx' else name, res)
            raw[name, res] = rows
            accepted[name, res], completeness = complete(rows, res, full=name == 'tx')
            audit[f'{name}-{res}m'] = dict(**load_audit, completeness=completeness)
            if load_audit['duplicates'] or load_audit['invalid']:
                raise SystemExit(f'資料驗證失敗：{name}-{res}m 有重複或無效OHLC／時間；請修正CSV。')
    validation = validate(accepted['taiex', 5], accepted['tx', 5])
    for label, key in [('加權', 'taiex_5m_vs_twse_5s'), ('台指期', 'tx_5m_vs_aggregated_1m')]:
        v = validation[key]
        fmt = lambda value: f'{value:.1f}' if value is not None else '無樣本'
        print(f'驗證{label}：{v["n"]}日；高／低精確棒一致 {fmt(v["high"]["bar_agreement_pct"])}%／{fmt(v["low"]["bar_agreement_pct"])}%；時段桶 {fmt(v["high"]["bucket_agreement_pct"])}%／{fmt(v["low"]["bucket_agreement_pct"])}%', flush=True)
        if v['n']:
            print('  高／低價差絕對值均值／最大（%）：'+'；'.join(f'{v[s]["absolute_diff_pct"]["mean"]:.4f}/{v[s]["absolute_diff_pct"]["max"]:.4f}' for s in ('high', 'low')))
    out = dict(generated_at=datetime.now(timezone.utc).isoformat(), status='validated' if validation['passed'] else 'aborted',
               validation=validation, audit=audit)
    if not validation['passed']:
        OUT.write_text(json.dumps(out, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
        raise SystemExit('驗證未達90%或缺少重疊資料；已輸出診斷，停止分析與圖表產生。')
    out['methods'] = dict(time='UTC unix秒為棒起始；轉Asia/Taipei（UTC+8）。同價取首棒；volume不參與計算。',
        pairing='各解析度現貨兩者取完整日交集；三者比較另取OTC/TAIEX/TX交集，TX完整日盤也用該交集。跨解析度樣本不同。',
        completeness='依CSV交易時段預期根數，最多缺一根內部棒且首末棒必須有；不補值。',
        cash_close='現貨最後起始棒5分13:20、15分13:15、30分13:00。可能含13:30撮合，惟5分驗證顯示部分收盤極值未被涵蓋；不假定等同官方含撮合全日高低。',
        tx='TXF1!連續近月、排除夜盤；完整日盤08:45–13:45（5分棒最後13:40、15分棒最後13:30）；現貨對齊5分09:00–13:20、15分09:00–13:15起始棒。',
        tx_last_bucket='完整日盤末桶：5分13:25–13:45；15分13:30–13:45。首桶08:45–09:00。',
        range='振幅=(最高−最低)/視窗第一棒開盤×100；比值同日配對，分別列平均之比、中位數之比、每日比值統計。',
        inference='Wilson雙側95%區間；獨立兩比例z檢定僅參考，以同日精確雙側McNemar優先；未校正多重比較或日際相依。',
        opening_bias='首棒可能含未開盤股票沿用前收；09:05版本刪09:00棒重算，首桶縮成10分鐘。15分首桶只有首棒，30分首桶也只有首棒。',
        order='高低點時間為棒起始，同棒高低無法判斷先後；先高後低比例分母含同棒日，另列平手日。')
    out['resolutions'] = {}
    for res in (5, 15, 30):
        cash = {name: accepted[name, res] for name in ('otc', 'taiex')}
        dates = sorted(cash['otc'].keys() & cash['taiex'].keys())
        block = dict(cash_pair=panel(cash, dates, res))
        if res < 30:
            tx_cash, tx_audit = complete(raw['tx', res], res)
            audit[f'tx-{res}m']['cash_aligned_completeness'] = tx_audit
            ds = sorted(set(dates) & tx_cash.keys() & accepted['tx', res].keys())
            three = dict(**cash, tx=tx_cash)
            block['three_way_cash_aligned'] = panel(three, ds, res)
            block['tx_day'] = summarize([session(d, accepted['tx', res][d]) for d in ds], buckets(res, True), 525)
            if res == 5:
                block['cash_pair_0905'] = panel(cash, dates, res, 545)
                block['three_way_0905'] = panel(three, ds, res, 545)
        out['resolutions'][f'{res}m'] = block
    out['gap_groups_15m'] = gap_analysis(raw, accepted, out['resolutions']['15m']['cash_pair']['dates'])
    out['status'] = 'complete'
    OUT.write_text(json.dumps(out, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
    charts(out)
    for res, block in out['resolutions'].items():
        p = block['cash_pair']
        print(f'{res}現貨同日：{p["start"]}～{p["end"]}，{p["n"]}日；櫃買／加權平均振幅比 {p["otc_taiex_range_ratio"]["ratio_of_means"]:.3f}')
        for key in ('cash_pair', 'cash_pair_0905', 'three_way_cash_aligned', 'three_way_0905'):
            if key not in block:
                continue
            p = block[key]
            for name, s in p['series'].items():
                h, l = s['high'], s['low']
                print(f'  {key} {NAMES[name]}({p["n"]}日)：首桶高/低 {h["first_bucket"]["pct"]:.1f}/{l["first_bucket"]["pct"]:.1f}%；末桶 {h["last_bucket"]["pct"]:.1f}/{l["last_bucket"]["pct"]:.1f}%；振幅均/中 {s["range_open_pct"]["mean"]:.2f}/{s["range_open_pct"]["median"]:.2f}%')
        c = block['cash_pair']['otc_vs_taiex']
        print('  櫃買−加權配對McNemar p：'+', '.join(f'{k}={v["mcnemar"]["exact_two_sided_p"]:.4g}' for k, v in c.items()))
        if 'tx_day' in block:
            s = block['tx_day']
            print(f'  TX完整日盤({s["n"]}日)：振幅均/中 {s["range_open_pct"]["mean"]:.2f}/{s["range_open_pct"]["median"]:.2f}%；首桶高/低 {s["high"]["first_bucket"]["pct"]:.1f}/{s["low"]["first_bucket"]["pct"]:.1f}%')
    for label, g in out['gap_groups_15m']['groups'].items():
        print('15分跳空'+label+'首桶高/低：'+'；'.join(f'{NAMES[name]} {s["n"]}日 {s["high"]["first_bucket"]["pct"]:.1f}/{s["low"]["first_bucket"]["pct"]:.1f}%' for name, s in g['own_gap_group'].items()))
    print('結果：'+str(OUT.relative_to(ROOT)))
    print('圖表：07-otc-vs-taiex-buckets.svg、08-otc-taiex-tx-summary.svg')


if __name__ == '__main__':
    main()
