#!/usr/bin/env python3
"""Foreign hedge ratio study; stdlib only; no production writes.

PREDECLARED (before acquisition): 250-session inclusive midrank, 20-session
cooldown globally. H1 rank>=90 and drawdown>=8%; H2_5/H2_20 additionally HR
below t-5/t-20. H3 positive short contracts strictly exceed prior 249 maximum
while HR is below prior 249 maximum (no drawdown filter). O_UP/O_DOWN:
value-weighted foreign ownership share changes >0/<0 over 20 sessions.
Six rules x TX net / TX gross short / TX-equivalent net = 18 combinations.
HR rank bins [0,50),[50,80),[80,90),[90,100]; no bin search. OOS selects ONE
of the six rules per position definition using training 20d matched excess,
minimum n=5, then freezes it for the other period; 6 candidates per selection.
All outcomes enter t+1 CLOSE, exit t+1+h CLOSE; no cost or dividends.
The exact 2021-01-19 anchor is decomposition-only, not an extra HR update.
Snapshots start in the week of P1 start 2018-06-05 (first Friday June 8).
Weekly/month-end snapshots carried forward at most 10 trading sessions;
250 contiguous available HR observations required. Missing prices excluded
and reported; denominators are observed subsets, never zero-imputed.
"""
import argparse
import datetime as dt
import gzip
import hashlib
import importlib.util
import json
import math
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'data/backtest/foreign-hedge'
CHARTS = ROOT / 'research/factor-lab/charts/2026-11-06-foreign-hedge-ratio'
BASE = ROOT / 'data/backtest/foreign-futures/results.json'
spec = importlib.util.spec_from_file_location('foreign_futures', ROOT / 'scripts/research-foreign-futures-short.py')
f = importlib.util.module_from_spec(spec)
spec.loader.exec_module(f)
RULES = ('H1', 'H2_5', 'H2_20', 'H3', 'O_UP', 'O_DOWN')
VERSIONS = ('net', 'gross', 'equivalent')


def dump(path, obj):
    temporary=path.with_suffix(path.suffix+'.tmp')
    temporary.write_text(json.dumps(obj, ensure_ascii=False, sort_keys=True, indent=2, allow_nan=False)+'\n')
    temporary.replace(path)


def targets(data):
    months, weeks = {}, {}
    for r in data:
        d=r['date']; iso=dt.date.fromisoformat(d).isocalendar()
        months[d[:7]]=d
        weeks[iso[:2]]=d
    # Month ends first; unfinished current month/week latest available date explicit.
    return list(months.values()) + [d for d in weeks.values() if d not in months.values()] + ['2021-01-19']


def acquire(data):
    stop=OUT/'network-stop.json'
    if stop.exists():
        print('Network stop is persistent; using existing cache only.', flush=True)
        return
    last=0
    ts=targets(data)
    for j,d in enumerate(ts):
        tag=d.replace('-',''); path=OUT/f'mi-qfiis-{tag}.json'
        if path.exists(): continue
        time.sleep(max(0,5.1-(time.monotonic()-last)))
        url=f'https://www.twse.com.tw/rwd/zh/fund/MI_QFIIS?date={tag}&selectType=ALLBUT0999&response=json'
        try:
            last=time.monotonic()
            with urllib.request.urlopen(url, timeout=40) as response: payload=json.load(response)
            if payload.get('stat')!='OK' or payload.get('date')!=tag:
                # Save invalid response for audit, never use it as holdings.
                dump(OUT/f'invalid-{tag}.json', {'url':url,'response':payload})
                print('Invalid historical response',d,payload.get('stat'), flush=True)
                continue
            dump(path,{'url':url,'response':payload})
            print('holdings',j+1,'/',len(ts),d,len(payload.get('data',[])),flush=True)
        except urllib.error.HTTPError as e:
            dump(stop,{'url':url,'error':str(e),'status':e.code})
            print('HTTP stop',e.code,'using cache',flush=True)
            break
        except Exception as e:
            dump(stop,{'url':url,'error':str(e)})
            print('Network stop',str(e),'using cache',flush=True)
            break


def prices_on(date):
    frozen=OUT/('prices-'+date.replace('-', '')+'.json')
    if frozen.exists():return json.loads(frozen.read_text())['prices']
    wide=ROOT/f'data/backtest/wide/daily/twse/{date}.json.gz'
    close=ROOT/f'data/cache/close-{date.replace("-", "")}.json'
    prices={};sources=[]
    if close.exists():
        content=close.read_bytes()
        prices={k:float(v) for k,v in json.loads(content).items() if isinstance(v,(int,float)) and v>0}
        sources.append({'path':str(close.relative_to(ROOT)),'sha256':hashlib.sha256(content).hexdigest()})
    if wide.exists():
        content=wide.read_bytes();rows=json.loads(gzip.decompress(content))['rows']
        # Prefer the unadjusted official wide close; close cache supplements ETFs.
        prices.update({r['code']:r['close'] for r in rows if r.get('close') and r['close']>0})
        sources.append({'path':str(wide.relative_to(ROOT)),'sha256':hashlib.sha256(content).hexdigest()})
    dump(frozen,{'date':date,'prices':prices,'sources':sources, 'policy':'same-day only; wide official close preferred, close cache supplements; immutable first-read prices'})
    return prices


def number(x):
    try:return float(str(x).replace(',','').replace('%',''))
    except ValueError:return None


def snapshots():
    output=[]
    paths={p.name.removeprefix('mi-qfiis-'):p for p in OUT.glob('mi-qfiis-*.json')}
    # Preserve initial field probe as an immutable raw response.
    if (OUT/'probe-20260930.json').exists():paths.setdefault('20260930.json',OUT/'probe-20260930.json')
    for path in sorted(paths.values()):
        raw=json.loads(path.read_text());payload=raw['response'];tag=payload.get('date','')
        if payload.get('stat')!='OK' or len(tag)!=8:continue
        date=f'{tag[:4]}-{tag[4:6]}-{tag[6:]}'
        prices=prices_on(date); fields=payload['fields']
        ix={k:fields.index(k) for k in ('證券代號','發行股數','全體外資及陸資持有股數','全體外資及陸資持股比率')}
        totals={kind:{'foreignValue':0.,'marketValue':0.,'count':0,'priced':0,'missing':[],
                       'foreignShares':0.,'issuedShares':0.,'ratioCheckMaxPp':0.} for kind in ('ordinary','ETF','other')}
        for row in payload['data']:
            code=row[ix['證券代號']]
            kind='ETF' if code.startswith('00') else 'ordinary' if len(code)==4 and code.isdigit() and not code.startswith('91') else 'other'
            item=totals[kind];item['count']+=1
            issued=number(row[ix['發行股數']]);held=number(row[ix['全體外資及陸資持有股數']])
            if not issued or held is None or not 0<=held<=issued:
                item['missing'].append({'code':code,'reason':'invalid shares'});continue
            reported=number(row[ix['全體外資及陸資持股比率']])
            if reported is not None:item['ratioCheckMaxPp']=max(item['ratioCheckMaxPp'],abs(held/issued*100-reported))
            price=prices.get(code)
            if price is None:
                item['missing'].append({'code':code,'reason':'no same-day close'});continue
            item['priced']+=1;item['foreignValue']+=held*price;item['marketValue']+=issued*price
            item['foreignShares']+=held;item['issuedShares']+=issued
        for item in totals.values():
            item['valueWeightedOwnership']=item['foreignValue']/item['marketValue'] if item['marketValue'] else None
            item['shareWeightedOwnership']=item['foreignShares']/item['issuedShares'] if item['issuedShares'] else None
            item['priceCountCoverage']=item['priced']/item['count'] if item['count'] else None
        output.append({'date':date,'source':raw['url'],'classes':totals})
    return sorted(output,key=lambda r:r['date'])


def align(data,snaps):
    regular=set(targets(data)[:-1])
    bydate={r['date']:r for r in snaps if r['date'] in regular}; last=None; last_i=None
    for i,row in enumerate(data):
        if row['date'] in bydate:last=bydate[row['date']];last_i=i
        valid=last is not None and i-last_i<=10 and last['classes']['ordinary']['marketValue']>0 and last['classes']['ordinary']['priceCountCoverage']>=.95
        row['holdingsDate']=last['date'] if last else None
        row['holdingsAgeSessions']=i-last_i if last else None
        row['foreignValue']=last['classes']['ordinary']['foreignValue'] if valid else None
        row['actualMcap']=last['classes']['ordinary']['marketValue'] if valid else None
        row['ownership']=last['classes']['ordinary']['valueWeightedOwnership'] if valid else None
        row['netShortNominal']=-row['net']*200*row['close']
        for version,contracts in [('net',-row['net']),('gross',row['gross_short']),('equivalent',-row['net_eq'] if row['net_eq'] is not None else None)]:
            row['contracts_'+version]=contracts
            hr=contracts*200*row['close']/row['foreignValue'] if valid and contracts is not None and row['foreignValue']>0 else None
            row['hr_'+version]=hr
            history=[r.get('hr_'+version) for r in data[max(0,i-249):i+1]]
            row['rank_'+version]=f.percentile(history,hr) if i>=249 and all(x is not None for x in history) else None
        row['ownershipDelta20']=row['ownership']-data[i-20]['ownership'] if i>=20 and row['ownership'] is not None and data[i-20]['ownership'] is not None else None
    return data


def cooldown(indices):
    kept=[]
    for i in indices:
        if not kept or i-kept[-1]>=20:kept.append(i)
    return kept


def signals(data):
    raw={v:{k:[] for k in RULES} for v in VERSIONS}
    eligible={v:[] for v in VERSIONS}
    for version in VERSIONS:
        for i,row in enumerate(data):
            rank=row['rank_'+version]
            if rank is None:continue
            eligible[version].append(i)
            hr=row['hr_'+version]; extreme=rank>=90 and row['drawdown250']>=.08
            prior=data[i-249:i]
            conditions={'H1':extreme,'H2_5':extreme and hr<data[i-5]['hr_'+version],
                'H2_20':extreme and hr<data[i-20]['hr_'+version],
                'H3':row['contracts_'+version]>0 and row['contracts_'+version]>max(r['contracts_'+version] for r in prior) and hr<max(r['hr_'+version] for r in prior),
                'O_UP':row['ownershipDelta20'] is not None and row['ownershipDelta20']>0,
                'O_DOWN':row['ownershipDelta20'] is not None and row['ownershipDelta20']<0}
            for key,value in conditions.items():
                if value:raw[version][key].append(i)
    return {v:{k:cooldown(indices) for k,indices in rules.items()} for v,rules in raw.items()},eligible


def evaluate(data,indices,phase,events,key,eligible):
    # Reuse original MAE/timing metrics. Signals require 250 observed HRs;
    # return baselines include all phase dates plus an availability control.
    horizons=f.HORIZONS
    try:
        f.HORIZONS=()
        result=f.evaluate(data,indices,phase,events,key)
    finally:
        f.HORIZONS=horizons
    for h in f.HORIZONS:
        baseline=[i for i in range(len(data)-h-1) if f.in_period(data,i,phase,end=i+1+h)]
        valid=set(baseline);selected=[i for i in indices if i in valid]
        excess=f.excess_bootstrap(data,selected,baseline,h,key+phase+str(h))
        available_baseline=[i for i in eligible if i in valid]
        same_availability=excess if available_baseline==baseline else f.excess_bootstrap(data,selected,available_baseline,h,key+phase+str(h)+'availability')
        result['horizons'][str(h)]={**f.summary([f.forward(data,i,h) for i in selected]),
            **excess,
            'observations':[{'date':data[i]['date'],'entryDate':data[i+1]['date'],
                             'exitDate':data[i+1+h]['date'],'return':f.forward(data,i,h)} for i in selected],
            'sameAvailabilityBaseline':same_availability}
    return result


def decomposition(data,first,last):
    if not first or not last or not first['foreignValue'] or not last['foreignValue']:return {'available':False}
    a,b=first,last; n0,n1=a['netShortNominal'],b['netShortNominal'];v0,v1=a['foreignValue'],b['foreignValue'];h0,h1=n0/v0,n1/v1
    # Symmetric exact/Shapley attribution, valid even when net changes sign.
    value_effect=(v1-v0)*(h0+h1)/2;hr_effect=(h1-h0)*(v0+v1)/2
    return {'available':True,'start':a['date'],'end':b['date'],'startHoldingsDate':a['holdingsDate'],'endHoldingsDate':b['holdingsDate'],
            'startNet':a['net'],'endNet':b['net'],'startNominal':n0,'endNominal':n1,'nominalChange':n1-n0,
            'startForeignValue':v0,'endForeignValue':v1,'startHR':h0,'endHR':h1,
            'nominalMultiple':n1/n0 if n0 else None,'holdingsMultiple':v1/v0,'HRMultiple':h1/h0 if h0 else None,
            'logGrowthHoldingsShare':math.log(v1/v0)/math.log(n1/n0) if n0>0 and n1>0 and n0!=n1 else None,
            'logGrowthHRShare':math.log(h1/h0)/math.log(n1/n0) if n0>0 and n1>0 and n0!=n1 else None,
            'holdingsContributionTWD':value_effect,'HRContributionTWD':hr_effect,
            'holdingsShareOfChange':value_effect/(n1-n0) if n1!=n0 else None,
            'HRShareOfChange':hr_effect/(n1-n0) if n1!=n0 else None,
            'identityResidual':(n1-n0)-value_effect-hr_effect}


def regressions(data):
    groups={**f.PERIODS,**{str(y):(f'{y}-01-01',f'{y}-12-31') for y in range(2023,2027)}};result={}
    for phase,(lo,hi) in groups.items():
        sample=[r for r in data if lo<=r['date']<=hi and r['foreignValue'] is not None]
        updates=[r for i,r in enumerate(sample) if not i or r['holdingsDate']!=sample[i-1]['holdingsDate']]
        pairs=[(a,b) for a,b in zip(updates,updates[1:]) if a['holdingsDate']!=b['holdingsDate'] and (dt.date.fromisoformat(b['holdingsDate'])-dt.date.fromisoformat(a['holdingsDate'])).days<=14]
        result[phase]={'weeklyChanges':{'smallSample':len(pairs)<5,**f.regression([(b['foreignValue']-a['foreignValue'])/1e12 for a,b in pairs],[(b['netShortNominal']-a['netShortNominal'])/1e12 for a,b in pairs])},
                       'units':'x=change foreign ordinary holdings TWD trillion, y=change signed TX net-short nominal TWD trillion; contemporaneous OLS with intercept; gaps >14 calendar days excluded'}
    return result


def crosscheck(snaps):
    path=OUT/'official-crosscheck.json'
    if not path.exists():
        # Independent official table transcribed 2026-11-06; never signal inputs.
        ownership=(.4836,.4926,.4800,.4940,.4954,.4861,.4893,.4785)
        values=(104523,115410,103535,126952,145913,150512,140848,150789)
        dump(path,{'source':'https://stat.fsc.gov.tw/','retrievedAsOf':'2026-11-06',
                   'observations':[{'month':f'2026-{i:02}','ownership':v,'marketValue':cap*1e9} for i,(v,cap) in enumerate(zip(ownership,values),1)]})
    official=json.loads(path.read_text());output=[]
    for row in official['observations']:
        candidates=[s for s in snaps if s['date'][:7]==row['month']]
        if not candidates:continue
        s=candidates[-1];v=s['classes']['ordinary']
        output.append({'date':s['date'],'officialMonth':row['month'],'officialOwnership':row['ownership'],
                       'computedOwnership':v['valueWeightedOwnership'],'differencePp':100*(v['valueWeightedOwnership']-row['ownership']) if v['valueWeightedOwnership'] is not None else None,
                       'officialMcap':row['marketValue'],'computedMcap':v['marketValue'],'mcapDifferencePct':v['marketValue']/row['marketValue']-1,
                       'source':official['source'],'note':'ordinary four-digit codes excluding 91xx; missing closes and preferred/TDR universe differences are not forced to reconcile'})
    return output


def chart_lines(filename,title,subtitle,series,xlabels,unit=''):
    c=f.SVG(title,subtitle);values=[v for _,points,_ in series for _,v in points if v is not None]
    if values:
        xs=[x for _,points,_ in series for x,v in points if v is not None];xmin,xmax=min(xs),max(xs)
        low,high=min(0,min(values)),max(values);span=high-low or 1
        rough=span/4;power=10**math.floor(math.log10(rough));step=next((m*power for m in (1,2,5,10) if m*power>=rough),10*power)
        # All tick labels integer: figures use TWD bn and HR basis points.
        step=max(1,step);low=math.floor(low/step)*step;high=math.ceil(high/step)*step
        if high==low:high=low+step
        fx=lambda x:65+(x-xmin)/(xmax-xmin or 1)*605
        fy=lambda y:330-(y-low)/(high-low)*250
        tick=low
        while tick<=high+step/100:
            c.line(65,fy(tick),670,fy(tick));c.text(57,fy(tick)+4,f'{tick:,.0f}{unit}',anchor='end',size=10);tick+=step
        for x,label in xlabels:
            if xmin<=x<=xmax:c.text(fx(x),350,label,anchor='middle',size=10)
        used=[]
        for name,points,color in series:
            segments=[];segment=[]
            for x,v in points:
                if v is None:
                    if segment:segments.append(segment);segment=[]
                else:segment.append((fx(x),fy(v)))
            if segment:segments.append(segment)
            for segment in segments:
                path=' '.join(f'{x:.2f},{y:.2f}' for x,y in segment)
                c.parts.append(f'<polyline points="{path}" fill="none" stroke="{color}" stroke-width="1.5"/>')
                if len(segment)==1:c.parts.append(f'<circle cx="{segment[0][0]:.2f}" cy="{segment[0][1]:.2f}" r="3" fill="{color}"/>')
            if segments:
                x,y=segments[-1][-1];label_y=max(85,min(325,y))
                candidates=[max(85,min(325,label_y+offset)) for offset in (0,16,-16,32,-32,48,-48,64,-64)]
                label_y=next((value for value in candidates if all(abs(value-k)>=14 for k in used)),label_y)
                used.append(label_y);c.line(x,y,680,label_y,color=color,opacity=.8);c.text(684,label_y+4,name,color=color,size=10)
    else:c.text(65,160,'資料不足，無可用樣本',size=16)
    c.text(65,392,'週末與月底同日持股×未還原收盤；缺價排除；詳細涵蓋率見 results.json。',size=10)
    c.write(filename)


def charts(data,snaps,results):
    # Change only imported module output directory, never its source file.
    f.CHARTS=CHARTS
    dates={r['date']:i for i,r in enumerate(data)};labels=[(i,r['date'][:4]) for i,r in enumerate(data) if i==0 or r['date'][:4]!=data[i-1]['date'][:4]]
    for name,title,fields,scale,unit in [
        ('01-holdings-market-value.svg','外資持股市值與上市市值',[('上市普通股','actualMcap','#2f7fd8'),('外資普通股','foreignValue','#d38428'),('前報告比例估算','mcap','#8b68c9')],1e9,''),
        ('02-hedge-ratio.svg','外資期貨避險比率',[('淨空 HR','hr_net','#2f7fd8'),('總空 HR','hr_gross','#d38428'),('TX 等值 HR','hr_equivalent','#8b68c9')],.0001,'bp'),
        ('03-foreign-ownership.svg','外資持股市值比重與 ETF',[('普通股','ownership','#2f7fd8')],.01,'%')]:
        series=[(label,[(i,r[field]/scale if r[field] is not None else None) for i,r in enumerate(data)],color) for label,field,color in fields]
        if name.startswith('03'):
            series.append(('ETF 可定價部分',[(dates[s['date']],s['classes']['ETF']['valueWeightedOwnership']*100 if s['classes']['ETF']['valueWeightedOwnership'] is not None else None) for s in snaps if s['date'] in dates],'#d38428'))
        chart_lines(name,title,'市值單位：十億元' if name.startswith('01') else 'HR：1 bp＝0.01%；分母為外資普通股市值' if name.startswith('02') else '普通股與 ETF 分別計算；市值加權；缺價不補零',series,labels,unit if not name.startswith('01') else '')
    c=f.SVG('避險比率訊號的二十日超額報酬','同回撤桶基準；月區塊 bootstrap 1,000 次 95% CI；空心點 n<5')
    points=[]
    for phase in f.PERIODS:
        for name in RULES:
            m=results['signals']['net'][name][phase]['horizons']['20']
            points.append((phase,name,m))
    vals=[v*100 for _,_,m in points for v in [m['matchedExcess'],*m['matchedExcessCI95']] if v is not None]
    if vals:
        step=max(1,math.ceil((max(0,max(vals))-min(0,min(vals)))/4))
        lower=math.floor(min(0,min(vals))/step)*step;upper=math.ceil(max(0,max(vals))/step)*step
        if lower==upper:upper+=step
        fy=lambda v:320-(v-lower)/(upper-lower)*240
        for v in range(int(lower),int(upper)+1,int(step)):
            c.line(65,fy(v),775,fy(v));c.text(58,fy(v)+4,f'{v:.0f}%',anchor='end',size=10)
        for j,(phase,name,m) in enumerate(points):
            x=80+j*39
            if m['matchedExcess'] is not None:
                a,b=m['matchedExcessCI95'];color=f.COLORS[list(f.PERIODS).index(phase)]
                if a is not None:c.line(x,fy(a*100),x,fy(b*100),color=color,opacity=1)
                c.parts.append(f'<circle cx="{x}" cy="{fy(m["matchedExcess"]*100):.2f}" r="3" fill="{"none" if m["n"]<5 else color}" stroke="{color}"/>')
            c.text(x,342,name,anchor='middle',size=8);c.text(x,356,phase,anchor='middle',size=8);c.text(x,371,f'n={m["n"]}',anchor='middle',size=8)
    else:c.text(65,150,'資料不足，無可用訊號',size=16)
    c.write('04-signal-excess.svg')
    c=f.SVG('淨空名目變動的對稱分解','起訖 Δ名目＝持股市值貢獻＋HR 貢獻；單位：十億元；允許正負淨部位')
    items=list(results['decomposition']['segments'].items());vals=[r[k]/1e9 for _,r in items if r.get('available') for k in ('holdingsContributionTWD','HRContributionTWD')]
    if vals:
        span=max(1,max(abs(v) for v in vals));step=max(1,math.ceil(span/4/10)*10);span=step*4
        fy=lambda v:205-v/span*120
        for j in range(-4,5,2):c.line(65,fy(j*step),760,fy(j*step));c.text(58,fy(j*step)+4,f'{j*step:,.0f}',anchor='end',size=10)
        for j,(name,r) in enumerate(items):
            x=120+j*140;c.text(x,350,name,anchor='middle')
            for k,key in enumerate(('holdingsContributionTWD','HRContributionTWD')):
                if not r.get('available'):continue
                v=r[key]/1e9;color=f.COLORS[k];xx=x-25+k*30;y=fy(v)
                c.parts.append(f'<rect x="{xx}" y="{min(y,205):.2f}" width="22" height="{max(.5,abs(y-205)):.2f}" fill="{color}"/>')
                c.text(xx+11,y-5 if v>=0 else y+14,f'{v:.0f}',anchor='middle',size=9)
        c.text(100,385,'藍：持股市值貢獻',color=f.COLORS[0]);c.text(350,385,'橙：HR 貢獻',color=f.COLORS[1])
    else:c.text(65,160,'資料不足，無可用起訖配對',size=16)
    c.write('05-nominal-decomposition.svg')


def audit_returns(result,data):
    # Independent raw-cache lookup, not f.forward or the prepared daily closes.
    raw={}
    for p in sorted((ROOT/'data/backtest/foreign-futures').glob('TaiwanStockPrice-TAIEX-*.json')):
        payload=json.loads(p.read_text())['response']
        for r in payload['data']:raw[r['date']]=r['close']
    observations=[]
    for name in RULES:
        for phase in f.PERIODS:
            observations.extend(result['signals']['net'][name][phase]['horizons']['20']['observations'])
    observations=sorted({r['date']:r for r in observations}.values(),key=lambda r:r['date'])
    chosen=[observations[j] for j in sorted(set([0,len(observations)//2,len(observations)-1]))] if observations else []
    audit=[]
    for row in chosen:
        a,b=raw[row['entryDate']],raw[row['exitDate']];calculated=(b-a)/a
        assert math.isclose(calculated,row['return'],rel_tol=1e-12,abs_tol=1e-12)
        audit.append({**row,'rawEntryClose':a,'rawExitClose':b,'independentReturn':calculated,'passed':True})
    return {'requested':3,'checked':len(audit),'sufficient':len(audit)==3,'observations':audit}


def analyze(source):
    snaps=snapshots();data=align(source['daily'],snaps);cooled,eligible=signals(data)
    events={'10pct':source['C']['zigzag']['10pct']}
    result={'schemaVersion':1,'asOf':source['asOf'],'indexRange':[data[0]['date'],data[-1]['date']],
        'snapshotRange':[snaps[0]['date'],snaps[-1]['date']] if snaps else None,'snapshotCount':len(snaps),
        'requestedSnapshotCount':len(set(targets(data))),
        'networkInterruptions':[json.loads(p.read_text()) for p in sorted(OUT.glob('network-interruption-*.json'))],
        'networkStop':json.loads((OUT/'network-stop.json').read_text()) if (OUT/'network-stop.json').exists() else None,
        'predeclaredSpecification':__doc__,'eligibleDates':{v:{phase:sum(f.in_period(data,i,phase) for i in eligible[v]) for phase in f.PERIODS} for v in VERSIONS},
        'parameters':{'ruleCount':6,'positionVersions':3,'totalSignalCombinations':18,'rankBins':4,'rankWindow':250,'cooldown':20,'maxSnapshotAgeSessions':10,'bootstrap':1000},
        'method':{'entry':'t+1 close, exit t+1+h close; phase-crossing outcomes purged',
                  'availability':'Assume MI_QFIIS for date t available after close t before t+1 close; archival release timestamps not supplied. No use of future snapshots.',
                  'inputFreeze':'Index/futures daily source and each valuation date price map are frozen on first read under this task cache; concurrent wide-market backfills cannot revise cached results.',
                  'denominator':'Foreign ordinary-share value, same-day holdings shares times unadjusted close; weekly snapshots including month ends carried forward max 10 trading sessions. ETFs reported separately.',
                  'percentile':'250-session inclusive window midrank, including current t only; requires all 250 daily observations',
                  'baselines':'Within each phase, every daily index observation is the full-sample primary baseline; same-HR-availability baseline is also supplied separately. Matched baseline weights 0-5/5-10/10-20/>20 drawdown buckets by signal counts. Joint calendar-month resampling via imported original implementation.',
                  'selection':'P1->P2 is chronological OOS. P2->P1 is reverse holdout diagnostic, not a historically deployable OOS test. Six frozen candidate rules per position version, maximize 20d matched excess with n>=5; no threshold search.',
                  'decomposition':'Exact 2021-01-19 anchor is used only for decomposition, not as an extra signal-series update. Symmetric exact Shapley: dV*(HR0+HR1)/2 + dHR*(V0+V1)/2; multiplicative factors also provided. Signed net nominal may cross zero.',
                  'ordinaryUniverse':'4 numeric digits excluding 00 and 91xx TDR; other securities separate; never infer historical constituents from present list.',
                  'H2':'H2_5 and H2_20 are the two predeclared pullback lookbacks, reported separately; not selected using test-period scores.'},
        'limitations':['MI_QFIIS includes foreign and mainland investors; this scope need not exactly match TAIFEX foreign positions.',
                      'TSMC ADR corresponding local shares may be included in foreign custody; not separable here; avoid double-counting ADR equity.',
                      'Foreign options not delta-adjusted or included; HR is not total economic hedge exposure.',
                      'OTC holdings not included though futures can hedge them.',
                      'Portfolio beta differs from TAIEX; face-value HR is not beta-adjusted.',
                      'Unadjusted closes and share capital changes are contemporaneous valuations, not total-return ownership flows; regressions are descriptive.',
                      'Missing same-day closes exclude those securities from BOTH numerator and denominator. Count coverage does not bound market-value error.',
                      'ETF universe by 00 prefix; pre-existing wide archive stores only ordinary stocks, so ETF price history may be sparse.',
                      'Repeated weekly denominators cause mechanical daily HR movements with TAIEX; 250 daily ranks are not 250 independent holdings observations.',
                      'Bootstrap does not adjust for multiple comparisons or serial dependence across months; sparse events have imprecise intervals.'],
        'snapshots':snaps,'daily':data,'signals':{},'rankBins':{},'regression':regressions(data),'officialCrosscheck':crosscheck(snaps)}
    for version in VERSIONS:
        print('evaluate',version,'eligible',len(eligible[version]),flush=True)
        result['signals'][version]={name:{phase:evaluate(data,indices,phase,events,version+name,eligible[version]) for phase in f.PERIODS} for name,indices in cooled[version].items()}
        result['rankBins'][version]={}
        for b,(lo,hi) in enumerate([(0,50),(50,80),(80,90),(90,100.01)]):
            indices=cooldown([i for i in eligible[version] if lo<=data[i]['rank_'+version]<hi])
            result['rankBins'][version][f'{lo}-{min(hi,100)}']={phase:evaluate(data,indices,phase,events,version+'bin'+str(b),eligible[version]) for phase in f.PERIODS}
    result['holdout']={}
    for version in VERSIONS:
        result['holdout'][version]={}
        for train,test in [('P1','P2'),('P2','P1')]:
            candidates=[(name,result['signals'][version][name][train]['horizons']['20']) for name in RULES]
            valid=[(name,m) for name,m in candidates if m['n']>=5 and m['matchedExcess'] is not None]
            selected=max(valid,key=lambda pair:pair[1]['matchedExcess'])[0] if valid else None
            result['holdout'][version][train+'->'+test]={'selected':selected,'candidateCount':6,'train':train,'test':test,
                'trainingScores':{name:{k:m[k] for k in ('n','matchedExcess','matchedExcessCI95')} for name,m in candidates},
                'testMetrics':result['signals'][version][selected][test] if selected else None,
                'reason':None if selected else 'No candidate has at least five training 20d outcomes'}
    available=[r for r in data if r['foreignValue']]
    start=next((dict(r) for r in data if r['date']=='2021-01-19'),None)
    anchor=next((s for s in snaps if s['date']=='2021-01-19'),None)
    if start is not None and anchor is not None:
        start['foreignValue']=anchor['classes']['ordinary']['foreignValue']
        start['holdingsDate']=anchor['date']
    else:start=None
    latest=data[-1] if data[-1]['foreignValue'] else None
    segments={};previous=None
    for label,(lo,hi) in {'P1':f.PERIODS['P1'],**{str(y):(f'{y}-01-01',f'{y}-12-31') for y in range(2023,2027)}}.items():
        sample=[r for r in available if lo<=r['date']<=hi]
        segments[label]=decomposition(data,previous or (sample[0] if sample else None),sample[-1] if sample else None)
        if sample:previous=sample[-1]
    result['decomposition']={'2021-01-19_to_latest':decomposition(data,start,latest),'segments':segments}
    result['mcapComparison']={phase:{'n':len(rows),'meanActualOverOldMinus1':f.avg([r['actualMcap']/r['mcap']-1 for r in rows]),'latest':{'date':rows[-1]['date'],'snapshotDate':rows[-1]['holdingsDate'],'actual':rows[-1]['actualMcap'],'old':rows[-1]['mcap'],'ratio':rows[-1]['actualMcap']/rows[-1]['mcap']} if rows else None} for phase,(lo,hi) in f.PERIODS.items() for rows in [[r for r in available if lo<=r['date']<=hi]]}
    result['coverage']={kind:{'snapshotCount':len(snaps),'minCountCoverage':min((r['classes'][kind]['priceCountCoverage'] for r in snaps if r['classes'][kind]['priceCountCoverage'] is not None),default=None),'latest':snaps[-1]['classes'][kind] if snaps else None} for kind in ('ordinary','ETF','other')}
    result['validation']={'returnAudit':audit_returns(result,data),'noFutureSnapshots':all(r['holdingsDate'] is None or r['holdingsDate']<=r['date'] for r in data),
        'cooldown':all(all(b-a>=20 for a,b in zip(v,v[1:])) for rules in cooled.values() for v in rules.values()),
        'rawSourceSHA256':hashlib.sha256((OUT/'futures-input.json').read_bytes()).hexdigest()}
    assert result['validation']['noFutureSnapshots'] and result['validation']['cooldown']
    charts(data,snaps,result)
    result['validation']['svgXMLParsed']=len([ET.parse(p) for p in CHARTS.glob('*.svg')])
    dump(OUT/'results.json',result)
    write_summary(result)
    print('Saved',OUT/'results.json',flush=True)


def write_summary(result):
    fmt=lambda x: 'NA' if x is None else f'{x*100:.2f}%'
    lines=['# 外資持股與避險比率：數字交付',f"指數：{result['indexRange']}；持股：{result['snapshotRange']}；快照 {result['snapshotCount']}/{result['requestedSnapshotCount']}。",
           '以下報酬皆 t+1 收盤進場，20 交易日持有；* 表示 n<5；完整 5/10/20/60 日均數、中位數、勝率及 CI 見 results.json。',
           '|階段|TX 淨空規則|n|平均|中位數|勝率|全期超額|同回撤超額 [95% CI]|20日MAE均值|再跌5%|低點捕捉|',
           '|---|---|---:|---:|---:|---:|---:|---|---:|---:|---:|']
    for phase in f.PERIODS:
        for name in RULES:
            e=result['signals']['net'][name][phase];m=e['horizons']['20'];a=e['mae20'];t=e['timing']['10pct'];ci=m['matchedExcessCI95']
            lines.append(f"|{phase}|{name}|{m['n']}{'*' if m['n']<5 else ''}|{fmt(m['mean'])}|{fmt(m['median'])}|{fmt(m['winRate'])}|{fmt(m['allExcess'])}|{fmt(m['matchedExcess'])} [{fmt(ci[0])}, {fmt(ci[1])}]|{fmt(a['mean'])}|{fmt(a['falseSignalRateFurtherDrop5pct'])}|{t['caughtWithin10']}/{t['confirmedLows']}|")
    lines+=['','|階段|週變動回歸 n|斜率|R²|','|---|---:|---:|---:|']
    for phase in [*f.PERIODS,*map(str,range(2023,2027))]:
        entry=result['regression'][phase]
        m=entry['weeklyChanges'];lines.append(f"|{phase}|{m['n']}{'*' if m['n']<5 else ''}|{m['slope']:.6f}|{m['r2']:.6f}|" if m['slope'] is not None else f"|{phase}|{m['n']}*|NA|NA|")
    lines+=['','|TX淨空選擇方向|規則|測試n|測試同回撤超額|','|---|---|---:|---:|']
    for direction in ('P1->P2','P2->P1'):
        r=result['holdout']['net'][direction]
        m=r['testMetrics']['horizons']['20'] if r['testMetrics'] else None
        lines.append(f"|{direction}|{r['selected'] or '資料不足'}|{m['n'] if m else 0}|{fmt(m['matchedExcess']) if m else 'NA'}|")
    lines+=['','|階段|HR百分位桶（TX淨空）|20日n|20日平均|同回撤超額 [95% CI]|','|---|---|---:|---:|---|']
    for phase in f.PERIODS:
        for label in sorted(result['rankBins']['net'],key=lambda key:float(key.split('-')[0])):
            values=result['rankBins']['net'][label]
            m=values[phase]['horizons']['20'];ci=m['matchedExcessCI95']
            lines.append(f"|{phase}|{label}|{m['n']}{'*' if m['n']<5 else ''}|{fmt(m['mean'])}|{fmt(m['matchedExcess'])} [{fmt(ci[0])}, {fmt(ci[1])}]|")
    lines+=['','|區間|淨空名目變動（億元）|持股市值貢獻（億元）|HR貢獻（億元）|','|---|---:|---:|---:|']
    for label in ['P1',*map(str,range(2023,2027))]:
        r=result['decomposition']['segments'][label]
        if r.get('available'):
            lines.append(f"|{label}|{r['nominalChange']/1e8:,.2f}|{r['holdingsContributionTWD']/1e8:,.2f}|{r['HRContributionTWD']/1e8:,.2f}|")
    d=result['decomposition']['2021-01-19_to_latest']
    if d.get('available'):
        lines.append(f"2021-01-19→最新：淨空名目 {d['nominalMultiple']:.4f}倍 = 持股市值 {d['holdingsMultiple']:.4f}倍 × HR {d['HRMultiple']:.4f}倍。對稱分解增加額：持股 {d['holdingsContributionTWD']/1e8:,.2f}億元（{fmt(d['holdingsShareOfChange'])}）、HR {d['HRContributionTWD']/1e8:,.2f}億元（{fmt(d['HRShareOfChange'])}）。")
    else:lines.append('2021-01-19→最新分解：資料不足。')
    lines+=['','參數：6 規則 × 3 部位版本＝18 組；4 個固定 HR 分桶；未搜尋其他門檻。反向 P2→P1 僅為反向留置診斷。',
            '快取停止狀態：'+json.dumps(result['networkStop'],ensure_ascii=False,sort_keys=True)+'；曾中斷 '+str(len(result['networkInterruptions']))+' 次。',
            '資料與假設：週持股市值前值填補最多10交易日；至少250連續有效HR；普通股價格筆數覆蓋≥95%；缺價排除；MI_QFIIS假設當日晚間可得，沒有歷史發布時間戳。',
            '限制：TSMC ADR對應持股無法分離；選擇權delta未計；上櫃未含；未調整Beta；無成本、無股息；未還原價格搭配當日發行股數估值。',
            'ETF普通股分開，ETF缺價期間數字僅涵蓋可定價部分；官方交叉驗證與前報固定比例估算差距見JSON。',
            '驗證：'+json.dumps(result['validation'],ensure_ascii=False,sort_keys=True),
            '檔案：scripts/research-foreign-hedge-ratio.py；data/backtest/foreign-hedge/results.json；research/factor-lab/charts/2026-11-06-foreign-hedge-ratio/。']
    (OUT/'summary.md').write_text('\n'.join(lines)+'\n')


def main():
    ap=argparse.ArgumentParser();ap.add_argument('--fetch-only',action='store_true');ap.add_argument('--offline',action='store_true');ap.add_argument('--resume-transient',action='store_true',help='Resume a timeout checkpoint only; never overrides HTTP 403/429');args=ap.parse_args()
    OUT.mkdir(parents=True,exist_ok=True);CHARTS.mkdir(parents=True,exist_ok=True)
    frozen=OUT/'futures-input.json'
    if not frozen.exists():frozen.write_bytes(BASE.read_bytes())
    source=json.loads(frozen.read_text())
    stop=OUT/'network-stop.json'
    if args.resume_transient and stop.exists():
        interruption=json.loads(stop.read_text())
        if interruption.get('status') in (403,429):
            raise SystemExit('HTTP 403/429 stop remains in force; using --offline is required.')
        if 'timed out' not in interruption.get('error',''):
            raise SystemExit('Only a timeout checkpoint can be resumed with this flag.')
        archive=OUT/f'network-interruption-{len(list(OUT.glob("network-interruption-*.json")))+1}.json'
        stop.rename(archive)
    if not args.offline: acquire(source['daily'])
    if not args.fetch_only: analyze(source)


if __name__=='__main__':main()
