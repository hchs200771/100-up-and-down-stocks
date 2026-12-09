#!/usr/bin/env python3
"""Long-only TAIEX swing timing: which entry/exit rules ride 2-3 month waves?

Standard library only. TAIEX price index (FinMind mirror, 2000 onward, cached in
data/backtest/taiex/) stands in for TX futures, which track it. Returns are on
1x notional, cash earns nothing, round-trip cost = 2.5 points + 0.004% tax.

Every rule is evaluated on the close of day t and filled at that close (TX keeps
trading 15 minutes after the cash close). The single intraday rule fills at
yesterday's MA level as soon as the index trades through it; TAIEX opens are
partly stale (unmatched stocks carry the prior close), so treat it as optimistic.
This produces research artifacts; it never changes the production report.
"""
import json
import math
import statistics as st
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / "data/backtest/taiex"
FINMIND_URL = "https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=TAIEX&start_date=2000-01-01"
COST_POINTS = 2.5     # round trip: 1 tick slippage each side + ~NT$50 fee each side on NT$200/point
TAX_RATE = 0.00004    # futures transaction tax, 0.002% each side
LONG_WAVE = 40        # sessions ≈ 2 months
PERIODS = [("2000-01-01", "2009-12-31"), ("2010-01-01", "2019-12-31"), ("2020-01-01", "2026-12-31")]


def load():
    CACHE.mkdir(parents=True, exist_ok=True)
    path = CACHE / "taiex-daily.json"
    if not path.exists():
        with urllib.request.urlopen(FINMIND_URL, timeout=60) as r:
            rows = json.load(r)["data"]
        path.write_text(json.dumps([{k: x[k] for k in ("date", "open", "max", "min", "close")} for x in rows]))
    return [x for x in json.loads(path.read_text()) if x["close"] > 0 and x["open"] > 0]


def sma(v, n):
    out, s = [None] * len(v), 0.0
    for i, x in enumerate(v):
        s += x
        if i >= n:
            s -= v[i - n]
        if i >= n - 1:
            out[i] = s / n
    return out


def prior_extreme(v, n, fn):
    """Highest/lowest close of the n sessions before t (t excluded)."""
    return [fn(v[i - n:i]) if i >= n else None for i in range(len(v))]


class Ind:
    def __init__(self, rows):
        self.c = [r["close"] for r in rows]
        self.ma = {n: sma(self.c, n) for n in (10, 20, 50, 60, 120, 200)}
        self.hi = {n: prior_extreme(self.c, n, max) for n in (20, 55)}
        self.lo = {n: prior_extreme(self.c, n, min) for n in (10, 20, 55)}
        tr = [rows[0]["max"] - rows[0]["min"]] + [
            max(rows[i]["max"], self.c[i - 1]) - min(rows[i]["min"], self.c[i - 1]) for i in range(1, len(rows))]
        self.atr = sma(tr, 20)

    def above(self, t, n):
        return self.ma[n][t] is not None and self.c[t] > self.ma[n][t]

    def below(self, t, n):
        return self.ma[n][t] is not None and self.c[t] < self.ma[n][t]

    def rising(self, t, n, lag=5):
        return t >= lag and self.ma[n][t - lag] is not None and self.ma[n][t] > self.ma[n][t - lag]

    def cross_up(self, t, a, b):
        return self.ma[b][t] is not None and self.ma[a][t] > self.ma[b][t]


# (name, entry(I, t), exit(I, t, state)) ; state has entry index and peak close since entry
RULES = [
    ("MA20 進 / MA20 出", lambda I, t: I.above(t, 20), lambda I, t, s: I.below(t, 20)),
    ("MA60 進 / MA60 出", lambda I, t: I.above(t, 60), lambda I, t, s: I.below(t, 60)),
    ("MA120 進 / MA120 出", lambda I, t: I.above(t, 120), lambda I, t, s: I.below(t, 120)),
    ("MA20 進 / MA20 下 3% 出", lambda I, t: I.above(t, 20), lambda I, t, s: I.c[t] < I.ma[20][t] * 0.97),
    ("站上 MA20 且 MA60 進 / MA60 出", lambda I, t: I.above(t, 20) and I.above(t, 60), lambda I, t, s: I.below(t, 60)),
    ("MA20 進（MA60 上揚）/ MA60 出", lambda I, t: I.above(t, 20) and I.rising(t, 60), lambda I, t, s: I.below(t, 60)),
    ("MA60 進（MA60 上揚）/ MA60 出", lambda I, t: I.above(t, 60) and I.rising(t, 60), lambda I, t, s: I.below(t, 60)),
    ("MA20 進 / 只在 MA200 上做", lambda I, t: I.above(t, 20) and I.above(t, 200), lambda I, t, s: I.below(t, 20)),
    ("黃金交叉 MA20>MA60", lambda I, t: I.cross_up(t, 20, 60), lambda I, t, s: not I.cross_up(t, 20, 60)),
    ("MA20>MA60 進 / 跌破 MA60 出", lambda I, t: I.cross_up(t, 20, 60) and I.above(t, 60), lambda I, t, s: I.below(t, 60)),
    ("MA20>MA60 進 / 死叉或跌破MA60 3%出", lambda I, t: I.cross_up(t, 20, 60),
     lambda I, t, s: not I.cross_up(t, 20, 60) or I.c[t] < I.ma[60][t] * 0.97),
    ("黃金交叉 MA10>MA60", lambda I, t: I.cross_up(t, 10, 60), lambda I, t, s: not I.cross_up(t, 10, 60)),
    ("黃金交叉 MA50>MA200", lambda I, t: I.cross_up(t, 50, 200), lambda I, t, s: not I.cross_up(t, 50, 200)),
    ("海龜 55日新高 / 20日新低", lambda I, t: I.hi[55][t] is not None and I.c[t] > I.hi[55][t],
     lambda I, t, s: I.c[t] < I.lo[20][t]),
    ("55日新高 / 55日新低", lambda I, t: I.hi[55][t] is not None and I.c[t] > I.hi[55][t],
     lambda I, t, s: I.c[t] < I.lo[55][t]),
    ("20日新高 / 20日新低", lambda I, t: I.hi[20][t] is not None and I.c[t] > I.hi[20][t],
     lambda I, t, s: I.c[t] < I.lo[20][t]),
    ("MA20 進 / 高點回落 8% 出", lambda I, t: I.above(t, 20), lambda I, t, s: I.c[t] < s["peak"] * 0.92),
    ("MA20 進 / 3倍ATR 移動停利", lambda I, t: I.above(t, 20), lambda I, t, s: I.c[t] < s["peak"] - 3 * I.atr[t]),
    ("MA20 進 / 3ATR 停利且跌破MA60", lambda I, t: I.above(t, 20),
     lambda I, t, s: I.c[t] < s["peak"] - 3 * I.atr[t] and I.below(t, 60)),
]


def cost(price):
    return COST_POINTS / price + TAX_RATE


def run_close(rows, I, entry, exit_):
    c, n = I.c, len(rows)
    eq, trades, pos, s = [1.0] * n, [], False, None
    for t in range(1, n):
        eq[t] = eq[t - 1] * (c[t] / c[t - 1] if pos else 1)
        if I.ma[200][t] is None and I.ma[60][t] is None:
            continue
        if pos:
            s["peak"] = max(s["peak"], c[t])
            if exit_(I, t, s):
                eq[t] *= 1 - cost(c[t]) / 2
                trades.append((c[t] / s["px"] - 1 - cost(s["px"]), s["i"], t))
                pos = False
        elif entry(I, t):
            eq[t] *= 1 - cost(c[t]) / 2
            pos, s = True, {"i": t, "px": c[t], "peak": c[t]}
    return eq, trades


def run_intraday_ma(rows, I, n_ma=20, gap_at_close=False):
    """Buy when the index trades through yesterday's MA, sell when it trades below it.
    gap_at_close: when the open already gapped through the level, assume the fill only came at the close
    (pessimistic bound for stale TAIEX opens)."""
    c, n, ma = I.c, len(rows), I.ma[n_ma]
    eq, trades, pos, s = [1.0] * n, [], False, None
    for t in range(1, n):
        r, lvl = rows[t], ma[t - 1]
        ret = c[t] / c[t - 1] - 1 if pos else 0.0
        if lvl is not None:
            if not pos and r["max"] >= lvl:
                fill = r["close"] if gap_at_close and r["open"] > lvl else max(r["open"], lvl)
                ret = c[t] / fill - 1 - cost(fill) / 2
                pos, s = True, {"i": t, "px": fill}
                if c[t] < lvl:  # same-day whipsaw: out at the close
                    ret -= cost(c[t]) / 2
                    trades.append((c[t] / fill - 1 - cost(fill), t, t))
                    pos = False
            elif pos and r["min"] <= lvl:
                fill = r["close"] if gap_at_close and r["open"] < lvl else min(r["open"], lvl)
                ret = fill / c[t - 1] - 1 - cost(fill) / 2
                trades.append((fill / s["px"] - 1 - cost(s["px"]), s["i"], t))
                pos = False
        eq[t] = eq[t - 1] * (1 + ret)
    return eq, trades


def stats(rows, eq, trades, lo=None, hi=None):
    idx = [i for i, r in enumerate(rows) if (lo is None or r["date"] >= lo) and (hi is None or r["date"] <= hi)]
    a, b = idx[0], idx[-1]
    seg = [eq[i] / eq[a] for i in range(a, b + 1)]
    years = (len(seg) - 1) / 245
    cagr = seg[-1] ** (1 / years) - 1
    rets = [seg[i] / seg[i - 1] - 1 for i in range(1, len(seg))]
    vol = st.pstdev(rets) * math.sqrt(245)
    peak = mdd = 0
    for v in seg:
        peak = max(peak, v)
        mdd = min(mdd, v / peak - 1)
    out = {"cagr": cagr, "vol": vol, "sharpe": cagr / vol if vol else 0, "mdd": mdd,
           "exposure": sum(1 for x in rets if x != 0) / len(rets)}
    if lo is None and trades:
        hold = [x - e for _, e, x in trades]
        long_ = [r for r, e, x in trades if x - e >= LONG_WAVE]
        out.update({
            "per_year": len(trades) / years,
            "win_rate": sum(1 for r, _, _ in trades if r > 0) / len(trades),
            "median_hold": st.median(hold), "avg_hold": st.mean(hold),
            "long_share": len(long_) / len(trades),
            "long_win": sum(1 for r in long_ if r > 0) / len(long_) if long_ else 0,
            "long_avg": st.mean(long_) if long_ else 0,
            "short_loss_log": sum(math.log1p(r) for r, e, x in trades if x - e < LONG_WAVE),
            "long_gain_log": sum(math.log1p(r) for r in long_),
            "best": max(r for r, _, _ in trades),
        })
    return out


def main():
    rows = load()
    I = Ind(rows)
    print(f"TAIEX {rows[0]['date']} ~ {rows[-1]['date']}  {len(rows)} sessions；長波段 = 持有 ≥ {LONG_WAVE} 個交易日\n")
    print(f"{'策略':<28}{'年化':>6}{'報酬/波動':>8}{'回撤':>7}{'持倉':>5}{'次/年':>5}{'勝率':>5}{'持有中位':>7}"
          f"{'長波段占比':>8}{'長波段平均':>8}{'短單吃掉':>7}" + "".join(f"{lo[:4]}-{hi[2:4]:>5}" for lo, hi in PERIODS))
    out = []
    cases = [("買進持有", ([r["close"] / rows[0]["close"] for r in rows], []))]
    cases.append(("MA20 盤中穿越進出（樂觀）", run_intraday_ma(rows, I, 20)))
    cases.append(("MA20 盤中穿越（跳空收盤成交）", run_intraday_ma(rows, I, 20, gap_at_close=True)))
    cases += [(name, run_close(rows, I, en, ex)) for name, en, ex in RULES]
    for name, (eq, trades) in cases:
        s = stats(rows, eq, trades)
        per = [stats(rows, eq, trades, lo, hi)["cagr"] for lo, hi in PERIODS]
        out.append({"name": name, **s, "periods": {f"{lo[:4]}-{hi[:4]}": p for (lo, hi), p in zip(PERIODS, per)}})
        g = s.get
        print(f"{name:<28}{s['cagr']:>6.1%}{s['sharpe']:>8.2f}{s['mdd']:>7.0%}{s['exposure']:>5.0%}{g('per_year', 0):>5.1f}"
              f"{g('win_rate', 0):>5.0%}{g('median_hold', 0):>7.0f}{g('long_share', 0):>8.0%}{g('long_avg', 0):>8.1%}"
              f"{math.expm1(g('short_loss_log', 0)):>7.0%}" + "".join(f"{p:>8.1%}" for p in per))
    (CACHE / "swing-rules-results.json").write_text(json.dumps(
        {"range": [rows[0]["date"], rows[-1]["date"]], "long_wave_sessions": LONG_WAVE, "results": out}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
