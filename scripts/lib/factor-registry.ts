/**
 * 因子總表：選股、首頁、因子驗證頁共用的唯一來源。
 *
 * 只有回測後還有效的因子能放進 FACTORS；要新增或改狀態，先跑
 * scripts/research-multi-factor.py 與 scripts/research-multi-factor-daily.py，再改這裡。
 * 數字是 2014-06～2026-11 每個交易日的結果（同一個月先平均成一筆）：之後 20／60 個交易日，
 * 比同期全市場平均多（少）幾個百分點，未扣成本。實驗頁：factor-lab.html#2026-12-26-multi-factor
 */
export type FactorRole = "進場" | "排序" | "避開" | "放空" | "提醒";

export interface Factor {
  id: string;
  name: string;
  role: FactorRole;
  /** 白話定義，給第一次看的人 */
  rule: string;
  /** 回測說了什麼，含限制 */
  evidence: string;
  /** 之後 20／60 個交易日的平均超額（百分點）；沒有對應數字時為 null */
  excess20: number | null;
  excess60: number | null;
  /** 前後兩段都站得住＝穩定；只在部分期間或條件下成立＝有條件 */
  status: "穩定" | "有條件";
}

export const FACTORS: Factor[] = [
  {
    id: "rev_core", name: "營收核心", role: "進場", status: "穩定", excess20: 1.35, excess60: 4.16,
    rule: "月營收比去年同月多 20% 以上、連續 3 個月年增，而且是近 24 個月最高。",
    evidence: "2014～2020 多 1.2、2021 年後多 1.6 個百分點（20 日），是目前最穩的做多理由。跟漲幅、成交額相近的股票比也多 1.1 個百分點，不是單純在追漲。",
  },
  {
    id: "rev_mom3", name: "營收連三月增", role: "進場", status: "穩定", excess20: 1.31, excess60: 3.82,
    rule: "月營收比去年同月多 20% 以上，而且連續 3 個月都比前一個月多。",
    evidence: "近年比較有效：2014～2020 多 0.6、2021 年後多 2.1 個百分點（20 日）。每年 2、3 月受農曆年影響，名單會明顯變少。",
  },
  {
    id: "earn_fresh", name: "財報驚喜剛公布", role: "進場", status: "有條件", excess20: 1.37, excess60: 2.84,
    rule: "單季獲利比去年同季好、進步幅度排在前 20%，而且公布不超過 5 個交易日。",
    evidence: "越早買越有用，公布第 6 天起優勢就消失。2020 年以前只多 0.6 個百分點，主要是 2021 年後有效（多 1.8）。",
  },
  {
    id: "near_high", name: "接近一年高點", role: "排序", status: "穩定", excess20: 1.12, excess60: 2.01,
    rule: "收盤價在近一年最高收盤價的 95% 以上（已還原除權息）。",
    evidence: "同樣在做多名單裡，接近高點的 20 日超額 2.1 個百分點，離高點較遠的 1.2 個百分點。單獨拿來選股優勢不大，所以只用來排先後。",
  },
  {
    id: "gm_up", name: "毛利率上升", role: "排序", status: "穩定", excess20: 0.29, excess60: 0.74,
    rule: "最新一季毛利率高於前一季。",
    evidence: "效果小但很穩定，只用來在其他條件相同時決定先後。",
  },
  {
    id: "rev_both", name: "營收兩項都中", role: "排序", status: "有條件", excess20: null, excess60: null,
    rule: "同時符合「營收核心」與「營收連三月增」。",
    evidence: "單獨看差別很小（20 日多 0.2 個百分點），但拿來決定前 10 檔時，60 日超額從 5.3 提高到 5.7 個百分點。",
  },
  {
    id: "rev_drop", name: "營收大減", role: "避開", status: "穩定", excess20: -0.75, excess60: -1.92,
    rule: "月營收比去年同月少 20% 以上。",
    evidence: "前後兩段期間都落後，100 個月份約有 68 個輸給全市場平均。",
  },
  {
    id: "earn_bottom", name: "財報墊底", role: "避開", status: "穩定", excess20: -0.57, excess60: -1.15,
    rule: "單季獲利退步幅度排在最差 20%，公布後 60 個交易日內。",
    evidence: "公布後的 5～20 天跌得最明顯。",
  },
  {
    id: "cl_bottom", name: "預收訂單大減", role: "避開", status: "穩定", excess20: -0.6, excess60: -0.97,
    rule: "合約負債（客戶先付的訂金）一季內減少的幅度排在最多 20%，財報期限後 60 個交易日內。",
    evidence: "2019 年後才有資料。只用來避開；合約負債增加並不代表會漲。",
  },
  {
    id: "short_earn5", name: "財報墊底短空", role: "放空", status: "有條件", excess20: null, excess60: null,
    rule: "財報墊底而且有個股期貨，公布隔天開盤放空、抱 5 個交易日就回補。",
    evidence: "扣期貨成本後平均每筆賺 1.1%，47 個月份有 62% 賺錢；但 2023 年 9 月以前只有 0.5%，抱超過 5 天優勢就變小、抱 20 天是賠的。只適合小量試單。",
  },
  {
    id: "consensus_cut", name: "法人下修", role: "提醒", status: "有條件", excess20: -1.64, excess60: -3.3,
    rule: "近 20 個交易日內，分析師的平均目標價或獲利預估被調低。",
    evidence: "只有 2024～2026 約兩年半的資料，還沒跟其他因子一起驗證，所以只提醒、不剔除。",
  },
  {
    id: "overnight", name: "隔日沖大買", role: "提醒", status: "有條件", excess20: null, excess60: null,
    rule: "當天大漲，而且習慣隔天就賣的分點買了不少。",
    evidence: "2025 年後隔天常開高走低，平均比同類股票少 0.6 個百分點，所以開盤不要追。",
  },
];

/**
 * 驗證後不再用來選股的因子。網站不顯示；留在這裡是為了不要有人重新加回去。
 * 資料照樣每天收集，因為集保、分點這類資料過了當天就抓不回來。
 */
export const RETIRED: Record<string, string> = {
  "外資連買 3／5 日": "20 日超額 0.05 個百分點，跟沒篩一樣；跟漲幅、成交額相近的股票比為負",
  "三大法人同買、顯著買超": "60 日多 1.8～2.7 個百分點，但多半是股價已經在漲：跟漲幅、成交額相近的股票比只剩 0.8～1.2；放進做多名單後 2019～2020 沒有幫助",
  "集保大戶加碼": "連續加碼沒有資訊",
  "族群連強／弱勢": "手選題材籃子看起來有效，改用官方產業分類後只剩 0.16 個百分點，優勢來自事後挑選題材",
  "AI 族群進場分數、階段": "2026-06～12 的紀錄：評為「核心加碼」的族群之後 20 日平均落後 8.6 個百分點，分數越高越差",
  "觀察名單舊版分數": "上線後長線名單 20 日平均落後大盤 3.6 個百分點，80 分以上最差",
  "RRG 象限": "沒有回測支持",
  "帶量突破": "20 日超額 0.03 個百分點，2014～2020 為負，改用「接近一年高點」排序",
  "回檔買進": "未扣成本略正，扣掉台股成本後沒有獲利",
  "近一月漲多扣分": "方向相反：漲多的股票之後沒有比較弱",
  "本益比、營業利益率、存貨天數": "加在營收名單上沒有幫助，低本益比反而最差",
  "合約負債增加": "20 日超額 0.22 個百分點，不顯著",
  "趨勢翻多翻空、趨勢延續": "翻多買、翻空賣扣成本後輸給市場平均；趨勢延續跟漲幅、高點位置相近的股票比，20 日只多 0.19～0.27 個百分點，不夠付成本",
  "可轉債時間窗、設質": "兩輪回測都沒有通過",
  "避險基金部位、動能急跌": "不能提前警告大跌",
};

/** 進出場與部位規則（組合回測採用的版本） */
export const PLAN = {
  /** 每檔最多賠總資金的百分比 */
  riskPct: 1,
  /** 收盤跌破成本幾 % 出場 */
  stopPct: 10,
  /** 每檔部位占總資金的上限＝riskPct ÷ stopPct */
  positionPct: 10,
  /** 最多抱幾個交易日 */
  holdDays: 60,
  /** 同一產業最多幾檔 */
  perIndustry: 2,
  /** 財報類進場理由的有效天數（公布後幾個交易日） */
  freshDays: 5,
  /** 避開訊號的有效天數（公布後幾個交易日） */
  avoidDays: 60,
  /** 財報短空抱幾個交易日 */
  eventShortDays: 5,
  /** 20 日平均成交金額下限（元） */
  minMoney: 20_000_000,
} as const;

export interface BoardFlag { id: string; text: string }

export interface BoardRow {
  code: string;
  name: string;
  /** 官方產業分類（月營收檔的 ind） */
  industry: string;
  close: number;
  ma20: number;
  ma60: number | null;
  /** 距近一年最高收盤的比例，-0.03＝低 3%；資料不足為 null */
  fromHigh: number | null;
  /** 20 日平均成交金額（元） */
  money20: number;
  /** 做多＝進場理由；避開＝避開訊號；短空＝財報墊底 */
  reasons: BoardFlag[];
  /** 排序因子 id（只有做多） */
  confirms: string[];
  /** 提醒因子與交易限制，已是可以直接顯示的句子 */
  alerts: string[];
  /** 有個股期貨才有值；lot 是一口市值（元），標準 2,000 股、小型 100 股 */
  futures: { level: string; margin: string; lot: number; lotSmall: number | null } | null;
  /** 使用者的贏家分點規則，只供對照、不計分 */
  brokers: { broker: string; side: "買超" | "賣超"; date: string; net: number }[];
  /** 這檔接下來的日期（法說會） */
  events: { date: string; label: string }[];
  /** 連續在榜第幾個交易日，今天新進＝1 */
  days: number;
}

export interface BoardChange { code: string; name: string; why: string }

export interface TrackRow { days: 5 | 20 | 60; lists: number; avgPct: number; excessPct: number; winPct: number }

export interface FactorBoard {
  date: string;
  prevDate: string | null;
  generatedAt: string;
  /** 大盤水位：level 盞燈 × 25%；資料不是同一天時為 null */
  level: number | null;
  /** 水位除以每檔上限，今天最多同時持有幾檔 */
  maxPositions: number | null;
  /** 已排序：接近高點 → 其他排序因子個數 → 成交金額 */
  long: BoardRow[];
  /** 訊號多的在前，再依成交金額 */
  avoid: BoardRow[];
  /** avoid 中有個股期、跌破月線與季線的代號：只能搭配多單避險 */
  hedge: string[];
  /** 財報墊底短空；enter／exit 是第幾個交易日的說明日期 */
  eventShort: (BoardRow & { day: number; exit: string })[];
  changes: { longIn: BoardChange[]; longOut: BoardChange[]; avoidIn: BoardChange[]; avoidOut: BoardChange[] };
  /** 全市場共同日期：期貨結算、營收與財報期限、休市等 */
  calendar: { date: string; label: string }[];
  /** 上線後每天的名單實際表現；滿 5 個交易日才有 */
  track: { since: string; long: TrackRow[]; top10: TrackRow[]; avoid: TrackRow[] } | null;
  basis: {
    revenueMonth: string; revenueCarried: number; earningsQuarter: string | null; contractQuarter: string | null;
    priceDays: number; adjustedThrough: string | null; quotesThrough: string | null; universe: number;
  };
  warnings: string[];
}

export const factorById = (id: string): Factor | undefined => FACTORS.find((f) => f.id === id);
