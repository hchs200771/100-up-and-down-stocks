import json, urllib.request, urllib.parse, statistics, math, bisect
from datetime import datetime, timezone

SYMBOLS={'taiex':'^TWII','tpex':'^TWOII','sp500':'^GSPC','dji':'^DJI','nasdaq':'^IXIC','sox':'^SOX',
'china_adr':'PGJ','hsi':'^HSI','nikkei':'^N225','kospi':'^KS11','wti':'CL=F','dxy':'DX-Y.NYB','us10y':'^TNX'}
ASIA={'taiex','tpex','nikkei','kospi','hsi'}  # same-day close usable; others strictly before TW date

def fetch(sym):
    url='https://query1.finance.yahoo.com/v8/finance/chart/'+urllib.parse.quote(sym,safe='')+'?interval=1d&range=5y'
    req=urllib.request.Request(url,headers={'User-Agent':'Mozilla/5.0'})
    with urllib.request.urlopen(req,timeout=30) as r: data=json.load(r)
    res=data['chart']['result'][0]; off=res['meta'].get('gmtoffset',0)
    closes=res['indicators']['quote'][0]['close']; out=[]
    for t,c in zip(res['timestamp'],closes):
        if c is None or not math.isfinite(c): continue
        d=datetime.fromtimestamp(t+off,timezone.utc).strftime('%Y-%m-%d')
        out.append((d,float(c)))
    # dedupe keep last
    ded={}
    for d,c in out: ded[d]=c
    return sorted(ded.items())

def fetch_tpex():
    out={}
    for y in range(2021,2027):
        for m in range(1,13):
            if (y,m)<(2021,12) or (y,m)>(2026,12): continue
            url=f'https://www.tpex.org.tw/www/zh-tw/indexInfo/inx?date={y}%2F{m:02d}%2F01&response=json'
            req=urllib.request.Request(url,headers={'User-Agent':'Mozilla/5.0'})
            data=None
            for attempt in range(3):
                try:
                    with urllib.request.urlopen(req,timeout=30) as r: data=json.load(r)
                    break
                except Exception as e:
                    print('tpex month retry',y,m,attempt,e)
            if data is None: continue
            for row in (data.get('tables') or [{}])[0].get('data') or []:
                try:
                    yy,mm,dd=row[0].split('/'); c=float(str(row[4]).replace(',',''))
                    out[f'{(int(yy) if int(yy)>1000 else int(yy)+1911):04d}-{int(mm):02d}-{int(dd):02d}']=c
                except Exception: pass
    return sorted(out.items())

series={}
for k,s in SYMBOLS.items():
    try:
        series[k]=fetch_tpex() if k=='tpex' else fetch(s); print(k,s,len(series[k]),series[k][0][0],series[k][-1][0])
    except Exception as e:
        series[k]=[]; print(k,s,'FAILED',e)

# per-series MA20 fields at each bar
fields={}  # key -> (dates list, list of (above,slope) or None)
for k,rows in series.items():
    dates=[d for d,c in rows]; closes=[c for d,c in rows]; fl=[]
    for i in range(len(closes)):
        if i<24: fl.append(None); continue
        ma=sum(closes[i-19:i+1])/20; prev=sum(closes[i-24:i-4])/20
        slope='up' if ma>prev else 'down' if ma<prev else 'flat'
        fl.append((closes[i]>ma,slope))
    fields[k]=(dates,fl)

EQUITY={'taiex','tpex','sp500','nasdaq','dji','sox','nikkei','kospi','hsi','china_adr'}
MACRO={'us10y','wti','dxy'}
BASE={'taiex':14,'tpex':14,'sp500':6,'nasdaq':6,'dji':6,'sox':6,'nikkei':1,'kospi':1,'hsi':1,'china_adr':1}
SCHEMES={'現行 3/3/1':(3,3,1),'建議 5/1/3':(5,1,3),'保守 4/1/3':(4,1,3),'總經加倍 6/6/2':(6,6,2),'總經歸零 0/0/0':(0,0,0)}

def direction(key,above,slope):
    if key in EQUITY: return 1 if above else -1
    if slope=='down' or not above: return 1
    if above and slope=='up': return -1
    return 0

tw=series['taiex']; tw_dates=[d for d,c in tw]; tw_closes=[c for d,c in tw]
def idx_at(key,date):
    dates,fl=fields[key]
    if not dates: return None
    if key in ASIA: i=bisect.bisect_right(dates,date)-1
    else: i=bisect.bisect_left(dates,date)-1
    if i<0 or fl[i] is None: return None
    # staleness: >14 calendar days -> missing
    if (datetime.strptime(date,'%Y-%m-%d')-datetime.strptime(dates[i],'%Y-%m-%d')).days>14: return None
    return fl[i]

records=[]  # date, dirs dict, above dict, fwd5, fwd20
for i,date in enumerate(tw_dates):
    if i+20>=len(tw_dates): break
    dirs={}; aboves={}
    for k in SYMBOLS:
        f=idx_at(k,date)
        if f is None: continue
        aboves[k]=f[0]; dirs[k]=direction(k,f[0],f[1])
    if 'taiex' not in dirs or len(dirs)<10: continue
    records.append({'date':date,'dirs':dirs,'above':aboves,
        'fwd5':(tw_closes[i+5]/tw_closes[i]-1)*100,
        'fwd20':(tw_closes[i+20]/tw_closes[i]-1)*100})
print('records',len(records),records[0]['date'],records[-1]['date'])
print('tpex available days',sum(1 for r in records if 'tpex' in r['dirs']))

def score(r,macro):
    w=dict(BASE); w['us10y'],w['wti'],w['dxy']=macro
    avail=sum(w[k] for k in r['dirs'] if w.get(k,0)>0 or k in BASE)
    # weight-0 macro keys excluded from denominator (equivalent to missing)
    avail=sum(w[k] for k in r['dirs'])
    weighted=sum(r['dirs'][k]*w[k] for k in r['dirs'])
    s=50+50*weighted/avail if avail else 50
    us=['sp500','nasdaq','dji','sox']
    if all(k in r['above'] and r['above'][k] for k in us): s+=5
    s=max(0,min(100,s))
    us_below=sum(1 for k in us if k in r['above'] and not r['above'][k])
    all_below=us_below==4
    sox_nas_below=all(k in r['above'] and not r['above'][k] for k in ['sox','nasdaq'])
    bond_neg=r['dirs'].get('us10y')==-1
    if (all_below or (sox_nas_below and bond_neg)) and s>39: s=39
    color='green' if s>=65 else 'yellow' if s>=40 else 'red'
    if us_below>=2 and color=='green': color='yellow'
    return s,color,us_below

def stats(vals):
    if not vals: return {'n':0}
    return {'n':len(vals),'mean':round(statistics.mean(vals),2),'median':round(statistics.median(vals),2),
            'win%':round(sum(1 for v in vals if v>0)/len(vals)*100,1)}
def pearson(xs,ys):
    mx,my=statistics.mean(xs),statistics.mean(ys)
    num=sum((x-mx)*(y-my) for x,y in zip(xs,ys))
    den=math.sqrt(sum((x-mx)**2 for x in xs)*sum((y-my)**2 for y in ys))
    return round(num/den,3) if den else None
def ranks(v):
    order=sorted(range(len(v)),key=lambda i:v[i]); r=[0]*len(v); i=0
    while i<len(v):
        j=i
        while j+1<len(v) and v[order[j+1]]==v[order[i]]: j+=1
        for k in range(i,j+1): r[order[k]]=(i+j)/2
        i=j+1
    return r

out={'period':[records[0]['date'],records[-1]['date']],'n':len(records),
     'tpex_days':sum(1 for r in records if 'tpex' in r['dirs']),
     'baseline_fwd20':stats([r['fwd20'] for r in records]),'baseline_fwd5':stats([r['fwd5'] for r in records]),
     'schemes':{}}
for name,macro in SCHEMES.items():
    scored=[(r,)+score(r,macro) for r in records]
    entry={}
    entry['corr20']=pearson([s for r,s,c,u in scored],[r['fwd20'] for r,s,c,u in scored])
    entry['corr20_spearman']=pearson(ranks([s for r,s,c,u in scored]),ranks([r['fwd20'] for r,s,c,u in scored]))
    entry['corr5']=pearson([s for r,s,c,u in scored],[r['fwd5'] for r,s,c,u in scored])
    for color in ['green','yellow','red']:
        sub=[r for r,s,c,u in scored if c==color]
        entry[color]={'share%':round(len(sub)/len(scored)*100,1),'fwd5':stats([r['fwd5'] for r in sub]),'fwd20':stats([r['fwd20'] for r in sub])}
    switches=sum(1 for a,b in zip(scored,scored[1:]) if a[2]!=b[2])
    entry['switches_per_year']=round(switches/(len(scored)/252),1)
    # thresholds 60/65/70 (with usBelow>=2 downgrade)
    entry['thresholds']={}
    for thr in [60,65,70]:
        sub=[r for r,s,c,u in scored if s>=thr and u<2]
        entry['thresholds'][thr]={'share%':round(len(sub)/len(scored)*100,1),'fwd20':stats([r['fwd20'] for r in sub]),'fwd5':stats([r['fwd5'] for r in sub])}
    out['schemes'][name]=entry

# buckets for current scheme
scored=[(r,)+score(r,SCHEMES['現行 3/3/1']) for r in records]
buckets=[('<40',0,40),('40-50',40,50),('50-60',50,60),('60-65',60,65),('65-70',65,70),('70-80',70,80),('80+',80,101)]
out['buckets_current']={}
for label,lo,hi in buckets:
    sub=[r for r,s,c,u in scored if lo<=s<hi]
    out['buckets_current'][label]={'fwd5':stats([r['fwd5'] for r in sub]),'fwd20':stats([r['fwd20'] for r in sub])}
# half split for current + suggested green/red
mid=len(records)//2
out['half_split']={}
for name in ['現行 3/3/1','建議 5/1/3']:
    sc=[(r,)+score(r,SCHEMES[name]) for r in records]
    out['half_split'][name]={}
    for label,part in [('前半',sc[:mid]),('後半',sc[mid:])]:
        out['half_split'][name][label]={'period':[part[0][0]['date'],part[-1][0]['date']],
          'corr20':pearson([s for r,s,c,u in part],[r['fwd20'] for r,s,c,u in part]),
          'green_fwd20':stats([r['fwd20'] for r,s,c,u in part if c=='green']),
          'red_fwd20':stats([r['fwd20'] for r,s,c,u in part if c=='red'])}
# yearly baseline
out['yearly']={}
for y in sorted(set(r['date'][:4] for r in records)):
    sub=[r for r in records if r['date'].startswith(y)]
    out['yearly'][y]={'n':len(sub),'fwd20':stats([r['fwd20'] for r in sub])}
# macro direction standalone: fwd20 when each macro favorable vs unfavorable
out['macro_standalone']={}
for k in ['us10y','wti','dxy']:
    fav=[r['fwd20'] for r in records if r['dirs'].get(k)==1]
    unf=[r['fwd20'] for r in records if r['dirs'].get(k)==-1]
    out['macro_standalone'][k]={'favorable':stats(fav),'unfavorable':stats(unf)}
json.dump(out,open('/home/hatch/workspace/market-regime-backtest/results.json','w'),ensure_ascii=False,indent=1)
print(json.dumps(out,ensure_ascii=False,indent=1))
