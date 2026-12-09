#!/usr/bin/env python3
"""Task B: cache-only TX basis study; Python standard library, no HTTP or shared writes.

FROZEN SPECIFICATION (before running):
- P1/P2/P2b and t+1-close entry / 5,10,20,60-session exits as companion study.
- Main close; settlement is a complete alternate price sensitivity, not a third
  search axis. Monthly contracts only, position session, no spread contracts.
- Roll to next monthly contract on expiry and previous INDEX trading day.
  Expiry = third Wednesday adjusted forward to first cached index session.
- raw = close basis / spot. adjusted = annualized raw minus historical same
  calendar-month AND calendar-DTE bucket median (1-7/8-14/15-21/22+ days).
  Historical reference uses earlier YEARS only, minimum 10 observations.
  This removes historical seasonal carry, NOT a true implied-dividend estimate.
- For each raw/adjusted series: prior 250 consecutive valid index sessions,
  percentile excludes today. B1: actual AND series basis negative, percentile<=q, DD>=8%.
  B2: B1 extreme at t-5, actual basis still negative at t, 5-day series recovery
  >=0.5 prior-250 population sigma. B3: B1 and prior-250 net percentile<=10.
  B4: spot<0, delta gross short>0, actual negative basis on >=2 consecutive days.
- q candidates = [5,10,15], requested reference q=10. No additional search.
  20 distinct candidate rules: 2*(3 rules*3 q + 1 B4); 4 horizons, 3 periods.
  Select q per family/series using training matched-DD 20d excess, n>=5;
  deterministic lower-q tie break. P1->P2 chronological; reverse is transfer only.
- Cooldown global per rule: next allowed t >= previous t+20. No reset at splits.
- Outcomes and baselines must finish within phase. Eligibility requires the
  series' prior-250 history and net prior-250 history (shared across all rules).
  Baseline includes signals; joint calendar-month block bootstrap, 1000 draws.
- Zigzag retrospective 10% confirmed lows only, complete +/-10-day windows.
- Gross short top decile is descriptive within each phase, never signal input.
  Correlations use same-contract basis change to avoid roll jumps.
- No fees; index price returns exclude dividends; MAE uses intraday lows after
  entry close. All decimal units except percentiles and named point fields.
"""
import calendar
import hashlib
import importlib.util
import json
import math
import statistics as st
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'data/backtest/foreign-futures'
OUT = ROOT / 'data/backtest/futures-basis'
CHARTS = ROOT / 'research/factor-lab/charts/2026-11-06-futures-basis'
spec = importlib.util.spec_from_file_location('foreign', ROOT/'scripts/research-foreign-futures-short.py')
f = importlib.util.module_from_spec(spec)
spec.loader.exec_module(f)
QS = (5, 10, 15)
METHODS = ('raw', 'adjusted')


BOOT_CACHE = {}
INPUT_HASHES = {}


def excess_bootstrap(data, signals, baseline, h):
    """Same joint month bootstrap as companion, shared draws across rules.

    Cache resampled BASELINE sufficient statistics; signal statistics are
    recomputed with the very same month multiplicities. No independent draws
    of signals/baseline; the resampled bucket mix is recalculated each draw.
    """
    signature = (h, tuple(baseline))
    if signature not in BOOT_CACHE:
        groups = defaultdict(lambda: [0.]*8)
        for i in baseline:
            cell = groups[data[i]['date'][:7]]
            b = data[i]['ddBucket']
            cell[b] += f.forward(data,i,h)
            cell[b+4] += 1
        months = sorted(groups)
        values = [groups[m] for m in months]
        generator = f.rng('basis-shared-'+str(h)+'-'+','.join(data[i]['date'] for i in baseline))
        draws = []
        for _ in range(f.BOOT):
            weights = Counter(generator.choices(range(len(months)),k=len(months)))
            totals = [sum(values[j][b]*w for j,w in weights.items()) for b in range(8)]
            draws.append((weights,totals))
        BOOT_CACHE[signature] = (months,values,draws)
    months,values,draws = BOOT_CACHE[signature]
    month_index = {m:j for j,m in enumerate(months)}
    cells = defaultdict(lambda: [0.]*8)
    for i in signals:
        cell = cells[month_index[data[i]['date'][:7]]]
        b=data[i]['ddBucket'];cell[b]+=f.forward(data,i,h);cell[b+4]+=1
    baseline_sums=[sum(v[b] for v in values) for b in range(8)]
    matched = f.avg([baseline_sums[data[i]['ddBucket']]/baseline_sums[data[i]['ddBucket']+4] for i in signals])
    overall = sum(baseline_sums[:4])/len(baseline) if baseline else None
    point = f.avg([f.forward(data,i,h) for i in signals])
    all_draws=[];matched_draws=[]
    if signals:
        for weights, totals in draws:
            selected = [(v,weights.get(j,0)) for j,v in cells.items() if weights.get(j,0)]
            sums = [sum(v[b]*w for v,w in selected) for b in range(8)]
            ns=sum(sums[4:]);nb=sum(totals[4:])
            if not ns or not nb: continue
            sr=sum(sums[:4])/ns
            all_draws.append(sr-sum(totals[:4])/nb)
            if all(not sums[b+4] or totals[b+4] for b in range(4)):
                match=sum(sums[b+4]*(totals[b]/totals[b+4] if totals[b+4] else 0) for b in range(4))/ns
                matched_draws.append(sr-match)
    return {'allBaseline':overall,'matchedDrawdownBaseline':matched,
            'allExcess':point-overall if point is not None and overall is not None else None,
            'matchedExcess':point-matched if point is not None and matched is not None else None,
            'allExcessCI95':f.ci(all_draws),'matchedExcessCI95':f.ci(matched_draws),
            'bootstrapValidDraws':len(matched_draws),'baselineN':len(baseline),
            'baselineBucketCounts':{str(b):int(baseline_sums[b+4]) for b in range(4)}}


def read(path):
    content = path.read_bytes()
    if path.parent == SOURCE:
        INPUT_HASHES[path.name] = hashlib.sha256(content).hexdigest()
    return json.loads(content)


def dump(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2, allow_nan=False)+'\n')


def payload(path):
    return read(path)['response']['data']


def expiry(contract, sessions):
    year, month = int(contract[:4]), int(contract[4:])
    first = date(year, month, 1)
    third = first + timedelta(days=(2-first.weekday()) % 7 + 14)
    # Historical holiday adjustment based solely on index trading calendar,
    # not observed final appearance of a contract (would use future quotes).
    for offset in range(10):
        candidate = (third + timedelta(days=offset)).isoformat()
        if candidate in sessions:
            return candidate
    return third.isoformat()  # future expiry; third Wednesday, flagged below


def load():
    source = read(SOURCE/'results.json')
    rows = source['daily']
    prices = {}
    for path in sorted(SOURCE.glob('TaiwanStockPrice-TAIEX-*.json')):
        for r in payload(path):
            if r['close'] > 0:
                assert r['date'] not in prices
                prices[r['date']] = r
    contracts = defaultdict(dict)
    excluded = defaultdict(int)
    for path in sorted(SOURCE.glob('TaiwanFuturesDaily-TX-*.json')):
        for r in payload(path):
            if r['trading_session'] != 'position':
                excluded['after_market'] += 1
                continue
            if '/' in r['contract_date'] or len(r['contract_date']) != 6 or not r['contract_date'].isdigit():
                excluded['spread_or_nonmonthly'] += 1
                continue
            assert r['contract_date'] not in contracts[r['date']]
            contracts[r['date']][r['contract_date']] = r
    sessions = sorted(prices)
    day_index = {d:i for i,d in enumerate(sessions)}
    expiries = {c:expiry(c, prices) for v in contracts.values() for c in v}
    prepared = {}
    allbasis = []
    for d in sorted(contracts):
        if d not in prices or d > rows[-1]['date']:
            continue
        choices = sorted(c for c in contracts[d] if expiries[c] >= d)
        if not choices:
            continue
        front = choices[0]
        ed = expiries[front]
        near_expiry = ed in day_index and day_index[ed]-day_index[d] <= 1
        contract = choices[1] if near_expiry and len(choices)>1 else front
        if near_expiry and contract == front:
            excluded['missing_next_on_roll'] += 1
            continue
        r = contracts[d][contract]
        p = prices[d]['close']
        dte = (date.fromisoformat(expiries[contract])-date.fromisoformat(d)).days
        if dte <= 0 or r['close'] <= 0 or r['settlement_price'] <= 0 or r['volume'] <= 0:
            excluded['invalid_selected_quote'] += 1
            continue
        record = {'date':d, 'contract':contract, 'expiry':expiries[contract], 'dte':dte,
                  'expiryBeyondCalendar':expiries[contract]>sessions[-1],
                  'dteBucket':min((dte-1)//7,3), 'rollWindow':near_expiry,
                  'frontContract':front, 'close':p, 'futuresClose':r['close'],
                  'futuresSettlement':r['settlement_price'], 'volume':r['volume'],
                  'basisPoints':r['close']-p, 'settlementBasisPoints':r['settlement_price']-p,
                  'raw':r['close']/p-1, 'settlementRaw':r['settlement_price']/p-1}
        record['annualized'] = record['raw']*365/dte
        record['settlementAnnualized'] = record['settlementRaw']*365/dte
        # A far-minus-near spread identifies net carry, not dividends alone;
        # retain it as a diagnostic without inventing a risk-free-rate series.
        farther = [c for c in choices if c>contract and contracts[d][c]['settlement_price']>0]
        record['farContract'] = farther[0] if farther else None
        record['farMinusNearPoints'] = (contracts[d][farther[0]]['settlement_price']-r['settlement_price']) if farther else None
        prior_d = sessions[day_index[d]-1] if day_index[d]>0 else None
        previous = contracts.get(prior_d,{}).get(contract)
        if previous and previous['close']>0 and previous['settlement_price']>0:
            record['sameContractDeltaRaw'] = record['raw']-(previous['close']/prices[prior_d]['close']-1)
            record['sameContractDeltaSettlementRaw'] = record['settlementRaw']-(previous['settlement_price']/prices[prior_d]['close']-1)
        else:
            record['sameContractDeltaRaw'] = record['sameContractDeltaSettlementRaw'] = None
        allbasis.append(record)
    references = {}
    def get_reference(day, bucket):
        key = (day[:4], day[5:7], bucket)
        if key not in references:
            references[key] = [v for v in allbasis if v['date'][:4]<key[0]
                               and v['date'][5:7]==key[1] and v['dteBucket']==bucket]
        return references[key]
    for r in allbasis:
        ref = get_reference(r['date'], r['dteBucket'])
        r['seasonalReferenceN'] = len(ref)
        for prefix, field in (('', 'annualized'), ('settlement', 'settlementAnnualized')):
            center = st.median([p[field] for p in ref]) if len(ref)>=10 else None
            key = 'adjusted' if not prefix else 'settlementAdjusted'
            r[key] = r[field]-center if center is not None else None
            r[key+'Reference'] = center
        # Evaluate yesterday with today's chosen contract and yesterday's
        # independently available seasonal reference, even on a roll day.
        prev_index = day_index[r['date']]-1
        previous_date = sessions[prev_index] if prev_index>=0 else None
        previous_quote = contracts.get(previous_date,{}).get(r['contract'])
        for adjusted, quote_key in (('adjusted','close'),('settlementAdjusted','settlement_price')):
            delta_key = 'sameContractDelta'+adjusted[0].upper()+adjusted[1:]
            r[delta_key] = None
            if previous_quote and previous_quote[quote_key]>0 and r[adjusted] is not None:
                previous_dte = (date.fromisoformat(r['expiry'])-date.fromisoformat(previous_date)).days
                previous_bucket = min((previous_dte-1)//7,3)
                past = get_reference(previous_date, previous_bucket)
                if previous_dte>0 and len(past)>=10:
                    prior_field = 'annualized' if adjusted=='adjusted' else 'settlementAnnualized'
                    prior_center = st.median(v[prior_field] for v in past)
                    prior_adjusted = (previous_quote[quote_key]/prices[previous_date]['close']-1)*365/previous_dte-prior_center
                    r[delta_key] = r[adjusted]-prior_adjusted
        prepared[r['date']] = r
    data = []
    for r in rows:
        z = dict(r)
        z.update(prepared.get(r['date'], {}))
        for field in ('raw','adjusted','settlementRaw','settlementAdjusted'):
            z.setdefault(field,None)
        data.append(z)
    return source, data, allbasis, prices, contracts, dict(excluded)


def build(data, method, settlement=False):
    field = ('settlement'+method.title()) if settlement else method
    signfield = 'settlementRaw' if settlement else 'raw'
    pct, sigma, netpct, valid = {}, {}, {}, set()
    for i,r in enumerate(data):
        if i < 250 or r[field] is None:
            continue
        history = [z[field] for z in data[i-250:i]]
        nets = [z['net'] for z in data[i-250:i]]
        if any(x is None for x in history+nets):
            continue
        valid.add(i)
        pct[i] = f.percentile(history,r[field])
        sigma[i] = f.pop_sd(history)
        netpct[i] = f.percentile(nets,r['net'])
    result = {}
    for family in ('B1','B2','B3','B4'):
        for q in (QS if family!='B4' else (10,)):
            b1 = {i for i in valid if data[i][signfield]<0 and data[i][field]<0 and pct[i]<=q and data[i]['drawdown250']>=.08}
            def panic(i):
                return (i>=1 and data[i][signfield] is not None and data[i][signfield]<0
                        and data[i]['spot'] is not None and data[i]['spot']<0
                        and data[i]['d1_gross_short'] is not None and data[i]['d1_gross_short']>0)
            raw = []
            for i in sorted(valid):
                hit = (i in b1 if family=='B1' else
                       i-5 in b1 and data[i][signfield]<0 and data[i][field]-data[i-5][field]>=.5*sigma[i] if family=='B2' else
                       i in b1 and netpct[i]<=10 if family=='B3' else
                       panic(i) and panic(i-1))
                if hit:
                    raw.append(i)
            cooled = []
            for i in raw:
                if not cooled or i-cooled[-1]>=20:
                    cooled.append(i)
            key = f'{family}_q{q}'
            result[key] = {'raw':raw,'cooled':cooled,'family':family,'q':q}
    return result, valid


def evaluate(data, indices, valid, phase, events, key):
    selected = [i for i in indices if f.in_period(data,i,phase)]
    out = {'signalCount':len(selected),'smallSample':len(selected)<5,
           'signalDates':[data[i]['date'] for i in selected], 'horizons':{}}
    for h in f.HORIZONS:
        baseline = [i for i in sorted(valid) if f.in_period(data,i,phase,end=i+1+h)]
        base_set = set(baseline)
        eligible = [i for i in selected if i in base_set]
        out['horizons'][str(h)] = {**f.summary([f.forward(data,i,h) for i in eligible]),
            **excess_bootstrap(data,eligible,baseline,h),
            'observations':[{'date':data[i]['date'],'entryDate':data[i+1]['date'],
                             'exitDate':data[i+1+h]['date'],'return':f.forward(data,i,h)} for i in eligible]}
    eligible = [i for i in selected if f.in_period(data,i,phase,end=i+21)]
    maes = [min(0,min(z['low'] for z in data[i+2:i+22])/data[i+1]['close']-1) for i in eligible]
    out['mae20'] = {**f.summary(maes),'worst':min(maes) if maes else None,
                    'falseSignalRateFurtherDrop5pct':f.avg([float(v<=-.05) for v in maes]),
                    'observations':[{'date':data[i]['date'],'mae':v} for i,v in zip(eligible,maes)]}
    lows = [e['lowIndex'] for e in events if not e['ongoing'] and phase in e['phase']
            and e['lowIndex']-10>=0 and e['lowIndex']+10<len(data)]
    caught = [j for j in lows if any(abs(i-j)<=10 for i in selected)]
    out['timing10pct'] = {'confirmedLows':len(lows),'caughtWithin10':len(caught),
                          'captureRate':len(caught)/len(lows) if lows else None,
                          'smallSample':len(lows)<5,'lowDates':[data[j]['date'] for j in lows],
                          'caughtLowDates':[data[j]['date'] for j in caught]}
    return out


def descriptive(data):
    result = {}
    for phase in f.PERIODS:
        rows = [r for i,r in enumerate(data) if f.in_period(data,i,phase) and r['raw'] is not None]
        correlations = {}
        for x in ('d1_gross_short','d1_net'):
            for y in ('raw','annualized','adjusted','sameContractDeltaRaw','sameContractDeltaAdjusted','settlementRaw','settlementAdjusted','sameContractDeltaSettlementRaw','sameContractDeltaSettlementAdjusted'):
                pairs = [(r['date'][:7],r[x],r[y]) for r in rows if r[x] is not None and r[y] is not None]
                correlations[x+'__'+y] = f.clustered_corr(pairs,phase+x+y)
        changes = [r['d1_gross_short'] for r in rows if r['d1_gross_short'] is not None]
        cutoff = f.quantile(changes,.90)
        top = [r for r in rows if r['d1_gross_short'] is not None and r['d1_gross_short']>=cutoff and r['d1_gross_short']>0]
        counts = {}
        for sign,condition in (('positive',lambda r:r['raw']>0),('negative',lambda r:r['raw']<0),('zero',lambda r:r['raw']==0)):
            sample = [r for r in top if condition(r)]
            counts[sign] = {'n':len(sample),'share':len(sample)/len(top) if top else None,
                            'spotBuy':sum(r['spot'] is not None and r['spot']>0 for r in sample),
                            'spotSell':sum(r['spot'] is not None and r['spot']<0 for r in sample),
                            'spotZero':sum(r['spot']==0 for r in sample),
                            'spotMissing':sum(r['spot'] is None for r in sample)}
        monthgroups = defaultdict(list)
        for r in rows:
            monthgroups[r['date'][:7]].append(r)
        generator, shares = f.rng('top-share-'+phase), []
        blocks = list(monthgroups.values())
        for _ in range(f.BOOT):
            sample = [r for block in generator.choices(blocks,k=len(blocks)) for r in block if r['d1_gross_short'] is not None]
            threshold = f.quantile([r['d1_gross_short'] for r in sample],.90)
            extreme = [r for r in sample if r['d1_gross_short']>=threshold and r['d1_gross_short']>0]
            if extreme:
                shares.append(sum(r['raw']>0 for r in extreme)/len(extreme))
        result[phase] = {'n':len(rows),'correlations':correlations,
                         'topDecileGrossShortIncrease':{'thresholdContracts':cutoff,'n':len(top),
                            'smallSample':len(top)<5,'basisSign':counts,'positiveShareCI95':f.ci(shares),
                            'observations':[{'date':r['date'],'deltaGrossShort':r['d1_gross_short'],
                                             'basis':r['raw'],'spot':r['spot']} for r in top]}}
    return result


def oos(studies):
    output = []
    for method, study in studies.items():
        for family in ('B1','B2','B3','B4'):
            for train,test in (('P1','P2'),('P2','P1')):
                ranking = []
                for key,phases in study['statistics'].items():
                    if not key.startswith(family+'_'):
                        continue
                    cell = phases[train]['horizons']['20']
                    ranking.append({'rule':key,'n':cell['n'],'score':cell['matchedExcess'],
                                    'eligible':cell['n']>=5 and cell['matchedExcess'] is not None})
                candidates = [v for v in ranking if v['eligible']]
                best = max(candidates,key=lambda v:(v['score'],-int(v['rule'].split('q')[1]))) if candidates else None
                output.append({'method':method,'family':family,'train':train,'test':test,
                               'chronologicalOutOfSample':train=='P1','ranking':ranking,
                               'selected':best['rule'] if best else None,
                               'testResults':study['statistics'][best['rule']][test] if best else None})
    return output


class SVG(f.SVG):
    def write(self,name):
        content = ''.join(self.parts)+'</svg>'
        ET.fromstring(content)
        (CHARTS/name).write_text(content)


def bars(title,subtitle,labels,series,name,unit='%',limits=None):
    chart = SVG(title,subtitle)
    values = [v for _,v,_ in series if v is not None]
    if not values:
        chart.text(80,150,'樣本不足')
        chart.write(name)
        return
    low,high = limits or (min(0,min(values)),max(0,max(values)))
    step = max(1,math.ceil((high-low or 1)/5))
    low,high = math.floor(low/step)*step,math.ceil(high/step)*step
    if high==low: high=low+step
    fy = lambda y:330-(y-low)/(high-low)*250
    for y in range(int(low),int(high)+1,step):
        chart.line(65,fy(y),770,fy(y))
        chart.text(58,fy(y)+4,f'{y}{unit}',anchor='end',size=10)
    for k,(label,value,color) in enumerate(series):
        x = 90+(k+.5)*650/len(series)
        if value is not None:
            yy = min(fy(value),fy(0))
            chart.parts.append(f'<rect x="{x-16:.2f}" y="{yy:.2f}" width="32" height="{max(1,abs(fy(value)-fy(0))):.2f}" fill="{color}"/>')
            chart.text(x,fy(value)-7 if value>=0 else fy(value)+16,f'{value:.1f}{unit}',anchor='middle',size=10)
        else: chart.text(x,fy(0)-10,'無樣本',anchor='middle',size=10)
        chart.text(x,351,label,anchor='middle',size=10)
        if labels: chart.text(x,369,labels[k],anchor='middle',size=9)
    chart.write(name)


def charts(data, desc, studies):
    means = []
    for m in range(1,13):
        rows = [r for r in data if int(r['date'][5:7])==m and r['raw'] is not None]
        means.append((str(m)+'月',f.avg([r['raw']*10000 for r in rows]),f.COLORS[0]))
    bars('原始期現貨價差：同曆月分布','已在結算前一交易日換月；單位為指數基點（1基點＝0.01%）',[],means,'01-monthly-raw.svg','基點')
    series = []
    notes = []
    for phase in f.PERIODS:
        top = desc[phase]['topDecileGrossShortIncrease']
        for sign,label,col in (('positive','正',f.COLORS[0]),('negative','逆',f.COLORS[1])):
            series.append((phase+label,100*top['basisSign'][sign]['share'],col))
            notes.append('n='+str(top['basisSign'][sign]['n']))
    bars('外資加空最大一成日：正逆價差占比','同日 gross short 增量；零價差另外記錄；完整信賴區間見結果',notes,series,'02-short-increase-sign.svg',limits=(0,100))
    series=[]
    for phase in f.PERIODS:
        for field,label,col in (('raw','原始',f.COLORS[0]),('adjusted','調整',f.COLORS[1])):
            r=desc[phase]['correlations']['d1_gross_short__'+field]['r']
            series.append((phase+label,r*100 if r is not None else None,col))
    bars('加空變化與價差水準的同期相關','縱軸＝Pearson r × 100；調整值控制到期天數與過往同曆月',[],series,'03-correlations.svg','',(-100,100))
    for method,name,title in (('adjusted','04-adjusted-backtest.svg','調整後價差訊號：20 日報酬'),('raw','05-raw-backtest.svg','原始價差訊號：20 日報酬')):
        series=[];notes=[]
        for phase in ('P1','P2'):
            for j,family in enumerate(('B1','B2','B3','B4')):
                r=studies[method]['statistics'][family+'_q10'][phase]['horizons']['20']
                series.append((phase+' '+family,100*r['mean'] if r['mean'] is not None else None,f.COLORS[j]))
                notes.append('n='+str(r['n'])+(' <5' if r['n']<5 else ''))
        bars(title,'q＝10；t+1 收盤進場；冷卻20日；CI、回撤配對基準見結果',notes,series,name)


def report(out):
    lines = ['# 任務 B：期現貨價差與空單（數字供 reviewer 使用）','',
             f"資料：{out['range'][0]}～{out['range'][1]}，{len(out['daily'])} 個指數交易日；不發出網路請求。",'',
             '## 加空最大一成日', '', '|階段|n|正價差|逆價差|正價差＋買現貨|逆價差＋賣現貨|正價差占比95%CI|',
             '|---|---:|---:|---:|---:|---:|---|']
    pct=lambda x:'—' if x is None else f'{x*100:.2f}%'
    for phase,d in out['descriptive'].items():
        t=d['topDecileGrossShortIncrease'];p=t['basisSign']['positive'];n=t['basisSign']['negative']
        lines.append(f"|{phase}|{t['n']}|{pct(p['share'])}|{pct(n['share'])}|{p['spotBuy']}|{n['spotSell']}|{'～'.join(pct(v) for v in t['positiveShareCI95'])}|")
    lines += ['', '## q=10 主規格：完整 5/10/20/60 日表', '',
              '|序列／規則／階段／天數|n|平均|中位數|勝率|全基準超額[95%CI]|同回撤超額[95%CI]|',
              '|---|---:|---:|---:|---:|---|---|']
    for method in METHODS:
        for family in ('B1','B2','B3','B4'):
            for phase in f.PERIODS:
                v=out['studies'][method]['statistics'][family+'_q10'][phase]
                for h,r in v['horizons'].items():
                    ci=lambda key:'～'.join(pct(z) for z in r[key])
                    lines.append(f"|{method}/{family}/{phase}/{h}|{r['n']}{' (<5)' if r['smallSample'] else ''}|{pct(r['mean'])}|{pct(r['median'])}|{pct(r['winRate'])}|{pct(r['allExcess'])} [{ci('allExcessCI95')}]|{pct(r['matchedExcess'])} [{ci('matchedExcessCI95')}]|")
    lines += ['', '## 20日風險與10% zigzag 捕捉', '', '|序列／規則／階段|MAE n|平均MAE|假訊號率|捕捉／低點|', '|---|---:|---:|---:|---|']
    for method in METHODS:
        for family in ('B1','B2','B3','B4'):
            for phase in f.PERIODS:
                v=out['studies'][method]['statistics'][family+'_q10'][phase];a=v['mae20'];t=v['timing10pct']
                lines.append(f"|{method}/{family}/{phase}|{a['n']}{' (<5)' if a['smallSample'] else ''}|{pct(a['mean'])}|{pct(a['falseSignalRateFurtherDrop5pct'])}|{t['caughtWithin10']}/{t['confirmedLows']}{' (<5低點)' if t['smallSample'] else ''}|")
    lines += ['', '## 門檻轉移（20 日）', '', '|序列／規則|訓練→測試|選到|測試n|平均|同回撤超額|', '|---|---|---|---:|---:|---:|']
    for o in out['outOfSample']:
        v=o['testResults']['horizons']['20'] if o['testResults'] else None
        lines.append(f"|{o['method']}/{o['family']}|{o['train']}→{o['test']}|{o['selected'] or '無n≥5候選'}|{v['n'] if v else '—'}|{pct(v['mean']) if v else '—'}|{pct(v['matchedExcess']) if v else '—'}|")
    lines += ['', '## 資料問題與假設', '']+[f'- {x}' for x in out['limitations']]
    lines += ['', 'close/settlement 敏感度、相關係數月區塊CI、所有候選與原始逐日數字：results.json。',
              '結論由 reviewer 撰寫；本檔不作投資判斷。']
    (OUT/'report.md').write_text('\n'.join(lines)+'\n')


def main():
    OUT.mkdir(parents=True,exist_ok=True);CHARTS.mkdir(parents=True,exist_ok=True)
    source,data,allbasis,prices,contracts,excluded=load()
    print('Loaded',len(data),'index sessions; basis valid',sum(r['raw'] is not None for r in data),flush=True)
    events=source['C']['zigzag']['10pct']
    studies={}; sensitivity={}
    for method in METHODS:
        rules,valid=build(data,method)
        stats={}
        for key,v in rules.items():
            stats[key]={phase:evaluate(data,v['cooled'],valid,phase,events,method+key) for phase in f.PERIODS}
            print('completed',method,key,flush=True)
        studies[method]={'eligibleDates':[data[i]['date'] for i in sorted(valid)],
                         'rawDates':{k:[data[i]['date'] for i in v['raw']] for k,v in rules.items()},
                         'statistics':stats}
        alt,altvalid=build(data,method,True)
        # Full alternate-price evaluation for the requested q10 rules only;
        # fixed sensitivity, no settlement threshold selection.
        sensitivity[method]={k:{phase:evaluate(data,v['cooled'],altvalid,phase,events,'settlement'+method+k)
                                for phase in f.PERIODS} for k,v in alt.items() if k.endswith('q10')}
    print('Starting descriptive month bootstrap',flush=True)
    desc=descriptive(data)
    pairs=[r for r in data if r['raw'] is not None]
    comparison={'n':len(pairs),'closeMinusSettlementPoints':f.summary([r['futuresClose']-r['futuresSettlement'] for r in pairs]),
                'medianAbsoluteDifferencePoints':st.median(abs(r['futuresClose']-r['futuresSettlement']) for r in pairs),
                'basisSignDisagreement':sum((r['raw']>0)!=(r['settlementRaw']>0) for r in pairs),
                'basisSignDisagreementExcludingZero':sum(r['raw']*r['settlementRaw']<0 for r in pairs)}
    limitations=[
        'TX 一般收盤13:45、現貨13:30，日資料不能同步；settlement 是收盤前1分鐘量加權，同樣不能修正15分鐘時間差。主分析選流動近月 close，另提供完整 q10 settlement 敏感度。',
        '合約規格來源：https://www.taifex.com.tw/cht/2/tX；到期第三週三，遇非交易日依快取指數交易日順延。未來到期日超出快取曆的列另標記。',
        '結算日及前一指數交易日轉次月；delta basis 用同一合約前日價格避免換月跳空。未調整 value level 仍保留換月後的較長天期，年化與DTE桶另行控制。',
        'adjusted＝raw×365/DTE 減較早年度同曆月、同DTE桶中位數（至少10筆）。不把當年未來資料放進基準；2018缺歷史年度，另需連續250筆過往有效值，早期訊號因此缺漏。',
        '遠近月差同時包含利率、股息與流動性，沒有獨立利率及股息現金流，不能識別真正隱含股息；farMinusNearPoints 僅存診斷。本研究採同曆月基準一種可識別調整。',
        'Δgross_short＝外資TX空方未平倉口數變化；Δnet＝淨多口數變化（負數是淨空增加）。沒有交易人逐筆配對，現貨買賣方向僅為同日方向分類。',
        'B1同時要求原始與該序列價差為負。B4以連續兩日為下限，持續第三日之後仍可成訊號，但受20日冷卻。B2要求五日前曾為B1，並以今日以前250日標準差檢查回升。',
        'q=5/10/15是唯一搜尋維度；2序列×(B1/B2/B3各3門檻＋B4一規格)＝20候選。settlement另8固定q10敏感度，全部28規格；無多重比較校正。',
        'P2→P1僅為反向期間轉移，不能稱時間順序樣本外；選參的訓練報酬不得跨階段邊界。P2b和P2重疊。',
        '各序列全樣本基準限定相同有效指標歷史並分階段；同回撤桶為0–5/5–10/10–20/>20%。CI按訊號月份與基準月份共同重抽，1000次；n<5標示而不補值。',
        '10% zigzag低點是事後評估標籤；只納已確認且完整±10日視窗低點。MAE用t+1收盤後20日盤中最低，假訊號為相對進場再跌≥5%。',
        '價格報酬不含股息及交易成本；除息日會影響現貨價格與期現貨價差。年化對短天期會放大非同步及離散報價雜訊。',
        '本次只讀既有快取，沒有HTTP請求；固定快取輸入才能驗證重跑一致。來源快取若被其他回補程序更新，輸入摘要會改變。']
    files=sorted(SOURCE.glob('TaiwanFuturesDaily-TX-*.json'))+sorted(SOURCE.glob('TaiwanStockPrice-TAIEX-*.json'))+[SOURCE/'results.json']
    hashes=dict(INPUT_HASHES)
    concurrent_changes = [p.name for p in files if hashlib.sha256(p.read_bytes()).hexdigest()!=hashes[p.name]]
    out={'schemaVersion':1,'range':[data[0]['date'],data[-1]['date']],
         'specification':__doc__,'periods':f.PERIODS,'inputSHA256':hashes,
         'concurrentInputChanges':concurrent_changes,'excluded':excluded,'priceComparison':comparison,'descriptive':desc,'studies':studies,
         'settlementSensitivity':sensitivity,'outOfSample':oos(studies),
         'limitations':limitations,'daily':data,'parameterCount':{'selectionCandidates':20,'fixedSettlementSensitivity':8,'total':28}}
    checks=[]
    seen=set()
    for method in METHODS:
        for key,phases in studies[method]['statistics'].items():
            for phase,v in phases.items():
                for obs in v['horizons']['20']['observations']:
                    if obs['date'] in seen or len(checks)>=3: continue
                    seen.add(obs['date'])
                    entry=prices[obs['entryDate']]['close'];exit_=prices[obs['exitDate']]['close']
                    independent=(exit_-entry)/entry
                    assert abs(independent-obs['return'])<1e-12
                    checks.append({**obs,'entryCloseRaw':entry,'exitCloseRaw':exit_,'independentReturn':independent,'rule':method+'/'+key})
    assert len(checks)==3
    out['validation']={'independentRawCloseChecks':checks,'svgXMLParsed':5,
                       'nonpositiveDTE':sum(r.get('dte',1)<=0 for r in data),
                       'missingBasisDates':[r['date'] for r in data if r['raw'] is None]}
    charts(data,desc,studies)
    dump(OUT/'results.json',out)
    report(out)
    print(json.dumps({'range':out['range'],'priceComparison':comparison,'checks':checks},ensure_ascii=False),flush=True)


if __name__=='__main__':
    main()
