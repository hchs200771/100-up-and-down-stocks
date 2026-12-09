#!/usr/bin/env python3
"""回補個股籌碼日資料（因子研究用）：三大法人買賣超、融資餘額，上市＋上櫃。

  python3 scripts/fetch-chip-history.py --start 2007-04-01 --end 2026-09-30 --sources twse --delay 3

每天每個來源一個請求，結果解析後存成
  data/backtest/chips/{insti,margin}/{twse,tpex}/YYYY-MM-DD.json.gz
內容 {"rows": {代號: [外資淨買股數, 投信淨買股數]}} 或 {"rows": {代號: 融資餘額張數}}。
查無資料的日子（法人資料還沒開始提供）也存一個空檔，避免重抓。
證交所／櫃買對連續請求很敏感：單線程、每次請求前等 --delay 秒；上市、上櫃分兩個行程同時跑。
遇到 403/429 立刻停，已抓的都留著，重跑會接著抓。
"""
import argparse
import gzip
import json
import re
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data/backtest/chips"
INSTI_START = "2012-05-02"


def num(s) -> float:
    s = str(s).replace(",", "").strip()
    return float(s) if re.fullmatch(r"-?\d+(\.\d+)?", s) else 0.0


def get(url: str) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=45) as r:
        return json.load(r)


def roc_slash(d: str) -> str:
    return d.replace("-", "%2F")


def twse_insti(d: str) -> dict:
    p = get(f"https://www.twse.com.tw/rwd/zh/fund/T86?date={d.replace('-', '')}&selectType=ALLBUT0999&response=json")
    if p.get("stat") != "OK":
        return {}
    f = p["fields"]
    foreign = [i for i, x in enumerate(f) if "外" in x and "買賣超" in x]
    trust = [i for i, x in enumerate(f) if "投信" in x and "買賣超" in x]
    return {r[0].strip(): [sum(num(r[i]) for i in foreign), sum(num(r[i]) for i in trust)] for r in p["data"] if re.fullmatch(r"[1-9]\d{3}", r[0].strip())}


def tpex_insti(d: str) -> dict:
    p = get(f"https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?type=Daily&sect=EW&date={roc_slash(d)}&response=json")
    for t in p.get("tables", []):
        rows = t.get("data") or []
        if not rows:
            continue
        f = t["fields"]
        if len(f) == 24:      # 外陸資(不含自營) / 外資自營 / 外資合計 / 投信 / 自營(自行) / 自營(避險) / 自營合計 / 三大合計
            fi, ti = 10, 13
        else:                 # 舊版：欄名帶「外資」「投信」
            fi = next(i for i, x in enumerate(f) if "外資" in x and ("淨買" in x or "買賣超" in x))
            ti = next(i for i, x in enumerate(f) if "投信" in x and ("淨買" in x or "買賣超" in x))
        return {r[0].strip(): [num(r[fi]), num(r[ti])] for r in rows if re.fullmatch(r"[1-9]\d{3}", r[0].strip())}
    return {}


def twse_margin(d: str) -> dict:
    p = get(f"https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN?date={d.replace('-', '')}&selectType=ALL&response=json")
    for t in p.get("tables", []):
        f = t.get("fields") or []
        if f[:1] == ["代號"] and "今日餘額" in f:
            i = f.index("今日餘額")
            return {r[0].strip(): num(r[i]) for r in t.get("data", []) if re.fullmatch(r"[1-9]\d{3}", r[0].strip())}
    return {}


def tpex_margin(d: str) -> dict:
    p = get(f"https://www.tpex.org.tw/www/zh-tw/margin/balance?date={roc_slash(d)}&response=json")
    for t in p.get("tables", []):
        f = t.get("fields") or []
        if "資餘額" in f:
            i = f.index("資餘額")
            return {r[0].strip(): num(r[i]) for r in t.get("data", []) if re.fullmatch(r"[1-9]\d{3}", r[0].strip())}
    return {}


FETCHERS = {("insti", "twse"): twse_insti, ("insti", "tpex"): tpex_insti, ("margin", "twse"): twse_margin, ("margin", "tpex"): tpex_margin}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", required=True)
    ap.add_argument("--end", required=True)
    ap.add_argument("--sources", default="twse,tpex")
    ap.add_argument("--datasets", default="margin,insti")
    ap.add_argument("--delay", type=float, default=3.0)
    a = ap.parse_args()
    taiex = json.loads((ROOT / "data/backtest/taiex/taiex-daily.json").read_text())
    dates = [r["date"] for r in taiex if a.start <= r["date"] <= a.end]
    done = failed = 0
    for d in dates:
        for ds in a.datasets.split(","):
            if ds == "insti" and d < INSTI_START:
                continue
            for src in a.sources.split(","):
                path = OUT / ds / src / f"{d}.json.gz"
                if path.exists():
                    continue
                time.sleep(a.delay)
                try:
                    rows = FETCHERS[(ds, src)](d)
                except urllib.error.HTTPError as e:
                    if e.code in (403, 429):
                        print(f"HTTP {e.code} at {ds}/{src}/{d}; stopping", flush=True)
                        return 1
                    failed += 1
                    print(f"[warn] {ds}/{src}/{d}: HTTP {e.code}", flush=True)
                    continue
                except Exception as e:  # 網路暫時錯誤：記下來，下次重跑再抓
                    failed += 1
                    print(f"[warn] {ds}/{src}/{d}: {e}", flush=True)
                    continue
                path.parent.mkdir(parents=True, exist_ok=True)
                with gzip.open(path, "wt", encoding="utf-8") as fh:
                    json.dump({"date": d, "rows": rows}, fh, ensure_ascii=False)
                done += 1
                if done % 100 == 0:
                    print(f"{done} fetched, last {ds}/{src}/{d} ({len(rows)} rows)", flush=True)
    print(f"finished: {done} fetched, {failed} failed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
