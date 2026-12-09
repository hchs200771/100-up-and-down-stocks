#!/usr/bin/env python3
"""Offline buy-to-close timing research; Python standard library only.

Run: python3 -I scripts/research-intraday-buy-timing.py
TradingView timestamps denote bar starts; a purchase uses the bar ending at T.
Only this script's JSON and two SVGs are written. No fetching or publishing.
"""
import csv
import importlib.util
import json
import math
import statistics as st
import sys
from datetime import datetime, timezone
from html import escape
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('tradingview', ROOT/'scripts/research-intraday-hl-tradingview.py')
tv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tv)
spec = importlib.util.spec_from_file_location('timing', ROOT/'scripts/research-intraday-hl-timing.py')
style = importlib.util.module_from_spec(spec)
spec.loader.exec_module(style)
OUT = tv.DATA/'buy-timing-results.json'
GROUPS = [('全部', '#555'), ('平開(±0.5%)', '#2679c8'),
          ('跳空開高≥0.5%', '#c55'), ('跳空開低≤−0.5%', '#27956b')]


def stats(values):
    n = len(values)
    mean = st.mean(values) if n else None
    se = st.stdev(values)/math.sqrt(n) if n > 1 else None
    return dict(n=n, mean_bp=mean, median_bp=st.median(values) if n else None,
                pct_positive=100*sum(v > 0 for v in values)/n if n else None,
                se_mean_bp=se, t_stat=mean/se if se else None)


def gap_group(gap):
    if gap is None:
        return None
    return '跳空開高≥0.5%' if gap >= .005 else '跳空開低≤−0.5%' if gap <= -.005 else '平開(±0.5%)'


def sessions(raw, accepted, res, full=False):
    """Use the immediately preceding observed day session, never jump over it.

    A preceding session need not pass the interior-bar gate, but its last
    expected bar must exist. Night-only TX dates do not count as day sessions.
    """
    first, last = (525, 825-res) if full else (540, {5: 800, 15: 795}[res])
    day_rows = {d: [r for r in rs if first <= r[0] <= last] for d, rs in sorted(raw.items())}
    day_rows = {d: rs for d, rs in day_rows.items() if rs}
    previous, prior = {}, None
    for d, rs in day_rows.items():
        previous[d] = prior
        prior = dict(date=d, close=rs[-1][4]) if rs[-1][0] == last else None
    times = list(range(540 if full else 555, 811 if full else 796, 15))
    out = []
    for d, rs in sorted(accepted.items()):
        prev = previous[d]
        points = {tv.clock(t): r[4] for t in times for r in rs if r[0] == t-res}
        points['收盤'] = rs[-1][4]
        out.append(dict(date=d, open=rs[0][1], close=rs[-1][4], points=points,
                        prev_date=prev['date'] if prev else None,
                        prev_close=prev['close'] if prev else None,
                        gap=rs[0][1]/prev['close']-1 if prev else None))
    return out, ['開盤']+[tv.clock(t) for t in times]+['收盤']


def load_tv(name, res, full=False):
    raw, audit = tv.load_tv(name, res)
    if audit['invalid'] or audit['duplicates']:
        raise ValueError(f'{name}-{res}m: invalid or duplicate bars: {audit}')
    accepted, validity = tv.complete(raw, res, full)
    days, times = sessions(raw, accepted, res, full)
    return days, times, dict(loader=audit, validity=validity)


def load_minutes():
    raw, skipped = {}, []
    for path in sorted((ROOT/'data/tx-intraday-history').glob('*.csv')):
        try:
            with path.open() as f:
                rows = sorted((tv.seconds_to_minutes(r['time']),
                               *[float(r[k]) for k in ('open', 'high', 'low', 'close')])
                              for r in csv.DictReader(f) if r['session'] == 'day'
                              and '08:45' <= r['time'] < '13:45')
            if any(t != int(t) or not all(math.isfinite(v) and v > 0 for v in (o, h, l, c))
                   or not l <= min(o, c) <= max(o, c) <= h for t, o, h, l, c in rows):
                raise ValueError('無效分鐘棒')
            raw[path.stem] = rows
        except (OSError, ValueError, KeyError) as e:
            skipped.append(dict(file=path.name, reason=str(e)))
    accepted = {}
    for d, rs in raw.items():
        points = {r[0]: r for r in rs}
        # Same minute reference rule as tradingview.validate; each selected
        # 15-minute endpoint is also required for this direct 1-minute analysis.
        if len(points) < 299 or len(points) != len(rs) or 525 not in points or 824 not in points:
            skipped.append(dict(date=d, reason='日盤少於299分鐘、重複分鐘或缺首末筆'))
        else:
            accepted[d] = rs
    days, times = sessions(raw, accepted, 1, True)
    return days, times, dict(files=len(raw), accepted=len(accepted), skipped=skipped,
                            rule='08:45–13:44；至少299筆、不重複且首末筆存在；T取T−1分鐘棒收盤，缺該分鐘不補值。')


def analyze(name, days, times, audit):
    groups = {}
    for label, _ in GROUPS:
        xs = [d for d in days if label == '全部' or gap_group(d['gap']) == label]
        slots = [dict(time=t, **stats([(d['close']/d['points'][t]-1)*1e4
                                     for d in xs if t in d['points']])) for t in times[1:]]
        path = []
        for t in times:
            values = [((d['open'] if t == '開盤' else d['points'][t])/d['prev_close']-1)*1e4
                      for d in xs if d['prev_close'] is not None and (t == '開盤' or t in d['points'])]
            path.append(dict(time=t, **stats(values)))
        valid = [p for p in path if p['mean_bp'] is not None]
        low = min(valid, key=lambda p: p['mean_bp']) if valid else None
        high = max(valid, key=lambda p: p['mean_bp']) if valid else None
        significant = [s['time'] for s in slots if s['t_stat'] is not None and abs(s['t_stat']) >= 2]
        groups[label] = dict(n=len(xs), slots=slots, average_intraday_path=path,
                             path_n=len([d for d in xs if d['prev_close'] is not None]),
                             best_buy_time=low['time'] if low else None,
                             best_sell_time=high['time'] if high else None,
                             spread_bp=high['mean_bp']-low['mean_bp'] if valid else None,
                             any_abs_t_ge_2=bool(significant), abs_t_ge_2_times=significant)
    return dict(name=name, **tv.span([d['date'] for d in days]), dates=[d['date'] for d in days],
                audit=audit, missing_previous_close_dates=[d['date'] for d in days if d['prev_close'] is None],
                groups=groups)


def compare(left, right):
    """Paired differences on matching dates, grouped by the left series gap."""
    a, b = {d['date']: d for d in left}, {d['date']: d for d in right}
    dates = sorted(a.keys() & b.keys())
    groups = {}
    for label, _ in GROUPS:
        ds = [d for d in dates if label == '全部' or gap_group(a[d]['gap']) == label]
        times = sorted(set(t for d in ds for t in a[d]['points']) & set(t for d in ds for t in b[d]['points']))
        slots = []
        for t in times:
            paired = [d for d in ds if t in a[d]['points'] and t in b[d]['points']]
            slots.append(dict(time=t, **stats([(a[d]['close']/a[d]['points'][t]-b[d]['close']/b[d]['points'][t])*1e4
                                               for d in paired])))
        groups[label] = dict(n=len(ds), left_minus_right_return_bp=slots)
    return dict(**tv.span(dates), dates=dates, groups=groups,
                gap_group_agreement_n=sum(gap_group(a[d]['gap']) == gap_group(b[d]['gap'])
                                          for d in dates if a[d]['gap'] is not None and b[d]['gap'] is not None),
                gap_group_comparable_n=sum(a[d]['gap'] is not None and b[d]['gap'] is not None for d in dates),
                note='同日配對；分組採左側序列自身跳空；數值為左減右的買進至收盤報酬差。')


def chart(result, filename, title, note):
    parts = style.svg_start(title)
    groups = result['groups']
    counts = '；'.join(f'{name} n={groups[name]["n"]}' for name, _ in GROUPS)
    parts.append(f'<text x="480" y="43" text-anchor="middle" font-size="10">{escape(result["start"]+"～"+result["end"]+"；"+counts)}</text>')
    values = [s['mean_bp'] for g in groups.values() for s in g['slots'] if s['mean_bp'] is not None]
    low, high = math.floor(min(0, min(values))/5)*5, math.floor(max(0, max(values))/5+1)*5
    step = max(5, math.ceil((high-low)/50)*5)
    low, high = math.floor(low/step)*step, math.ceil(high/step)*step
    y = style.grid(parts, low, high, range(low, high+1, step), '平均報酬（bp）')
    for j, (name, color) in enumerate(GROUPS):
        parts.append(style.text(240+j*175, 65, name, color=color))
        rows = groups[name]['slots']
        points = [(70+i*850/(len(rows)-1), y(s['mean_bp'])) if s['mean_bp'] is not None else None
                  for i, s in enumerate(rows)]
        # Split at missing observations instead of drawing through missing values.
        segment = []
        for p in points+[None]:
            if p is None:
                if segment:
                    coords = ' '.join(f'{x:.2f},{yy:.2f}' for x, yy in segment)
                    parts.append(f'<polyline fill="none" stroke="{color}" stroke-width="2" points="{coords}"/>')
                segment = []
            else:
                segment.append(p)
        for p, s in zip(points, rows):
            if p is not None:
                x, yy = p
                parts.append(f'<circle cx="{x:.2f}" cy="{yy:.2f}" r="3" fill="{color}"><title>{escape(name)} {s["time"]}：{s["mean_bp"]:+.1f}bp，n={s["n"]}</title></circle>')
    for i, s in enumerate(groups['全部']['slots']):
        parts.append(style.text(70+i*850/(len(groups['全部']['slots'])-1), 428 if i % 2 == 0 else 445, s['time'], 'middle'))
    parts.append(style.text(495, 461, '買進時間（台北時間；取該時刻結束的K棒收盤）', 'middle'))
    parts.append(f'<text x="70" y="482" font-size="11">{escape(note)}</text>')
    tv.CHARTS.mkdir(parents=True, exist_ok=True)
    (tv.CHARTS/filename).write_text(''.join(parts)+'</svg>\n', encoding='utf-8')


def main():
    definitions = [('otc_15m', '櫃買15分', 'otc', 15, False),
                   ('otc_5m', '櫃買5分', 'otc', 5, False),
                   ('taiex_15m', '加權15分', 'taiex', 15, False),
                   ('tx_15m', '台指期15分', 'txf1', 15, True)]
    data, results = {}, {}
    for key, name, source, res, full in definitions:
        days, times, audit = load_tv(source, res, full)
        data[key] = days
        results[key] = analyze(name, days, times, audit)
    days, times, audit = load_minutes()
    data['tx_1m'] = days
    results['tx_1m'] = analyze('台指期1分', days, times, audit)
    out = dict(generated_at=datetime.now(timezone.utc).isoformat(), series=results,
               method=dict(return_formula='(當日最後棒收盤／T時刻價格−1)×10000；1bp＝0.01%；未扣成本。',
                           timing='時間戳為UTC棒起點，轉台北UTC+8；T只取恰好在T結束的棒之收盤，缺值不前填；最後棒收盤另列收盤。',
                           cash_close='15分最後棒13:15起，收盤標為收盤（13:30）；5分匯出最後棒13:20起，仍以該棒收盤為當日收盤，與15分跨頻率可能有差。',
                           tx_close='只取日盤08:45–13:30起的15分棒，最後棒於13:45結束；1分版以13:44起的棒收盤為日盤收盤。',
                           gap='首棒開盤／前一個有日盤資料之交易日最後棒收盤−1；台指期包含夜盤變動；現貨指數首筆有昨收滯留偏誤。',
                           groups='平開：−0.5%<跳空<+0.5%；開高：≥+0.5%；開低：≤−0.5%。全部保留無昨收的首日，分組及昨收基準路徑排除該日。',
                           inference='標準誤＝樣本標準差／sqrt(n)；t＝平均／標準誤；n<2或零標準誤時t為null。|t|≥2僅描述性篩選，未修正多重比較或序列相依。',
                           path='各T價格（含開盤與收盤）／昨收−1的平均bp；最佳買／賣為此平均路徑最小／最大點，同值取最早；並非最大買進至收盤報酬時點。'),
               cost_note='台指期來回成本約為手續費加期交稅（每邊0.002%），合計約1–2bp；僅供成本量級參考，未扣成本。',
               comparisons=dict(otc_minus_taiex_15m=compare(data['otc_15m'], data['taiex_15m']),
                                otc_5m_minus_15m=compare(data['otc_5m'], data['otc_15m']),
                                tx_1m_minus_15m=compare(data['tx_1m'], data['tx_15m'])))
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, ensure_ascii=False, indent=2, allow_nan=False)+'\n', encoding='utf-8')
    chart(results['otc_15m'], '09-otc-buy-to-close.svg', '櫃買：幾點買進、抱到收盤的平均報酬',
          '每15分鐘一點，另列收盤；1bp＝0.01%，未扣成本；跳空依首棒開盤對昨收，首筆有滯留偏誤。')
    chart(results['tx_15m'], '10-tx-buy-to-close.svg', '台指期：幾點買進、抱到日盤收盤的平均報酬',
          '每15分鐘一點，抱到13:45日盤收盤；1bp＝0.01%，未扣成本；08:45對昨日日盤收盤，含夜盤變動。')
    for result in results.values():
        print(f'{result["name"]} {result["start"]}～{result["end"]}，{result["n"]}日；缺昨收{len(result["missing_previous_close_dates"])}日')
        for label, _ in GROUPS:
            g = result['groups'][label]
            spread = f'{g["spread_bp"]:.1f}' if g['spread_bp'] is not None else '—'
            print(f'  {label} n={g["n"]}：路徑最佳買 {g["best_buy_time"]}／賣 {g["best_sell_time"]}，差 {spread}bp；任一買至收盤 |t|≥2：{"是" if g["any_abs_t_ge_2"] else "否"}')
    print('結果：'+str(OUT.relative_to(ROOT)))
    print('圖表：09-otc-buy-to-close.svg、10-tx-buy-to-close.svg')


if __name__ == '__main__':
    main()
