#!/usr/bin/env python3
"""多因子統整回測的第二輪：把第一輪（research-multi-factor.py）有效的因子變成交易規則。
先跑第一輪的 --stage flags，再各自跑 --stage rank、fresh、hedge、industry、exits（互相獨立）。

規格在看到結果前先寫死；只採用前後兩段（2014-06～2020、2021～2026-11）都改善的做法。
名單（t 日收盤成立、t+1 開盤進場；都要站上 MA20、沒有任何避開訊號、近 20 日均額 ≥ 2,000 萬）：
  S0 營收核心   S1 營收核心或 MoM 連 3 月   S2 再加「公布 10 個交易日內的獲利驚喜前 20%」
確認項（每項 1 分）：接近一年高點、毛利率上升、同時符合營收核心與 MoM、營收與獲利兩邊都有、所屬官方產業主流連強 ≥15 日
2 月的營收新高改用 1、2 月平均（rev_core_avg）。

  rank      確認項分數能不能排序；每個確認項「有 vs 沒有」的同月差
  fresh     獲利驚喜公布後第幾天買還有超額；獲利驚喜最低 20% 公布後放空 5／10／20 日的絕對報酬
  hedge     做多名單減放空名單、減加權指數的淨價差
  industry  用官方產業分類重算族群強弱（避免用 2026 年才定的題材籃子回頭看）
  exits     出場規則 × 檔數 × 抱股水位上限的組合模擬
  cap       同一官方產業最多幾檔
  final     上線版定義的確認：財報改成公布 5 個交易日內、接近高點改用收盤價、先排接近高點再看其他確認項
輸出 data/backtest/multi-factor/results-rules-<stage>.json。
"""
import argparse, importlib.util, itertools, json, math, multiprocessing as mp, random, sys, time
from collections import defaultdict
from pathlib import Path
import numpy as np
sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('mf', ROOT/'scripts/research-multi-factor.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
SPLIT = '2021-01'

def setup():
    np.seterr(all='ignore')
    m.D, m.C, m.d = m.rf.load_panel(); m.T, m.N = len(m.D), len(m.C); m.col = {c:j for j,c in enumerate(m.C)}
    m.x = m.rf.derived(m.d); m.money = m.rolling(m.x['money'],20); m.U = m.universe()
    with np.load(m.OUT/'flags.npz') as p: m.F = {k:p[k] for k in p.files if k not in ('dates','codes','U')}
    F = m.F; F['core'] = F['rev_core_avg']
    m.A = F['rev_drop'].astype('i1')+F['earn_bottom']+F['cl_bottom']
    age = np.where(F['earn_top'],F['earn_age'].astype('i2'),999)   # 進前 20% 的那次財報公布後過了幾個交易日
    F['fresh10'] = age <= 10; m.age = age
    ok = F['ma20'] & (m.A==0) & m.U
    global S; S = {'S0':F['core']&ok, 'S1':(F['core']|F['rev_mom3'])&ok}; S['S2'] = S['S1'] | (F['fresh10']&ok)
    ind = m.OUT/'industry.npz'
    if ind.exists():
        with np.load(ind) as p: F['ind_strong15'], F['ind_weak'] = p['strong'], p['weak']
    else: F['ind_strong15'] = F['ind_weak'] = np.zeros_like(ok)
    global CONF; CONF = {'near_high':F['near_high'],'gm_up':F['gm_up'],'core_mom3':F['core']&F['rev_mom3'],'rev_earn':(F['core']|F['rev_mom3'])&F['earn_top'],'ind_strong15':F['ind_strong15']}
    global SCORE; SCORE = sum(v.astype('i1') for v in CONF.values())

def row(t,v): v = v[np.isfinite(v)]; return (m.D[t][:7],v.mean(),len(v)) if len(v) else None
def add(g,k,r):
    if r: g[k].append(r)

def rank():
    out = {}
    for h in (20,60):
        g = defaultdict(list)
        for t in m.samples(h=h):
            raw,y = m.returns(t,h)
            for s in S:
                add(g,s,row(t,y[S[s][t]]))
                for n in range(4): add(g,f'{s}/score{n}' if n<3 else f'{s}/score3+',row(t,y[S[s][t]&((SCORE[t]==n) if n<3 else (SCORE[t]>=3))]))
                add(g,f'{s}/score2+',row(t,y[S[s][t]&(SCORE[t]>=2)]))
            for k,v in CONF.items():
                a,b = y[S['S2'][t]&v[t]],y[S['S2'][t]&~v[t]]
                if np.isfinite(a).sum()>=3 and np.isfinite(b).sum()>=3: g['S2/diff/'+k].append((m.D[t][:7],np.nanmean(a)-np.nanmean(b),int(np.isfinite(a).sum())))
        out[h] = m.summarize(g)
    return out

def fresh():
    F = m.F; out = {}; fut = m.read(m.DATA/'stock-futures-list.json')['stocks']; isf = np.array([c in fut for c in m.C])
    ok = F['ma20'] & (m.A==0) & m.U
    for h in (5,20,60):
        g = defaultdict(list)
        for t in range(m.ix('2014-06-01'),m.T-h-1):
            if not F['earn_top'][t].any(): continue
            y = m.returns(t,h)[1]
            for lab,lo,hi in (('0日',0,0),('1-5日',1,5),('6-10日',6,10),('11-20日',11,20),('21-59日',21,59)):
                for tag,mask in (('',m.U[t]),('+MA20&A=0',ok[t])):
                    v = y[mask&(m.age[t]>=lo)&(m.age[t]<=hi)]; v = v[np.isfinite(v)]
                    if len(v): g[lab+tag,m.D[t][:7]].append((v.sum(),len(v)))
        rows = defaultdict(list)
        for (k,mon),v in g.items(): n = sum(b for _,b in v); rows[k].append((mon,sum(a for a,_ in v)/n,n))
        out[f'long{h}'] = m.summarize(rows)
    ev = defaultdict(list)
    for t,js in m.rising(F['earn_bottom'] & (F['earn_age']==0),'2020-10-01'):
        for h in (5,10,20):
            if t+1+h>=m.T: continue
            raw,ex = m.returns(t,h); lim = m.rf.limit_rate(m.D[t+1])-.003
            js2 = js[(m.x['gap'][t+1,js]-1 > -lim)]        # 開盤跌停放空不到
            for tag,sel,cost in (('全部/現股成本0.585',js2,.585),('有個股期/期貨成本0.15',js2[isf[js2]],.15),('有個股期＋跌破月線/0.15',js2[isf[js2]&F['below20'][t,js2]],.15)):
                v = raw[sel]; v = v[np.isfinite(v)]
                if len(v): ev[f'{tag}/{h}日',m.D[t+1][:7]].extend((-v-cost).tolist())
    rows = defaultdict(list)
    for (k,mon),v in ev.items(): rows[k].append((mon,np.mean(v),len(v)))
    out['short_after_bad_earnings'] = {k:dict(all=m.stats(v),early=m.stats([r for r in v if r[0]<'2023-10']),late=m.stats([r for r in v if r[0]>='2023-10']),worst=sorted(round(r[1],1) for r in v)[:3]) for k,v in rows.items()}
    return out

def hedge():
    F = m.F; fut = m.read(m.DATA/'stock-futures-list.json')['stocks']; isf = np.array([c in fut for c in m.C]); out = {}
    for h in (20,60):
        g = defaultdict(list)
        for t in m.samples(h=h):
            raw,y = m.returns(t,h); tw = (m.d['taiex'][t+h]/m.d['taiex'][t]-1)*100
            sh = {'A>=1有期貨':(m.A[t]>=1)&isf&m.U[t],'A>=1有期貨&跌破月線季線':(m.A[t]>=1)&isf&m.U[t]&F['below20'][t]&F['below60'][t]}
            for s in S:
                a = raw[S[s][t]]
                if not np.isfinite(a).any(): continue
                la = np.nanmean(a)-.585
                g[s+' 單獨做多'].append((m.D[t][:7],la,int(np.isfinite(a).sum())))
                g[s+' − 加權指數'].append((m.D[t][:7],la-tw-.05,int(np.isfinite(a).sum())))
                for k,v in sh.items():
                    b = raw[v]
                    if np.isfinite(b).sum()>=3: g[f'{s} − {k}'].append((m.D[t][:7],la-np.nanmean(b)-.15,int(np.isfinite(b).sum())))
            g['母體等權 − 加權指數'].append((m.D[t][:7],np.nanmean(raw)-tw,int(np.isfinite(raw).sum())))
        out[h] = m.summarize(g)
        out[f'{h}_盤勢'] = {k:{r:m.stats([z for z in v if z[0] in ms]) for r,ms in regimes(h).items()} for k,v in g.items()}
    return out

def regimes(h):
    r = defaultdict(set)
    for t in m.samples(h=h): r['k<=1' if m.F['k'][t]<=1 else 'k>=2'].add(m.D[t][:7]); r['加權在季線上' if m.F['above_market'][t] else '加權在季線下'].add(m.D[t][:7])
    return r

def industry():
    start = m.ix('2013-06-01'); mk = m.d['taiex']; strong,weak,main_ = [np.zeros((m.T,m.N),bool) for _ in range(3)]
    member = {}
    for y in range(2013,2027):
        for c,r in m.read(m.DATA/f'revenue-history/{y-1}-12.json')['stocks'].items():
            if c in m.col: member.setdefault(r['ind'],{}).setdefault(y,[]).append(m.col[c])
    yr = np.array([int(z[:4]) for z in m.D]); tr = m.x['traded']; g = m.d['g']; used = 0
    def ema(v,a):
        out = np.empty_like(v); p = np.nan
        for i,z in enumerate(v): p = z if math.isnan(p) else p+a*(z-p); out[i] = p
        return out
    for ind,ys in member.items():
        r = np.full(m.T,np.nan)
        for y,js in ys.items():
            js = np.array(js); i = np.flatnonzero((yr==y)&(np.arange(m.T)>=start))
            if len(js)<5 or not len(i): continue
            q = np.where(tr[i][:,js]&tr[i-1][:,js]&m.U[i-1][:,js],g[i][:,js],np.nan); n = np.isfinite(q).sum(1)
            r[i] = np.where(n>=5,np.nanmean(q,1),1.)
        if not np.isfinite(r[start:]).any(): continue
        used += 1; idx = np.nancumprod(np.where(np.isfinite(r[start:]),r[start:],1.))*100; b = mk[start:]
        rs = ema(100*idx/b,1/3); w = np.lib.stride_tricks.sliding_window_view(rs,60); z = (rs[59:]-w.mean(1))/w.std(1); ratio = np.r_[np.full(59,np.nan),ema(z,.5)]
        above = ratio>=0; ar = np.arange(len(b)); streak = ar-np.maximum.accumulate(np.where(above,-1,ar)); rel = idx/np.roll(idx,20)-b/np.roll(b,20); valid = ar>=80
        for y,js in ys.items():
            sel = start+np.flatnonzero((yr[start:]==y)&valid)
            if not len(sel) or len(js)<5: continue
            o = sel-start; lead = above[o]&(rel[o]>=0)
            for j in js: main_[sel,j] |= lead; strong[sel,j] |= lead&(streak[o]>=15); weak[sel,j] |= (ratio[o]<0)&(rel[o]<0)
    weak &= ~main_; np.savez(m.OUT/'industry.npz',strong=strong,weak=weak,main=main_); print('產業數',used)
    out = {}; m20 = m.rolling(mk,20)
    for h in (20,60):
        gr = defaultdict(list)
        for t in m.samples(h=h):
            y = m.returns(t,h)[1]; up = mk[t]>m20[t]
            for k,v in (('官方產業 主流連強15日',strong),('官方產業 主流',main_),('官方產業 弱勢',weak),('題材籃子 主流連強15日',m.F['sector_strong15']),('題材籃子 弱勢',m.F['sector_weak'])):
                if '籃子' in k and m.D[t]<'2019-08': continue
                add(gr,k,row(t,y[v[t]])); add(gr,k+('/加權在月線上' if up else '/加權在月線下'),row(t,y[v[t]]))
        out[h] = m.summarize(gr)
    return out

# ---- 出場規則的組合模擬 ----
RULES = {'抱60日＋避開＋停損10%':dict(days=60,avoid=1,stop=.10),'抱60日＋避開＋破MA60':dict(days=60,avoid=1,ma=60),'抱60日＋避開＋破MA60＋停損10%':dict(days=60,avoid=1,ma=60,stop=.10),
         '破MA20':dict(ma=20),'破MA60':dict(ma=60),'抱60日':dict(days=60),'抱60日＋停損10%':dict(days=60,stop=.10),'抱60日＋停損15%':dict(days=60,stop=.15),'抱60日＋停損20%':dict(days=60,stop=.20),
         '抱90日':dict(days=90),'抱60日＋出現避開訊號':dict(days=60,avoid=1),'抱60日＋避開＋停損15%':dict(days=60,avoid=1,stop=.15),'營收門檻失效或避開':dict(gate=1,avoid=1,days=250),'抱60日＋破MA60':dict(days=60,ma=60)}
def sim(cfg):
    s,rule,n,cap,order,slip,(lo,hi),seed,*rest = cfg; r = RULES[rule]; lim_ind = rest[0] if rest else 0; rng = random.Random(seed); F = m.F; x = m.x
    buy,sell = 1+.001425+slip,1-.001425-.003-slip; cash = 1.; held = {}; block = {}; nav = []; tr = []; days = []; ex = []
    for i in range(lo,hi+1):
        t = i-1; gap,mult,force,canbuy,cansell = MK[i]
        for j,z in list(held.items()):
            if not force[j]:
                z[0] *= gap[j]
                if not (z[3] and cansell[j]): continue
            p = z[0]*sell; cash += p; tr.append(100*(p/z[1]-1)); days.append(i-z[2]); del held[j]; block[j] = i+20
        inv = sum(z[0] for z in held.values()); tot = inv+cash; bud = tot/n; room = min(cash,tot*(F['k'][t]*.25 if cap else 1)-inv)
        if len(held)<n and room+1e-12>=bud:
            pool = [j for j in CAND[s][t] if j not in held and i>block.get(j,-1)]; rng.shuffle(pool)
            if order: pool.sort(key=lambda j:-SCORE[t,j])
            for j in pool:
                if len(held)>=n or room+1e-12<bud: break
                if not canbuy[j]: continue
                if lim_ind and IND[j]>=0 and sum(IND[k]==IND[j] for k in held)>=lim_ind: continue
                held[j] = [bud/buy,bud,i,False]; cash -= bud; room -= bud
        val = 0.
        for j,z in held.items():
            z[0] *= mult[j]; val += z[0]; q = z[3]
            if 'ma' in r: q |= bool(F[f"below{r['ma']}"][i,j])
            if 'days' in r: q |= i+1-z[2]>=r['days']
            if 'stop' in r: q |= z[0]<=(1-r['stop'])*z[1]
            if r.get('avoid'): q |= m.A[i,j]>=1
            if r.get('gate'): q |= not (F['rev_gate'][i,j] or m.age[i,j]<=60)
            z[3] = q
        ex.append(100*val/(cash+val)); nav.append(cash+val)
    nav[-1] = cash+sum(z[0] for z in held.values())*sell
    return dict(**m.risk(nav),exposure=float(np.mean(ex)),**m.trade_metrics(tr,days))

def final_setup():
    F = m.F; a,seg,tr = m.x['logA'],m.x['segid'],m.x['traded']; nh = np.zeros((m.T,m.N),bool)
    for t in range(max(250,m.ix('2013-06-01')),m.T):
        same = tr[t]&(seg[t]==seg[t-250])&(m.d['age'][t]>=250); nh[t] = same&(a[t]>=np.nanmax(a[t-250:t+1],0)+math.log(.95))
    rev = F['core']|F['rev_mom3']; ok = F['ma20']&(m.A==0)&m.U
    S.clear(); S['上線版'] = (rev|(F['earn_top']&(m.age<=5)))&ok
    global SCORE; SCORE = nh.astype('i1')*10+F['gm_up'].astype('i1')+(F['core']&F['rev_mom3'])+(rev&F['earn_top'])
    return nh,rev

def final():
    nh,rev = final_setup(); L = S['上線版']; out = {}; mk = m.d['taiex']; F = m.F
    for h in (20,60):
        g = defaultdict(list)
        for t in m.samples(h=h):
            raw,y = m.returns(t,h); tw = (mk[t+h]/mk[t]-1)*100; mon = m.D[t][:7]
            v = L[t]; add(g,'做多名單',row(t,y[v])); add(g,'接近一年高點',row(t,y[v&nh[t]])); add(g,'離高點較遠',row(t,y[v&~nh[t]]))
            js = np.flatnonzero(v&np.isfinite(y))
            if len(js)>=5:
                top = js[np.argsort(-SCORE[t,js]-np.random.default_rng(t).random(len(js))*.5)][:10]; add(g,'排名前 10',row(t,y[top]))
                g['排名前 10 − 加權指數（扣成本）'].append((mon,np.nanmean(raw[top])-tw-.585,len(top)))
            if np.isfinite(raw[v]).any(): g['做多名單 − 加權指數（扣成本）'].append((mon,np.nanmean(raw[v])-tw-.585,int(v.sum()))); g['做多名單 絕對報酬（扣成本）/'+('水位 0～25%' if F['k'][t]<=1 else '水位 50% 以上')].append((mon,np.nanmean(raw[v])-.585,int(v.sum())))
            add(g,'避開名單',row(t,y[m.A[t]>=1])); add(g,'避開名單（兩項以上）',row(t,y[m.A[t]>=2]))
            add(g,'符合條件但跌破月線',row(t,y[rev[t]&F['below20'][t]&(m.A[t]==0)])); add(g,'符合條件但有避開訊號',row(t,y[rev[t]&F['ma20'][t]&(m.A[t]>=1)]))
        out[h] = m.summarize(g)
        yr = defaultdict(lambda:defaultdict(list))
        for k in ('做多名單','避開名單','做多名單 − 加權指數（扣成本）'):
            for mon,v,_ in g[k]: yr[k][mon[:4]].append(v)
        out[f'{h}_逐年'] = {k:{a:(float(np.mean(b)),len(b)) for a,b in v.items()} for k,v in yr.items()}
    out['recent60_count'] = float(np.mean(L[-60:].sum(1))); out['last'] = dict(date=m.D[-1],codes=[m.C[j] for j in np.flatnonzero(L[-1])],near=[m.C[j] for j in np.flatnonzero(L[-1]&nh[-1])],avoid2=[m.C[j] for j in np.flatnonzero((m.A[-1]>=2)&m.U[-1])])
    out['sim'] = run_grid([('上線版',r,n,1,o,sl) for r in ('破MA20','抱60日','抱60日＋避開＋停損10%','抱60日＋避開＋破MA60','抱60日＋避開＋破MA60＋停損10%') for n in (10,20) for o in (0,1) for sl in (.001,.003)],10)
    return out

def exits():
    grid = [(s,r,n,1,o,.001) for s in S for r in RULES for n in (10,) for o in (0,1)]+[('S1',r,20,c,o,.001) for r in ('抱60日','抱60日＋停損15%','破MA20') for c in (0,1) for o in (0,1)]
    return run_grid(grid,5)

def cap():
    final_setup(); global IND; ids = {}; IND = np.full(m.N,-1)
    for y in range(2013,2027):
        for c,r in m.read(m.DATA/f'revenue-history/{y}-10.json')['stocks'].items():
            if c in m.col: IND[m.col[c]] = ids.setdefault(r['ind'],len(ids))
    return run_grid([('上線版','抱60日＋避開＋停損10%',n,1,1,.003,k) for n in (10,20) for k in (0,1,2,3,4)],20)

def exitcheck():
    """最終名單的出場規則比較（0.3% 滑價、同產業 2 檔、20 組隨機），以及「觸發出場條件之後，續抱還會不會贏」"""
    global IND
    final_setup(); F = m.F; L = S['上線版']; S['上線版＋季線上'] = L&~F['below60']; ids = {}; IND = np.full(m.N,-1)
    for y in range(2013,2027):
        for c,r in m.read(m.DATA/f'revenue-history/{y}-10.json')['stocks'].items():
            if c in m.col: IND[m.col[c]] = ids.setdefault(r['ind'],len(ids))
    rules = ['抱60日＋避開＋停損10%','抱60日＋避開＋破MA60','抱60日＋避開＋破MA60＋停損10%','抱60日＋避開＋停損15%','抱60日＋出現避開訊號','破MA20']
    out = run_grid([(s,r,n,1,1,.003,2) for s in list(S) for r in rules for n in (10,20)],20)
    a,intra = m.x['logA'],m.x['intraday']; after = {}
    trig = {'跌破季線':defaultdict(list),'跌破月線':defaultdict(list),'比成本低 10%':defaultdict(list),'比成本低 10% 但還在季線上':defaultdict(list),'跌破季線但沒虧 10%':defaultdict(list),'剛進名單':defaultdict(list)}
    for t in range(m.ix('2014-06-01'),m.T-1):
        for j in np.flatnonzero(L[t]&~L[max(0,t-20):t].any(0)):
            i0 = t+1
            if not np.isfinite(intra[i0,j]): continue
            cost = a[i0,j]-math.log(intra[i0,j]); trig['剛進名單'][t].append(j); seen = set()
            for i in range(i0,min(i0+60,m.T)):
                if not np.isfinite(a[i,j]): continue
                low60,low20,loss = F['below60'][i,j],F['below20'][i,j],a[i,j]-cost<=math.log(.9)
                for k,hit in (('跌破季線',low60),('跌破月線',low20),('比成本低 10%',loss),('比成本低 10% 但還在季線上',loss and not low60),('跌破季線但沒虧 10%',low60 and not loss)):
                    if hit and k not in seen: seen.add(k); trig[k][i].append(j)
    for h in (20,60):
        g = defaultdict(list)
        for k,days in trig.items():
            for t,js in days.items():
                if t<m.T-h-1: add(g,k,row(t,m.returns(t,h)[1][js]))
        after[h] = m.summarize(g)
    out['觸發後續抱的超額'] = after; return out

def run_grid(grid,seeds):
    global MK,CAND
    CAND = {k:[np.flatnonzero(v).tolist() for v in M] for k,M in S.items()}; MK = {}; last = np.zeros(m.N,int); x = m.x
    for i in range(m.T):
        tr = x['traded'][i]; last[tr] = i; gap = x['gap'][i]; can = tr&np.isfinite(gap); lim = m.rf.limit_rate(m.D[i])-.003
        mult = np.where(can,x['intraday'][i],m.d['g'][i])
        MK[i] = (np.where(can,gap,1),np.where(np.isfinite(mult),mult,1),np.isnan(m.d['g'][i])|(i-last>=20),can&(gap-1<lim),can&(gap-1>-lim))
    P = {'A':(m.ix('2014-06-16'),m.ix('2021-01-01')-1),'B':(m.ix('2021-01-04'),m.T-1)}
    jobs = [(g,p,sd) for g in grid for p in P for sd in range(seeds)]
    with mp.get_context('fork').Pool(6) as pool: res = pool.map(sim,[(*g[:6],P[p],sd,*g[6:]) for g,p,sd in jobs],chunksize=4)
    out = defaultdict(dict); acc = defaultdict(list)
    for (g,p,sd),r in zip(jobs,res): acc[g,p].append(r)
    for (g,p),v in acc.items():
        s,r,n,c,o,sl,*k = g; out[f"{s}|{r}|N{n}|{'水位上限' if c else '不限'}|{'依確認項排序' if o else '隨機'}|滑價{sl*100:.1f}%{f'|同產業最多{k[0] or chr(8734)}檔' if k else ''}"][p] = dict(mean={k:float(np.nanmean([z[k] for z in v])) for k in v[0]},cagrMin=min(z['cagr'] for z in v),cagrMax=max(z['cagr'] for z in v))
    return dict(benchmark={k:m.benchmarks(*v) for k,v in P.items()},runs=out)

if __name__=='__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('--stage',required=True,choices=['rank','fresh','hedge','industry','exits','final','cap','exitcheck']); st = ap.parse_args().stage
    t0 = time.monotonic(); setup(); res = globals()[st](); res['seconds'] = time.monotonic()-t0
    (m.OUT/f'results-rules-{st}.json').write_text(json.dumps(m.clean(res),ensure_ascii=False,indent=1)); print(st,round(res['seconds'],1),'秒')
