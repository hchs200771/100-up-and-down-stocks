#!/usr/bin/env python3
"""抱股水位：四個大盤條件亮幾個，就抱幾成股票。回測各水位之後的表現。

Standard library only. 加權指數日線（data/backtest/taiex/taiex-daily.json，2000 起）。

四個條件事先固定。首頁採用 legacy 欄的「亮 k 個 = k×25%」；level 欄是 2026-11-10 試過的
半倉保底（亮 ≤1 個抱 50%、≥2 個抱 100%），長期回撤擴大一倍以上，當天就改回 k×25%，留作對照：
  1. 收盤站上 MA20
  2. MA20 > MA60
  3. MA60 比 5 個交易日前高（上揚）
  4. 11～4 月
條件來自 docs/taiex-swing-results.md；那份研究看過 2000～2026 全期，所以「選這四個」
本身已經偷看過驗證期，這裡的驗證期數字只能當參考，不是獨立證據。

時點：收盤算訊號，當下用收盤價調整部位（台指期日盤比現貨晚 15 分鐘收）。
成本：部位每變動 100%，扣 0.03%（台指期來回 2.5 點加期交稅，約略值）。
輸出 data/holding-level-stats.json，供 send-report.ts 首頁「抱股水位」區塊使用。
"""
import json
import math
import statistics as st
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "data/backtest/taiex/taiex-daily.json"
OUT = ROOT / "data/holding-level-stats.json"
SPLIT = "2022-01-01"
COST = 0.0003


def position(lv: int) -> float:
    return 0.5 if lv <= 1 else 1.0
H = 60

rows = json.loads(SRC.read_text())
dates = [r["date"] for r in rows]
close = [r["close"] for r in rows]
n = len(close)


def ma(k: int, i: int) -> float:
    return sum(close[i - k + 1:i + 1]) / k


def signals(i: int) -> list[bool]:
    m20, m60 = ma(20, i), ma(60, i)
    month = int(dates[i][5:7])
    return [close[i] > m20, m20 > m60, m60 > ma(60, i - 5), month >= 11 or month <= 4]


START = 65
level = [None] * n
for i in range(START, n):
    level[i] = sum(signals(i))


def strategy(lo: int, hi: int, weight) -> dict:
    """lo..hi 是持有報酬的日子；weight(i) 是第 i 天收盤後的部位。"""
    eq, peak, mdd = 1.0, 1.0, 0.0
    daily, prev_w, turns, exposed = [], weight(lo - 1), 0, 0.0
    episodes, ep_ret, in_ep, ep_len, lens = [], 1.0, False, 0, []
    for i in range(lo, hi + 1):
        w = weight(i - 1)
        r = w * (close[i] / close[i - 1] - 1)
        cw = weight(i)
        if abs(cw - w) > 1e-9:
            r -= abs(cw - w) * COST
            turns += 1
        eq *= 1 + r
        peak = max(peak, eq)
        mdd = min(mdd, eq / peak - 1)
        daily.append(r)
        exposed += w
        # 「一筆交易」= 從空手變成有部位，到回到空手
        if w > 0:
            in_ep = True
            ep_ret *= 1 + r
            ep_len += 1
        if in_ep and cw == 0:
            episodes.append(ep_ret - 1)
            lens.append(ep_len)
            in_ep, ep_ret, ep_len = False, 1.0, 0
    if in_ep:
        episodes.append(ep_ret - 1)
        lens.append(ep_len)
    years = (hi - lo + 1) / 245
    sd = st.pstdev(daily)
    wins = [e for e in episodes if e > 0]
    losses = [e for e in episodes if e <= 0]
    return {
        "from": dates[lo], "to": dates[hi],
        "cagr": round((eq ** (1 / years) - 1) * 100, 1),
        "mdd": round(mdd * 100, 1),
        "sharpe": round(st.mean(daily) / sd * math.sqrt(245), 2) if sd else None,
        "winRate": round(len(wins) / len(episodes) * 100) if episodes else None,
        "payoff": round(st.mean(wins) / -st.mean(losses), 2) if wins and losses and st.mean(losses) < 0 else None,
        "trades": len(episodes),
        "avgHoldDays": round(st.mean(lens)) if lens else None,
        "exposure": round(exposed / (hi - lo + 1) * 100),
        "adjustments": turns,
    }


def forward(lo: int, hi: int) -> list[dict]:
    out = []
    for k in range(5):
        idx = [i for i in range(lo, min(hi, n - 1 - H) + 1) if level[i] == k]
        if not idx:
            out.append({"level": k, "days": 0})
            continue
        fr = [close[i + H] / close[i] - 1 for i in idx]
        dd = [min(close[j] for j in range(i + 1, i + H + 1)) / close[i] - 1 for i in idx]
        out.append({
            "level": k,
            "days": len(idx),
            "share": round(len(idx) / (min(hi, n - 1 - H) - lo + 1) * 100),
            "fwd60Avg": round(st.mean(fr) * 100, 1),
            "fwd60Win": round(sum(f > 0 for f in fr) / len(fr) * 100),
            "fwd60WorstDip": round(st.mean(dd) * 100, 1),
            "fwd60P10Dip": round(sorted(dd)[len(dd) // 10] * 100, 1),
        })
    return out


split = next(i for i in range(n) if dates[i] >= SPLIT)
periods = {"train": (START + 1, split - 1), "valid": (split, n - 1)}
result = {
    "generatedBy": "scripts/research-holding-level.py",
    "source": "加權指數日線（價格指數，不含息）",
    "split": SPLIT,
    "horizonDays": H,
    "positions": [round(position(k) * 100) for k in range(5)],
    "periods": {},
}
for name, (lo, hi) in periods.items():
    result["periods"][name] = {
        "level": strategy(lo, hi, lambda i: position(level[i])),
        "legacy": strategy(lo, hi, lambda i: level[i] / 4),
        "buyHold": strategy(lo, hi, lambda i: 1.0),
        "forward": forward(lo, hi),
    }
OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
for name, p in result["periods"].items():
    print(name, "水位", p["level"])
    print(name, "買進持有", p["buyHold"])
    for f in p["forward"]:
        print("  ", f)
