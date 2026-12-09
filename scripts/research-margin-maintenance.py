#!/usr/bin/env python3
"""Rebuild stock-only TWSE margin collateral ratios; standard library, offline rerunnable.

Only this research directory is written. Input snapshots may grow during backfill;
results are deterministic for identical inputs. No daily pipeline or publication.
Optional --refresh-index fetches only FinMind TAIEX into this study's cache.
Raw MI_MARGN calibration pulls are deliberately NOT automatic (12-date budget).
"""
import argparse
import collections
import gzip
import hashlib
import html
import json
import math
from pathlib import Path
import random
import re
import statistics as st
import urllib.request
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'data/backtest/margin-maintenance'
CHART = ROOT / 'research/factor-lab/charts/2026-11-06-margin-maintenance'
PHASES = {'P1': ('2018-01-01', '2022-12-31'), 'P2': ('2023-01-01', '9999-12-31')}
THRESHOLDS = [170, 160, 150, 145, 140, 135, 130]
HORIZONS = [5, 10, 20, 60]


def read(p):
    with gzip.open(p, 'rt') if p.suffix == '.gz' else p.open() as f:
        return json.load(f)


def write(p, v):
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(v, ensure_ascii=False, indent=2, allow_nan=False) + '\n')


def rows(v):
    return v.get('data', []) if isinstance(v, dict) else v


def num(v):
    try:
        return float(str(v).replace(',', ''))
    except (ValueError, TypeError):
        return 0.0


def summary(v):
    return {'n': len(v), 'mean': st.mean(v) if v else None,
            'median': st.median(v) if v else None,
            'winRate': sum(x > 0 for x in v) / len(v) if v else None,
            'smallSample': len(v) < 5}


def quant(v, p):
    if not v:
        return None
    a = sorted(v)
    x = (len(a) - 1) * p
    i = int(x)
    return a[i] + (a[min(i + 1, len(a) - 1)] - a[i]) * (x - i)


def phase(d):
    return 'P1' if d < '2023-01-01' else 'P2'


def ordinary(code, name=''):
    # 00 ETF, 01 beneficiary/REIT, 02 ETN, warrants and preferred suffixes excluded.
    # Four- and six-digit TDR are equity and retained on raw dates. Preferred equity would
    # require an explicit scope decision if a positive raw margin balance exists.
    return bool(re.fullmatch(r'[1-9]\d{3}', code) or (re.fullmatch(r'9\d{5}', code) and ('DR' in name.upper()))) and not any(x in name for x in ('受益', '認購', '認售', '指數投資證券'))


def raw_parse(v):
    tables = v.get('tables', [])
    per = next((t for t in tables if (t.get('fields') or [])[:1] == ['代號']), {})
    f = per.get('fields', [])
    if '今日餘額' not in f:
        raise ValueError('MI_MARGN missing financing 今日餘額')
    j = f.index('今日餘額')  # first duplicate = financing; second = short selling
    lots = {r[0].strip(): num(r[j]) for r in per.get('data', [])}
    names = {r[0].strip(): r[1] for r in per.get('data', [])}
    money = next((num(r[5]) * 1000 for t in tables for r in t.get('data', [])
                  if r and '融資金額' in str(r[0])), None)
    return lots, names, money


def load_index(refresh):
    p = OUT / 'taiex-daily.json'
    if refresh:
        url = ('https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice'
               '&data_id=TAIEX&start_date=2017-01-01')
        with urllib.request.urlopen(url, timeout=90) as r:
            v = json.load(r)
        if v.get('status') != 200 or not v.get('data'):
            raise ValueError('FinMind index refresh failed')
        write(p, v['data'])
    source = p if p.exists() else ROOT / 'data/backtest/taiex/taiex-daily.json'
    return sorted((x for x in rows(read(source)) if x['date'] >= '2017-01-01' and x['close'] > 0), key=lambda x: x['date'])


def build_series():
    history = {x['date']: x for x in read(ROOT / 'data/margin-history.json')}
    money = {}
    for p in sorted((ROOT / 'data/backtest/taiex').glob('margin-*.json')):
        money.update({x['date']: x['TodayBalance'] for x in rows(read(p)) if x['name'] == 'MarginPurchaseMoney'})
    money_check = [dict(date=d, finmindYuan=money[d], historyYuan=x['marginAmount'] * 1e8,
                        differenceYuan=money[d] - x['marginAmount'] * 1e8)
                   for d, x in history.items() if d in money]
    for d, x in history.items():
        money.setdefault(d, x['marginAmount'] * 1e8)
    chips = {p.name[:10]: p for p in sorted((ROOT / 'data/backtest/chips/margin/twse').glob('*.json.gz')) if p.name[:10] >= '2018-01-01'}
    raw = {p.stem: p for p in sorted((OUT / 'raw').glob('????-??-??.json'))}
    dates = sorted(set(chips) | set(raw) | set(history) | {d for d in money if d >= '2018-01-01'})
    trading_dates = {x['date'] for x in load_index(False)}
    wide = {p.name[:10]: p for p in (ROOT / 'data/backtest/wide/daily/twse').glob('*.json.gz')}
    closecache = {p.stem[6:10] + '-' + p.stem[10:12] + '-' + p.stem[12:14]: p for p in (ROOT / 'data/cache').glob('close-????????.json')}
    # Walk every actual price date, including dates without margin cache. No future fills.
    price_dates = sorted(d for d in set(wide) | set(closecache) if d >= '2017-01-01')
    pi, last = 0, {}
    result, audit = [], []
    for d in dates:
        today, today_names = {}, {}
        while pi < len(price_dates) and price_dates[pi] <= d:
            pd = price_dates[pi]
            if pd in wide:
                for r in read(wide[pd]).get('rows', []):
                    if r.get('close') and r['close'] > 0:
                        last[r['code']] = (r['close'], pd)
                        if pd == d:
                            today[r['code']] = r['close']; today_names[r['code']] = r.get('name', '')
            if pd in closecache:
                for c, p in read(closecache[pd]).items():
                    if num(p) > 0:
                        last[c] = (num(p), pd)
                        if pd == d:
                            today[c] = num(p)
            pi += 1
        # Full raw quote calibration overrides filtered close caches for these dates.
        rp = OUT / 'raw' / ('prices-' + d + '.json')
        if rp.exists():
            for t in read(rp).get('tables', []):
                f = t.get('fields', [])
                if f[:1] == ['證券代號'] and '收盤價' in f:
                    j = f.index('收盤價')
                    for r in t.get('data', []):
                        c, p = r[0].strip(), num(r[j])
                        if p > 0:
                            today[c] = p; today_names[c] = r[1]; last[c] = (p, d)
        previous = {}
        # Exact preceding trading-date prices for calibration only (no future fill).
        prior = [x for x in price_dates if x < d and x in trading_dates]
        if d in raw and prior:
            pd = prior[-1]
            if pd in wide:
                previous.update({r['code']: r['close'] for r in read(wide[pd]).get('rows', []) if r.get('close') and r['close'] > 0})
            if pd in closecache:
                previous.update({c: num(p) for c,p in read(closecache[pd]).items() if num(p) > 0})
        names, all_lots, raw_money = {}, None, None
        if d in raw:
            all_lots, names, raw_money = raw_parse(read(raw[d]))
        lots = read(chips[d])['rows'] if d in chips and d not in raw else ({c: q for c, q in all_lots.items() if ordinary(c, names.get(c, ''))} if all_lots else None)
        finmind_money = money.get(d)
        denom = raw_money or money.get(d)
        if raw_money: money[d] = raw_money
        base = dict(date=d, marginYuan=denom, v1=history.get(d, {}).get('maintenance'), v1Source='margin-history' if d in history else None,
                    v2=None, v3=None, v4=None, source='raw' if d in raw else 'chips four-digit equity proxy' if d in chips else 'v1-only')
        if lots is not None and denom:
            stock = {c: num(q) for c, q in lots.items() if ordinary(c, names.get(c, today_names.get(c, ''))) and num(q) > 0}
            total = sum(stock.values())
            covered = sum(q for c, q in stock.items() if c in last)
            fresh = sum(q for c, q in stock.items() if c in today)
            collateral = sum(q * last[c][0] * 1000 for c, q in stock.items() if c in last)
            base.update(v2=collateral / denom * 100, collateralV2Yuan=collateral,
                        marginLots=total, coverage=covered / total if total else None,
                        sameDayCoverage=fresh / total if total else None,
                        stale=[dict(code=c, lots=q, priceDate=last[c][1]) for c, q in stock.items() if c in last and c not in today],
                        missing=[dict(code=c, lots=q) for c, q in stock.items() if c not in last])
        if all_lots is not None and denom:
            same = sum(q * today[c] * 1000 for c, q in all_lots.items() if q > 0 and c in today)
            allval = sum(q * last[c][0] * 1000 for c, q in all_lots.items() if q > 0 and c in last)
            etf = {c: q for c, q in all_lots.items() if c.startswith('00') and q > 0}
            etfval = sum(q * last[c][0] * 1000 for c, q in etf.items() if c in last)
            excluded = [dict(code=c, name=names.get(c), lots=q, collateralYuan=q * last[c][0] * 1000 if c in last else None)
                        for c, q in all_lots.items() if q > 0 and not ordinary(c, names.get(c, '')) and not c.startswith('00')]
            base.update(v1Raw=same / denom * 100, v1RawWithStale=allval / denom * 100)
            if base['v1'] is None:
                base.update(v1=base['v1Raw'], v1Source='raw same-day price')
            audit.append(dict(date=d, etfLots=sum(etf.values()), etfCollateralYuan=etfval,
                              etfCollateralShare=etfval / allval if allval else None,
                              etfContributionPoints=etfval / denom * 100,
                              v1Raw=base['v1Raw'], v2=base['v2'], history=history.get(d, {}).get('maintenance'),
                              v1ErrorPoints=base['v1Raw'] - history[d]['maintenance'] if d in history else None,
                              otherExcluded=excluded, rawMoneyYuan=raw_money, fullRawCloses=rp.exists(),
                              includedSixDigitTDR=[dict(code=c,lots=q,collateralYuan=q*last[c][0]*1000 if c in last else None) for c,q in all_lots.items() if q>0 and len(c)==6 and ordinary(c,names.get(c,''))],
                              finmindMoneyDifferenceYuan=raw_money-finmind_money if raw_money and finmind_money else None,
                              previousPriceV2=(sum(q * previous[c] * 1000 for c, q in (lots or {}).items() if c in previous and ordinary(c, names.get(c,''))) / denom * 100) if previous else None,
                              previousPriceCoverage=sum(q for c,q in (lots or {}).items() if c in previous and ordinary(c,names.get(c,'')))/sum(q for c,q in (lots or {}).items() if ordinary(c,names.get(c,'')))))
        result.append(base)
    return result, audit, money_check, money


def zigzag(index, reversal):
    # Ex-post labels only; never used to construct signals or select parameters.
    c = [r['close'] for r in index]
    if not c:
        return []
    hi = low = 0; mode = 0; peak = 0; events = []
    for i in range(1, len(c)):
        if mode == 0:
            if c[i] > c[hi]: hi = i
            if c[i] < c[low]: low = i
            if c[i] <= c[hi] * (1-reversal): mode = -1; peak = hi; low = i
            elif c[i] >= c[low] * (1+reversal): mode = 1; hi = i
        elif mode == 1:
            if c[i] >= c[hi]: hi = i
            elif c[i] <= c[hi] * (1-reversal): peak = hi; low = i; mode = -1
        else:
            if c[i] <= c[low]: low = i
            elif c[i] >= c[low] * (1+reversal):
                events.append(dict(peak=peak, low=low, confirmed=i)); hi = i; mode = 1
    return events


def event_table(index, v, money, events):
    result = []
    for e in events:
        a, b, z = e['peak'], e['low'], e['confirmed']
        if index[b]['date'] < '2018-01-01': continue
        # Report maintenance trough across peak -> confirmation, not just to index low.
        valid = [i for i in range(a, z+1) if v[i] is not None]
        complete = len(valid) == z-a+1
        j = min(valid, key=lambda i: v[i]) if valid else None
        balances = [money[index[i]['date']] for i in range(a, b+1) if index[i]['date'] in money]
        lowmoney = money.get(index[b]['date'])
        result.append(dict(phase=phase(index[b]['date']), peakDate=index[a]['date'], lowDate=index[b]['date'],
                           confirmedDate=index[z]['date'], indexDrawdown=index[b]['close']/index[a]['close']-1,
                           lowDayMaintenance=v[b], maintenanceObservedMin=v[j] if j is not None else None,
                           maintenanceObservedMinDate=index[j]['date'] if j is not None else None,
                           maintenanceCoverage=len(valid)/(z-a+1), complete=complete,
                           troughLagSessions=j-b if complete else None,
                           marginHighToLowChange=lowmoney/max(balances)-1 if lowmoney and balances else None))
    return result


def configs():
    return ([dict(kind='absolute', level=t) for t in THRESHOLDS]
            + [dict(kind='percentile', level=t) for t in [5, 10]]
            + [dict(kind='drop5', level=t) for t in [5, 10, 15]]
            + [dict(kind='deleveraging', level=t, days=k, decline=p) for t in THRESHOLDS for k in [5,10] for p in [.05,.10]]
            + [dict(kind='rebound', level=t, points=p) for t in THRESHOLDS for p in [3,5]])


def signals(v, balances, cfg):
    out=[]; last=-1000; trough=None
    for i,x in enumerate(v):
        if x is None or i == 0 or v[i-1] is None:
            trough=None; continue
        kind=cfg['kind']; t=cfg['level']; flag=False
        if kind=='absolute': flag=x<t and v[i-1]>=t
        elif kind=='percentile':
            if i>=250 and all(y is not None for y in v[i-250:i+1]):
                now=sum(y<=x for y in v[i-249:i+1])/250*100
                prev=sum(y<=v[i-1] for y in v[i-250:i])/250*100
                flag=now<=t and prev>t
        elif kind=='drop5':
            if i>=6 and all(y is not None for y in v[i-6:i+1]):
                flag=v[i-5]-x>=t and v[i-6]-v[i-1]<t
        elif kind=='deleveraging':
            k=cfg['days']; p=cfg['decline']
            if i>k and all(y is not None for y in v[i-k-1:i+1]) and all(y for y in balances[i-k-1:i+1]):
                flag=x<t and balances[i]/balances[i-k]-1<=-p and not (v[i-1]<t and balances[i-1]/balances[i-k-1]-1<=-p)
        elif kind=='rebound':
            if x<t: trough=x if trough is None else min(trough,x)
            if trough is not None and x-trough>=cfg['points']:
                flag=True; trough=None
        if flag and i-last>=20:
            out.append(i); last=i
    return out


def ci_cluster(values, seed):
    # Signal returns overlap: cluster by 60-session calendar blocks. CIs conditional
    # on the observed baseline. Fewer than 2 clusters => unidentifiable CI.
    groups=collections.defaultdict(list)
    for i,x in values: groups[i//60].append(x)
    if len(groups)<2: return None
    g=list(groups.values()); rng=random.Random(seed); sims=[]
    for _ in range(500):
        sample=[x for _ in g for x in rng.choice(g)]
        sims.append(st.mean(sample))
    return [quant(sims,.025),quant(sims,.975)]


def backtest(index, series, money):
    bydate={r['date']:r for r in series}; n=len(index); c=[x['close'] for x in index]
    v=[bydate.get(x['date'],{}).get('v2') for x in index]
    bal=[money.get(x['date']) for x in index]
    dd=[c[i]/max(c[max(0,i-249):i+1])-1 for i in range(n)]
    def bucket(x): return min(5,int(max(0,-x)//.05))
    events={str(p):zigzag(index,p) for p in [.1,.07]}
    tables={k:event_table(index,v,money,ev) for k,ev in events.items()}
    output=[]; definitions=configs()
    for cid,cfg in enumerate(definitions):
        hits=signals(v,bal,cfg)
        for ph,(lo,hi) in PHASES.items():
            ids=[i for i in hits if lo<=index[i]['date']<=hi]
            eligible=[i for i in range(n) if v[i] is not None and lo<=index[i]['date']<=hi]
            record=dict(id=cid,config=cfg,phase=ph,signalDates=[index[i]['date'] for i in ids],forward={})
            for h in HORIZONS:
                base=[i for i in range(250,n-h-1) if lo<=index[i]['date'] and index[i+h+1]['date']<=hi]
                f={i:c[i+1+h]/c[i+1]-1 for i in base}
                bybin=collections.defaultdict(list)
                for i in base: bybin[bucket(dd[i])].append(f[i])
                selected=[i for i in ids if i in f]
                full=st.mean(f.values()) if f else None
                vals=[(i,f[i]) for i in selected]
                matched=[(i,f[i]-st.mean(bybin[bucket(dd[i])])) for i in selected]
                excess=[(i,f[i]-full) for i in selected]
                record['forward'][str(h)]={**summary([x for _,x in vals]),'ci95':ci_cluster(vals,1000+cid),
                    'fullBaseline':summary(list(f.values())),
                    'excessFull':{**summary([x for _,x in excess]),'ci95':ci_cluster(excess,2000+cid)},
                    'excessMatchedDrawdown':{**summary([x for _,x in matched]),'ci95':ci_cluster(matched,3000+cid)},
                    'matchedBaselineMeans':[st.mean(bybin[bucket(dd[i])]) for i in selected]}
            mae=[(i,min(c[i+1:i+22])/c[i+1]-1) for i in ids if i+21<n and index[i+21]['date']<=hi]
            record['mae20']={**summary([x for _,x in mae]),'values':[dict(date=index[i]['date'],mae=x) for i,x in mae],
                             'falseSignalRate':sum(x<=-.05 for _,x in mae)/len(mae) if mae else None}
            record['timing']={}
            for k,ev in events.items():
                lows=[e['low'] for e in ev if lo<=index[e['low']]['date']<=hi]
                timing=[]
                for i in ids:
                    if lows:
                        j=min(lows,key=lambda j:abs(i-j))
                        timing.append(dict(date=index[i]['date'],nearestLow=index[j]['date'],sessions=i-j,priceGap=c[i]/c[j]-1))
                # Only lows with a fully observed +-10-session window can be judged missed.
                judge=[j for j in lows if j>=10 and j+10<n and all(x is not None for x in v[j-10:j+11])]
                record['timing'][k]=dict(signals=timing,sessionDifference=summary([t['sessions'] for t in timing]),priceGap=summary([t['priceGap'] for t in timing]),allLowCount=len(lows),eligibleLowCount=len(judge),
                    capturedLowCount=sum(any(abs(i-j)<=10 for i in ids) for j in judge),
                    captureRate=sum(any(abs(i-j)<=10 for i in ids) for j in judge)/len(judge) if judge else None)
            output.append(record)
    oos=[]
    for train,test in [('P1','P2'),('P2','P1')]:
        candidates=[r for r in output if r['phase']==train and r['forward']['20']['n']>=5]
        best=max(candidates,key=lambda r:r['forward']['20']['excessMatchedDrawdown']['mean']) if candidates else None
        oos.append(dict(train=train,test=test,selection='maximize training mean matched-drawdown excess at 20 sessions; n>=5',
                        selectedId=best['id'] if best else None,
                        trainResult=best, testResult=next((r for r in output if best and r['id']==best['id'] and r['phase']==test),None)))
    return output,tables,oos,v,dd


class SVG:
    def __init__(self, title, note):
        self.s=['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 820 420" font-family="system-ui, sans-serif" font-size="12" fill="currentColor">']
        self.text(410,25,title,anchor='middle',size=16)
        self.text(55,406,note,size=10)
    def text(self,x,y,t,anchor='start',size=12,color='currentColor'):
        self.s.append(f'<text x="{x:.1f}" y="{y:.1f}" text-anchor="{anchor}" font-size="{size}" fill="{color}">{html.escape(str(t))}</text>')
    def line(self,x1,y1,x2,y2,color='currentColor',opacity=.25):
        self.s.append(f'<line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" stroke="{color}" opacity="{opacity}"/>')
    def dot(self,x,y,color='#dd7c2b'):
        self.s.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="3" fill="{color}"/>')
    def panel(self,items,top,bottom,refs=(),lower=None,upper=None):
        values=[y for _,data,_ in items for _,y in data if y is not None]+list(refs)
        lo=lower if lower is not None else min(values,default=0)
        hi=upper if upper is not None else max(values,default=1)
        pad=(hi-lo)*.08 or 1; lo-=pad; hi+=pad
        sy=lambda y:bottom-(y-lo)/(hi-lo)*(bottom-top)
        for j in range(4):
            y=lo+(hi-lo)*j/3
            self.line(60,sy(y),730,sy(y)); self.text(53,sy(y)+4,f'{y:,.0f}',anchor='end',size=10)
        for r in refs:
            self.line(60,sy(r),730,sy(r),opacity=.7);self.text(64,sy(r)-3,f'{r:g}%',size=10)
        for name,data,color in items:
            prev=None
            for i,(x,y) in enumerate(data):
                if y is None:prev=None;continue
                if prev is not None:self.line(prev[0],sy(prev[1]),x,sy(y),color,.8)
                # 只有前後都缺值的孤立點才畫圓點，連續序列畫線
                elif i+1==len(data) or data[i+1][1] is None:self.dot(x,sy(y),color)
                prev=(x,y)
            valid=[(x,y) for x,y in data if y is not None]
            if valid:self.text(738,sy(valid[-1][1]),name,size=10,color=color)
        return sy
    def save(self,name):
        s=''.join(self.s)+'</svg>'; ET.fromstring(s); (CHART/name).write_text(s+'\n')


def charts(index, series, result):
    CHART.mkdir(parents=True,exist_ok=True)
    ds=[r['date'] for r in index]; by={r['date']:r for r in series}
    first=next(i for i,d in enumerate(ds) if d>='2018-01-01'); span=len(ds)-1-first
    sx=lambda i:60+670*(i-first)/max(1,span)
    v=[by.get(d,{}).get('v2') for d in ds]
    v1=[by.get(d,{}).get('v1') for d in ds]
    def data(a):return [(sx(i),a[i]) for i in range(first,len(ds))]
    def dates(g):
        for year in range(2018,int(ds[-1][:4])+1,2):
            ids=[i for i,d in enumerate(ds) if d>=f'{year}-01-01']
            if ids:g.text(sx(ids[0]),386,str(year),anchor='middle')
    g=SVG('加權指數與融資維持率 V2','缺資料處留白；事件為收盤價反轉 10% 確認低點；V2 尚未重現 M 平方')
    sy=g.panel([('加權指數',data([r['close'] for r in index]),'#2f7fd8')],52,185)
    for e in result['events']['0.1']:
        i=ds.index(e['lowDate']);g.dot(sx(i),sy(index[i]['close']))
    g.panel([('V2 %',data(v),'#bb56b0')],226,360,[130,166.7]);dates(g);g.save('01-index-maintenance.svg')
    g=SVG('分子排除 ETF 的算法差異與引用錨點','V1：含 ETF；V2：普通股市值／上市全部融資金額；錨點口徑逐筆列於 results.json')
    sy=g.panel([('V2',data(v),'#bb56b0'),('V1',data(v1),'#2f7fd8')],55,355,[130,166.7])
    for a in result['anchors']:
        if a['date'] in ds and a.get('value') is not None:
            g.dot(sx(ds.index(a['date'])),sy(a['value']),'#dd7c2b')
            g.text(sx(ds.index(a['date']))+4,sy(a['value'])-6,str(a['value']),size=10,color='#dd7c2b')
    dates(g);g.save('02-versions-anchors.svg')
    g=SVG('上市融資金額與維持率','上下分開尺度；融資金額單位億元；缺值不連線')
    g.panel([('融資億元',data([by.get(d,{}).get('marginYuan',0)/1e8 if by.get(d,{}).get('marginYuan') else None for d in ds]),'#2f7fd8')],55,184)
    g.panel([('V2 %',data(v),'#bb56b0')],225,360,[130,166.7]);dates(g);g.save('03-margin-money.svg')
    g=SVG('各波段維持率低點：完整窗口才可比較','灰字為資料不全；不以零星觀測冒充整段最低值')
    ev=result['events']['0.1']; sy=g.panel([],60,355,[130,166.7],lower=110,upper=200)
    for j,e in enumerate(ev):
        x=65+650*j/max(1,len(ev)-1)
        if e['complete'] and e['maintenanceObservedMin'] is not None:
            g.dot(x,sy(e['maintenanceObservedMin']));g.text(x,sy(e['maintenanceObservedMin'])-5,f"{e['maintenanceObservedMin']:.1f}",anchor='middle',size=10)
        else:g.text(x,290-(j%3)*28,'缺資料',anchor='middle',size=9)
        if j%2==0:g.text(x,375,e['lowDate'][2:7],anchor='middle',size=9)
    g.save('04-wave-troughs.svg')
    g=SVG('絕對門檻訊號：20 日同回撤基準超額與 95% CI','藍 P1／紫 P2；n<5 標註；60 交易日區塊 bootstrap；無足夠區塊不繪 CI')
    records=[r for r in result['signals'] if r['config']['kind']=='absolute']
    values=[r['forward']['20']['excessMatchedDrawdown']['mean']*100 for r in records if r['forward']['20']['n']]
    cis=[x*100 for r in records for x in (r['forward']['20']['excessMatchedDrawdown']['ci95'] or [])]
    sy=g.panel([],55,350,lower=min([0]+values+cis)-1,upper=max([0]+values+cis)+1)
    for j,t in enumerate(THRESHOLDS):
        x=100+j*95;g.text(x,377,str(t)+'%',anchor='middle')
        for ph,off,col in [('P1',-12,'#2f7fd8'),('P2',12,'#bb56b0')]:
            r=next(r for r in records if r['phase']==ph and r['config']['level']==t);z=r['forward']['20']['excessMatchedDrawdown'];m=z['mean']
            if m is not None:
                g.dot(x+off,sy(m*100),col)
                if z['ci95']:
                    a,b=z['ci95'];g.line(x+off,sy(a*100),x+off,sy(b*100),col,1)
                g.text(x+off,sy(m*100)-7,f"n={z['n']}"+('*' if z['n']<5 else ''),anchor='middle',size=9)
            else:g.text(x+off,310 if ph=='P1' else 330,ph+':0',anchor='middle',size=9)
    g.save('05-signal-excess.svg')
    g=SVG('維持率最低日減指數低點日：交易日差','正值為維持率落後；完整峰值至反轉確認窗口才列入；7% 為穩健性對照')
    valid=[(k,e) for k,evs in result['events'].items() for e in evs if e['troughLagSessions'] is not None]
    vals=[e['troughLagSessions'] for _,e in valid];sy=g.panel([],55,350,lower=min([0]+vals)-2,upper=max([0]+vals)+2)
    for j,(k,e) in enumerate(valid):
        x=75+630*j/max(1,len(valid)-1);g.dot(x,sy(e['troughLagSessions']));g.text(x,375,e['lowDate'][2:],anchor='middle',size=9)
    if not valid:g.text(410,190,'尚無完整事件窗口，無法計算落差',anchor='middle',size=16)
    g.save('06-trough-lag.svg')


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--refresh-index',action='store_true')
    parser.add_argument('--replay',action='store_true',help='replay the previous input snapshot while upstream backfill continues')
    args=parser.parse_args(); OUT.mkdir(parents=True,exist_ok=True)
    if args.replay:
        snap=read(OUT/'input-snapshot.json')
        index,series,audit,money_check,money=[snap[k] for k in ['index','series','audit','moneyCheck','money']]
    else:
        index=load_index(args.refresh_index)
        print('Loading unadjusted closes and available margin snapshots...',flush=True)
        series,audit,money_check,money=build_series()
        write(OUT/'input-snapshot.json',dict(index=index,series=series,audit=audit,moneyCheck=money_check,money=money))
    print('Computing signals and phase statistics...',flush=True)
    stats,events,oos,v,dd=backtest(index,series,money)
    by={r['date']:r for r in series}; ds=[r['date'] for r in index]
    # Only identifiable dated M-square quotations; do not infer exact dates from month labels.
    anchors=[dict(date='2026-07-28',value=140.38,provider='M平方',precision='exact quoted final observation',
                  url='https://finlab.finance/tools/margin-maintenance-ratio'),
             dict(date='2026-07-27',value=150.23,provider='M平方',precision='previous observation; date inferred from final observation',
                  url='https://finlab.finance/tools/margin-maintenance-ratio'),
             dict(date='2025-04-09',value=118.19,provider='M平方',precision='dated contemporaneous quotation',
                  url='https://www.ptt.cc/bbs/Stock/M.1744202468.A.052.html'),
             dict(date='2024-08-05',value=139.42,provider='CMoney (not confirmed identical to M平方)',precision='dated press quotation; comparison only',
                  url='https://www.businesstoday.com.tw/article/category/183008/post/202408050047/'),
             dict(date='2020-03-19',value=135.73,provider='TEJ inclusive ETF (not M平方)',precision='comparison only',
                  url='https://www.tejwin.com/insight/認識融資維持率/'),
             dict(date='2025-04-09',value=130.38,provider='TEJ inclusive ETF (not M平方)',precision='comparison only',
                  url='https://www.tejwin.com/insight/認識融資維持率/')]
    for a in anchors:
        r=by.get(a['date'],{});a.update(v1=r.get('v1'),v2=r.get('v2'),v2ErrorPoints=r['v2']-a['value'] if r.get('v2') is not None else None)
    distribution=[]
    for year in range(2018,int(max(by)[:4])+1):
        z=[r['v2'] for r in series if r['date'].startswith(str(year)) and r['v2'] is not None]
        distribution.append(dict(year=year,phase=phase(str(year)),expectedIndexSessions=sum(d.startswith(str(year)) for d in ds),**summary(z),min=min(z) if z else None,
                                 p05=quant(z,.05),p10=quant(z,.10),p90=quant(z,.90),max=max(z) if z else None))
    latest=next(r for r in reversed(series) if r['v2'] is not None)
    current=dict(date=latest['date'],versions={},similarLevel={},coverage=latest.get('coverage'),sameDayCoverage=latest.get('sameDayCoverage'),percentileWarning='available observations only, not a valid full-history percentile until backfill finishes')
    for key in ['v1','v2','v3','v4']:
        x=latest.get(key);sample=[r[key] for r in series if r.get(key) is not None]
        percentiles={}
        for ph,(lo,hi) in PHASES.items():
            per=[r[key] for r in series if lo<=r['date']<=hi and r.get(key) is not None]
            percentiles[ph]=dict(n=len(per),percentile=sum(y<=x for y in per)/len(per)*100 if per and x is not None else None)
        current['versions'][key]=dict(value=x,percentilesByPhase=percentiles,historicalPercentile=sum(y<=x for y in sample)/len(sample)*100 if x is not None else None,
                                      numeratorDeclineTo130=1-130/x if x else None,n=len(sample))
    for ph,(lo,hi) in PHASES.items():
        sample=[i for i,x in enumerate(v) if x is not None and abs(x-latest['v2'])<=2.5 and lo<=ds[i]<=hi and ds[i]<latest['date']]
        # One observation every 20 sessions to avoid counting a cluster as many events.
        chosen=[]
        for i in sample:
            if not chosen or i-chosen[-1]>=20:chosen.append(i)
        current['similarLevel'][ph]={str(h):summary([index[i+1+h]['close']/index[i+1]['close']-1 for i in chosen if i+1+h<len(index) and ds[i+1+h]<=hi]) for h in HORIZONS}
    errors=[r['v1ErrorPoints'] for r in audit if r['v1ErrorPoints'] is not None]
    pairs=[r['v1']-r['v2'] for r in series if r.get('v1') is not None and r['v2'] is not None and r['date']>='2026-06-16']
    phase_coverage={}
    for ph,(lo,hi) in PHASES.items():
        observed=[r['date'] for r in series if r['v2'] is not None and lo<=r['date']<=hi]
        blocks=[]
        for i,d in enumerate(ds):
            if d not in observed:continue
            if blocks and blocks[-1]['lastIndex']==i-1:blocks[-1].update(end=d,lastIndex=i,n=blocks[-1]['n']+1)
            else:blocks.append(dict(start=d,end=d,lastIndex=i,n=1))
        phase_coverage[ph]=dict(start=min(observed) if observed else None,end=max(observed) if observed else None,n=len(observed),
                                continuousBlocks=[{k:v for k,v in b.items() if k!='lastIndex'} for b in blocks],
                                expectedIndexSessions=sum(lo<=d<=hi for d in ds),
                                missingIndexDates=[d for d in ds if lo<=d<=hi and by.get(d,{}).get('v2') is None],
                                observationsWithoutIndex=[d for d in observed if d not in ds])
    jumps=[]
    raw_flows={}
    for p in sorted((OUT/'raw').glob('????-??-??.json')):
        rv=read(p)
        for t in rv.get('tables',[]):
            for rr in t.get('data',[]):
                if rr and '融資金額' in str(rr[0]):
                    raw_flows[p.stem]=dict(buyYuan=num(rr[1])*1000,sellYuan=num(rr[2])*1000,repaymentYuan=num(rr[3])*1000,previousYuan=num(rr[4])*1000,todayYuan=num(rr[5])*1000)
    for i in range(1,len(index)):
        a,b=money.get(ds[i-1]),money.get(ds[i])
        if a and b and abs(b/a-1)>=.05:jumps.append(dict(date=ds[i],change=b/a-1,previousYuan=a,todayYuan=b,
                                                       cause='unverified; do not infer ETF eligibility change from balance alone'))
    for j in jumps:
        if j['date'] in raw_flows:
            f=raw_flows[j['date']]; j['rawFlowAccounting']=f
            j['rawFlowIdentityErrorYuan']=f['previousYuan']+f['buyYuan']-f['sellYuan']-f['repaymentYuan']-f['todayYuan']
            j['cause']='raw financing buy minus sale minus cash repayment; accounting identity checked; no evidence here of ETF inclusion discontinuity'
            j['finmindPreviousMinusRawPreviousYuan']=j['previousYuan']-f['previousYuan']
        if j['date'] in ['2018-10-11','2020-03-13','2021-05-12','2024-08-06','2025-04-08']:
            j['contemporaneousBalanceDecreaseReference']='https://www.ptt.cc/bbs/Stock/M.1744202468.A.052.html'
            j['cause']='contemporaneous financing deleveraging amount reported; raw accounting not independently retrieved for this date' 
    result=dict(inputSnapshotSha256=hashlib.sha256((OUT/'input-snapshot.json').read_bytes()).hexdigest(),methodology=dict(mainSeries='V2 candidate only; NOT a validated replication of legacy M平方',
        formulas={'V1':'all TWSE financed collateral / TWSE financing money *100',
                  'V2':'TWSE ordinary equity including TDR excluding ETF / TWSE total financing money *100; chips-only dates are four-digit proxy missing six-digit TDR',
                  'V3':'unavailable: no verified per-ETF loan principal; cannot infer from collateral or assume 60%',
                  'V4':'unavailable: no verified TPEX financing-money series acquired; lots cannot serve as denominator'},
        execution='signal t after close; entry t+1 close; exit t+1+h close; price index, no costs or dividends',
        missing='last available unadjusted close only; report fresh and filled lot coverage; missing margin never forward-filled',
        baseline='all TAIEX sessions within phase; drawdown from trailing 250-session high, 5pp bins, >=25% last bin; same-phase outcomes only',
        bootstrap='500 fixed-seed resamples of 60-session calendar clusters of signal observations; 95% percentile CI; baseline treated as fixed; <2 clusters CI null',
        leakage='zigzag is ex-post descriptive only; parameter selection training 20-session matched excess with n>=5; outcomes may not cross phase end',
        cooldown='first false->true transition only; minimum 20 session spacing; missing adjacent values reset eligibility',
        signalParameterCount=len(configs()),multipleTesting='54 parameter combinations; no multiplicity correction; no selection if n<5',
        phaseWarning='sparse calibration dates are event-selected and NOT a representative historical sample; no inference before backfill',
        denomination='FinMind TodayBalance yuan; TWSE raw financing amount thousand yuan x1000; margin-history 億元 x1e8; lots x1000 shares'),
        coverage=phase_coverage,anchors=anchors,anchorSearchNotes=['No exact M平方 dated quotation verified for 2020/2021/2022; no invented values.',
        'User-supplied 2026-08-11 今周刊 URL not located. 140.38 final value independently quoted by FinLab.',
        'Current MacroMicro search result describes a NEW listed+OTC INCLUDING ETF series; cannot splice into legacy series; page open returned 403.',
        'MacroMicro 2026-11-05 commentary cites ~163% and July ~154% for listed+OTC; distinct scope; https://www.macromicro.me/quickie?id=2376'],
        rawAudit=audit,v1Validation=dict(historyCount=sum(r['v1Source']=='margin-history' for r in series),independentRawCount=len(errors),
        meanSignedPoints=st.mean(errors) if errors else None,meanAbsolutePoints=st.mean(map(abs,errors)) if errors else None,
        maxAbsolutePoints=max(map(abs,errors)) if errors else None,all96IndependentComparison='unavailable: max 12 raw dates; do not compare history to itself',
        v1MinusV2=summary(pairs),moneyCheck=money_check,
        moneyMeanAbsoluteYuan=st.mean(abs(r['differenceYuan']) for r in money_check) if money_check else None,
        moneyMaxAbsoluteYuan=max((abs(r['differenceYuan']) for r in money_check),default=None)),signals=stats,events=events,outOfSample=oos,
        yearlyDistribution=distribution,current=current,marginBalanceJumps=jumps,
        limitations=['ETF principal unavailable; V3 and V4 null.', 'No account/broker collateral breakdown; residual anchor discrepancy unresolved.',
                      'Four-digit cache incorrectly omits six-digit TDR: raw dates include them; chips-only dates understate equity collateral by an unobserved amount. Other exclusions quantified in rawAudit.otherExcluded.',
                      'Year distribution and wave minima incomplete until backfill; no trend conclusion.',
                      'No proven ETF-regime discontinuity; balance jumps listed for verification, not assigned a speculative cause.'])
    write(OUT/'series.json',series);write(OUT/'results.json',result);charts(index,series,result)
    notes=['# 融資維持率研究交接（數字與限制）', '',
           '重跑：`python3 scripts/research-margin-maintenance.py`。背景回補持續變動時，',
           '以 `python3 scripts/research-margin-maintenance.py --replay` 重現上一輪 input-snapshot.json。', '',
           'V2 是上市普通股分子／上市全部融資金額，尚未通過 M 平方錨點校準。',
           '六碼 TDR 是股票類：原始校準日期已納入，背景四碼快取日期仍缺此部分。',
           '既有收盤價快取缺多數字尾 ETF；12 個日期的完整 MI_INDEX 覆蓋優先於該快取。',
           'V1 最近 96 天僅能做 7 個原始日期獨立驗證；其餘 V1 直接引用 margin-history，不能自比為零誤差。',
           'V3 缺 ETF 融資本金；V4 缺已驗證的上櫃金額序列，不用張數或固定六成反推。',
           '主序列缺值不前填、不跨缺漏日計算首次跌破或多日確認；波段完整資料不足時不產出最低日落差。',
           'CI 為 60 日區塊 bootstrap，基準固定；少於兩個區塊顯示 null。',
           '當前歷史百分位及類似水位統計僅限已到齊觀測，且原始校準日有事件選樣偏誤。', '',
           '|階段|第一筆|最後一筆|有效觀測數|', '|---|---|---|---|']
    for ph,cv in phase_coverage.items(): notes.append(f"|{ph}|{cv['start']}|{cv['end']}|{cv['n']}|")
    notes += ['', '|日期|引用來源|引用值|V1|V2|V2 減引用值|', '|---|---|---:|---:|---:|---:|']
    for a in anchors:
        notes.append(f"|{a['date']}|[{a['provider']}]({a['url']})|{a['value']}|{a['v1']}|{a['v2']}|{a['v2ErrorPoints']}|")
    notes += ['', '詳見 results.json：rawAudit、v1Validation、signals、events、outOfSample、yearlyDistribution、marginBalanceJumps。',
              '未寫投資結論；交由 reviewer 判讀。']
    (OUT/'README.md').write_text('\n'.join(notes)+'\n')
    print(json.dumps(dict(coverage={p:{k:v for k,v in x.items() if k not in ['missingIndexDates','continuousBlocks']} for p,x in phase_coverage.items()},
                          anchors=anchors,v1Validation={k:v for k,v in result['v1Validation'].items() if k!='moneyCheck'},current=current),ensure_ascii=False,indent=2),flush=True)


if __name__=='__main__':
    main()
