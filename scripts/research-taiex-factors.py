#!/usr/bin/env python3
"""Which non-MA factors time TAIEX swings (long / flat), 2000 onward?

Standard library only. Companion to research-taiex-ma.py (same TAIEX cache, cost
model and stats). Each factor is a daily on/off state; when on we hold the index
from that close to the next. Data published after the TW close (margin balance,
foreign TX open interest) is lagged one session. SPY closes after the TW session,
so date t uses the last SPY close dated before t.

Checks per factor: forward 20/60-session TAIEX return when on vs off (t-stat
from non-overlapping samples), the same split by decade, and the long-when-on
equity curve. Caches the FinMind pulls under data/backtest/taiex/.
This produces research artifacts; it never changes the production report.
"""
import importlib.util
import json
import math
import statistics as st
import urllib.request
from bisect import bisect_left
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / "data/backtest/taiex"
FINMIND = "https://api.finmindtrade.com/api/v4/data?dataset="
spec = importlib.util.spec_from_file_location("ma", ROOT / "scripts/research-taiex-ma.py")
ma = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ma)
DECADES = ma.PERIODS


def finmind(name, query):
    path = CACHE / name
    if not path.exists():
        with urllib.request.urlopen(FINMIND + query, timeout=300) as r:
            path.write_text(json.dumps(json.load(r)["data"]))
    data = json.loads(path.read_text())
    return data["data"] if isinstance(data, dict) else data


def load_margin():
    rows = []
    for y in (2001, 2006, 2011, 2016, 2021, 2026):
        end = "" if y == 2026 else f"&end_date={y + 4}-12-31"
        rows += finmind(f"margin-{y}.json", f"TaiwanStockTotalMarginPurchaseShortSale&start_date={y}-01-01{end}")
    return {x["date"]: x["TodayBalance"] for x in rows if x["name"] == "MarginPurchaseMoney"}


def load_foreign_tx():
    rows = finmind("tx-institutional.json", "TaiwanFuturesInstitutionalInvestors&data_id=TX&start_date=2007-01-01")
    return {x["date"]: x["long_open_interest_balance_volume"] - x["short_open_interest_balance_volume"]
            for x in rows if x["institutional_investors"] == "外資"}


def load_spy():
    rows = finmind("spy-daily.json", "USStockPrice&data_id=SPY&start_date=1999-01-01")
    return [(x["date"], x["Adj_Close"]) for x in rows if x["Adj_Close"] > 0]


def align(dates, series, lag=0):
    """Value known at TW date dates[t]: the series on that date, shifted by `lag` sessions."""
    v = [series.get(d) for d in dates]
    return [None] * lag + v[:len(v) - lag] if lag else v


def build_signals(rows):
    I = ma.Ind(rows)
    c, dates, n = I.c, [r["date"] for r in rows], len(rows)
    ret = [0.0] + [c[i] / c[i - 1] - 1 for i in range(1, n)]
    rv = [None] * n
    for i in range(20, n):
        rv[i] = st.pstdev(ret[i - 19:i + 1]) * math.sqrt(245)
    rv_med = [None] * n
    for i in range(270, n):
        rv_med[i] = st.median(rv[i - 249:i + 1])
    high250 = [max(c[max(0, i - 249):i + 1]) for i in range(n)]

    def mom(k):
        return [c[i] / c[i - k] > 1 if i >= k else None for i in range(n)]

    margin = align(dates, load_margin(), lag=1)
    m20 = [margin[i] / margin[i - 20] - 1 if i >= 20 and margin[i] and margin[i - 20] else None for i in range(n)]
    ftx = align(dates, load_foreign_tx(), lag=1)
    ftx5 = [ftx[i] - ftx[i - 5] if i >= 5 and ftx[i] is not None and ftx[i - 5] is not None else None for i in range(n)]
    spy = load_spy()
    spy_d, spy_c = [d for d, _ in spy], [p for _, p in spy]
    spy_ma = ma.sma(spy_c, 200)

    def spy_at(i, k=0):
        j = bisect_left(spy_d, dates[i]) - 1 - k   # last US close strictly before the TW date
        return j

    def spy_above200(i):
        j = spy_at(i)
        return None if j < 200 else spy_c[j] > spy_ma[j]

    def spy_mom(i, k=60):
        j = spy_at(i)
        return None if j < k else spy_c[j] > spy_c[j - k]

    cross = [I.ma[60][i] is not None and I.ma[20][i] > I.ma[60][i] for i in range(n)]
    sig = {
        "動能：近 60 日上漲": mom(60),
        "動能：近 120 日上漲": mom(120),
        "動能：近 250 日上漲": mom(250),
        "低波動：20日波動 < 一年中位數": [None if rv_med[i] is None else rv[i] < rv_med[i] for i in range(n)],
        "季節：11～4 月": [int(d[5:7]) in (11, 12, 1, 2, 3, 4) for d in dates],
        "逆勢：距一年高點跌逾 20%": [c[i] / high250[i] - 1 <= -0.20 if i >= 250 else None for i in range(n)],
        "融資：近 20 日餘額減少": [None if x is None else x < 0 for x in m20],
        "融資：近 20 日餘額增加逾 5%": [None if x is None else x > 0.05 for x in m20],
        "外資台指期：淨多單": [None if x is None else x > 0 for x in ftx],
        "外資台指期：5 日淨多單增加": [None if x is None else x > 0 for x in ftx5],
        "美股：SPY 站上 200 日線": [spy_above200(i) for i in range(n)],
        "美股：SPY 近 60 日上漲": [spy_mom(i) for i in range(n)],
        "參考：MA20 > MA60": [cross[i] if I.ma[60][i] is not None else None for i in range(n)],
    }
    combos = {
        "MA20>MA60 且 SPY 站上 200 日線": [cross[i] and bool(sig["美股：SPY 站上 200 日線"][i]) for i in range(n)],
        "MA20>MA60 且 近 250 日上漲": [cross[i] and bool(sig["動能：近 250 日上漲"][i]) for i in range(n)],
        "MA20>MA60 且 低波動": [cross[i] and bool(sig["低波動：20日波動 < 一年中位數"][i]) for i in range(n)],
        "MA20>MA60 且 融資 20 日未增逾 5%": [cross[i] and sig["融資：近 20 日餘額增加逾 5%"][i] is False for i in range(n)],
        "11～4 月 且 MA20>MA60": [cross[i] and sig["季節：11～4 月"][i] for i in range(n)],
        "11～4 月全抱，5～10 月只在 MA20>MA60": [sig["季節：11～4 月"][i] or cross[i] for i in range(n)],
    }
    return sig, combos


def forward_split(rows, on, h, lo=None, hi=None):
    c, n = [r["close"] for r in rows], len(rows)
    idx = [i for i in range(n - h) if on[i] is not None
           and (lo is None or rows[i]["date"] >= lo) and (hi is None or rows[i]["date"] <= hi)]
    fwd = {i: c[i + h] / c[i] - 1 for i in idx}
    a = [fwd[i] for i in idx if on[i]]
    b = [fwd[i] for i in idx if not on[i]]
    if len(a) < h or len(b) < h:
        return None
    # t-stat from every h-th day only, so samples do not overlap
    sa = [fwd[i] for k, i in enumerate(idx) if on[i] and k % h == 0]
    sb = [fwd[i] for k, i in enumerate(idx) if not on[i] and k % h == 0]
    se = math.sqrt(st.pvariance(sa) / len(sa) + st.pvariance(sb) / len(sb)) if len(sa) > 2 and len(sb) > 2 else float("nan")
    diff = st.mean(a) - st.mean(b)
    return {"on": st.mean(a), "off": st.mean(b), "diff": diff, "t": diff / se if se else float("nan"),
            "on_share": len(a) / len(idx), "start": rows[idx[0]]["date"]}


def run_state(rows, on):
    """Hold from close t to t+1 whenever on[t]; pay cost on every switch."""
    c, n = [r["close"] for r in rows], len(rows)
    eq, trades, entry = [1.0] * n, [], None
    for t in range(1, n):
        held = bool(on[t - 1])
        eq[t] = eq[t - 1] * (c[t] / c[t - 1] if held else 1)
        now = bool(on[t])
        if now != held:
            eq[t] *= 1 - ma.cost(c[t]) / 2
            if now:
                entry = t
            elif entry is not None:
                trades.append((c[t] / c[entry] - 1 - ma.cost(c[entry]), entry, t))
    return eq, trades


def main():
    rows = ma.load()
    sig, combos = build_signals(rows)
    out = {"range": [rows[0]["date"], rows[-1]["date"]], "forward": [], "strategies": []}

    print("== 預測力：訊號成立 vs 不成立，之後 60 個交易日的加權指數報酬")
    print(f"{'因子':<28}{'起始':>11}{'成立占比':>8}{'成立':>8}{'不成立':>8}{'差':>8}{'t':>6}   各年代差（2000s / 2010s / 2020s）")
    for name, on in sig.items():
        f20 = forward_split(rows, on, 20)
        f60 = forward_split(rows, on, 60)
        dec = [forward_split(rows, on, 60, lo, hi) for lo, hi in DECADES]
        out["forward"].append({"name": name, "h20": f20, "h60": f60,
                               "decades": {lo[:4]: d for (lo, _), d in zip(DECADES, dec)}})
        print(f"{name:<28}{f60['start']:>11}{f60['on_share']:>8.0%}{f60['on']:>8.1%}{f60['off']:>8.1%}{f60['diff']:>+8.1%}{f60['t']:>6.1f}   "
              + " / ".join("   –  " if d is None else f"{d['diff']:+.1%}" for d in dec))

    print("\n== 只在訊號成立時做多（收盤進出、含成本）")
    print(f"{'策略':<32}{'年化':>6}{'報酬/波動':>8}{'回撤':>7}{'持倉':>5}{'次/年':>6}{'持有中位':>7}"
          + "".join(f"{lo[:4]}s".rjust(8) for lo, _ in DECADES))
    bh = [r["close"] / rows[0]["close"] for r in rows]
    cases = [("買進持有", bh, [])] + [(k, *run_state(rows, v)) for k, v in {**sig, **combos}.items()]
    for name, eq, trades in cases:
        s = ma.stats(rows, eq, trades)
        per = [ma.stats(rows, eq, trades, lo, hi)["cagr"] for lo, hi in DECADES]
        out["strategies"].append({"name": name, **s, "decades": {lo[:4]: p for (lo, _), p in zip(DECADES, per)}})
        print(f"{name:<32}{s['cagr']:>6.1%}{s['sharpe']:>8.2f}{s['mdd']:>7.0%}{s['exposure']:>5.0%}"
              f"{s.get('per_year', 0):>6.1f}{s.get('median_hold', 0):>7.0f}" + "".join(f"{p:>8.1%}" for p in per))
    # season check year by year: Nov(y-1)–Apr(y) vs May–Oct(y)
    c = {r["date"]: r["close"] for r in rows}
    ds = [r["date"] for r in rows]

    def px(before):  # last close before a date
        return c[ds[bisect_left(ds, before) - 1]]

    wins, seasons = 0, []
    for y in range(2001, int(rows[-1]["date"][:4]) + 1):
        winter = px(f"{y}-05-01") / px(f"{y - 1}-11-01") - 1
        summer = px(f"{y}-11-01") / px(f"{y}-05-01") - 1 if f"{y}-11-01" <= rows[-1]["date"] else None
        seasons.append({"year": y, "nov_apr": winter, "may_oct": summer})
        wins += summer is not None and winter > summer
    done = [x for x in seasons if x["may_oct"] is not None]
    print(f"\n== 季節逐年：11～4 月贏 5～10 月 {wins}/{len(done)} 年；11～4 月上漲 {sum(x['nov_apr'] > 0 for x in seasons)}/{len(seasons)} 年，"
          f"5～10 月上漲 {sum(x['may_oct'] > 0 for x in done)}/{len(done)} 年；中位數 {st.median(x['nov_apr'] for x in seasons):+.1%} vs {st.median(x['may_oct'] for x in done):+.1%}")
    out["seasons"] = seasons
    (CACHE / "factor-results.json").write_text(json.dumps(out, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
