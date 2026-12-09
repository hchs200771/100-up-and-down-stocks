#!/usr/bin/env python3
"""多因子選股研究：訓練期找參數、驗證期只跑一次、兩段分開報告、和 0050 比。

執行（先跑 research-factor-panel.py 建面板）：
  uv run --with numpy python scripts/research-factors.py --stage A   # 單因子篩選，只看訓練期
  uv run --with numpy python scripts/research-factors.py --stage B   # 組合策略調參數，只看訓練期
  uv run --with numpy python scripts/research-factors.py --stage C   # 驗證期跑一次（每跑一次記一筆）

規則（事先固定，跑結果前寫死）：
  訓練期 2005～2021，驗證期 2022～面板最後一天。進出場都用「收盤算訊號、隔天開盤成交」。
  因子清單與方向事先登記在 FACTORS，不中途改；每個因子只有一種定義，階段 A 不調參數。
  階段 A：每 20 個交易日依因子分五組，等權持有到下一次訊號的隔天開盤，看最強組減最弱組。
          留下的門檻：平均 > 0、月勝率 > 55%、訓練期前後兩半方向一致。
  階段 B：留下的因子取百分位平均，選前 N 檔等權。只調 3 個參數、各 5 種值（共 125 組），
          以訓練期夏普值挑最好的一組。
  階段 C：只用階段 B 挑出的參數跑驗證期，並列出 125 組在驗證期的排名，檢查有沒有變差。
成本：買進手續費 0.1425%、賣出 0.1425% + 證交稅 0.3%，兩邊各加 0.3% 滑價。
開盤漲停買不到、開盤跌停賣不掉（隔天再試）。
"""
import argparse
import hashlib
import json
import math
from datetime import date as Date, datetime, timedelta
from pathlib import Path

import warnings

import numpy as np

warnings.filterwarnings("ignore", category=RuntimeWarning)

ROOT = Path(__file__).resolve().parents[1]
PANEL = ROOT / "data/backtest/factor-panel/panel.npz"
OUT = ROOT / "data/backtest/factor-research"
SPLIT = "2022-01-01"
STEP = 5                    # 每 5 個交易日算一次因子；換股週期都是 5 的倍數
HOLD_A = 20                 # 階段 A 的持有期
MIN_MONEY = 2e7             # 近 20 日平均成交金額 ≥ 2,000 萬元
MIN_AGE = 60                # 上市滿 60 個交易日
BUY_COST = 0.001425 + 0.003
SELL_COST = 0.001425 + 0.003 + 0.003
GRID = {"top_n": [10, 20, 30, 50, 80], "rebalance": [5, 10, 20, 40, 60], "market_ma": [0, 20, 60, 120, 200]}

# 名稱：（說明，資料起點）。分數越高 = 事先預期越好。
FACTORS = {
    "mom_12_1": ("12-1 月動能：近 252 日報酬扣掉最近 21 日", "price"),
    "high52": ("距 52 週高點：收盤 / 252 日最高（越接近越高分）", "price"),
    "reversal5": ("短期反轉：近 5 日跌越多越高分", "price"),
    "lowvol60": ("低波動：60 日報酬標準差越低越高分", "price"),
    "lowmax20": ("彩票效應：近 20 日最大單日漲幅越低越高分", "price"),
    "illiq60": ("非流動性（Amihud）：60 日 |報酬|/成交金額 越高越高分", "price"),
    "volume_trend": ("量能趨勢：20 日均量 / 120 日均量", "price"),
    "rev_surprise": ("營收驚喜：(本月營收 − 去年同月) / 過去 24 個月同一差額的標準差", "revenue"),
    "eps_change": ("EPS 年增：(單季 EPS − 去年同季) / 股價", "financials"),
    "gm_change": ("毛利率年增：單季毛利率 − 去年同季", "financials"),
    "earnings_yield": ("本益比倒數：近四季 EPS / 股價", "financials"),
    "foreign_flow20": ("外資 20 日淨買金額 / 20 日成交金額", "chips"),
    "trust_flow20": ("投信 20 日淨買金額 / 20 日成交金額", "chips"),
    "margin_drop20": ("融資 20 日減少張數 / 20 日成交張數（融資減越多越高分）", "chips"),
}
# 籌碼：法人約 15～16 點、融資約 21 點公布，都在隔天開盤前，所以訊號日當天的資料可以用。


# ---------------------------------------------------------------- 資料

def load_panel():
    p = np.load(PANEL)
    dates = [str(d) for d in p["dates"]]
    codes = [str(c) for c in p["codes"]]
    d = {k: p[k] for k in ("open", "high", "low", "close", "volume", "money", "ref", "g", "age", "taiex", "etf0050", "markets")}
    for k in ("open", "high", "low", "close", "volume", "money", "ref"):
        d[k] = d[k].astype(np.float64)
    return dates, codes, d


def next_trading_index(dates: list[str], day: str) -> int:
    """第一個 ≥ day 的交易日。"""
    import bisect
    return bisect.bisect_left(dates, day)


def revenue_matrix(dates, codes):
    """月營收：回傳 (月份清單, rev, prevY, 每月可用的第一個交易日 index)。
    月營收規定次月 10 日前公布，所以一律等到次月 11 日（含）以後的第一個交易日才能用。"""
    col = {c: j for j, c in enumerate(codes)}
    files = sorted((ROOT / "data/revenue-history").glob("*.json"))
    months = [f.stem for f in files]
    rev = np.full((len(months), len(codes)), np.nan)
    prev = np.full_like(rev, np.nan)
    for m, f in enumerate(files):
        for code, r in json.loads(f.read_text())["stocks"].items():
            j = col.get(code)
            if j is None:
                continue
            if r.get("rev") is not None:
                rev[m, j] = r["rev"]
            if r.get("prevY") is not None:
                prev[m, j] = r["prevY"]
    avail = []
    for ym in months:
        y, mo = int(ym[:4]), int(ym[5:7])
        y2, mo2 = (y + 1, 1) if mo == 12 else (y, mo + 1)
        avail.append(next_trading_index(dates, f"{y2:04d}-{mo2:02d}-11"))
    return months, rev, prev, np.array(avail)


def financial_matrix(dates, codes):
    """季報：累計數相減成單季。可用日 = 法定期限隔天：Q1 5/16、Q2 8/15、Q3 11/15、Q4 隔年 4/1。"""
    col = {c: j for j, c in enumerate(codes)}
    files = sorted((ROOT / "data/financials-history").glob("*Q*.json"))
    quarters = [f.stem for f in files]
    cum = {k: np.full((len(quarters), len(codes)), np.nan) for k in ("rev", "cost", "eps")}
    for q, f in enumerate(files):
        for code, r in json.loads(f.read_text())["stocks"].items():
            j = col.get(code)
            if j is None:
                continue
            for k in cum:
                if r.get(k) is not None:
                    cum[k][q, j] = r[k]
    single = {k: np.full_like(v, np.nan) for k, v in cum.items()}
    for q, name in enumerate(quarters):
        season = int(name[-1])
        for k in cum:
            if season == 1:
                single[k][q] = cum[k][q]
            elif q > 0 and quarters[q - 1] == f"{name[:4]}Q{season - 1}":
                single[k][q] = cum[k][q] - cum[k][q - 1]
    deadline = {1: "05-16", 2: "08-15", 3: "11-15"}
    avail = []
    for name in quarters:
        y, s = int(name[:4]), int(name[-1])
        avail.append(next_trading_index(dates, f"{y + 1}-04-01" if s == 4 else f"{y}-{deadline[s]}"))
    return quarters, single, np.array(avail)


def chip_matrix(dates, codes):
    """法人、融資日資料（fetch-chip-history.py）。某天某市場沒檔 = NaN；
    有檔但股票不在表上：法人當 0（沒有法人交易），融資當 NaN（不能融資）。"""
    import gzip
    col = {c: j for j, c in enumerate(codes)}
    T, N = len(dates), len(codes)
    foreign = np.full((T, N), np.nan)
    trust = np.full((T, N), np.nan)
    margin = np.full((T, N), np.nan)
    markets = None
    for ds in ("insti", "margin"):
        for src in ("twse", "tpex"):
            folder = ROOT / f"data/backtest/chips/{ds}/{src}"
            if not folder.exists():
                continue
            for f in folder.glob("*.json.gz"):
                t = next_trading_index(dates, f.name[:10])
                if t >= T or dates[t] != f.name[:10]:
                    continue
                rows = json.load(gzip.open(f))["rows"]
                if ds == "insti" and rows:
                    if markets is None:
                        markets = np.array([m for m in PANEL_MARKETS])
                    on_market = markets == src
                    foreign[t, on_market] = 0.0
                    trust[t, on_market] = 0.0
                for code, v in rows.items():
                    j = col.get(code)
                    if j is None:
                        continue
                    if ds == "insti":
                        foreign[t, j], trust[t, j] = v
                    else:
                        margin[t, j] = v
    return foreign, trust, margin


PANEL_MARKETS: list[str] = []


# ---------------------------------------------------------------- 價格衍生

def derived(d):
    g = d["g"]
    brk = np.isnan(g)
    segid = np.cumsum(brk, axis=0)              # 斷點那天起算新段
    logg = np.where(brk, 0.0, np.log(np.where(brk, 1.0, g)))
    logA = np.cumsum(logg, axis=0)              # 還原收盤（對數），只能在同一段內相減
    traded = np.isfinite(d["close"]) & (d["close"] > 0)
    with np.errstate(invalid="ignore", divide="ignore"):
        gap = d["open"] / d["ref"]              # 昨收（參考價）→ 今開
        intraday = d["close"] / d["open"]       # 今開 → 今收
        loghigh = np.where(traded, logA + np.log(d["high"] / d["close"]), np.nan)
    money = np.where(np.isfinite(d["money"]), d["money"], 0.0)
    return {"segid": segid, "logA": logA, "logg": logg, "traded": traded, "gap": gap, "intraday": intraday, "loghigh": loghigh, "money": money}


def limit_rate(day: str) -> float:
    return 0.07 if day < "2015-06-01" else 0.10


# ---------------------------------------------------------------- 因子

def same_segment(x, t, k):
    return (x["segid"][t] == x["segid"][t - k]) & (x["age"][t] >= k)


def compute_factors(dates, codes, d, x, signal_days):
    """每個訊號日算一次，只用該日收盤（含）以前已知的資料。"""
    S, N = len(signal_days), len(codes)
    F = {k: np.full((S, N), np.nan) for k in FACTORS}
    universe = np.zeros((S, N), dtype=bool)
    months, rev, prev, rev_avail = revenue_matrix(dates, codes)
    quarters, fin, fin_avail = financial_matrix(dates, codes)
    foreign, trust, margin = chip_matrix(dates, codes)
    volume = np.where(np.isfinite(d["volume"]), d["volume"], 0.0)
    with np.errstate(invalid="ignore", divide="ignore"):
        rev_diff = rev - prev
        gm = (fin["rev"] - fin["cost"]) / np.where(fin["rev"] > 0, fin["rev"], np.nan)
    for s, t in enumerate(signal_days):
        lA = x["logA"]
        ok60 = same_segment(x, t, 60)
        money20 = x["money"][t - 19:t + 1].mean(axis=0)
        universe[s] = x["traded"][t] & ok60 & (x["age"][t] >= MIN_AGE) & (money20 >= MIN_MONEY)
        with np.errstate(invalid="ignore", divide="ignore"):
            if t >= 252:
                ok = same_segment(x, t, 252)
                F["mom_12_1"][s] = np.where(ok, lA[t - 21] - lA[t - 252], np.nan)
                hi = np.nanmax(x["loghigh"][t - 251:t + 1], axis=0)
                F["high52"][s] = np.where(ok, lA[t] - hi, np.nan)
            F["reversal5"][s] = np.where(same_segment(x, t, 5), -(lA[t] - lA[t - 5]), np.nan)
            r60 = x["logg"][t - 59:t + 1]
            F["lowvol60"][s] = np.where(ok60, -r60.std(axis=0), np.nan)
            F["lowmax20"][s] = np.where(same_segment(x, t, 20), -x["logg"][t - 19:t + 1].max(axis=0), np.nan)
            m60 = x["money"][t - 59:t + 1]
            amihud = np.where(m60 > 0, np.abs(r60) / m60, np.nan)
            F["illiq60"][s] = np.where(ok60, np.nanmean(amihud, axis=0) * 1e9, np.nan)
            if t >= 120:
                v = np.where(np.isfinite(d["volume"][t - 119:t + 1]), d["volume"][t - 119:t + 1], 0.0)
                F["volume_trend"][s] = np.where(same_segment(x, t, 120), v[-20:].mean(axis=0) / v.mean(axis=0), np.nan)

            # 月營收：t 當天已公布的最新月份
            m = int(np.searchsorted(rev_avail, t, side="right")) - 1
            if m >= 24:
                sd = np.nanstd(rev_diff[m - 24:m], axis=0, ddof=1)
                enough = np.isfinite(rev_diff[m - 24:m]).sum(axis=0) >= 18
                F["rev_surprise"][s] = np.where(enough & (sd > 0), rev_diff[m] / sd, np.nan)

            # 季報：t 當天已過法定期限的最新一季
            q = int(np.searchsorted(fin_avail, t, side="right")) - 1
            if q >= 4 and quarters[q - 4][:4] == str(int(quarters[q][:4]) - 1):
                price = d["close"][t]
                F["eps_change"][s] = (fin["eps"][q] - fin["eps"][q - 4]) / price
                F["gm_change"][s] = gm[q] - gm[q - 4]
            if q >= 3:
                ttm = fin["eps"][q - 3:q + 1].sum(axis=0)    # 任一季缺就是 NaN
                F["earnings_yield"][s] = ttm / d["close"][t]
            # 籌碼：近 20 個交易日至少 15 天有資料
            w = slice(t - 19, t + 1)
            m20 = x["money"][w].sum(axis=0)
            price = np.where(np.isfinite(d["close"][w]), d["close"][w], 0.0)
            for name, flow in (("foreign_flow20", foreign), ("trust_flow20", trust)):
                fw = flow[w]
                enough = np.isfinite(fw).sum(axis=0) >= 15
                F[name][s] = np.where(enough & (m20 > 0), np.nansum(fw * price, axis=0) / m20, np.nan)
            v20 = volume[w].sum(axis=0)
            F["margin_drop20"][s] = np.where(v20 > 0, -(margin[t] - margin[t - 20]) * 1000 / v20, np.nan)
    for k in F:
        F[k][~universe] = np.nan
    return F, universe


# ---------------------------------------------------------------- 報酬

def forward_returns(x, t_entry, t_exit):
    """t_entry 開盤買、t_exit 開盤賣的對數報酬。中途斷點或下市：以斷點前最後收盤出場。
    t_entry 開盤沒成交（停牌）回傳 NaN，代表買不到。"""
    lA, seg = x["logA"], x["segid"]
    entry = np.where(x["traded"][t_entry], lA[t_entry - 1] + np.log(x["gap"][t_entry]), np.nan)
    exit_open = lA[t_exit - 1] + np.log(x["gap"][t_exit])
    same = seg[t_exit] == seg[t_entry]
    exit_val = np.where(same & np.isfinite(exit_open), exit_open, np.nan)
    # 退回：同一段內、t_exit 前最後一個收盤
    need = np.isnan(exit_val) & np.isfinite(entry)
    for j in np.flatnonzero(need):
        k = t_exit - 1
        while k > t_entry and seg[k, j] != seg[t_entry, j]:
            k -= 1
        exit_val[j] = lA[k, j]
    return exit_val - entry


def rank_pct(v):
    """橫斷面百分位（0～1），NaN 保持 NaN。"""
    out = np.full_like(v, np.nan)
    ok = np.isfinite(v)
    n = ok.sum()
    if n < 2:
        return out
    order = v[ok].argsort().argsort()
    out[ok] = order / (n - 1)
    return out


# ---------------------------------------------------------------- 階段 A

def stage_a(dates, codes, d, x, signal_days, F, universe, split_t):
    rows = {}
    picks = list(range(0, len(signal_days), HOLD_A // STEP))
    for name in FACTORS:
        periods = []
        for s in picks:
            t = signal_days[s]
            if t + 1 + HOLD_A >= split_t:      # 出場日要在訓練期內
                break
            f = F[name][s]
            fr = forward_returns(x, t + 1, t + 1 + HOLD_A)
            ok = np.isfinite(f) & np.isfinite(fr)
            if ok.sum() < 50:
                continue
            r = np.expm1(fr[ok])
            q = np.floor(rank_pct(f[ok]) * 5).clip(0, 4)
            means = [r[q == k].mean() for k in range(5)]
            ic = np.corrcoef(rank_pct(f[ok]), rank_pct(fr[ok]))[0, 1]
            periods.append({"date": dates[t], "q": means, "all": r.mean(), "ic": ic, "n": int(ok.sum())})
        if not periods:
            rows[name] = {"periods": 0}
            continue
        spread = np.array([p["q"][4] - p["q"][0] for p in periods])
        top_ex = np.array([p["q"][4] - p["all"] for p in periods])
        ics = np.array([p["ic"] for p in periods])
        half = len(spread) // 2
        t_stat = spread.mean() / (spread.std(ddof=1) / math.sqrt(len(spread)))
        row = {
            "periods": len(spread), "from": periods[0]["date"], "to": periods[-1]["date"],
            "avgStocks": round(float(np.mean([p["n"] for p in periods]))),
            "quintiles": [round(float(np.mean([p["q"][k] for p in periods])) * 100, 2) for k in range(5)],
            "spread": round(float(spread.mean()) * 100, 2), "t": round(float(t_stat), 2),
            "hit": round(float((spread > 0).mean()) * 100), "topExcess": round(float(top_ex.mean()) * 100, 2),
            "ic": round(float(ics.mean()), 3), "icT": round(float(ics.mean() / (ics.std(ddof=1) / math.sqrt(len(ics)))), 2),
            "firstHalf": round(float(spread[:half].mean()) * 100, 2), "secondHalf": round(float(spread[half:].mean()) * 100, 2),
        }
        row["pass"] = row["spread"] > 0 and row["hit"] > 55 and row["firstHalf"] > 0 and row["secondHalf"] > 0
        rows[name] = row
    return rows


# ---------------------------------------------------------------- 回測（階段 B、C）

def composite(F, names, s, universe):
    ranks = np.array([rank_pct(F[k][s]) for k in names])
    have = np.isfinite(ranks).sum(axis=0)
    score = np.where(np.isfinite(ranks), ranks, 0.5).mean(axis=0)
    score[(have < math.ceil(len(names) / 2)) | ~universe[s]] = np.nan
    return score


def simulate(dates, d, x, signal_days, scores, t_lo, t_hi, top_n, rebalance, market_ma):
    """t_lo 收盤起算（空手），每天：開盤先執行前一天收盤下的單，再算到收盤。"""
    N = scores.shape[1]
    taiex = d["taiex"]
    ma = None
    if market_ma:
        ma = np.convolve(taiex, np.ones(market_ma) / market_ma, mode="full")[:len(taiex)]
        ma[:market_ma - 1] = np.nan
    sig_index = {t: s for s, t in enumerate(signal_days)}
    schedule = [t for t in signal_days if t_lo <= t < t_hi]
    schedule = set(schedule[::rebalance // STEP])
    val = np.zeros(N)                     # 各持股收盤市值
    cash = 1.0
    entry_t = np.full(N, -1)
    entry_cost = np.zeros(N)
    to_sell = np.zeros(N, dtype=bool)
    to_buy: list[int] = []
    nav = []
    trades = []
    exposed_days = 0
    last_signal = None
    market_on_prev = True
    last_trade = np.full(N, t_lo)

    def close_trade(j, proceeds, t, forced=False):
        trades.append((proceeds / entry_cost[j] - 1, t - entry_t[j], forced))
        entry_t[j] = -1

    for t in range(t_lo + 1, t_hi + 1):
        lim = limit_rate(dates[t]) - 0.003
        gap, intra, g = x["gap"][t], x["intraday"][t], d["g"][t]
        held = val > 0
        last_trade[x["traded"][t]] = t
        # 斷點（無法比價），或連續 20 個交易日沒成交（多半是下市）：以最後收盤扣成本出場
        brk = held & (np.isnan(g) | (t - last_trade >= 20))
        for j in np.flatnonzero(brk):
            p = val[j] * (1 - SELL_COST)
            cash += p
            close_trade(j, p, t, forced=True)
            val[j] = 0
        to_sell &= val > 0
        # 開盤：賣
        held = val > 0
        can_trade = x["traded"][t] & np.isfinite(gap)
        open_val = np.where(held & can_trade, val * np.where(np.isfinite(gap), gap, 1.0), val)
        sell_now = to_sell & can_trade & ~(gap - 1 <= -lim)
        for j in np.flatnonzero(sell_now):
            p = open_val[j] * (1 - SELL_COST)
            cash += p
            close_trade(j, p, t)
            open_val[j] = 0
            to_sell[j] = False
        # 開盤：買
        bought = np.zeros(N, dtype=bool)
        if to_buy:
            nav_open = cash + open_val.sum()
            ok = [j for j in to_buy if can_trade[j] and not (gap[j] - 1 >= lim) and open_val[j] == 0]
            if ok:
                budget = min(cash / len(ok), nav_open / top_n)
                for j in ok:
                    cash -= budget
                    open_val[j] = budget / (1 + BUY_COST)
                    entry_t[j] = t
                    entry_cost[j] = budget
                    bought[j] = True
            to_buy = []
        # 開盤 → 收盤
        held = open_val > 0
        mult = np.where(held & can_trade, np.where(np.isfinite(intra), intra, 1.0), 1.0)
        # 沒在開盤動作的持股，整天報酬 = g；在開盤已換算 gap 的，只乘當天盤中
        val = np.where(held, open_val * mult, 0.0)
        not_traded_open = held & ~can_trade
        val[not_traded_open] = open_val[not_traded_open] * np.where(np.isfinite(g[not_traded_open]), g[not_traded_open], 1.0)
        total = cash + val.sum()
        nav.append(total)
        if val.sum() > 0:
            exposed_days += 1

        # 收盤：下單
        market_on = True if ma is None else bool(taiex[t] > ma[t])
        if t in sig_index:
            last_signal = sig_index[t]
        if not market_on:
            to_sell = val > 0
            to_buy = []
        elif last_signal is not None and (t in schedule or not market_on_prev):
            sc = scores[last_signal]
            ok = np.flatnonzero(np.isfinite(sc))
            target = ok[np.argsort(-sc[ok], kind="stable")[:top_n]]
            tset = np.zeros(N, dtype=bool)
            tset[target] = True
            to_sell = (val > 0) & ~tset
            to_buy = [int(j) for j in target if val[j] == 0]
        market_on_prev = market_on

    # 期末持股以最後收盤（扣賣出成本）結算，算進交易
    for j in np.flatnonzero(val > 0):
        close_trade(j, val[j] * (1 - SELL_COST), t_hi)
    return np.array(nav), trades, exposed_days


def metrics(nav, trades, exposed_days):
    years = len(nav) / 245
    daily = np.diff(np.concatenate([[1.0], nav])) / np.concatenate([[1.0], nav[:-1]])
    peak = np.maximum.accumulate(np.concatenate([[1.0], nav]))
    mdd = (np.concatenate([[1.0], nav]) / peak - 1).min()
    rets = np.array([r for r, _, _ in trades]) if trades else np.array([])
    wins, losses = rets[rets > 0], rets[rets <= 0]
    return {
        "cagr": round((nav[-1] ** (1 / years) - 1) * 100, 1),
        "mdd": round(float(mdd) * 100, 1),
        "sharpe": round(float(daily.mean() / daily.std() * math.sqrt(245)), 2) if daily.std() > 0 else None,
        "winRate": round(float((rets > 0).mean()) * 100) if len(rets) else None,
        "payoff": round(float(wins.mean() / -losses.mean()), 2) if len(wins) and len(losses) and losses.mean() < 0 else None,
        "trades": len(rets),
        "avgHoldDays": round(float(np.mean([h for _, h, _ in trades]))) if trades else None,
        "forcedExits": sum(1 for *_, f in trades if f),
        "exposure": round(exposed_days / len(nav) * 100),
    }


def benchmark(d, t_lo, t_hi):
    e = d["etf0050"][t_lo:t_hi + 1]
    nav = e[1:] / e[0]
    m = metrics(nav, [(nav[-1] - 1, len(nav), False)], len(nav))
    m.update({"winRate": None, "payoff": None})
    return m


# ---------------------------------------------------------------- 主程式

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--stage", choices=["A", "B", "C"], required=True)
    args = ap.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)

    dates, codes, d = load_panel()
    PANEL_MARKETS[:] = [str(m) for m in d["markets"]]
    x = derived(d)
    x["age"] = d["age"]
    split_t = next_trading_index(dates, SPLIT)
    first = 260
    signal_days = list(range(first, len(dates) - 1, STEP))
    F, universe = compute_factors(dates, codes, d, x, signal_days)

    if args.stage == "A":
        rows = stage_a(dates, codes, d, x, signal_days, F, universe, split_t)
        result = {"generatedAt": datetime.now().isoformat(timespec="seconds"), "split": SPLIT, "holdDays": HOLD_A,
                  "factors": {k: {"desc": FACTORS[k][0], "source": FACTORS[k][1], **v} for k, v in rows.items()}}
        (OUT / "stage-a.json").write_text(json.dumps(result, ensure_ascii=False, indent=2))
        for k, v in rows.items():
            print(k, v)
        return

    passed = [k for k, v in json.loads((OUT / "stage-a.json").read_text())["factors"].items() if v.get("pass")]
    if not passed:
        raise SystemExit("階段 A 沒有任何因子通過，停止。")
    scores = np.array([composite(F, passed, s, universe) for s in range(len(signal_days))])
    t_lo_train, t_hi_train = signal_days[0], split_t - 1
    t_lo_valid, t_hi_valid = split_t - 1, len(dates) - 1

    combos = [(n, r, m) for n in GRID["top_n"] for r in GRID["rebalance"] for m in GRID["market_ma"]]
    if args.stage == "B":
        grid = []
        for n, r, m in combos:
            nav, trades, ex = simulate(dates, d, x, signal_days, scores, t_lo_train, t_hi_train, n, r, m)
            grid.append({"top_n": n, "rebalance": r, "market_ma": m, **metrics(nav, trades, ex)})
            print(grid[-1], flush=True)
        best = max(grid, key=lambda g: g["sharpe"] or -9)
        result = {"generatedAt": datetime.now().isoformat(timespec="seconds"), "factors": passed,
                  "train": {"from": dates[t_lo_train], "to": dates[t_hi_train]}, "best": best,
                  "benchmark0050": benchmark(d, t_lo_train, t_hi_train), "grid": grid}
        (OUT / "stage-b.json").write_text(json.dumps(result, ensure_ascii=False, indent=2))
        print("best", best)
        return

    b = json.loads((OUT / "stage-b.json").read_text())
    if b["factors"] != passed:
        raise SystemExit("階段 A 的結果和階段 B 用的因子不一致，先重跑階段 B。")
    log_path = OUT / "validation-views.json"
    log = json.loads(log_path.read_text()) if log_path.exists() else []
    key = hashlib.sha1(json.dumps([passed, b["best"]["top_n"], b["best"]["rebalance"], b["best"]["market_ma"]]).encode()).hexdigest()[:10]
    log.append({"at": datetime.now().isoformat(timespec="seconds"), "config": key, "factors": passed})
    log_path.write_text(json.dumps(log, ensure_ascii=False, indent=2))
    grid = []
    for n, r, m in combos:
        nav, trades, ex = simulate(dates, d, x, signal_days, scores, t_lo_valid, t_hi_valid, n, r, m)
        grid.append({"top_n": n, "rebalance": r, "market_ma": m, **metrics(nav, trades, ex)})
    chosen = next(g for g in grid if (g["top_n"], g["rebalance"], g["market_ma"]) == (b["best"]["top_n"], b["best"]["rebalance"], b["best"]["market_ma"]))
    order = sorted(grid, key=lambda g: -(g["sharpe"] or -9))
    tr = {(g["top_n"], g["rebalance"], g["market_ma"]): g["sharpe"] for g in b["grid"]}
    va = {(g["top_n"], g["rebalance"], g["market_ma"]): g["sharpe"] for g in grid}
    keys = list(tr)
    corr = float(np.corrcoef(rank_pct(np.array([tr[k] for k in keys])), rank_pct(np.array([va[k] for k in keys])))[0, 1])
    result = {
        "generatedAt": datetime.now().isoformat(timespec="seconds"), "views": len(log), "factors": passed,
        "params": {k: b["best"][k] for k in ("top_n", "rebalance", "market_ma")},
        "train": {"strategy": b["best"], "benchmark0050": b["benchmark0050"]},
        "valid": {"from": dates[t_lo_valid], "to": dates[t_hi_valid], "strategy": chosen, "benchmark0050": benchmark(d, t_lo_valid, t_hi_valid)},
        "chosenRankInValid": order.index(chosen) + 1, "gridSize": len(grid), "trainValidRankCorr": round(corr, 2), "grid": grid,
    }
    (OUT / "stage-c.json").write_text(json.dumps(result, ensure_ascii=False, indent=2))
    print(json.dumps({k: v for k, v in result.items() if k != "grid"}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
