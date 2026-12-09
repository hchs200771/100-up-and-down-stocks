#!/usr/bin/env python3
"""TAIEX 均線一天斜率 × 收盤位置；標準函式庫，僅產生研究資料。

沿用 research-taiex-ma.py 的快取格式及 sma；不重跑或改寫舊研究。
訊號在 t 收盤成立，部位只賺 t 到 t+1 的報酬，單邊換手扣 0.01%。
A/C 與 ma_states_lag1.py 原型保持相同的樣本與事件定義。
"""
import json
import math
import statistics as st
import urllib.request
from datetime import datetime, timezone
from html import escape
from pathlib import Path

import importlib.util

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("taiex_ma", ROOT / "scripts/research-taiex-ma.py")
_legacy = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_legacy)
sma = _legacy.sma
CACHE = _legacy.CACHE
ID = "2026-11-17-taiex-ma-regime"
CHART = ROOT / "research/factor-lab/charts" / ID
OUT = CACHE / "ma-regime-results.json"
PERIODS = [("全期", "2000", "2027"), ("2000–09", "2000", "2010"),
           ("2010–19", "2010", "2020"), ("2020–26", "2020", "2027")]
STATES = ["上彎／線上", "上彎／線下", "下彎／線上", "下彎／線下"]
RULES = ["站上就多", "上彎就多", "上彎且站上", "上彎但線下做多", "下彎且線下做空"]
COST = 0.0001


def load():
    """每次嘗試重抓全段；失敗或回傳較短歷史時保留原快取。"""
    CACHE.mkdir(parents=True, exist_ok=True)
    path = CACHE / "taiex-daily.json"
    cached = _legacy.load() if path.exists() else []
    try:
        with urllib.request.urlopen(_legacy.FINMIND_URL, timeout=40) as response:
            payload = json.load(response)
        if payload.get("status") not in (None, 200):
            raise ValueError(f"FinMind status={payload.get('status')}")
        rows = [{k: x[k] for k in ("date", "open", "max", "min", "close")}
                for x in payload["data"]]
        rows.sort(key=lambda r: r["date"])
        if not rows or len({r["date"] for r in rows}) != len(rows):
            raise ValueError("回傳空資料或重複日期")
        if any(not all(isinstance(r[k], (int, float)) and math.isfinite(r[k]) and r[k] > 0
                       for k in ("open", "max", "min", "close")) for r in rows):
            raise ValueError("回傳價格缺漏或非正數")
        if cached and (len(rows) < len(cached) or rows[0]["date"] > cached[0]["date"]
                       or rows[-1]["date"] < cached[-1]["date"]):
            raise ValueError(f"回傳歷史較短（{rows[0]['date']}～{rows[-1]['date']}，{len(rows)} 天），不覆寫快取")
        temp = path.with_suffix(".json.tmp")
        temp.write_text(json.dumps(rows, ensure_ascii=False) + "\n")
        temp.replace(path)
        note = f"FinMind 全段刷新成功；資料截止 {rows[-1]['date']}。"
    except (OSError, ValueError, KeyError, TypeError) as exc:
        if not cached:
            raise RuntimeError("FinMind 刷新失敗且無可用快取") from exc
        rows = cached
        note = f"FinMind 刷新失敗（{exc}）；沿用舊快取，資料截止 {rows[-1]['date']}。"
    print(note, flush=True)
    return rows, note


def describe(values):
    if not values:
        return {"count": 0, "meanPct": None, "upPct": None}
    return {"count": len(values), "meanPct": st.mean(values),
            "upPct": 100 * sum(x > 0 for x in values) / len(values)}


def strategy(rows, positions):
    """分段從空手開始；收盤調倉，之後一日持有新部位，不強制期末平倉。

    與原型僅成本記帳時點有別：原型把 t 收盤成本放在 t+1；
    此處當日扣除，因此跨年代的端點與回撤末位數可能略異。
    """
    c = [r["close"] for r in rows]
    out = {}
    for label, lo, hi in PERIODS:
        idx = [t for t in range(1, len(rows)) if lo <= rows[t]["date"] < hi]
        if not idx:
            continue
        # 第一天報酬來自前一收盤的訊號，先支付建立部位的成本。
        previous = positions[idx[0] - 1]
        eq = 1 - COST * abs(previous)
        peak, mdd, changes = 1.0, min(0.0, eq - 1), abs(previous)
        for t in idx:
            eq *= 1 + previous * (c[t] / c[t - 1] - 1)
            current = positions[t]
            delta = abs(current - previous)
            eq *= 1 - COST * delta
            changes += delta
            previous = current
            peak = max(peak, eq)
            mdd = min(mdd, eq / peak - 1)
        years = len(idx) / 245
        out[label] = {"from": rows[idx[0] - 1]["date"], "to": rows[idx[-1]]["date"],
                      "sessions": len(idx), "cagrPct": 100 * (eq ** (1 / years) - 1),
                      "mddPct": 100 * mdd, "turnsPerYear": changes / years,
                      "oneWayTurns": changes}
    return out


def analyze(rows):
    c = [r["close"] for r in rows]
    dates = [r["date"] for r in rows]
    total = len(c)
    averages = {n: sma(c, n) for n in (10, 20, 60, 120)}
    states, strategies, events = [], [], []
    strategies.append({"ma": None, "rule": "買進持有", "periods": strategy(rows, [1] * total)})
    for n, ma in averages.items():
        valid = [t >= n and ma[t - 1] is not None for t in range(total)]
        up = [valid[t] and ma[t] > ma[t - 1] for t in range(total)]
        above = [valid[t] and c[t] > ma[t] for t in range(total)]
        below = [valid[t] and c[t] < ma[t] for t in range(total)]
        signals = [above, up, [up[t] and above[t] for t in range(total)],
                   [up[t] and below[t] for t in range(total)],
                   [-int(valid[t] and not up[t] and below[t]) for t in range(total)]]
        for rule, signal in zip(RULES, signals):
            strategies.append({"ma": n, "rule": rule, "periods": strategy(rows, signal)})
        if n not in (20, 60):
            continue
        # 原型從 N+1 起分類；線平歸下彎、價等於均線歸線下，統計另記等號天數。
        state = [None if t < n + 1 else (0 if up[t] else 2) + (0 if above[t] else 1)
                 for t in range(total)]
        for horizon in (20, 60):
            for label, lo, hi in PERIODS:
                for s, name in enumerate(STATES):
                    values = [(c[t + horizon] / c[t] - 1) * 100
                              for t in range(total - horizon)
                              if lo <= dates[t] < hi and state[t] == s]
                    states.append({"ma": n, "horizon": horizon, "period": label,
                                   "state": name, **describe(values)})
        for trigger in ("站上", "上彎", "兩者都成立"):
            armed, low, samples = False, None, []
            # 每種觸發條件各自等待；觸發後必須重新出現下彎＋線下才可再觸發。
            for t in range(n + 1, total - 60):
                if not up[t] and not above[t]:
                    if not armed:
                        armed, low = True, c[t]
                    low = min(low, c[t])
                    continue
                if not armed:
                    continue
                low = min(low, c[t])
                hit = {"站上": above[t], "上彎": up[t], "兩者都成立": above[t] and up[t]}[trigger]
                if hit:
                    samples.append({"date": dates[t], "forward20Pct": 100 * (c[t + 20] / c[t] - 1),
                                    "forward60Pct": 100 * (c[t + 60] / c[t] - 1),
                                    "fromLowPct": 100 * (c[t] / low - 1),
                                    "failed10": any(c[k] < ma[k] and ma[k] < ma[k - 1]
                                                    for k in range(t + 1, t + 11))})
                    armed = False
            v20 = [x["forward20Pct"] for x in samples]
            sd = st.stdev(v20) if len(v20) > 1 else 0
            events.append({"ma": n, "trigger": trigger, "count": len(samples),
                           "forward20MeanPct": st.mean(v20) if v20 else None,
                           "t20": st.mean(v20) / (sd / math.sqrt(len(v20))) if sd else None,
                           "forward60MeanPct": st.mean(x["forward60Pct"] for x in samples) if samples else None,
                           "up60Pct": 100 * sum(x["forward60Pct"] > 0 for x in samples) / len(samples) if samples else None,
                           "fromLowMedianPct": st.median(x["fromLowPct"] for x in samples) if samples else None,
                           "failed10Pct": 100 * sum(x["failed10"] for x in samples) / len(samples) if samples else None,
                           "samples": samples})
    equalities = {str(n): {"flatMaDays": sum(ma[t] == ma[t - 1] for t in range(n + 1, total)),
                           "onMaDays": sum(c[t] == ma[t] for t in range(n + 1, total))}
                  for n, ma in averages.items()}
    return {"range": [dates[0], dates[-1]], "sessions": total, "units": "所有報酬／機率以百分比表示；t 值無單位；換手為單邊次／年",
            "equalities": equalities, "states": states, "strategies": strategies, "events": events}



def pct(value, digits=2):
    return '—' if value is None else f'{value:+.{digits}f}%'.replace('-', '−')


def svg_start(title, width, height, subtitle):
    return [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" '
            'font-family="system-ui, sans-serif" font-size="13" fill="#23334a">',
            f'<rect width="{width}" height="{height}" fill="#fff"/>',
            f'<text x="24" y="30" font-size="20" font-weight="700">{escape(title)}</text>',
            f'<text x="24" y="55" fill="#55677e">{escape(subtitle)}</text>']


def text(svg, x, y, value, extra=''):
    svg.append(f'<text x="{x}" y="{y}" {extra}>{escape(str(value))}</text>')


def save_svg(name, svg):
    import xml.etree.ElementTree as ET
    body = ''.join(svg) + '</svg>\n'
    ET.fromstring(body)
    (CHART / name).write_text(body)


def table(name, title, subtitle, headers, rows, widths):
    width, row_h = sum(widths) + 48, 28
    svg = svg_start(title, width, 110 + row_h * len(rows), subtitle)
    x = 24
    for header, w in zip(headers, widths):
        text(svg, x + 5, 89, header, 'font-weight="700"')
        x += w
    for i, row in enumerate(rows):
        y = 104 + row_h * i
        if i % 2 == 0:
            svg.append(f'<rect x="24" y="{y - 17}" width="{width - 48}" height="28" fill="#f0f4f8"/>')
        x = 24
        for item, w in zip(row, widths):
            text(svg, x + 5, y + 3, item)
            x += w
    save_svg(name, svg)


def make_charts(result):
    CHART.mkdir(parents=True, exist_ok=True)
    colors = ['#405e94', '#098779', '#cc8330', '#ae4f6b']
    svg = svg_start('四種狀態之後 20 個交易日：平均報酬', 1080, 670,
                    f"資料截止 {result['range'][1]}；依訊號發生年代分組，未扣成本；每根柱的單位為 %")
    for j, (label, _, _) in enumerate(PERIODS):
        svg.append(f'<rect x="{25 + j * 165}" y="76" width="12" height="12" fill="{colors[j]}"/>')
        text(svg, 43 + j * 165, 87, label)
    vals = [x['meanPct'] for x in result['states'] if x['horizon'] == 20]
    bound = max(1, math.ceil(max(abs(x) for x in vals)))
    for panel, n in enumerate((20, 60)):
        left, plot_w, top, bottom = 60 + panel * 530, 465, 130, 570
        y = lambda v: top + (bound - v) / (2 * bound) * (bottom - top)
        text(svg, left, 114, f'MA{n}（最近 {n} 個交易日平均）', 'font-weight="700"')
        for tick in range(-bound, bound + 1):
            svg.append(f'<path d="M {left} {y(tick)} h {plot_w}" stroke="#dce3eb"/>')
            text(svg, left - 36, y(tick) + 4, f'{tick}%')
        for k, state in enumerate(STATES):
            for j, (period, _, _) in enumerate(PERIODS):
                row = next(x for x in result['states'] if x['ma'] == n and x['horizon'] == 20
                           and x['period'] == period and x['state'] == state)
                v = row['meanPct']
                x = left + k * 116 + j * 23 + 9
                svg.append(f'<rect x="{x}" y="{min(y(0), y(v))}" width="20" '
                           f'height="{max(0.5, abs(y(v) - y(0)))}" fill="{colors[j]}">'
                           f'<title>{escape(period + " " + state)}：{pct(v)}；{row["count"]} 個訊號日</title></rect>')
                text(svg, x + 10, y(v) + (-6 if v >= 0 else 15), f'{v:.2f}',
                     'text-anchor="middle" font-size="10"')
            text(svg, left + k * 116 + 50, 603, state, 'text-anchor="middle" font-size="12"')
    text(svg, 24, 645, '同一天可與其他訊號日的持有區間重疊；這是狀態描述，不是獨立交易。完整 20／60 日機率與天數見下表。')
    save_svg('01-state-20d.svg', svg)

    svg = svg_start('策略：年化報酬與最大回撤', 1050, 660,
                    '全期；橫軸越往右代表虧損越深，縱軸越高代表年化報酬越高；每次單邊換手扣 0.01%')
    points = [(x, x['periods']['全期']) for x in result['strategies']]
    xmax = max(70, math.ceil(max(-p['mddPct'] for _, p in points) / 10) * 10)
    ymin = min(-4, math.floor(min(p['cagrPct'] for _, p in points)))
    ymax = max(12, math.ceil(max(p['cagrPct'] for _, p in points)))
    sx = lambda v: 75 + v / xmax * 660
    sy = lambda v: 565 - (v - ymin) / (ymax - ymin) * 465
    for v in range(0, xmax + 1, 10):
        svg.append(f'<path d="M {sx(v)} 100 V 565" stroke="#dce3eb"/>')
        text(svg, sx(v), 589, f'{v}%', 'text-anchor="middle"')
    for v in range(ymin, ymax + 1, 2):
        svg.append(f'<path d="M 75 {sy(v)} H 735" stroke="#dce3eb"/>')
        text(svg, 65, sy(v) + 4, f'{v}%', 'text-anchor="end"')
    for i, (row, p) in enumerate(points):
        color = '#222' if row['ma'] is None else colors[(10, 20, 60, 120).index(row['ma'])]
        x, y = sx(-p['mddPct']), sy(p['cagrPct'])
        name = ('買進持有' if row['ma'] is None else f"MA{row['ma']} {row['rule']}")
        svg.append(f'<circle cx="{x}" cy="{y}" r="6" fill="{color}"><title>'
                   f'{escape(name)}：年化 {pct(p["cagrPct"])}，回撤 {pct(p["mddPct"])}'
                   '</title></circle>')
        text(svg, x + 8, y - 5, i + 1, 'font-size="11"')
        text(svg, 760, 103 + i * 23, f'{i + 1}. {name}', f'fill="{color}" font-size="12"')
    text(svg, 240, 627, '最大回撤的虧損幅度（%）；0% 表示沒有從高點下跌')
    text(svg, 24, 80, '年化報酬（%）')
    save_svg('02-strategy-risk.svg', svg)

    svg = svg_start('離開下彎＋線下後，哪個轉多訊號較好？', 1080, 450,
                    '同一訊號之後的 20 日平均報酬（左）與 10 日內打回原形的比例（右）；兩軸尺度不同')
    max_ret = max(2.5, max(x['forward20MeanPct'] for x in result['events']) * 1.2)
    min_ret = min(0, min(x['forward20MeanPct'] for x in result['events']))
    base = 250 + (-min_ret) / (max_ret - min_ret) * 300
    for i, row in enumerate(result['events']):
        y = 105 + i * 49
        text(svg, 24, y + 13, f"MA{row['ma']} {row['trigger']}")
        v, fail = row['forward20MeanPct'], row['failed10Pct']
        end = 250 + (v - min_ret) / (max_ret - min_ret) * 300
        svg.append(f'<rect x="{min(base, end)}" y="{y}" width="{max(.5, abs(end-base))}" height="20" fill="#098779"/>')
        text(svg, end + 8, y + 14, pct(v))
        svg.append(f'<rect x="690" y="{y}" width="{fail * 3.7}" height="20" fill="#ae4f6b"/>')
        text(svg, 695 + fail * 3.7, y + 14, f'{fail:.0f}%')
    text(svg, 250, 423, '之後 20 個交易日平均報酬（%）')
    text(svg, 690, 423, '10 個交易日內再度下彎且線下的機率（%）')
    save_svg('03-turn-bull.svg', svg)

    a = []
    for n in (20, 60):
        for period, _, _ in PERIODS:
            for state in STATES:
                r20, r60 = [next(x for x in result['states'] if x['ma'] == n and x['period'] == period
                                 and x['state'] == state and x['horizon'] == h) for h in (20, 60)]
                a.append([f'MA{n} {period} {state}', str(r20['count']), pct(r20['meanPct']),
                          f"{r20['upPct']:.1f}%", str(r60['count']), pct(r60['meanPct']), f"{r60['upPct']:.1f}%"])
    table('04-state-detail.svg', '四種狀態：20／60 日完整結果',
          '天數＝有完整後續報酬的訊號日數；上漲＝後續收盤高於訊號日收盤，未扣成本。年代依訊號日分類。',
          ['均線／年代／狀態', '20日天數', '20日平均', '20日上漲率', '60日天數', '60日平均', '60日上漲率'],
          a, [265, 90, 100, 110, 90, 100, 110])
    b = []
    for row in result['strategies']:
        name = '買進持有' if row['ma'] is None else f"MA{row['ma']} {row['rule']}"
        b.append([name] + [f"{pct(row['periods'][p]['cagrPct'], 1)} ／ {pct(row['periods'][p]['mddPct'], 1)} ／ "
                          f"{row['periods'][p]['turnsPerYear']:.1f}" for p, _, _ in PERIODS])
    table('05-strategy-detail.svg', '策略完整結果：年化報酬／最大回撤／每年單邊換手',
          '每格依序為 %／%／次每年；進場、出場各算 1 次，來回算 2 次。各年代分開由空手開始。',
          ['策略'] + [p for p, _, _ in PERIODS], b, [240, 205, 205, 205, 205])
    cc = [[f"MA{x['ma']} {x['trigger']}", f"{x['count']} 次", pct(x['forward20MeanPct']),
           f"{x['t20']:.2f}", pct(x['forward60MeanPct']), f"{x['up60Pct']:.1f}%",
           pct(x['fromLowMedianPct']), f"{x['failed10Pct']:.1f}%"] for x in result['events']]
    table('06-turn-bull-detail.svg', '轉多事件：完整結果',
          '只納入有完整後續 60 個交易日的事件；距低點漲幅取中位數，t 值未校正重疊與多重比較。',
          ['訊號', '事件數', '20日平均', 't值', '60日平均', '60日上漲率', '距低點漲幅', '10日打回率'],
          cc, [190, 85, 100, 70, 100, 110, 120, 110])


def make_entry(result):
    def s(n, rule, period='全期'):
        return next(x for x in result['strategies'] if x['ma'] == n and x['rule'] == rule)['periods'][period]

    def e(n, trigger):
        return next(x for x in result['events'] if x['ma'] == n and x['trigger'] == trigger)

    month = s(20, '站上就多')
    slope = s(20, '上彎就多')
    both = s(20, '上彎且站上')
    quarter = s(60, '站上就多')
    hold = s(None, '買進持有')
    event = e(60, '站上')
    beats, has_winner = [], False
    for period in ('2010–19', '2020–26'):
        winners = [f"{x['ma']} 日均線「{x['rule']}」年化 {pct(x['periods'][period]['cagrPct'], 1)}"
                   for x in result['strategies'][1:]
                   if x['periods'][period]['cagrPct'] > s(None, '買進持有', period)['cagrPct']]
        has_winner = has_winner or bool(winners)
        beats.append(f"{period} 買進持有年化 {pct(s(None, '買進持有', period)['cagrPct'], 1)}，"
                     + ('沒有均線規則超過它' if not winners else '超過它的只有' + '、'.join(winners)))
    short_note = ('月線放空在最新 2020～2026 年資料已小幅轉正，與原型的負報酬不同；季線仍虧損'
                  if s(20, '下彎且線下做空', '2020–26')['cagrPct'] > 0
                  else '月線與季線放空在 2020～2026 年仍虧損')
    beats_note = ('原型「所有規則都未勝出」已不完全成立。' if has_winner
                  else '這兩個年代的所有均線規則都未勝買進持有。')
    stats = [
        {'label': '新研究：站上月線就做多，全期年化報酬', 'value': pct(month['cagrPct'], 1),
         'note': f"最大回撤 {pct(month['mddPct'], 1)}；每年 {month['turnsPerYear']:.1f} 次單邊換手。"},
        {'label': '新研究：上彎就多／上彎且站上，全期年化報酬',
         'value': f"{pct(slope['cagrPct'], 1)} ／ {pct(both['cagrPct'], 1)}"},
        {'label': '新研究：站上季線轉多，之後 20 日平均報酬', 'value': pct(event['forward20MeanPct']),
         'note': f"{event['count']} 次事件；t 值 {event['t20']:.2f}；10 日內打回原形 {event['failed10Pct']:.1f}%。"},
        {'label': '舊研究：月線收盤成交／隔日開盤成交，年化報酬', 'value': '+9.5% ／ +6.3%',
         'note': '最大回撤分別為 −24%／−38%；舊成本口徑，資料截止 2026-10-08。'},
        {'label': '舊研究：連續 2 日／3 日確認，年化報酬', 'value': '+4.4% ／ +3.6%',
         'note': '最大回撤分別為 −44%／−55%；不是本次重算。'},
        {'label': '舊研究：11～4 月比 5～10 月報酬高的年數', 'value': '25 年中有 19 年',
         'note': '兩季報酬中位數 +7.5%／+2.1%；季節因子的 60 日報酬差 t 值僅 1.4。'}]
    glossary = ('名詞說明：月線＝最近 20 個交易日收盤平均（MA20），季線＝60 日平均（MA60）；'
                'MA10／MA120 分別是 10／120 日平均。上彎＝今天均線高於昨天，不是比 5 天前高；'
                '等同今天收盤高於 N 個交易日前的收盤，該舊收盤就是「扣抵值」，因為它今天從 N 日平均中被移除。'
                '站上／線上＝收盤嚴格大於均線，線下＝收盤小於均線；下彎＝今天均線低於昨天。'
                '年化＝把複利成長換算成每年平均的報酬率，每年按 245 個交易日；最大回撤＝資產從先前高點到後續低點的最大跌幅。'
                '每年換手＝部位從空手到做多或做空、或反向回空手的單邊次數，一次來回算 2 次。'
                't 值＝平均報酬除以平均的標準誤（樣本標準差除以事件次數的平方根），沒有單位，絕對值越大表示相對樣本波動越不接近零，仍不保證未來獲利。')
    short_text = '；'.join(f"{n} 日均線：" + '、'.join(
        f"{p} 年化 {pct(s(n, '下彎且線下做空', p)['cagrPct'], 1)}" for p, _, _ in PERIODS[1:])
        for n in (20, 60))
    bull_text = '；'.join(f"月線{trigger}共 {e(20, trigger)['count']} 次，之後 20 日平均 "
                          f"{pct(e(20, trigger)['forward20MeanPct'])}，10 日打回率 {e(20, trigger)['failed10Pct']:.1f}%"
                          for trigger in ('站上', '上彎'))
    return {
        'id': ID, 'date': '2026-11-17', 'category': '大盤擇時／均線',
        'title': '大盤月線／季線：上彎、站上，什麼時候轉多？',
        'question': '應該站上均線就做多，還是等均線上彎？離開下彎且線下後，哪些轉多訊號比較可靠？',
        'verdict': '有條件',
        'verdictNote': '這批歷史資料中，站上月線進出比等待上彎好；用途偏向降低回撤，轉多訊號仍常失敗。',
        'summary': (f"**先看有沒有站上，等上彎沒有加分。** 站上月線就做多，全期年化 {pct(month['cagrPct'], 1)}、"
                    f"最大回撤 {pct(month['mddPct'], 1)}；上彎就多與上彎且站上的年化分別是 "
                    f"{pct(slope['cagrPct'], 1)}、{pct(both['cagrPct'], 1)}。整合 2026-10-12 舊研究，舊數字保持原樣。"),
        'method': (f"加權價格指數（不含股息），{result['range'][0]}～{result['range'][1]}，共 {result['sessions']:,} 個交易日。"
                   f"{result['refreshNote']} A：依均線一天斜率與收盤位置分四種狀態，計算之後 20／60 個交易日的收盤報酬；"
                   '全期及 2000～2009、2010～2019、2020～2026 年分組，以訊號日的年代歸組，允許報酬跨到下一年代。'
                   '尾端沒有完整持有期的日期排除，表中天數是訊號日數，機率是報酬嚴格大於 0% 的比例。'
                   'B：以 1 倍名目本金做多／做空，其他時候空手且現金利息為 0%；t 日收盤調倉，只承擔之後的報酬，'
                   '每次單邊換手扣 0.01%，各年代獨立從空手建立部位，最後一天不強制平倉。'
                   'C：先進入下彎＋線下，再分別等待第一次站上、第一次上彎、第一次同時成立；'
                   '每類訊號各自計數，觸發後須重新進入原狀態才可再觸發，只收有完整未來 60 日的事件。'
                   '打回原形＝觸發後 10 個交易日內，至少一次均線嚴格下彎且收盤嚴格在線下。'
                   '波段低點＝這次等待開始到觸發日之間最低收盤，不是往後偷看低點；距低點漲幅以中位數呈現。'
                   '為對齊原型，A/C 從第 N+2 筆資料開始；分類時均線持平歸下彎、收盤等於均線歸線下，'
                   '策略的線下與打回原形判定則用嚴格小於；實際等號天數另存 JSON。'
                   '舊研究依 2026-10-12 文件摘要，截止 2026-10-08，共 6,613 天，來回成本 2.5 點加 0.004% 稅；未重新計算。'),
        'stats': stats,
        'findings': [glossary,
            (f"**站上月線就做多，等待上彎沒有改善。** 全期年化 {pct(month['cagrPct'], 1)}，"
             f"上彎就多 {pct(slope['cagrPct'], 1)}，兩者都成立才做多 {pct(both['cagrPct'], 1)}。"
             f"買進持有年化 {pct(hold['cagrPct'], 1)}、最大回撤 {pct(hold['mddPct'], 1)}。"
             '四狀態表呈現的是訊號之後的報酬，不是只持有該狀態的策略損益。'),
            (f"**上彎但在線下，沒有穩定優勢。** 月線這樣做多年化 {pct(s(20, '上彎但線下做多')['cagrPct'], 1)}，"
             f"季線 {pct(s(60, '上彎但線下做多')['cagrPct'], 1)}；均線向上本身不足以支持進場。"),
            f'**下彎且線下，不足以支持持續放空。** {short_text}。{short_note}，兩者在 2010～2019 年也都虧。這不是穩定的放空優勢，偏向以空手控制風險。',
            f'**月線的兩種轉多訊號，成效都弱且常被打回。** {bull_text}。距等待期間低點已漲幅度的中位數見完整事件表；兩種事件並非一一配對，不能直接斷言發生在同一天。',
            (f"**季線站上，是兩種單獨觸發訊號中較強的一種。** 共 {event['count']} 次事件，"
             f"之後 20 日平均 {pct(event['forward20MeanPct'])}（t 值 {event['t20']:.2f}），"
             f"60 日平均 {pct(event['forward60MeanPct'])}、上漲機率 {event['up60Pct']:.1f}%；"
             f"10 日內仍有 {event['failed10Pct']:.1f}% 打回原形。"
             f"等季線上彎且站上才觸發，20 日平均 {pct(e(60, '兩者都成立')['forward20MeanPct'])}，"
             f"但樣本剩 {e(60, '兩者都成立')['count']} 次，不能只看平均高低。"),
            (f"**季線取代月線，換手減少，但不全面更好。** 站上季線就多，全期年化 {pct(quarter['cagrPct'], 1)}，"
             f"每年 {quarter['turnsPerYear']:.1f} 次單邊換手；月線為 {month['turnsPerYear']:.1f} 次。"
             f"2020～2026 年最大回撤季線 {pct(s(60, '站上就多', '2020–26')['mddPct'], 1)}，"
             f"月線 {pct(s(20, '站上就多', '2020–26')['mddPct'], 1)}。"),
            '**2010 年後，多數規則輸給買進持有。** '
            + '；'.join(beats) + '。20／60 日均線在這兩個年代仍未勝買進持有，主要用途是降低回撤；' + beats_note,
            '**舊研究（2026-10-12）：收盤成交優於延後或連日確認。** 月線收盤成交年化 +9.5%、最大回撤 −24%；隔日開盤 +6.3%、−38%；連 2 日確認 +4.4%、−44%，連 3 日確認 +3.6%、−55%。盤中穿越的樂觀年化 +15.1%、保守 +14.1%，但指數開盤含未成交股票的舊價，尚待台指期分 K 驗證。舊成本不同，不能把新舊差額當成策略改善。',
            '**舊研究：想抱較長波段，月線高於季線的黃金交叉較接近。** 年化 +8.2%、最大回撤 −30%，每年約 2.1 次完整交易，持有天數中位數 45 個交易日；59% 的交易持有至少 40 個交易日。舊表的每年交易是完整來回，本次換手是單邊，不能直接相比。',
            '**舊研究：季節性較一致，但證據仍弱。** 11～4 月報酬在 25 年中有 19 年高於 5～10 月，兩季中位數分別 +7.5%／+2.1%；60 日報酬差的 t 值僅 1.4。11～4 月全持有、5～10 月只在月線高於季線時持有，年化 +12.2%、最大回撤 −37%，屬看過資料後挑出的組合。',
            '**與抱股水位條目的關係：分段加碼仍是待驗證構想。** 可以把「站上月線先半倉、站上季線補滿、跌破月線出場」列為下一步，但本次未回測此組合。2026-11-10-holding-level 現有條目採每盞燈增加 25%，且其季線上揚是 5 日差分；只在逐步調節風險的方向上相近，不能說是同一套已驗證策略。'],
        'caveats': [
            '均線與指數收盤必須等收盤才完全確定；以同一收盤價成交屬理想假設，實際滑價、期現貨價差、期貨轉倉與 ETF 費用均未估計。',
            '價格指數不含股息，沒有借券費、保證金與資金利息；做空是假想的一倍每日曝險，與實際期貨／放空商品不同。',
            'A 的訊號日日相鄰；C 雖按事件去重，後續 20／60 日區間仍可能重疊。t 值只用普通樣本標準差，未校正時間相關與多重比較，不能當成可靠的顯著性檢定。',
            '規則和年代都已看過資料，沒有獨立驗證期；2020～2026 年只到本次資料截止日，並非完整 2026 年。',
            '策略成本改為在訊號當日收盤扣除，原型延到次日記帳；端點換手與最大回撤末位數可能略異，成本率與持有訊號相同。',
            result['refreshNote']],
        'nextIdeas': [
            '固定定義後，以未來新資料追蹤；事件報酬改用不重疊樣本或分段重抽樣，估計較保守的不確定範圍。',
            '另測「月線半倉、季線滿倉、跌破月線出場」，與既有每盞燈 25% 水位法直接比較，先寫清楚跌破月線後如何重新進場。',
            '以實際台指期或可交易 ETF 資料，測下一可成交價格與較高成本；保留舊研究文件作對照。'],
        'source': {'script': 'scripts/research-taiex-ma-regime.py',
                   'results': 'data/backtest/taiex/ma-regime-results.json', 'doc': 'docs/taiex-swing-results.md'},
        'charts': [
            {'file': '01-state-20d.svg', 'caption': '四狀態之後 20 個交易日平均報酬（%），按年代比較；月線 20 日、季線 60 日。'},
            {'file': '02-strategy-risk.svg', 'caption': '全期各策略年化報酬與最大回撤（%）；點旁編號對應右側策略。'},
            {'file': '03-turn-bull.svg', 'caption': '轉多訊號：20 日平均報酬與 10 日打回原形率（%）；左右各用自己的尺度。'},
            {'file': '04-state-detail.svg', 'caption': 'A 完整表：四狀態的 20／60 日報酬、上漲機率（%）與訊號日數（天）。'},
            {'file': '05-strategy-detail.svg', 'caption': 'B 完整表：含 10、20、60、120 日均線；每格為年化報酬（%）、最大回撤（%）、單邊換手（次／年）。'},
            {'file': '06-turn-bull-detail.svg', 'caption': 'C 完整表：事件數（次）、20／60 日報酬（%）、t 值（無單位）、60 日上漲機率與 10 日打回率（%）。'}]}


def main():
    rows, note = load()
    print('計算 A 四狀態、B 策略、C 轉多事件…', flush=True)
    result = analyze(rows)
    result.update(refreshNote=note, generatedAt=datetime.now(timezone.utc).isoformat(),
                  sourceUrl=_legacy.FINMIND_URL, costPerOneWay=COST, annualSessions=245)
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False) + '\n')
    make_charts(result)
    path = ROOT / 'research/factor-lab/experiments.json'
    original = path.read_text()
    entry = json.dumps(make_entry(result), ensure_ascii=False, indent=2)
    decoder = json.JSONDecoder()
    cursor = original.index('[') + 1
    replaced = False
    # 只替換自己物件的文字範圍，其他條目連空白格式都保留。
    while cursor < len(original):
        while original[cursor].isspace() or original[cursor] == ',':
            cursor += 1
        if original[cursor] == ']':
            break
        item, end = decoder.raw_decode(original, cursor)
        if item['id'] == ID:
            original = original[:cursor] + entry.replace('\n', '\n  ') + original[end:]
            replaced = True
            break
        cursor = end
    if not replaced:
        start = original.index('[') + 1
        original = (original[:start] + '\n' + '\n'.join('  ' + line for line in entry.splitlines())
                    + ',' + original[start:])
    path.write_text(original)
    print(f"完成：{result['range'][0]}～{result['range'][1]}，{result['sessions']} 天；6 張 SVG；{OUT.relative_to(ROOT)}")
    for row in result['strategies']:
        if row['ma'] in (None, 20, 60):
            p = row['periods']['全期']
            print(f"MA{row['ma'] or '—'} {row['rule']}：年化 {pct(p['cagrPct'], 1)} / 回撤 {pct(p['mddPct'], 1)} / 換手 {p['turnsPerYear']:.1f} 次每年")
    for row in result['events']:
        print(f"MA{row['ma']} {row['trigger']}：{row['count']} 次，20日 {pct(row['forward20MeanPct'])}，t={row['t20']:.2f}，10日打回 {row['failed10Pct']:.1f}%")


if __name__ == '__main__':
    main()
