#!/usr/bin/env python3
"""因子研究的資料面板：全市場日線整理成「日期 × 股票」矩陣，存成一個 npz 快取。

執行：uv run --with numpy python scripts/research-factor-panel.py

輸入（都在 data/backtest/，不進 git）：
  wide/daily/{twse,tpex}/YYYY-MM-DD.json.gz   證交所／櫃買每日行情（fetch-wide-market-history.py）
  wide/actions/twse-ex-references.json        官方除權息、減資參考價（fetch-wide-action-references.py）
  taiex/taiex-daily.json                      交易日曆與加權指數
  benchmark/0050-*.json                       0050 日線、配息、分割（FinMind）

報酬的算法（只用當天就知道的資訊，不用未來的除權息往回調）：
  當天參考價 ref = 官方除權息參考價（有的話）；否則 收盤 − 漲跌。
  當天總報酬 g = 收盤 / ref。沒成交的日子 g = 1。
  證交所標 X（不比價）幾乎都是「前一個交易日沒成交」：參考價改用最後一次成交的收盤，
  中間若碰到除權息日（官方參考價），就用那天的官方參考價。
  仍拿不到參考價，或 |g−1| 超過漲跌幅限制，視為斷點 g = NaN，
  回測遇到斷點就以前一天收盤出場，因子視窗也不跨斷點。
  漲跌幅：2015-06-01 前 7%，之後 10%；新上市前 5 個交易日不設限，不檢查。

輸出 data/backtest/factor-panel/panel.npz。
"""
import gzip
import json
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
WIDE = ROOT / "data/backtest/wide"
OUT = ROOT / "data/backtest/factor-panel/panel.npz"
START = "2005-01-01"
LIMIT_CHANGE_DATE = "2015-06-01"


def load_calendar() -> list[str]:
    taiex = json.loads((ROOT / "data/backtest/taiex/taiex-daily.json").read_text())
    dates = [r["date"] for r in taiex if r["date"] >= START]
    # 只留證交所有檔的日子；最後一天以上市行情為準（櫃買缺檔另外記錄）
    have = {p.name[:10] for p in (WIDE / "daily/twse").glob("*.json.gz")}
    last = max(have)
    return [d for d in dates if d <= last and d in have]


def main() -> None:
    dates = load_calendar()
    T = len(dates)
    date_index = {d: i for i, d in enumerate(dates)}
    refs = json.loads((WIDE / "actions/twse-ex-references.json").read_text())["rows"]
    explicit = {(r["date"], r["code"]): r["reference"] for r in refs}

    codes: dict[str, int] = {}
    names: dict[str, str] = {}
    markets: dict[str, str] = {}
    cols: dict[str, list] = {k: [] for k in ("t", "n", "open", "high", "low", "close", "volume", "money", "ref", "x")}
    coverage = np.zeros((T, 2), dtype=np.int32)
    for i, d in enumerate(dates):
        for m, source in enumerate(("twse", "tpex")):
            f = WIDE / f"daily/{source}/{d}.json.gz"
            if not f.exists():
                continue
            rows = json.load(gzip.open(f))["rows"]
            coverage[i, m] = len(rows)
            for r in rows:
                code = r["code"]
                j = codes.setdefault(code, len(codes))
                names[code], markets[code] = r["name"], source
                label = (r.get("changeLabel") or "").strip()
                ref = explicit.get((d, code))
                no_compare = label[:1] in ("X", "Ｘ")
                if ref is None and not no_compare and r.get("change") is not None and r.get("close"):
                    ref = r["close"] - r["change"]
                cols["t"].append(i)
                cols["n"].append(j)
                for k in ("open", "high", "low", "close", "volume", "money"):
                    v = r.get(k)
                    cols[k].append(np.nan if v is None else v)
                cols["ref"].append(np.nan if ref is None else ref)
                cols["x"].append(no_compare and (d, code) not in explicit)
        if i % 250 == 0:
            print(f"read {d}: {len(codes)} codes", flush=True)

    N = len(codes)
    t = np.array(cols["t"], dtype=np.int32)
    n = np.array(cols["n"], dtype=np.int32)
    mats = {}
    for k in ("open", "high", "low", "close", "volume", "money", "ref"):
        a = np.full((T, N), np.nan, dtype=np.float64)
        a[t, n] = np.array(cols[k], dtype=np.float64)
        mats[k] = a
    close, ref = mats["close"], mats["ref"]
    traded = np.isfinite(close) & (close > 0)

    # X（不比價）且前一個交易日沒成交：參考價 = 最後成交收盤，期間有除權息就改用官方參考價
    events_by_code: dict[int, list[tuple[int, float]]] = {}
    for (d, code), r in explicit.items():
        if d in date_index and code in codes:
            events_by_code.setdefault(codes[code], []).append((date_index[d], r))
    x = np.array(cols["x"], dtype=bool)
    filled = 0
    for i, j in zip(t[x], n[x]):
        if i == 0 or traded[i - 1, j]:
            continue
        prior = np.flatnonzero(traded[:i, j])
        if not prior.size:
            continue
        k = prior[-1]
        carry = float(close[k, j])
        for ei, er in sorted(events_by_code.get(j, [])):
            if k < ei < i:
                carry = er
        ref[i, j] = carry
        filled += 1
    print(f"X after no-trade days: reference filled {filled} / {int(x.sum())}")

    # 上市後第幾個有報價的交易日（0 起算）
    seen = np.isfinite(close)
    age = np.cumsum(seen, axis=0) - 1

    g = np.ones((T, N))
    with np.errstate(invalid="ignore", divide="ignore"):
        raw = close / ref
    g[traded] = raw[traded]
    first_print = traded & (age == 0)
    g[first_print] = 1.0  # 第一筆報價沒有前一天可比，當作起點
    limit = np.where(np.array(dates)[:, None] < LIMIT_CHANGE_DATE, 0.07, 0.10)
    tolerance = 0.012  # 跳動單位四捨五入
    bad_ref = traded & ~first_print & ~(np.isfinite(ref) & (ref > 0))
    over_limit = traded & ~first_print & (age >= 5) & (np.abs(g - 1) > limit + tolerance)
    g[bad_ref | over_limit] = np.nan
    print(f"breaks: no reference {int(bad_ref.sum())}, over limit {int(over_limit.sum())}")

    code_list = sorted(codes, key=codes.get)
    taiex = {r["date"]: r["close"] for r in json.loads((ROOT / "data/backtest/taiex/taiex-daily.json").read_text())}
    bench = ROOT / "data/backtest/benchmark/0050-"
    px = json.loads((bench.parent / "0050-TaiwanStockPrice.json").read_text())["data"]
    ev = {}
    for f in ("TaiwanStockDividendResult", "TaiwanStockSplitPrice"):
        for r in json.loads((bench.parent / f"0050-{f}.json").read_text())["data"]:
            ev[r["date"]] = r["before_price"] / r["after_price"]
    etf_close = {r["date"]: r["close"] for r in px}
    etf_tr = np.full(T, np.nan)
    level, prev = 1.0, None
    for i, d in enumerate(dates):
        c = etf_close.get(d)
        if c is None:
            etf_tr[i] = level
            continue
        if prev is not None:
            level *= c * ev.get(d, 1.0) / prev
        prev = c
        etf_tr[i] = level

    OUT.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(
        OUT,
        dates=np.array(dates), codes=np.array(code_list),
        names=np.array([names[c] for c in code_list]), markets=np.array([markets[c] for c in code_list]),
        open=mats["open"].astype(np.float32), high=mats["high"].astype(np.float32), low=mats["low"].astype(np.float32),
        close=close.astype(np.float32), volume=mats["volume"].astype(np.float32), money=mats["money"].astype(np.float32),
        ref=ref.astype(np.float32), g=g, age=age.astype(np.int32), coverage=coverage,
        taiex=np.array([taiex.get(d, np.nan) for d in dates]), etf0050=etf_tr,
    )
    missing_tpex = [d for d, c in zip(dates, coverage[:, 1]) if c == 0 and d >= "2007-04-23"]
    print(f"wrote {OUT}: {T} days {dates[0]}~{dates[-1]}, {N} codes; TPEx missing after 2007-04-23: {len(missing_tpex)} {missing_tpex[:5]}")


if __name__ == "__main__":
    main()
