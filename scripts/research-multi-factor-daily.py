#!/usr/bin/env python3
"""多因子統整回測的第三輪：上線前的嚴格檢查。先跑 research-multi-factor.py --stage flags。

前兩輪每月只抽 12 日前後一天，樣本少、容易碰運氣（法人顯著買超就因此看起來很強）。這裡每個交易日都測，
先把同一個月的結果平均成一筆，再用 Newey–West t 值扣掉持有期重疊；另外跟「同一天、近 20 日漲幅十分位與
成交額四分位都相同」的股票比，確認優勢不是單純來自股價已經在漲。

  daily    採用／淘汰因子、做多與避開名單、跟加權指數比、避險空單 → 網站上的數字都出自這裡
  aiscore  AI 族群進場分數、動作、階段之後的表現（data/analysis-history，需要面板涵蓋到最近日期）
  charts   由結果檔產生 research/factor-lab/charts/2026-12-26-multi-factor/*.svg
輸出 data/backtest/multi-factor/results-daily.json、results-aiscore.json。
"""
import argparse, importlib.util, json, math, multiprocessing as mp, re, sys, time
from collections import defaultdict
from pathlib import Path
import numpy as np
sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('rules', ROOT/'scripts/research-multi-factor-rules.py')
r = importlib.util.module_from_spec(spec); spec.loader.exec_module(r); m = r.m
LAB = ROOT/'research/factor-lab/charts/2026-12-26-multi-factor'

def nw(v,lag):
    """平均與 Newey–West t 值"""
    v = np.asarray(v,float); n = len(v); e = v-v.mean(); g = e@e/n
    for k in range(1,min(lag,n-1)+1): g += 2*(1-k/(lag+1))*(e[k:]@e[:-k])/n
    return v.mean(),v.mean()/math.sqrt(max(g,1e-12)/n)

def line(rows,h):
    """rows: [(日期, 值)] → 全期、2020 以前、2021 以後的 [平均, t]"""
    months = defaultdict(list)
    for d,v in rows: months[d[:7]].append(v)
    x = [(k,float(np.mean(v))) for k,v in sorted(months.items())]; out = dict(months=len(x),win=round(100*float(np.mean([v>0 for _,v in x]))))
    for name,keep in (('all',lambda k:True),('early',lambda k:k<'2021-01'),('late',lambda k:k>='2021-01')):
        v = [b for a,b in x if keep(a)]; out[name] = [round(float(z),2) for z in nw(v,math.ceil(h/21))] if len(v)>5 else None
    return out

def one_day(t):
    F,L,nh,rev = m.F,r.S['上線版'],NH,REV; lg = m.x['logA']; U = m.U[t]; mk = m.d['taiex']; out = []
    r20 = lg[t]-lg[t-20]; money = np.log(np.where(m.money[t]>0,m.money[t],np.nan)); ok = U&np.isfinite(r20)&np.isfinite(money)
    js = np.flatnonzero(ok); q = lambda v,n: np.minimum(np.argsort(np.argsort(v))*n//len(v),n-1)
    cell = np.zeros(m.N,int); cell[js] = q(r20[js],10)*4+q(money[js],4)
    top = np.flatnonzero(L[t]); top = top[np.lexsort((-m.money[t,top],-r.SCORE[t,top]))][:10]; istop = np.zeros(m.N,bool); istop[top] = True
    A = m.A[t]; short = (A>=1)&U&ISF&F['below20'][t]&F['below60'][t]
    masks = dict(營收核心=F['core'][t],營收連三月增=F['rev_mom3'][t],財報驚喜剛公布=F['earn_top'][t]&(m.age[t]<=5),接近一年高點=nh[t],毛利率上升=F['gm_up'][t],
        營收大減=F['rev_drop'][t],財報墊底=F['earn_bottom'][t],預收訂單大減=F['cl_bottom'][t],做多名單=L[t],做多名單近高=L[t]&nh[t],做多名單非近高=L[t]&~nh[t],前10檔=istop,避開名單=A>=1,避開兩項以上=A>=2,
        帶量突破=F['breakout'][t],合約負債增加=F['cl_top'][t],外資連買五日=F['foreign5'][t],三大法人同買=F['insti_all'][t],法人顯著買超=F['insti_sig'][t],投信顯著買超=F['trust_sig'][t])
    for h in (20,60):
        if t+h+1>=m.T: continue
        raw,y = m.returns(t,h); g = ok&np.isfinite(y); total = np.bincount(cell[g],y[g],40); count = np.bincount(cell[g],minlength=40)
        for k,f in masks.items():
            f = f&g
            if not f.any(): continue
            c = cell[f]; good = count[c]>1; out.append((h,k,float(y[f].mean())))
            if good.any(): out.append((h,k+'｜同漲幅同成交額',float((y[f]-(total[c]-y[f])/np.maximum(count[c]-1,1))[good].mean())))
        # 名單內：有這個條件的減掉沒有的
        for k,f in dict(接近一年高點=nh[t],毛利率上升=F['gm_up'][t],營收兩項都中=F['core'][t]&F['rev_mom3'][t],三大法人同買=F['insti_all'][t]).items():
            a,b = y[L[t]&f&g],y[L[t]&~f&g]
            if len(a) and len(b) and (k!='三大法人同買' or m.D[t]>='2019-01-02'): out.append((h,k+'｜名單內差',float(a.mean()-b.mean())))
        if len(top)>=5 and np.isfinite(raw[top]).any():
            v = np.nanmean(raw[top])-.585; out += [(h,'前10檔減加權指數（扣成本）',v-(mk[t+h]/mk[t]-1)*100),(h,'前10檔報酬（扣成本）',v)]
        if short.sum()>=3 and np.isfinite(raw[short]).any(): out.append((h,'避險空單單獨放空（扣成本）',-np.nanmean(raw[short])-.15))
    return m.D[t],out

def daily():
    global NH,REV,ISF
    NH,REV = r.final_setup(); futures = m.read(m.DATA/'stock-futures-list.json')['stocks']; ISF = np.array([c in futures for c in m.C])
    with mp.get_context('fork').Pool(6) as pool: res = pool.map(one_day,range(m.ix('2014-06-03'),m.T-21),chunksize=20)
    rows = defaultdict(list)
    for d,o in res:
        for h,k,v in o: rows[h,k].append((d,v))
    return {str(h):{k:line(v,h) for (g,k),v in rows.items() if g==h} for h in (20,60)}

def aiscore():
    col = {c:i for i,c in enumerate(m.C)}; days = set(np.asarray(m.D).tolist()); out = {}
    for h in (5,20):
        rows = defaultdict(list); rank = []
        for path in sorted((m.DATA/'analysis-history').glob('????-??-??.json')):
            a = m.read(path); d = a['date']
            if d not in days or m.ix(d)+h+1>=m.T: continue
            y = m.returns(m.ix(d),h)[1]; pairs = []
            for g in a['gainers']:
                v = y[[col[c] for c in re.findall(r'\((\d{4})\)',' '.join(g['stocks'])) if c in col]]; v = v[np.isfinite(v)]
                if g.get('entryScore') is None or not len(v) or re.search('ETF|ETN',g['category']): continue
                rows[g['entryAction']].append((d,float(v.mean()))); pairs.append((g['entryScore'],v.mean()))
            if len(pairs)>=5:
                s,e = (np.argsort(np.argsort(np.array(pairs)[:,i])) for i in (0,1)); rank.append(np.corrcoef(s,e)[0,1])
        def by_day(v):
            z = defaultdict(list)
            for d,x in v: z[d].append(x)
            mean,t = nw([np.mean(x) for _,x in sorted(z.items())],h); return dict(groups=len(v),days=len(z),mean=round(float(mean),2),t=round(float(t),1))
        mean,t = nw(rank,h); out[str(h)] = dict(actions={k:by_day(v) for k,v in rows.items()},rankCorrelation=dict(mean=round(float(mean),3),t=round(float(t),1),days=len(rank)))
    return out

def svg(height,title,body): return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1040 {height}" font-family="system-ui,sans-serif"><title>{title}</title>{body}</svg>\n'
def text(x,y,s,size=15,anchor='start',extra=''): return f'<text x="{x:.1f}" y="{y:.1f}" font-size="{size}" text-anchor="{anchor}" fill="currentColor" {extra}>{s}</text>'
def rule(x1,y1,x2,y2,strong=False): return f'<line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" stroke="currentColor" stroke-opacity="{.55 if strong else .14}"/>'
BLUE,RED,GRAY = '#397fc3','#b5484b','#9aa3ad'

def bar_h(x0,x1,y,h,color):
    """橫條：貼著基準線的一端平的，資料端圓角"""
    w = abs(x1-x0); rr = min(4,w); s = 1 if x1>=x0 else -1
    return f'<path d="M{x0:.1f} {y}H{x1-s*rr:.1f}Q{x1:.1f} {y} {x1:.1f} {y+rr}V{y+h-rr}Q{x1:.1f} {y+h} {x1-s*rr:.1f} {y+h}H{x0:.1f}Z" fill="{color}"/>'
def bar_v(x,w,y0,y1,color):
    rr = min(4,abs(y1-y0)); s = 1 if y1>=y0 else -1
    return f'<path d="M{x:.1f} {y0:.1f}V{y1-s*rr:.1f}Q{x:.1f} {y1:.1f} {x+rr:.1f} {y1:.1f}H{x+w-rr:.1f}Q{x+w:.1f} {y1:.1f} {x+w:.1f} {y1-s*rr:.1f}V{y0:.1f}Z" fill="{color}"/>'

def charts():
    read = lambda f: json.loads((m.OUT/f'results-{f}.json').read_text()); d = read('daily')['60']; LAB.mkdir(parents=True,exist_ok=True); sign = lambda v: f'{v:+.1f}'.replace('-','−') if round(v,1) else '0.0'
    groups = [('做多時加分',BLUE,['營收核心','營收連三月增','財報驚喜剛公布','接近一年高點','毛利率上升']),('不要買',RED,['營收大減','財報墊底','預收訂單大減']),('沒有額外幫助',GRAY,['法人顯著買超','三大法人同買','合約負債增加','外資連買五日','帶量突破'])]
    X = lambda v: 470+v*125; b,y = '',70
    b += ''.join(f'<rect x="{x}" y="14" width="14" height="14" rx="3" fill="{c}"/>'+text(x+21,27,g) for x,(g,c,_) in zip((230,370,470),groups)); top = 48
    for g,c,names in groups:
        for k in names:
            v = d[k+'｜同漲幅同成交額']['all'][0]; b += text(212,y+15,k,16,'end')+bar_h(X(0),X(v),y,20,c)+text(X(v)+(8 if v>=0 else -8),y+15,sign(v),14,'start' if v>=0 else 'end'); y += 34
        y += 12
    grid = ''.join(rule(X(v),top,X(v),y-10,v==0)+text(X(v),y+10,sign(v) if v else '0',13,'middle') for v in (-1,0,1,2,3,4))
    (LAB/'01-factors.svg').write_text(svg(y+44,'每個因子之後 60 個交易日的超額報酬',grid+b+text(X(1.5),y+34,'之後 60 個交易日，比「同一天、漲幅與成交額相近的股票」多（少）幾個百分點',14,'middle')))
    yearly = read('rules-final')['60_逐年']; years = sorted(yearly['做多名單']); Y = lambda v: 250-v*20; slot = 920/len(years); b = ''
    b += ''.join(f'<rect x="{x}" y="14" width="14" height="14" rx="3" fill="{c}"/>'+text(x+21,27,g) for x,g,c in ((90,'做多名單',BLUE),(200,'不要買名單',RED)))
    b += ''.join(rule(80,Y(v),1010,Y(v),v==0)+text(70,Y(v)+5,sign(v) if v else '0',13,'end') for v in (-5,0,5,10))
    for i,k in enumerate(years):
        x = 90+slot*i+slot/2
        for j,(g,c) in enumerate((('做多名單',BLUE),('避開名單',RED))): b += bar_v(x-23+j*24,22,Y(0),Y(yearly[g][k][0]),c)
        b += text(x,404,k,14,'middle')
    (LAB/'02-years.svg').write_text(svg(422,'做多與不要買名單逐年超額報酬',b))
    fresh = read('rules-fresh')['long20']; names = [('公布當天','0日'),('第 1～5 天','1-5日'),('第 6～10 天','6-10日'),('第 11～20 天','11-20日'),('第 21～59 天','21-59日')]; Y = lambda v: 290-v*60; b = ''
    b += ''.join(rule(80,Y(v),1010,Y(v),v==0)+text(70,Y(v)+5,sign(v) if v else '0',13,'end') for v in (0,1,2,3,4))
    for i,(n,k) in enumerate(names):
        v = fresh[k+'+MA20&A=0']['all']['mean']; x = 90+184*i+92; b += bar_v(x-12,24,Y(0),Y(v),BLUE)+text(x,Y(max(v,0))-10,sign(v),15,'middle')+text(x,326,n,15,'middle')
    (LAB/'03-earnings-days.svg').write_text(svg(345,'財報驚喜公布後第幾天買，之後 20 個交易日的超額報酬',b))
    return {}

if __name__=='__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('--stage',required=True,choices=['daily','aiscore','charts']); st = ap.parse_args().stage; t0 = time.monotonic()
    if st!='charts': r.setup()
    res = globals()[st]()
    if res: (m.OUT/f'results-{st}.json').write_text(json.dumps(res,ensure_ascii=False,indent=1))
    print(st,round(time.monotonic()-t0,1),'秒')
