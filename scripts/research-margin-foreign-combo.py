#!/usr/bin/env python3
"""Frozen task C protocol; stdlib only, no network and no production writes.

PREDECLARED RULES (10 total; zero additional fitted numeric thresholds): all
components require drawdown250 >= .08 at their occurrence AND signal day.
M1: margin[t]/margin[t-5]-1 <= -.05; M2: 10-day <= -.10;
F1: existing zDnet5 >= 1.5 (250 inclusive trailing observations, population SD).
C1: M1 and F1 observed within 5 trading sessions, either order; emit only when
one component is true today. C2: M2/F1 within 10, same completion convention.
C3: M2 today, two consecutive daily margin increases, F1 today (literal AND).
V1/V2: maintenance series v2 first crossing <=150/140 from above, previous
market session MUST have a valid value; no synthetic crossing after a gap.
C4: V1/F1 within 10 sessions, either order, at a component occurrence.
C5: V2 and M2 same day. Each rule independently has >=20-session spacing.
2x2 uses M2 and F1 daily states, shows both all eligible days and independently
cooled cells. Parameters never optimized; OOS selects one of the same ten rules
by training 20d matched excess (n>=5), then tests unchanged, in both directions.
All completed outcome windows must remain within their own evaluation phase.
Initial run freezes CURRENT input bytes in this task's directory; subsequent
runs use the frozen input snapshot. --refresh-inputs explicitly replaces it.
No conclusions are generated. Rates/returns are decimal, margin is TWD.
"""
import argparse
from bisect import bisect_left
import hashlib
import importlib.util
import json
import math
import random
import statistics as st
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from html import escape
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'data/backtest/margin-foreign-combo'
CHARTS = ROOT / 'research/factor-lab/charts/2026-11-06-margin-foreign-combo'
SOURCES = ['data/backtest/foreign-futures/results.json',
           'data/backtest/taiex/margin-2016.json', 'data/backtest/taiex/margin-2021.json',
           'data/backtest/taiex/margin-2026.json', 'data/margin-history.json',
           'data/backtest/margin-maintenance/series.json']
PRICE_SOURCES = [f'data/backtest/foreign-futures/TaiwanStockPrice-TAIEX-{year}.json' for year in range(2018,2027)]
SOURCES += PRICE_SOURCES
NAMES = ['M1','M2','F1','C1','C2','C3','V1','V2','C4','C5']
PHASES = {'P1':('2018-06-05','2022-12-30'), 'P2':('2023-01-03','9999'),
          'P2b':('2024-01-01','9999')}
H = (5,10,20,60)
BOOT = 1000
spec = importlib.util.spec_from_file_location('foreign_base', ROOT / 'scripts/research-foreign-futures-short.py')
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)


def dump(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False)+'\n')


def freeze(refresh):
    p = OUT / 'input-snapshot.json'
    if refresh or not p.exists():
        # Read all live sources now; no assumptions about progress of V2 backfill.
        content = {name:(ROOT/name).read_text() for name in SOURCES}
        dump(p, {'sha256':{k:hashlib.sha256(v.encode()).hexdigest() for k,v in content.items()},
                 'inputs':{k:json.loads(v) for k,v in content.items()}})
    return json.loads(p.read_text())


def cool(indices):
    out=[]
    for i in sorted(indices):
        if not out or i-out[-1]>=20:
            out.append(i)
    return out


def prepare(snapshot):
    inp=snapshot['inputs']
    original=inp[SOURCES[0]]
    data=original['daily']
    margins={}
    for path in SOURCES[1:4]:
        rows=inp[path]
        if isinstance(rows,dict): rows=rows['data']
        margins.update({r['date']:r['TodayBalance'] for r in rows if r['name']=='MarginPurchaseMoney'})
    overlaps=[]
    for r in inp[SOURCES[4]]:
        amount=r.get('marginAmount')
        if amount is None: continue
        value=amount*1e8
        if r['date'] in margins:
            delta=value-margins[r['date']]
            overlaps.append({'date':r['date'],'rawTWD':margins[r['date']], 'historyTWD':value,
                             'differenceTWD':delta, 'relativeDifference':delta/margins[r['date']]})
        else: margins[r['date']]=value
    assert overlaps and max(abs(r['relativeDifference']) for r in overlaps)<.001, 'Unit/source mismatch'
    v2={r['date']:r for r in inp[SOURCES[5]] if r.get('v2') is not None}
    margin_dates=sorted(margins)
    for i,r in enumerate(data):
        r['margin']=margins.get(r['date'])
        r['maintenanceV2']=v2.get(r['date'],{}).get('v2')
        for lag in (5,10):
            pos=bisect_left(margin_dates,r['date'])
            window=[margins[d] for d in margin_dates[max(0,pos-lag):pos+1]]
            contiguous=all(x['date'] in margins for x in data[max(0,i-lag):i+1])
            r[f'marginReturn{lag}']=window[-1]/window[0]-1 if pos>=lag and contiguous and all(x and x>0 for x in window) else None
        r['marginUp2']=(i>=2 and all(data[j]['margin'] is not None for j in range(i-2,i+1))
                           and data[i]['margin']>data[i-1]['margin']>data[i-2]['margin'])
    assert all(r['margin'] is not None for r in data), 'Full margin coverage required'
    # Independently verify the reused z-score definition for every available day.
    max_z_error=0.
    for i,r in enumerate(data):
        if r['zDnet5'] is not None:
            vals=[data[j]['net']-data[j-5]['net'] for j in range(i-249,i+1)]
            z=((r['net']-data[i-5]['net'])-st.mean(vals))/st.pstdev(vals)
            max_z_error=max(max_z_error,abs(z-r['zDnet5']))
    assert max_z_error<1e-10
    available={n:[] for n in NAMES}
    flags={n:[] for n in NAMES}
    valid={n:set() for n in NAMES}
    for i,r in enumerate(data):
        m1=r['marginReturn5'] is not None
        m2=r['marginReturn10'] is not None
        f=r['zDnet5'] is not None
        # Combo windows require a complete observation window; missing V2 never
        # becomes a zero. V-only comparisons have a separate complete-case base.
        v=(i>0 and r['maintenanceV2'] is not None and data[i-1]['maintenanceV2'] is not None)
        vf=v and f
        eligibility={'M1':m1,'M2':m2,'F1':f,'C1':m1 and f and i>=5 and data[i-5]['zDnet5'] is not None,
                     'C2':m2 and f and i>=10 and data[i-10]['zDnet5'] is not None,
                     'C3':m2 and f,'V1':v,'V2':v,'C4':vf,'C5':v and m2}
        for n,b in eligibility.items():
            if b: valid[n].add(i)
        dd=r['drawdown250']>=.08
        current={'M1':m1 and r['marginReturn5']<=-.05,'M2':m2 and r['marginReturn10']<=-.10,
                 'F1':f and r['zDnet5']>=1.5,
                 'V1':v and r['maintenanceV2']<=150<data[i-1]['maintenanceV2'],
                 'V2':v and r['maintenanceV2']<=140<data[i-1]['maintenanceV2']}
        for n,b in current.items(): flags[n].append(bool(dd and b))
        def recent(n,w): return any(flags[n][max(0,i-w):i+1])
        combos={'C1':(current['M1'] or current['F1']) and recent('M1',5) and recent('F1',5),
                'C2':(current['M2'] or current['F1']) and recent('M2',10) and recent('F1',10),
                'C3':current['M2'] and r['marginUp2'] and current['F1'],
                'C4':(current['V1'] or current['F1']) and recent('V1',10) and recent('F1',10),
                'C5':current['V2'] and current['M2']}
        for n,b in combos.items(): flags[n].append(bool(dd and b))
        for n in NAMES:
            if i in valid[n]: available[n].append(r['date'])
    raw={n:[i for i,b in enumerate(flags[n]) if b and i in valid[n]] for n in NAMES}
    cooled={n:cool(v) for n,v in raw.items()}
    return data,original['C']['zigzag']['10pct'],raw,cooled,valid,{
        'marginOverlapCheck':{'n':len(overlaps),'maxAbsRelativeDifference':max(abs(r['relativeDifference']) for r in overlaps),
                              'maxAbsDifferenceTWD':max(abs(r['differenceTWD']) for r in overlaps),
                              'unitConversion':'margin-history marginAmount (1e8 TWD) multiplied by 1e8; raw TodayBalance is TWD; raw has priority',
                              'examples':overlaps[:3]},
        'maxRecomputedZError':max_z_error,
        'validSignalInputDates':available,
        'maintenanceRawValidCount':len(v2),
        'maintenanceRawRange':[min(v2),max(v2)] if v2 else [],
        'maintenanceQuality':[{k:r.get(k) for k in ('date','coverage','sameDayCoverage','stale','missing','source')}
                              for r in v2.values()]}


def period(data,i,phase,h=0):
    lo,hi=PHASES[phase]
    return i+1+h<len(data) and lo<=data[i]['date'] and data[i+1+h]['date']<=hi


def evaluate(data,indices,valid,phase,events,key):
    chosen=[i for i in indices if PHASES[phase][0]<=data[i]['date']<=PHASES[phase][1]]
    out={'signalCount':len(chosen),'smallSample':len(chosen)<5,'signalDates':[data[i]['date'] for i in chosen], 'horizons':{}}
    for h in H:
        benchmark=[i for i in sorted(valid) if period(data,i,phase,h)]
        selected=[i for i in chosen if i in valid and period(data,i,phase,h)]
        stats=base.summary([base.forward(data,i,h) for i in selected])
        out['horizons'][str(h)]={**stats,'smallSample':len(selected)<5,
            **base.excess_bootstrap(data,selected,benchmark,h,key+phase+str(h)),
            'observations':[{'date':data[i]['date'],'entryDate':data[i+1]['date'],'exitDate':data[i+1+h]['date'],
                             'return':base.forward(data,i,h),'ddBucket':data[i]['ddBucket']} for i in selected]}
    idx=[i for i in chosen if period(data,i,phase,20)]
    maes=[min(0.,min(r['low'] for r in data[i+2:i+22])/data[i+1]['close']-1) for i in idx]
    lows=[e['lowIndex'] for e in events if not e['ongoing'] and phase in e['phase']]
    eligible_lows=[low for low in lows if any(j in valid and PHASES[phase][0]<=data[j]['date']<=PHASES[phase][1] for j in range(max(0,low-10),min(len(data),low+11)))]
    caught=sum(any(abs(i-low)<=10 for i in chosen) for low in lows)
    out['mae20']={**base.summary(maes),'smallSample':len(maes)<5,'worst':min(maes) if maes else None,
                  'falseSignalRateFurtherDrop5pct':sum(x<=-.05 for x in maes)/len(maes) if maes else None}
    out['zigzag10pct']={'confirmedLowDates':[data[i]['date'] for i in lows],
                       'confirmedLows':len(lows),'eligibleLowWindowDates':[data[i]['date'] for i in eligible_lows],
                       'eligibleLowWindows':len(eligible_lows),'captureRateWithinCoverage':caught/len(eligible_lows) if eligible_lows else None,'caughtWithin10':caught,
                       'captureRate':caught/len(lows) if lows else None,
                       'smallSample':len(lows)<5}
    return out


def increment(data,a,b,valid,phase,h,key):
    """Joint month resampling: (mean C - matched C) - (mean single - matched single).
    All three samples share common complete-case eligibility and phase censoring.
    """
    eligible={i for i in valid if period(data,i,phase,h)}
    a=[i for i in a if i in eligible]; b=[i for i in b if i in eligible]
    groups=defaultdict(lambda:[[0.,0] for _ in range(12)])
    for group,indices in enumerate((sorted(eligible),a,b)):
        for i in indices:
            cell=groups[data[i]['date'][:7]][group*4+data[i]['ddBucket']]
            cell[0]+=base.forward(data,i,h);cell[1]+=1
    months=list(groups.values())
    def calc(sums,counts):
        ex=[]
        for offset in (4,8):
            n=sum(counts[offset:offset+4])
            if not n or any(counts[offset+k] and not counts[k] for k in range(4)): return None
            ex.append(sum(sums[offset:offset+4])/n-sum(counts[offset+k]*(sums[k]/counts[k] if counts[k] else 0) for k in range(4))/n)
        return ex[0]-ex[1]
    point=calc([sum(m[k][0] for m in months) for k in range(12)], [sum(m[k][1] for m in months) for k in range(12)])
    draws=[];rng=base.rng(key)
    if a and b:
        for _ in range(BOOT):
            sample=rng.choices(months,k=len(months))
            v=calc([sum(m[k][0] for m in sample) for k in range(12)], [sum(m[k][1] for m in sample) for k in range(12)])
            if v is not None:draws.append(v)
    return {'comboN':len(a),'singleN':len(b),'smallSample':min(len(a),len(b))<5,
            'matchedExcessDifference':point,'ci95':base.ci(draws),'bootstrapValidDraws':len(draws),'baselineN':len(eligible)}


def event_table(data,events,raw,cooled):
    rows=[]
    for e in events:
        low=e['lowIndex']; start=max(0,low-20); window=range(start,low+1)
        values=[(data[j]['margin']/data[k]['margin']-1,k,j) for j in window for k in range(start,j+1)]
        change,k,j=min(values)
        rows.append({'peakDate':e['peakDate'],'lowDate':e['lowDate'],'ongoing':e['ongoing'],
                     'windowStart':data[start]['date'],'windowEnd':data[low]['date'],
                     'marginMaxPeakToTroughDrop':change,'marginPeakDate':data[k]['date'],'marginTroughDate':data[j]['date'],
                     'marginMax5dDrop':min((data[t]['marginReturn5'] for t in window if data[t]['marginReturn5'] is not None),default=None),
                     'marginMax10dDrop':min((data[t]['marginReturn10'] for t in window if data[t]['marginReturn10'] is not None),default=None),
                     'foreignNetChangeContracts':data[low]['net']-data[start]['net'],
                     **{n:{'triggeredRaw':any(t in raw[n] for t in window),'triggeredCooled':any(t in cooled[n] for t in window),
                           'rawDates':[data[t]['date'] for t in raw[n] if start<=t<=low]} for n in ('C1','C2')}})
    return rows


class SVG:
    def __init__(self,title,subtitle):
        self.parts=['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 820 420" fill="currentColor" font-family="system-ui, sans-serif" font-size="12">']
        self.text(410,25,title,'middle',16); self.text(410,46,subtitle,'middle',10)
    def text(self,x,y,t,anchor='start',size=11):
        self.parts.append(f'<text x="{x:.2f}" y="{y:.2f}" text-anchor="{anchor}" font-size="{size}">{escape(str(t))}</text>')
    def line(self,x,y,u,v,opacity=.25):
        self.parts.append(f'<line x1="{x:.2f}" y1="{y:.2f}" x2="{u:.2f}" y2="{v:.2f}" stroke="currentColor" opacity="{opacity}"/>')
    def dot(self,x,y,color,hollow=False):
        self.parts.append(f'<circle cx="{x:.2f}" cy="{y:.2f}" r="4" fill="{"none" if hollow else color}" stroke="{color}"/>')
    def write(self,name):
        self.parts.append('</svg>');p=CHARTS/name;p.write_text(''.join(self.parts));ET.parse(p)


def charts(result):
    colors={'P1':'#2f7fd8','P2':'#d38428','P2b':'#189b8e'}
    for h in (20,60):
        vals=[result['signals'][n][p]['horizons'][str(h)] for n in NAMES for p in PHASES]
        numbers=[x for v in vals for x in ([v['matchedExcess']]+(v['matchedExcessCI95'] or [])) if x is not None]
        maximum=max((abs(x)*100 for x in numbers),default=5)
        step=next((v for v in (1,2,5,10,20,50,100,200,500,1000) if maximum/v<=3),1000)
        bound=max(step,math.ceil(maximum/step)*step)
        s=SVG(f'融資與外資訊號：{h} 日同回撤超額', 't+1 收盤進場；月區塊 bootstrap 95% CI；空心 n<5；缺值不繪；無交易成本')
        y=lambda v:205-v*100/bound*120
        for tick in range(-bound,bound+1,step):
            s.line(60,y(tick/100),790,y(tick/100));s.text(52,y(tick/100)+4,f'{tick}%', 'end',10)
        for a,n in enumerate(NAMES):
            x=92+a*73;s.text(x,352,n,'middle')
            for b,p in enumerate(PHASES):
                v=result['signals'][n][p]['horizons'][str(h)]; xx=x+(b-1)*16
                if v['matchedExcess'] is None:continue
                ci=v['matchedExcessCI95']
                if ci:s.line(xx,y(ci[0]),xx,y(ci[1]),.65)
                s.dot(xx,y(v['matchedExcess']),colors[p],v['n']<5)
                s.text(xx,370+b*11,v['n'],'middle',9)
        s.text(65,410,'P1 藍／P2 橙／P2b 綠；下方三列為各期完成樣本 n；V 類只用可觀測日期。',size=10)
        s.write(f'0{1 if h==20 else 2}-matched-excess-{h}.svg')
    s=SVG('合併訊號的增量差異','P2；20 日；合併減單因子之同回撤超額；共同可觀測樣本；月區塊 95% CI')
    items=[(k,v['P2']['20']) for k,v in result['incremental'].items()]
    ns=[x for _,v in items for x in ([v['matchedExcessDifference']]+(v['ci95'] or [])) if x is not None]
    maximum=max((abs(x)*100 for x in ns),default=5)
    step=next((v for v in (1,2,5,10,20,50,100,200,500,1000) if maximum/v<=3),1000)
    bound=max(step,math.ceil(maximum/step)*step)
    x=lambda v:480+v*100/bound*250
    for tick in range(-bound,bound+1,step):
        s.line(x(tick/100),70,x(tick/100),355);s.text(x(tick/100),378,f'{tick}%','middle')
    for j,(key,v) in enumerate(items):
        yy=85+j*25;s.text(30,yy+4,f"{key} ({v['comboN']}/{v['singleN']})",size=10)
        if v['matchedExcessDifference'] is not None:
            if v['ci95']:s.line(x(v['ci95'][0]),yy,x(v['ci95'][1]),yy,.7)
            s.dot(x(v['matchedExcessDifference']),yy,'#2f7fd8',v['smallSample'])
        else:s.text(475,yy+4,'無完成樣本',size=10)
    s.write('03-incremental.svg')
    s=SVG('融資出清與外資回補：二乘二樣本','P2；每格獨立冷卻 20 日；回撤至少 8%；數字為平均報酬與完成樣本數')
    for j,(k,v) in enumerate(result['twoByTwo']['P2']['cooled'].items()):
        yy=105+j*70;s.text(50,yy,k,size=13)
        for col,h in enumerate((20,60)):
            d=v['horizons'][str(h)]; val='無資料' if d['mean'] is None else f"{d['mean']*100:.2f}%"
            s.text(350+col*220,yy,f"{h} 日 {val}  n={d['n']}"+(' *' if d['n']<5 else ''),size=13)
    s.text(50,405,'M2：10 日融資減少至少 10%；F1：回補 z≥1.5；* n<5。',size=11)
    s.write('04-two-by-two.svg')
    s=SVG('低點前二十交易日：融資最大減幅','10% zigzag；窗口內融資高至低；末段為進行中；C1/C2 列原始觸發旗標')
    for j,e in enumerate(result['events']):
        yy=80+j*29;s.text(25,yy,e['lowDate']+(' 進行中' if e['ongoing'] else ''),size=10)
        d=-e['marginMaxPeakToTroughDrop']*100
        s.line(240,yy-4,240+d*14,yy-4,.7)
        s.text(255+d*14,yy,f"{d:.1f}%  C1:{int(e['C1']['triggeredRaw'])} C2:{int(e['C2']['triggeredRaw'])}",size=10)
    for tick in range(0,31,10):s.text(240+tick*14,400,f'{tick}%','middle')
    s.write('05-zigzag-events.svg')


def report(result):
    def pct(x): return '—' if x is None else f'{x*100:.2f}%'
    def ci(v): return '—' if not v or v[0] is None else '['+', '.join(pct(x) for x in v)+']'
    lines=['# 任務 C：數字與口徑', '',
           f"資料：{' ～ '.join(result['range'])}；固定規格 10 組；數值門檻搜尋 0；bootstrap 1,000 次。", '',
           '報酬未含成本或股息。* 表示 n<5；— 表示沒有可估數值。所有詳細觀測與原始／冷卻訊號日期見 results.json。', '',
           '## 各期訊號', '',
           '|期別|訊號|持有日|n|平均|中位數|勝率|全樣本基準|全樣本超額|95% CI|同回撤基準|同回撤超額|95% CI|',
           '|---|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---|']
    for p in PHASES:
        for n in NAMES:
            for h in H:
                v=result['signals'][n][p]['horizons'][str(h)]
                lines.append(f"|{p}|{n}|{h}|{v['n']}{'*' if v['n']<5 else ''}|{pct(v['mean'])}|{pct(v['median'])}|{pct(v['winRate'])}|{pct(v['allBaseline'])}|{pct(v['allExcess'])}|{ci(v['allExcessCI95'])}|{pct(v['matchedDrawdownBaseline'])}|{pct(v['matchedExcess'])}|{ci(v['matchedExcessCI95'])}|")
    lines += ['', '## MAE、假訊號與捕捉率', '', '|期別|訊號|20日 n|平均 MAE|最差 MAE|再跌至少5%|低點捕捉／全部|全部捕捉率|可觀測窗口低點數|可觀測捕捉率|', '|---|---|---:|---:|---:|---:|---|---:|---:|---:|']
    for p in PHASES:
        for n in NAMES:
            v=result['signals'][n][p];m=v['mae20'];z=v['zigzag10pct']
            lines.append(f"|{p}|{n}|{m['n']}{'*' if m['n']<5 else ''}|{pct(m['mean'])}|{pct(m['worst'])}|{pct(m['falseSignalRateFurtherDrop5pct'])}|{z['caughtWithin10']}/{z['confirmedLows']}|{pct(z['captureRate'])}|{z['eligibleLowWindows']}|{pct(z['captureRateWithinCoverage'])}|")
    lines += ['', '## 增量：合併減單因子（共同可觀測樣本）', '', '|期別|對比|持有日|合併 n|單因子 n|同回撤超額差|95% CI|有效抽樣數|', '|---|---|---:|---:|---:|---:|---|---:|']
    for p in PHASES:
        for pair,phases in result['incremental'].items():
            for h in ('20','60'):
                v=phases[p][h]
                lines.append(f"|{p}|{pair}|{h}|{v['comboN']}{'*' if v['comboN']<5 else ''}|{v['singleN']}{'*' if v['singleN']<5 else ''}|{pct(v['matchedExcessDifference'])}|{ci(v['ci95'])}|{v['bootstrapValidDraws']}|")
    lines += ['', '## 二乘二', '', '|期別|樣本|格子|持有日|n|平均|中位數|勝率|', '|---|---|---|---:|---:|---:|---:|---:|']
    for p,phases in result['twoByTwo'].items():
        for mode,cells in phases.items():
            for cell,v in cells.items():
                for h in ('20','60'):
                    a=v['horizons'][h]
                    lines.append(f"|{p}|{mode}|{cell}|{h}|{a['n']}{'*' if a['n']<5 else ''}|{pct(a['mean'])}|{pct(a['median'])}|{pct(a['winRate'])}|")
    lines += ['', '## 雙向樣本外', '', '|方向|訓練選擇|測試20日 n|測試20日同回撤超額|95% CI|測試60日 n|測試60日同回撤超額|95% CI|', '|---|---|---:|---:|---|---:|---:|---|']
    for direction,v in result['outOfSample'].items():
        if v['selected']:
            a=v['test']['horizons']['20'];b=v['test']['horizons']['60']
            lines.append(f"|{direction}|{v['selected']}|{a['n']}|{pct(a['matchedExcess'])}|{ci(a['matchedExcessCI95'])}|{b['n']}|{pct(b['matchedExcess'])}|{ci(b['matchedExcessCI95'])}|")
        else: lines.append(f'|{direction}|無訓練規格達 n≥5|—|—|—|—|—|—|')
    lines += ['', '訓練只在 10 組固定規格中選 20 日同回撤超額最高且 n≥5 者；所有數值門檻保持題定值。反向切分為時間移轉檢驗。', '',
              '## 低點前20交易日事件', '', '|低點|狀態|融資最大峰谷減幅|最大5日減幅|最大10日減幅|外資淨部位變動（口）|C1 原始／冷卻|C2 原始／冷卻|', '|---|---|---:|---:|---:|---:|---|---|']
    for e in result['events']:
        lines.append(f"|{e['lowDate']}|{'進行中' if e['ongoing'] else '已確認'}|{pct(e['marginMaxPeakToTroughDrop'])}|{pct(e['marginMax5dDrop'])}|{pct(e['marginMax10dDrop'])}|{e['foreignNetChangeContracts']}|{int(e['C1']['triggeredRaw'])}/{int(e['C1']['triggeredCooled'])}|{int(e['C2']['triggeredRaw'])}/{int(e['C2']['triggeredCooled'])}|")
    latest=result['latest']
    lines += ['', '## 最新狀態', '', f"{latest['date']}：融資5日變化 {pct(latest['marginReturn5'])}；10日 {pct(latest['marginReturn10'])}；回撤 {pct(latest['drawdown250'])}；V2 {latest['maintenanceV2']:.2f}；zDnet5 {latest['zDnet5']:.4f}。", '', '|訊號|輸入可用|原始亮燈|冷卻後亮燈|', '|---|---|---|---|']
    for n,v in latest['signals'].items(): lines.append(f"|{n}|{v['inputsAvailable']}|{v['rawOn']}|{v['cooledOn']}|")
    q=result['quality'];o=q['marginOverlapCheck']
    lines += ['', '## 資料與假設', '', f"V2 有效值 {q['maintenanceRawValidCount']} 筆，{' ～ '.join(q['maintenanceRawRange'])}（含缺口）。各規格實際可用日期完整列於 results.json 的 quality.validSignalInputDates。", '',
              f"融資重疊核對 {o['n']} 筆；億元乘 1e8；最大相對差 {pct(o['maxAbsRelativeDifference'])}，最大金額差 {o['maxAbsDifferenceTWD']:.0f} 元；主檔優先，後段使用歷史檔，後者有億元小數一位的四捨五入。", '',
              f"z 分數獨立重算最大誤差 {q['maxRecomputedZError']:.3g}。", '']
    lines += ['- '+x for x in result['assumptions']]
    lines += ['', '## 三筆原始收盤驗算', '', '|訊號|訊號日|進場日|原始進場收盤|出場日|原始出場收盤|獨立報酬|', '|---|---|---|---:|---|---:|---:|']
    for v in result['verification']['signalChecks']:
        lines.append(f"|{v['rule']}|{v['date']}|{v['entryDate']}|{v['entryRawClose']}|{v['exitDate']}|{v['exitRawClose']}|{pct(v['independentReturn'])}|")
    (OUT/'tables.md').write_text('\n'.join(lines)+'\n')


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--refresh-inputs',action='store_true');args=parser.parse_args()
    OUT.mkdir(parents=True,exist_ok=True);CHARTS.mkdir(parents=True,exist_ok=True)
    snapshot=freeze(args.refresh_inputs)
    data,events,raw,cooled,valid,quality=prepare(snapshot)
    print(f"Data {data[0]['date']}..{data[-1]['date']}; V2 valid {quality['maintenanceRawValidCount']}",flush=True)
    result={'protocol':__doc__,'inputSha256':snapshot['sha256'],'range':[data[0]['date'],data[-1]['date']],
            'phaseDefinitions':PHASES,'ruleCount':10,'numericThresholdSearchCount':0,'bootstrapReplications':BOOT,
            'assumptions':[
                'Gross index price returns, no costs/dividends; session calendar from foreign-futures daily.',
                'Cooldown requires index distance >=20, global across phase boundaries; raw predicates form combos before independent cooldown.',
                '5/10-day windows use trading-index distance <=5/10 (endpoints included); both component occurrences must have drawdown>=8%.',
                'F1 follows specified z only; no extra positive d5_net constraint. C3 is contemporaneous AND, no unrequested M2 recency window.',
                'V2 first crossing requires adjacent valid market dates; C4 requires adjacent V2 observations on signal day, and a known V1 crossing within 10 sessions; gaps are not filled and may hide crossings.',
                'All-day benchmark per phase uses rule-specific valid input dates, no drawdown filter; bucket matching weights baseline by signal buckets.',
                'Incremental contrasts share intersection valid inputs and phase-purged outcomes; single-factor cooldown is retained before intersection.',
                'MAE uses intraday lows in t+2..t+21 versus entry t+1 close. False signal if MAE<=-5%.',
                'Zigzag is evaluation-only; ongoing lows excluded; report overall capture plus coverage-restricted denominator (at least one eligible signal day within low +/-10).',
                'Month cluster bootstrap jointly resamples signal and baseline calendar months; sparse CI conditional on nonempty resamples; cross-month dependence not modeled.',
                'Frozen snapshot permits exact rerun while external backfill modifies its own sources; refresh explicitly to use new data.'
            ],'quality':quality,'signals':{},'incremental':{},'twoByTwo':{}}
    for name in NAMES:
        print('Evaluate '+name,flush=True)
        result['signals'][name]={p:evaluate(data,cooled[name],valid[name],p,events,name) for p in PHASES}
        result['signals'][name]['rawDates']=[data[i]['date'] for i in raw[name]]
    pairs={'C1':['M1','F1'],'C2':['M2','F1'],'C3':['M2','F1'], 'C4':['V1','F1'],'C5':['V2','M2']}
    for c,ss in pairs.items():
        for single in ss:
            print(f'Increment {c}-{single}',flush=True)
            result['incremental'][f'{c}-{single}']={p:{str(h):increment(data,cooled[c],cooled[single],valid[c]&valid[single],p,h,c+single+p+str(h)) for h in (20,60)} for p in PHASES}
    common=valid['M2']&valid['F1']
    cells={f'M2={m}, F1={f}':[i for i in sorted(common) if data[i]['drawdown250']>=.08 and (i in raw['M2'])==bool(m) and (i in raw['F1'])==bool(f)] for m in (0,1) for f in (0,1)}
    for p in PHASES:
        result['twoByTwo'][p]={mode:{k:evaluate(data,cool(indices) if mode=='cooled' else indices,common,p,events,'cell'+mode+k) for k,indices in cells.items()} for mode in ('daily','cooled')}
    result['outOfSample']={}
    for train,test in [('P1','P2'),('P2','P1')]:
        candidates=[(result['signals'][n][train]['horizons']['20']['matchedExcess'],n) for n in NAMES if result['signals'][n][train]['horizons']['20']['n']>=5]
        ranked=sorted(candidates,key=lambda x:(-x[0],x[1]))
        winner=ranked[0][1] if ranked else None
        result['outOfSample'][train+'->'+test]={'selectionObjective':'maximum training 20d matched excess; n>=5; lexicographic tie break; 10 fixed rules; zero numeric threshold search',
            'trainingRanking':[{'rule':n,'matchedExcess20':v} for v,n in ranked], 'selected':winner,
            'training':result['signals'][winner][train] if winner else None,'test':result['signals'][winner][test] if winner else None,
            'warning':'Reverse split is temporal transport, not prospective validation; entire set is a predefined exploratory family.'}
    result['events']=event_table(data,events,raw,cooled)
    r=data[-1];i=len(data)-1
    result['latest']={k:r[k] for k in ('date','drawdown250','margin','marginReturn5','marginReturn10','marginUp2','maintenanceV2','d5_net','zDnet5')}
    result['latest']['signals']={n:{'inputsAvailable':i in valid[n],'rawOn':i in raw[n],'cooledOn':i in cooled[n]} for n in NAMES}
    # Independent price source: original cached FinMind responses, not daily.
    prices={}
    for path in PRICE_SOURCES:
        response=snapshot['inputs'][path]
        rows=response['response']['data']
        prices.update({r['date']:r['close'] for r in rows})
    result['verification']={'signalChecks':[], 'priceSource':'original FinMind TaiwanStockPrice cached responses',
                            'allDailyClosesMatchRaw':all(prices[r['date']]==r['close'] for r in data)}
    assert result['verification']['allDailyClosesMatchRaw']
    checks=[(n,obs) for n in NAMES for p in ('P1','P2') for obs in result['signals'][n][p]['horizons']['20']['observations']]
    samples=[checks[0],checks[len(checks)//2],checks[-1]] if checks else []
    for n,o in samples:
        recomputed=(prices[o['exitDate']]-prices[o['entryDate']])/prices[o['entryDate']]
        assert abs(recomputed-o['return'])<1e-12
        result['verification']['signalChecks'].append({'rule':n,**o,'entryRawClose':prices[o['entryDate']], 'exitRawClose':prices[o['exitDate']], 'independentReturn':recomputed})
    result['verification']['signalCount']=len(samples)
    for name in NAMES:
        assert all(b-a>=20 for a,b in zip(cooled[name],cooled[name][1:]))
        assert all(data[t]['drawdown250']>=.08 and t in valid[name] for t in cooled[name])
    dump(OUT/'results.json',result)
    charts(result)
    report(result)
    print('Wrote results.json and five XML-validated SVGs',flush=True)


if __name__=='__main__':main()
