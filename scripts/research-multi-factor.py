#!/usr/bin/env python3
"""台股多因子統整回測。先跑 --stage flags、check，再跑 factors、combos、horizon、portfolio、short。
收盤訊號隔日開盤進，持有 h 日於第 h+1 日開盤出。超額扣同日同期間母體等權報酬。
創新高掃描先計入 20 日冷卻，再排除當日漲幅 ≥9.5%，同 build-new-high-scan.ts
及 research-52w-new-high-features.ts。族群連強按 research-sector-rs.ts 計算
60 日 RS 連續滿分（達 100，即 ≥100）的交易日數，另外判斷當天是否為主流。
缺資料旗標為 False，母體另存 U。輸出 data/backtest/multi-factor/flags.npz
及各階段 results-*.json。報酬與比例以百分數表示，超額與迴歸係數為百分點。
"""
import argparse
import gzip
import importlib.util
import itertools
import json
import math
import multiprocessing as mp
import os
import random
import sys
import time
from bisect import bisect_right
from collections import defaultdict
from functools import cache
from pathlib import Path

sys.dont_write_bytecode = True
for key in ('OPENBLAS_NUM_THREADS', 'OMP_NUM_THREADS', 'VECLIB_MAXIMUM_THREADS'):
    os.environ[key] = '1'
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / 'data'
BT = DATA / 'backtest'
OUT = BT / 'multi-factor'
CORE = 'rev_core_single'
CHIP = 'insti_all foreign3 foreign5 insti_sig trust_sig'.split()
SECTOR = ['sector_strong15', 'sector_weak']


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / f'scripts/research-{name}.py')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


rf = load('factors')
ed = load('earnings-drift')


def read(path):
    if path.suffix == '.gz':
        with gzip.open(path) as f:
            return json.load(f)
    return json.loads(path.read_bytes())


def ix(day):
    return rf.next_trading_index(D, day)


def month(m, delta=0):
    y, n = divmod(int(m[:4])*12 + int(m[5:7])-1+delta, 12)
    return f'{y:04}-{n+1:02}'


def target(day):
    return month(day, -1 if day[8:] >= '11' else -2)


@cache
def revenue(m):
    path = DATA / 'revenue-history' / (m+'.json')
    a = np.full((2, N), np.nan)
    ok = np.zeros(N, bool)
    if path.exists():
        for c, r in read(path)['stocks'].items():
            if c in col:
                j = col[c]
                a[:, j] = r['rev'], r['prevY']
                ok[j] = r['ind'] != '建材營造' and not r['n'].endswith('-創')
    return *a, ok


def rev_flags(m):
    rows = [revenue(month(m, -i)) for i in range(25)]
    v = np.array([r[0] for r in rows])
    ys = []
    for i in range(3):
        a, b, _ = rows[i]
        mon = month(m, -i)[5:]
        if mon == '02' or (mon == '01' and i):
            j = i+1 if mon == '02' else i-1
            a, b = a+v[j], b+rows[j][1]
        if not i:
            point = a
        ys.append(np.where(b >= 30000, a/b-1, np.nan))
    y = np.array(ys)
    mom = np.where(v[1:4] >= 30000, v[:3]-v[1:4], np.nan)
    base = rows[0][2] & (rows[0][1] >= 30000) & (np.isfinite(v[:24]).sum(0) >= 15)
    common = base & (v[0] >= 100000)
    gate = common & (y[0] >= .20)
    streak = gate & (y > 0).all(0)

    def high(value, i):
        w = v[i:i+23]
        return streak & (np.isfinite(w).sum(0) >= 20) & (value > np.nanmax(w, axis=0))

    single = high(v[0], 1)
    return dict(rev_gate=gate, rev_core_prod=high(point, 1), rev_core_single=single,
                rev_core_avg=high(point/2, 2) if m.endswith('02') else single,
                rev_mom3=gate & (mom > 0).all(0), rev_drop=base & (y[0] <= -.20),
                rev_drop3=common & (y < 0).all(0) & (mom < 0).all(0))


@cache
def financials():
    qs, f = ed.load_fin(C)
    return qs, f, *ed.load_cl(qs, C)


def finance(out, end, events=None):
    qs, f, cl, when = financials()
    r, cost, eps = f['rev'], f['cost'], f['eps']
    gm = np.where(r > 0, 1-cost/r, np.nan)
    surprises = np.full_like(r, np.nan)
    alloc = lambda: np.zeros((end, N), bool)
    top, bot, up, down, ct, cb = [alloc() for _ in range(6)]
    # 距最近一次財報公布幾個交易日；連兩季都進前（後）20% 時要從新的一季重新起算
    since = np.full((end, N), 99, 'i1')
    for q, name in enumerate(qs):
        dl = ed.deadline(name).isoformat()
        t = bisect_right(D, dl)
        if t < end and q:
            hi = bisect_right(D, ed.deadline(qs[q+1]).isoformat()) if q+1 < len(qs) else end
            up[t:hi] = gm[q] > gm[q-1]
            down[t:hi] = gm[q] < gm[q-1]
            if q >= 3:
                sales = r[q-3:q+1].sum(0)
                z = np.where(U[t] & (sales > 0) & (cl[q-1] > 0), (cl[q]-cl[q-1])/sales, np.nan)
                if np.isfinite(z).sum() >= 5:
                    lo, high = np.nanpercentile(z, [20, 80])
                    ct[t:t+60] = z >= high
                    cb[t:t+60] = z <= lo
        if q < 4:
            continue
        # 保留完整交易日曆處理週末，但不可把面板末日之後的公告倒填到末日。
        announcements = [when.get((q,j), dl) if name >= '2020Q3' else dl for j in range(N)]
        days = np.array([bisect_right(D, day)-1 if day <= D[-1] else T for day in announcements])
        ids = np.flatnonzero((days >= 0) & (days < end) & np.isfinite(r[q] + eps[q] + cost[q])
                             & (eps[q-4] > 0) & (r[q-4] > 0) & (r[q] > 0))
        px = d['close'][days[ids], ids]
        surprises[q, ids] = (eps[q, ids]-eps[q-4, ids]*r[q, ids]/r[q-4, ids])/np.where(px > 0, px, np.nan)
        history = surprises[q-4:q]
        if not np.isfinite(history).any(1).all():
            continue
        lo, high = np.nanpercentile(history, [20, 80])
        for j in np.flatnonzero((days < end) & np.isfinite(r[q])):
            t = days[j]
            if events is not None and name >= '2020Q3' and U[t,j] and t+21 < end:
                if surprises[q,j] >= high:
                    events['earn_top'][name].append((t,j))
                if surprises[q,j] <= lo:
                    events['earn_bottom'][name].append((t,j))
            top[t:t+60,j] = surprises[q,j] >= high
            bot[t:t+60,j] = surprises[q,j] <= lo
            since[t:t+60,j] = np.arange(min(60,end-t))
    out.update(earn_top=top, earn_bottom=bot, earn_age=since, gm_up=up, gm_down=down, cl_top=ct, cl_bottom=cb)


def rolling(a, w):
    s = np.nancumsum(a, axis=0)
    s[w:] -= s[:-w]
    s[:w-1] = np.nan
    return s/w


def prices(out, end):
    a, seg, tr, h = [x[k][:end] for k in ('logA','segid','traded','loghigh')]
    p = np.exp(a)
    def same(n):
        ok = tr & (seg == np.roll(seg,n,0)) & (d['age'][:end] >= n)
        ok[:n] = False
        return ok
    for w in (20,60):
        ma = rolling(p,w)
        ok = same(w-1)
        out[f'ma{w}'] = ok & (p > ma*(1+1e-12))
        out[f'below{w}'] = ok & (p < ma*(1-1e-12))
    ret = np.expm1(a-np.roll(a,20,0))
    out.update(r20_mid=same(20) & (ret >= -.05) & (ret <= .25), r20_hot=same(20) & (ret > .4))
    near, day, strong, live = [np.zeros_like(tr) for _ in range(4)]
    cool = np.zeros(N,int)
    floor = np.full(N,np.inf)
    valid = same(250) & np.roll(tr,1,0) & (d['close'][:end] >= 10) & np.isfinite(h)
    full = same(251)
    for t in range(251,end):
        peak = np.max(h[t-250:t],0)
        near[t] = full[t] & (a[t] >= np.maximum(np.maximum(peak,h[t]),h[t-251])+math.log(.95))
        js = np.flatnonzero(valid[t] & (money[t-1] >= 3e7) & (a[t] > peak+1e-12) & (t >= cool))
        if js.size:
            gap = 250-(h[t-250:t,js] >= peak[js]-1e-12).argmax(0)
            js = js[(gap >= 2) & (gap < 20)]
            cool[js] = t+20
            js = js[d['g'][t,js] < 1.095-1e-12]
            day[t,js] = True
            js = js[(a[t,js]-peak[js] >= math.log(1.005)-1e-12) &
                    (x['money'][t,js] >= 1.5*money[t-1,js])]
            strong[t,js] = True
            floor[js] = a[t,js]+np.log(d['low'][t,js]/d['close'][t,js])
        floor[(t >= cool) | (seg[t] != seg[t-1]) | (a[t] < floor-1e-12)] = np.inf
        live[t] = tr[t] & np.isfinite(floor)
    out.update(near_high=near, breakout_day=day, breakout_strong_day=strong, breakout=live)
    m = d['taiex'][:end]
    m20, m60 = rolling(m,20), rolling(m,60)
    k = (m > m20).astype('i1') + (m20 > m60) + (m60 > np.roll(m60,5))
    out.update(k=k+np.array([int(day[5:7]) in (11,12,1,2,3,4) for day in D[:end]]),
               above_market=m > m60, below_market=m < m60)


@cache
def chips(t):
    a = np.full((N,3), np.nan)
    for market in ('twse','tpex'):
        path = BT/'chips/insti3'/market/(D[t]+'.json.gz')
        if path.exists():
            for c,v in read(path)['rows'].items():
                if c in col:
                    a[col[c]] = v
    return a


def institutions(out,end):
    for key in CHIP:
        out[key] = np.zeros((end,N),bool)
    run = np.zeros(N,int)
    for t in range(ix('2019-01-02'),end):
        a = chips(t)
        ok = np.isfinite(a[:,0])
        run[ok] = (run[ok]+1)*(a[ok,0] > 0)
        out['foreign3'][t] = ok & (run >= 3)
        out['foreign5'][t] = ok & (run >= 5)
        out['insti_all'][t] = (a > 0).all(1)
        for key,v,p in [('insti_sig',a.sum(1),.10), ('trust_sig',a[:,1],.05)]:
            u = v[U[t] & np.isfinite(v)]
            if len(u) and u.std() > 0:
                out[key][t] = U[t] & (v >= u.mean()+2*u.std()) & (v >= p*d['volume'][t])


def sectors(out,end):
    b = read(ROOT/'research/wide-market/benchmark-input.json')['benchmarkTotalReturn']
    lookup = {r['date']:r['price'] for r in b['TaiwanStockTotalReturnIndex']}
    start = max(1,ix('2019-01-02'))
    m = []
    for day in D[start:end]:
        m.append(lookup.get(day,m[-1] if m else np.nan))
    m = np.array(m)
    main, strong, weak = [np.zeros((end,N),bool) for _ in range(3)]
    def ema(v,alpha):
        prev = np.nan
        result = []
        for z in v:
            prev = z if math.isnan(prev) else prev+alpha*(z-prev)
            result.append(prev)
        return np.array(result)
    for basket in read(DATA/'sector-baskets.json')['baskets']:
        js = [col[c] for c,_ in basket['members'] if c in col]
        if len(js) < 3 or len(m) < 60:
            continue
        g = d['g'][start:end,js].copy()
        g[~(x['traded'][start:end,js] & x['traded'][start-1:end-1,js])] = np.nan
        g[0] = np.nan
        good = np.isfinite(g).sum(1) >= 3
        if not good.any():
            continue
        idx = np.where(good,np.nanmean(g,1),1.)
        i = good.argmax()
        idx[i] = 1
        idx = idx.cumprod()*100
        idx[:i] = np.nan
        rs = ema(100*idx/m,1/3)
        win = np.lib.stride_tricks.sliding_window_view(rs,60)
        sd = win.std(1)
        z = np.where(sd <= 1e-12,0,(rs[59:]-win.mean(1))/sd)
        ratio = np.r_[np.full(59,np.nan),ema(z,.5)]
        above = ratio >= 0
        streak = np.arange(len(m))-np.maximum.accumulate(np.where(above,-1,np.arange(len(m))))
        rel = idx/np.roll(idx,20)-m/np.roll(m,20)
        valid = np.array(D[start:end]) >= '2019-07-01'
        lead = valid & above & (rel >= 0)
        main[start:,js] |= lead[:,None]
        strong[start:,js] |= (lead & (streak >= 15))[:,None]
        weak[start:,js] |= (valid & (ratio < 0) & (rel < 0))[:,None]
    out.update(sector_strong15=strong,sector_weak=weak & ~main)


def build(end):
    out = {}
    start = ix('2013-06-01')
    for m in sorted(set(target(day) for day in D[start:end])):
        i,j = max(start,ix(month(m,1)+'-11')), min(end,ix(month(m,2)+'-11'))
        for key,v in rev_flags(m).items():
            if key not in out:
                out[key] = np.zeros((end,N),bool)
            out[key][i:j] = v
    out['rev_core'] = out[CORE]
    out['rev_gate_only'] = out['rev_gate'] & ~out[CORE]
    for fn in (finance,prices,institutions,sectors):
        fn(out,end)
    for k,v in out.items():
        v[:start] = 99 if k == 'earn_age' else 0
    return out


def flags():
    a = build(T)
    if (OUT/'flags.npz').exists():
        with np.load(OUT/'flags.npz') as old:
            for k,v in a.items():
                if k in old and old[k].shape==v.shape:
                    changed = np.flatnonzero((old[k]!=v).reshape(T,-1).any(1))
                    if changed.size:
                        print(k,'差異日期',len(changed),D[changed[0]],D[changed[-1]])
    np.savez(OUT/'flags.npz',dates=D,codes=C,U=U,**a)
    counts = {k:int((v & U).sum()) for k,v in a.items() if v.ndim == 2 and k != 'earn_age'}
    print(D[0],D[-1],T,N,'母體股日',U.sum())
    for key,v in counts.items():
        print(key,v)
    return dict(panel=[D[0],D[-1]],start=D[ix('2013-06-01')],core=CORE,counts=counts)


def clean(v):
    if isinstance(v,dict):
        return {str(k):clean(z) for k,z in v.items()}
    if isinstance(v,(tuple,list,np.ndarray)):
        return [clean(z) for z in v]
    if isinstance(v,np.generic):
        v = v.item()
    return None if isinstance(v,float) and not math.isfinite(v) else v


def universe():
    return x['traded'] & (d['age'] >= 60) & (money >= 2e7) & np.array([
        len(c)==4 and c.isdigit() and '1101' <= c <= '9999' and not c.startswith('91') for c in C])


def main():
    global D,C,d,x,T,N,col,U,money,F,L,A
    parser = argparse.ArgumentParser()
    parser.add_argument('--stage',required=True,choices='flags check factors combos horizon portfolio short'.split())
    stage = parser.parse_args().stage
    start = time.monotonic()
    OUT.mkdir(exist_ok=True,parents=True)
    np.seterr(all='ignore')
    D,C,d = rf.load_panel()
    T,N = len(D),len(C)
    col = {c:j for j,c in enumerate(C)}
    x = rf.derived(d)
    money = rolling(x['money'],20)
    U = universe()
    if stage != 'flags':
        with np.load(OUT/'flags.npz') as p:
            assert list(p['dates']) == D and list(p['codes']) == C and np.array_equal(U,p['U'])
            F = {k:p[k] for k in p.files if k not in ('dates','codes','U')}
        L = F['rev_core'].astype('i1')+F['earn_top']+F['breakout']
        A = F['rev_drop'].astype('i1')+F['earn_bottom']+F['cl_bottom']
    result = globals()[stage]()
    result.update(seconds=time.monotonic()-start,stage=stage,core=CORE,
                  units='報酬與勝率為 %，超額與係數為百分點，null 表示缺資料、樣本不足或無法定義')
    (OUT/f'results-{stage}.json').write_text(json.dumps(clean(result),ensure_ascii=False,allow_nan=False,indent=2))
    print(stage,round(result['seconds'],2),'秒')
    if result.get('passed') is False:
        sys.exit(1)


def samples(start='2014-06',h=20):
    for m in sorted(set(day[:7] for day in D if day >= start)):
        t = ix(m+'-12')
        if t+1+h < T and D[t][:7] == m:
            yield t


def returns(t,h):
    raw = np.expm1(rf.forward_returns(x,t+1,t+1+h))*100
    raw[~U[t]] = np.nan
    return raw,raw-np.nanmean(raw)


def rising(mask,start):
    last = np.full(N,-100)
    for t in range(ix(start),T-1):
        js = np.flatnonzero(mask[t] & ~mask[t-1] & U[t] & (t-last >= 20))
        last[js] = t
        if js.size:
            yield t,js


def raw_check():
    """同一隨機交易日分層抽五檔，獨立讀原始行情、財報及月報。"""
    rng = random.Random(518)
    t = rng.choice([i for i in range(ix('2024-11-15'),ix('2025-03-01'))
                    if (U[i] & F['breakout_day'][i]).any()])
    picks = []
    for key in ['breakout_day','rev_core_single','earn_top','below20','ma20']:
        picks.append(rng.choice([C[j] for j in np.flatnonzero(U[t] & F[key][t]) if C[j] not in picks]))
    m = target(D[t])
    rows = [read(DATA/'revenue-history'/f'{month(m,-i)}.json')['stocks'] for i in range(24)]
    def single(c):
        arr = [a.get(c,{}) for a in rows]
        r = arr[0]
        prev = [a['rev'] for a in arr[1:] if a.get('rev') is not None]
        if len(prev)<20 or r.get('rev',0)<100000 or r.get('prevY',0)<30000 or r['rev']<=max(prev):
            return False
        if r['ind']=='建材營造' or r['n'].endswith('-創'):
            return False
        for i in range(3):
            n = month(m,-i)[5:]
            pair = [i]
            if n=='02' or (i and n=='01'):
                pair.append(i+1 if n=='02' else i-1)
            v,b = [sum(arr[j].get(k,0) for j in pair) for k in ('rev','prevY')]
            if b < 30000 or v <= b or (not i and v/b-1 < .2):
                return False
        return True

    bars = {c:[] for c in picks}
    closes = {}
    def quotes(i):
        for source in ('twse','tpex'):
            path = BT/'wide/daily'/source/(D[i]+'.json.gz')
            if path.exists():
                yield from read(path)['rows']
    refs = {(a['date'],a['code']):a['reference'] for a in read(BT/'wide/actions/twse-ex-references.json')['rows']}
    for i in range(t-290,t+1):
        daily = {a['code']:a for a in quotes(i)}
        closes[i] = {c:a.get('close') for c,a in daily.items()}
        for c in picks:
            a = daily.get(c,{})
            p = a.get('close')
            ref = refs.get((D[i],c))
            if not ref and p and a.get('change') is not None and not (a.get('changeLabel') or '').startswith(('X','Ｘ')):
                ref = p-a['change']
            g = p/ref if ref and p else 1
            level = (bars[c][-1][0] if bars[c] else 1)*g
            bars[c].append((level,level*a['high']/p if p and a.get('high') else None,
                            a.get('money') or 0,p,g,bool(p and (not ref or abs(g-1)>.112))))
    qs = [p.stem for p in sorted(ed.FIN_DIR.glob('*Q*.json')) if p.stem >= '2021Q1']
    cum = {q:read(ed.FIN_DIR/f'{q}.json')['stocks'] for q in qs}
    values, events = {},defaultdict(list)
    def quarter(i,c,key):
        q = qs[i]
        a = cum[q].get(c,{}).get(key)
        b = 0 if q.endswith('1') else cum[qs[i-1]].get(c,{}).get(key)
        return a-b if a is not None and b is not None else None
    for i,q in enumerate(qs):
        if i < 4 or q[:4]+'-'+str(int(q[-1])*3).zfill(2) > D[t][:7]:
            continue
        dl = ed.deadline(q)
        cl = read(ed.CL_DIR/f'{q}.json')['stocks']
        path = DATA/'financial-report-dates'/f'{q}.json'
        extra = read(path)['stocks'] if path.exists() else {}
        values[i] = []
        for c in cum[q].keys() & col.keys():
            a = cl.get(c,{})
            dt = dl
            for day in (a.get('reviewDate') or a.get('boardDate'),extra.get(c,{}).get('date')):
                if day and ed.date(int(q[:4]),*ed.QEND[int(q[-1])]) < ed.date.fromisoformat(day) <= dl+ed.timedelta(days=7):
                    dt = ed.date.fromisoformat(day)
                    break
            s = bisect_right(D,dt.isoformat())-1
            if s > t or quarter(i,c,'rev') is None:
                continue
            if s not in closes:
                closes[s] = {a['code']:a.get('close') for a in quotes(s)}
            px = closes[s].get(c)
            rev,old,eps,prior = [quarter(k,c,z) for z in ('rev','eps') for k in (i,i-4)]
            v = None
            if px and (rev or 0)>0 and (old or 0)>0 and (prior or 0)>0 and eps is not None and quarter(i,c,'cost') is not None:
                v = (eps-prior*rev/old)/px
                values[i].append(v)
            if c in picks:
                events[c].append((s,i,v))
    result = []
    for c in picks:
        s,i,v = max(events[c])
        hist = sorted(z for k in range(i-4,i) for z in values[k])
        pos = .8*(len(hist)-1)
        cut = hist[int(pos)]+(pos%1)*(hist[math.ceil(pos)]-hist[int(pos)])
        earn = v is not None and v >= cut and t-s < 60
        a = bars[c]
        cool = 0
        for k in range(250,len(a)):
            br = False
            win = a[k-250:k]
            if k < cool or (a[k][3] or 0)<10 or sum(z[2] for z in win[-20:])<6e8:
                continue
            if any(not z[1] for z in win) or any(z[5] for z in a[k-249:k+1]):
                continue
            peak = max(z[1] for z in win)
            gap = 250-next(j for j,z in enumerate(win) if z[1]>=peak-1e-12)
            if a[k][0]>peak+1e-12 and 2<=gap<20:
                cool = k+20
                br = a[k][4]<1.095-1e-12
        ma = not any(z[5] for z in a[-19:]) and a[-1][0]>sum(z[0] for z in a[-20:])/20+1e-12
        expected = dict(rev_core_single=single(c),earn_top=earn,ma20=ma,breakout_day=br)
        actual = {k:bool(F[k][t,col[c]]) for k in expected}
        result.append(dict(day=D[t],code=c,raw=expected,matrix=actual,ok=expected==actual))
    return result


def truncated(end):
    global d,x,U,money
    original = d,x,U,money
    try:
        d = {k:v[:end] if k!='markets' else v for k,v in d.items()}
        x = rf.derived(d)
        money = rolling(x['money'],20)
        U = universe()
        return build(end)
    finally:
        d,x,U,money = original


def check():
    tests = {}
    # 對照 earnings-drift：每次公布都算，每季至少十筆，再對季等權。
    events = {k:defaultdict(list) for k in ('earn_top','earn_bottom')}
    finance({},T,events)
    @cache
    def excess(t):
        return returns(t,20)[1]
    for key,lo,hi in [('earn_top',1.2,2.2),('earn_bottom',-3,-1.6)]:
        qs = {}
        for q,pairs in events[key].items():
            a = [excess(t)[j] for t,j in pairs]
            if np.isfinite(a).sum() >= 10:
                qs[q] = np.nanmean(a)
        mean = np.mean(list(qs.values()))
        groups = defaultdict(list)
        for t,js in rising(F[key] & (F['earn_age']==0),'2020-10-01'):
            if t+21<T:
                groups[D[t+1][:7]].extend(excess(t)[js])
        alt = np.nanmean([np.nanmean(v) for v in groups.values()])
        tests[key] = dict(mean=mean,quarters=qs,risingEntryMonthMean=alt,bounds=[lo,hi],ok=lo<=mean<=hi)
    a = [np.nanmean(returns(t,20)[1][F['rev_core_prod'][t]]) for t in samples('2020-08')
         if D[t][5:7]!='02' and D[t][:7]<='2026-06']
    mean = np.nanmean(a)
    tests['rev_core_prod'] = dict(mean=mean,months=len(a),t=ed.tstat(a)[2],ok=mean>0 and ed.tstat(a)[2]>2)
    print({k:(v['mean'],v['ok']) for k,v in tests.items()},flush=True)
    raw = raw_check()
    for row in raw:
        print(row,flush=True)
    diffs = {}
    for date in ('2017-03-15','2021-08-16','2025-02-14'):
        t = ix(date)
        partial = truncated(t+1)
        diffs[D[t]] = {k:int(np.sum(v[-1]!=F[k][t])) for k,v in partial.items() if np.any(v[-1]!=F[k][t])}
        del partial
        print(D[t],diffs[D[t]],flush=True)
    passed = all(v['ok'] for v in tests.values()) and all(r['ok'] for r in raw) and not any(diffs.values())
    return dict(tests=tests,raw=raw,truncation=diffs,passed=passed)


def stats(rows):
    v = np.array([r[1] for r in rows],float)
    n,_,t,_ = ed.tstat(v)
    return dict(months=n,mean=v.mean() if n else None,t=t,win=100*(v>0).mean() if n else None,
                count=np.mean([r[2] for r in rows]) if n else None)


def summarize(groups,late=()):
    out = {}
    for key,rows in groups.items():
        split = '2023-01' if key in late else '2021-01'
        out[key] = dict(split=split,all=stats(rows),early=stats([r for r in rows if r[0]<split]),
                        late=stats([r for r in rows if r[0]>=split]))
    return out


def add(groups,key,t,values):
    rows = groups[key]
    a = values[np.isfinite(values)]
    if len(a):
        rows.append((D[t][:7],a.mean(),len(a)))


def regression():
    base = 'rev_core rev_gate_only rev_mom3 rev_drop earn_top earn_bottom gm_up breakout near_high ma20 r20_mid r20_hot'.split()
    extra = 'cl_top cl_bottom insti_all foreign3 insti_sig trust_sig sector_strong15 sector_weak'.split()
    result = {}
    for group,start,keys in [('A','2014-06',base),('B','2019-08',base+extra)]:
        rows = defaultdict(list)
        for t in samples(start):
            y = returns(t,20)[1]
            r = np.where(x['segid'][t]==x['segid'][t-60],x['logA'][t]-x['logA'][t-60],np.nan)
            cols = dict(intercept=np.ones(N),money=rf.rank_pct(np.where(U[t],money[t],np.nan))-.5,
                        return60=rf.rank_pct(np.where(U[t],r,np.nan))-.5)
            ok = np.isfinite(y+cols['money']+cols['return60'])
            for k in keys:
                if F[k][t,ok].sum() >= 10:
                    cols[k] = F[k][t]
            design = np.column_stack(list(cols.values()))[ok]
            beta,_,rank,_ = np.linalg.lstsq(design,y[ok],rcond=None)
            if rank == len(cols):
                for k,b in zip(cols,beta):
                    rows[k].append((D[t][:7],b,ok.sum()))
        result[group] = summarize(rows,rows if group=='B' else ())
    return result


def factors():
    result = dict(ols=regression(),single={},seasonal={})
    keys = [k for k in F if F[k].ndim==2]
    for h in (20,60):
        rows = defaultdict(list)
        for t in samples(h=h):
            y = returns(t,h)[1]
            for k in keys:
                add(rows,k,t,y[F[k][t]])
        result['single'][h] = summarize(rows,CHIP+SECTOR)
        feb = defaultdict(list)
        for t in samples('2006-01',h):
            m = target(D[t])
            if m[5:] not in ('01','02'):
                continue
            flags_m = rev_flags(m)
            y = returns(t,h)[1]
            for k in (['rev_core_single'] if m.endswith('01') else ['rev_core_prod','rev_core_single','rev_core_avg']):
                a = y[flags_m[k] & np.isfinite(y)]
                feb[m[5:]+'_'+k].append(dict(month=m,count=len(a),excess=a.mean() if len(a) else None))
        result['seasonal'][h] = {k:dict(years=v,averageCount=np.mean([r['count'] for r in v]),
            summary=stats([(r['month'],r['excess'],r['count']) for r in v if r['count']])) for k,v in feb.items()}
    print('旗標 20日 60日 A係數 B係數')
    for k in keys:
        print(k,*[result['single'][h][k]['all']['mean'] for h in (20,60)],
              *[round(g[k]['all']['mean'],3) if k in g else '-' for g in result['ols'].values()])
    return result


def lists(t):
    l,a,ma,b = L[t],A[t],F['ma20'][t],F['below20'][t]
    good = ma & (a==0)
    masks = {}
    for i in range(4):
        for key,ok in [('all',True),('clean',good),('below20',b),('avoid',a>=1)]:
            masks[f'L{i}_{key}'] = (l==i) & ok
    for i in (1,2):
        masks[f'L>={i}'] = good & (l>=i)
    bits = F['rev_core'][t]*1+F['earn_top'][t]*2+F['breakout'][t]*4
    for j,key in enumerate(['rev','earn','rev+earn','price','rev+price','earn+price'],1):
        masks[key] = good & (bits==j)
    for key,avoid in [('A1',a==1),('A>=2',a>=2)]:
        masks[key] = avoid
        masks[key+'_below20'] = avoid & b
        masks[key+'_belowBoth'] = avoid & b & F['below60'][t]
    for k in ['gm_up','near_high','sector_strong15','insti_all','foreign3','r20_hot']:
        masks['yes_'+k] = masks['L>=1'] & F[k][t]
        masks['no_'+k] = masks['L>=1'] & ~F[k][t]
    return masks


def combos():
    rng = np.random.default_rng(817)
    recent = defaultdict(list)
    for t in range(T-60,T):
        for key,v in lists(t).items():
            recent[key].append((v & U[t]).sum())
    result = dict(recent60={k:np.mean(v) for k,v in recent.items()},excess={},random={})
    for h in (20,60):
        rows,sim = defaultdict(list),defaultdict(list)
        late = set()
        for t in samples(h=h):
            y = returns(t,h)[1]
            masks = lists(t)
            pool = y[F['ma20'][t] & (A[t]==0) & np.isfinite(y)]
            for key,mask in masks.items():
                if key[3:] in CHIP+SECTOR or key[4:] in CHIP+SECTOR:
                    late.add(key)
                    if D[t] < ('2019-07' if 'sector' in key else '2019-01'):
                        continue
                add(rows,key,t,y[mask])
                if key.startswith('yes_'):
                    k = key[4:]
                    if key in late:
                        late.add('diff_'+k)
                    one,two = y[mask],y[masks['no_'+k]]
                    if np.isfinite(one).any() and np.isfinite(two).any():
                        rows['diff_'+k].append((D[t][:7],np.nanmean(one)-np.nanmean(two),np.isfinite(one).sum()))
                if key in ('L>=1','L>=2'):
                    n = np.isfinite(y[mask]).sum()
                    if n:
                        draws = np.argpartition(rng.random((500,len(pool))),n-1,axis=1)[:,:n]
                        sim[key].append(pool[draws].mean(1))
        result['excess'][h] = summarize(rows,late)
        result['random'][h] = {}
        for k,v in sim.items():
            avg = np.mean(v,axis=0)
            observed = result['excess'][h][k]['all']['mean']
            result['random'][h][k] = dict(draws=500,observed=observed,randomMean=avg.mean(),
                percentile=100*np.mean(avg<=observed))
        print(h,result['random'][h])
    print('名單 近期檔數 20日 60日')
    for k,n in result['recent60'].items():
        print(k,round(n,1),*[result['excess'][h][k]['all']['mean'] for h in (20,60)])
    return result


def short():
    cfg = read(DATA/'stock-futures-list.json')
    futures = np.array([c in cfg['stocks'] for c in C])
    result = dict(warning=f"期貨篩選使用 {cfg.get('fetched')} 名單，有事後偏差。未計借券限制與借券費。")
    print(result['warning'])
    for h in (20,60):
        groups = defaultdict(list)
        for t in samples(h=h):
            y = -returns(t,h)[0]-.585
            regimes = dict(all=True,above60=F['above_market'][t],below60=F['below_market'][t],
                           low=F['k'][t]<=1,high=F['k'][t]>=2)
            masks = {k:F[k][t] for k in ('rev_drop','earn_bottom','cl_bottom')}
            masks.update({'A>=1':A[t]>=1,'A>=2':A[t]>=2})
            for k,v in masks.items():
                for b,f in itertools.product((False,True),repeat=2):
                    key = k+('_belowBoth' if b else '')+('_futures' if f else '')
                    mask = v & (F['below20'][t]&F['below60'][t] if b else True) & (futures if f else True)
                    for regime,ok in regimes.items():
                        if ok:
                            add(groups,key+'/'+regime,t,y[mask])
        result[h] = summarize(groups)
        for k,v in result[h].items():
            if k.endswith('/all'):
                print(h,k,v['all']['mean'],v['all']['t'])
    return result


def trade_metrics(r,days):
    r = np.asarray(r)
    wins,losses = r[r>0],r[r<0]
    return dict(trades=len(r),mean=r.mean() if len(r) else None,win=100*len(wins)/len(r) if len(r) else None,
                payoff=-wins.mean()/losses.mean() if len(wins) and len(losses) else None,
                days=np.mean(days) if len(days) else None,
                worst5=np.sort(r)[:math.ceil(.05*len(r))].mean() if len(r) else None)


def horizon():
    masks = {k:F[k] for k in ('rev_core','earn_top','breakout_strong_day','rev_drop','earn_bottom','cl_bottom')}
    for k in ('earn_top','earn_bottom'):
        masks[k] = F[k] & (F['earn_age']==0)
    masks.update({'L>=1':(L>=1)&F['ma20']&(A==0),'L>=2':(L>=2)&F['ma20']&(A==0),'A>=2':A>=2})
    events = defaultdict(dict)
    for k,v in masks.items():
        for t,js in rising(v,'2014-06'):
            events[t][k] = js
    holds = [5,10,20,40,60,90]
    rules = ['hold20','hold60','ma20','stop60','stopMA']
    months = defaultdict(lambda:defaultdict(list))
    exits = defaultdict(list)
    pending = defaultdict(int)
    for t,groups in sorted(events.items()):
        # 同一訊號日、相同出場日共用母體報酬。
        js = np.unique(np.concatenate(list(groups.values())))
        valid = np.isfinite(x['gap'][t+1,js]) & x['traded'][t+1,js]
        js = js[valid]
        if not len(js):
            continue
        idx = np.full(N,-1)
        idx[js] = np.arange(len(js))
        lookup = {k:idx[v][idx[v]>=0] for k,v in groups.items()}
        end = T-t-1
        ma = np.full(len(js),end)
        stop = ma.copy()
        entry = x['logA'][t,js]+np.log(x['gap'][t+1,js])
        for h in range(1,end):
            i = t+h
            brk = x['segid'][i,js]!=x['segid'][t+1,js]
            ma[(ma==end)&(F['below20'][i,js]|brk)] = h
            stop[(stop==end)&(brk | (x['traded'][i,js] & (x['logA'][i,js]<=entry+math.log(.9))))] = h
            if h>=60 and (ma<end).all():
                break
        durations = [np.full(len(js),20),np.full(len(js),60),ma,np.minimum(stop,60),np.minimum(stop,ma)]
        table = {}
        for h in set(holds).union(*map(set,durations)):
            if h >= end:
                continue
            raw,ex = returns(t,h)
            table[h] = raw[js],ex[js]
            if h in holds:
                for k,ids in lookup.items():
                    months[k,h][D[t+1][:7]].extend(ex[js[ids]])
        for rule,dur in zip(rules,durations):
            for k,ids in lookup.items():
                for j in ids:
                    h = dur[j]
                    if h >= end:
                        pending[k,rule] += 1
                    else:
                        a,b = table[h]
                        if np.isfinite(a[j]+b[j]):
                            exits[k,rule].append((a[j]-.585,b[j]-.585,h))
    result = dict(horizons={},exits={},note='出場績效以單筆多頭扣 0.585% 計，未觸發或觀察期不足列 pending，不納入平均')
    for k in masks:
        result['horizons'][k] = {}
        result['exits'][k] = {}
        for h in holds:
            rows = [(m,np.nanmean(v),np.isfinite(v).sum()) for m,v in months[k,h].items() if np.isfinite(v).any()]
            result['horizons'][k][h] = stats(rows)
        for rule in rules:
            a,b,days = np.array(exits[k,rule]).reshape(-1,3).T
            result['exits'][k][rule] = dict(**trade_metrics(a,days),excess=b.mean() if len(b) else None,
                                            pending=pending[k,rule])
        print(k,*[v['mean'] for v in result['horizons'][k].values()])
    return result


def risk(nav):
    path = np.r_[1.,nav]
    ret = path[1:]/path[:-1]-1
    return dict(cagr=(path[-1]**(245/len(ret))-1)*100,mdd=100*(path/np.maximum.accumulate(path)-1).min(),
                sharpe=ret.mean()/ret.std()*math.sqrt(245) if ret.std()>0 else None)


def simulate(config,lo,hi,slip,seed):
    e,rule,n,cap = config
    rng = random.Random(seed)
    buy,sell = 1+rf.BUY_COST+slip-.003,1-rf.SELL_COST-slip+.003
    cash = 1.
    held,blocked = {},{}
    trades,days,nav,weights = [],[],[],[]
    retry = []
    for i in range(lo,hi+1):
        t = i-1
        gap,mult,force,canbuy,cansell,below,invalid = market[i]
        # 下單順序僅使用昨收資訊，開盤賣單未成時不超買。
        slots = n-len(held)+sum(z[3] for z in held.values())
        orders = []
        if slots:
            pool = candidates[e][t]
            ready = [j for j in retry if j in pool and j not in held and i>blocked.get(j,-1)]
            orders = ready[:slots]
            if len(orders)<slots:
                valid = [j for j in pool if j not in held and i>blocked.get(j,-1) and j not in ready]
                orders += rng.sample(valid,min(len(valid),slots-len(orders)))
        retry = []
        for j,z in list(held.items()):
            if not force[j]:
                z[0] *= gap[j]
                if not (z[3] and cansell[j]):
                    continue
            proceeds = z[0]*sell
            cash += proceeds
            trades.append(100*(proceeds/z[1]-1))
            days.append(i-z[2])
            del held[j]
            blocked[j] = i+20
        invested = sum(z[0] for z in held.values())
        total = invested+cash
        budget = total/n
        room = min(cash,total*(F['k'][t]*.25 if cap else 1)-invested)
        for j in orders:
            if room+1e-12 < budget or len(held)>=n:
                break
            if not canbuy[j]:
                retry.append(j)
                continue
            held[j] = [budget/buy,budget,i,False]
            cash -= budget
            room -= budget
        value = 0.
        for j,z in held.items():
            z[0] *= mult[j]
            value += z[0]
            if rule==1:
                exit_now = below[j]
            elif rule==2:
                exit_now = i+1-z[2]>=60
            elif rule==3:
                exit_now = i+1-z[2]>=60 or z[0]<=.9*z[1]
            else:
                exit_now = invalid[j] or z[0]<=.9*z[1]
            z[3] = z[3] or exit_now
        weights.append(100*value/(cash+value))
        nav.append(cash+value)
    for v,b,s,_ in held.values():
        trades.append(100*(v*sell/b-1))
        days.append(hi-s)
    nav[-1] = cash+value*sell
    return dict(**risk(nav),exposure=np.mean(weights),**trade_metrics(trades,days))


def worker(config):
    e,rule,n,cap = config
    key = f'E{e}_X{rule}_N{n}_U{cap}'
    out = {}
    for slip in (.003,.001):
        for period,(lo,hi) in periods.items():
            metrics = [simulate(config,lo,hi,slip,seed) for seed in range(5)]
            vals = {k:np.array([m[k] for m in metrics],float) for k in metrics[0]}
            out[slip,period] = {label:{k:fn(v) for k,v in vals.items()} for label,fn in
                                [('mean',np.nanmean),('min',np.nanmin),('max',np.nanmax)]}
    return key,out


def benchmarks(lo,hi):
    px = {r['date']:r for r in read(BT/'benchmark/0050-TaiwanStockPrice.json')['data']}
    level = d['etf0050']
    w,old,cash,units = [],0.,1.,0.
    paths = {'0050':[],'0050_k':[]}
    initial = None
    for i in range(lo,hi+1):
        r = px.get(D[i])
        if r and r['open'] and r['close']:
            price = level[i]*r['open']/r['close']
            if initial is None:
                initial = price
            old = F['k'][i-1]*.25
            total = cash+units*price
            units,cash = total*old/price,total*(1-old)
        w.append(old)
        paths['0050'].append(level[i]/initial if initial else 1.)
        paths['0050_k'].append(cash+units*level[i])
    return {k:dict(**risk(v),exposure=100 if k=='0050' else 100*np.mean(w)) for k,v in paths.items()}


def portfolio():
    global market,candidates,periods
    periods = {'A':(ix('2014-06-16'),ix('2021-01-01')-1),'B':(ix('2021-01-04'),T-1)}
    candidates = {}
    ma = F['ma20']
    for e,mask in enumerate([F['rev_core']&ma,F['earn_top']&ma,F['breakout']&ma,
                            (L>=1)&ma&(A==0),(L>=2)&ma&(A==0),(L>=1)&ma,(L>=1)&(A==0)],1):
        candidates[e] = [np.flatnonzero(v).tolist() for v in U & mask]
    market = {}
    last = np.zeros(N,int)
    for i in range(T):
        tr = x['traded'][i]
        last[tr] = i
        gap = x['gap'][i]
        can = tr & np.isfinite(gap)
        lim = rf.limit_rate(D[i])-.003
        force = np.isnan(d['g'][i]) | (i-last>=20)
        mult = np.where(can,x['intraday'][i],d['g'][i])
        market[i] = (np.where(can,gap,1),np.where(np.isfinite(mult),mult,1),force,
                     can & (gap-1<lim),can & (gap-1 > -lim),F['below20'][i],(L[i]==0)|(A[i]>=1))
    grid = list(itertools.product(range(1,8),range(1,5),(10,20),(0,1)))
    result = dict(seeds=list(range(5)),benchmark={k:benchmarks(*v) for k,v in periods.items()},
                  dates={k:[D[a],D[b]] for k,(a,b) in periods.items()},slippage={},
                  note='0050 含息與按前日 k 開盤再平衡的對照不扣交易成本。期末持股收盤扣賣出成本。')
    # fork 共用唯讀面板，工作與種子無關。
    with mp.get_context('fork').Pool(6) as pool:
        all_runs = {}
        for i,(name,run) in enumerate(pool.imap_unordered(worker,grid),1):
            all_runs[name] = run
            if i%16==0:
                print('完成',i,'/112',flush=True)
    for slip in (.003,.001):
        data = {p:{k:all_runs[k][slip,p] for k in sorted(all_runs)} for p in periods}
        ranks = {}
        for p,rows in data.items():
            order = sorted(rows,key=lambda k:-rows[k]['mean']['sharpe'])
            ranks[p] = {k:i for i,k in enumerate(order,1)}
            for k,v in rows.items():
                v['rank'] = ranks[p][k]
        best = min(ranks['A'],key=ranks['A'].get)
        corr = np.corrcoef([[r[k] for k in sorted(r)] for r in ranks.values()])[0,1]
        result['slippage'][slip] = dict(periods=data,bestA=best,rankB=ranks['B'][best],spearman=corr)
        print(slip,best,ranks['B'][best],corr)
    return result


if __name__ == '__main__':
    main()
