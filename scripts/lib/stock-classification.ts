import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// 主業/供應鏈參考；每日題材可以不同。不要用名稱中的單字猜產業。
const references: Record<string, string> = {
  "資安/企業系統整合": "6221 6183 6614 6752 7823 6865 6163",
  "金融資訊/支付終端": "6938 6590 5258 5490",
  "數位雲端/商業軟體與數據分析": "6870 6925 8932",
  "工業電腦/嵌入式系統": "3594 6161 3701",
  "網通設備/網路安全硬體": "3564 6241 6218",
  "電信/有線寬頻服務": "6464 3045",
  "手機/通訊裝置EMS": "8101",
  "天線/射頻線組": "3684",
  "顯示模組/工業觸控": "3285 6899",
  "影像設備/安防與辨識": "3632 6556 2380 6419",
  "電競周邊/PC機殼與顯示卡": "6276 6150 2465 2425",
  "消費電子/聲學與精密零組件": "6743 4943 8085",
  "電子通路/零組件代理": "8067 3232 3209",
  "電源轉換/照明電源": "3593",
  "生技新藥/細胞與抗體研發": "6550 4178 4174 4168 7827 4192",
  "製藥/藥品製造與服務": "1799 1795 4154",
  "醫材/檢測與醫療通路": "4745 4155 7814 7799 1786 4169 4198",
  "營建資產/不動產開發": "3521 5455 2724 1808",
  "綠能/再生能源與電力工程": "3018 8937 4924 6873",
  "建材/金屬建築系統": "5543",
  "鋼鐵/特殊鋼與鋼材加工": "5009 2029 4950",
  "潔淨管件/不鏽鋼加工": "5013 2221",
  "精密金屬/鑄件與扣件": "2067 1591",
  "汽車零組件/車用機電": "2235 3685 2248",
  "汽車銷售/通路": "2207",
  "工業自動化/機器人": "2359 4583 4576",
  "工具機/CNC加工設備": "4563 6609",
  "食品餐飲/內需消費": "1232 1259 8905 7791",
  "零售電商/生活消費": "8477 5321 2926 8443 4807",
  "居家生活/家具寢具": "2938 6616",
  "休閒用品/遊艇與高爾夫": "8478 8924",
  "紡織成衣/化纖": "4406 1476",
  "塑膠薄膜/包裝材料": "4304",
  "遊戲/數位娛樂": "7584",
  "ASIC/IP矽智財": "6423 3443",
  "DRAM/NAND記憶體模組與控制IC": "8088",
  "記憶體設計/客製化DRAM": "6531",
  "IC設計/MCU": "6907",
  "伺服器管理晶片/BMC": "5274",
  "功率元件/電源管理IC": "2481 6291 6693",
  "化合物半導體/RF射頻": "4971 4991 3105",
  "矽晶圓/半導體基板": "3016 6182",
  "半導體測試/探針卡與測試介面": "6683 6223 6510 6515 7856",
  "半導體檢測/驗證與分選設備": "3289 7769 7822",
  "半導體設備/封裝製程與自動化": "6425 2467 6640 7751 6187 3131 3580 8064",
  "低軌衛星/HDI高階PCB": "2313 2367",
  "PCB/印刷電路板": "5464 4927 4958",
  "ABF/BT載板": "3189 3037 8046",
  "CCL/銅箔基板與上游材料": "5475 4939 4989 6672 6274 6213 1303",
  "PCB設備/鑽孔與測試耗材": "4577 3219 8021",
  "精密網版/印刷製程": "6538",
  "光通訊/CPO矽光子": "3363 3450 3163 6426 6442 6588 6451",
  "光學鏡頭/影像模組": "6209 3406 6789",
  "LED/照明光學": "2426 5230",
  被動元件: "6173 3026 2413 2478 2492 2327 3624",
  "電子製程設備/雷射加工": "6207",
  "機電元件/繼電器": "7788",
  "連接器/線束": "6715 5457",
  "AI伺服器/系統組裝": "7711",
  "散熱/熱管理": "3324 4523",
  "精密機構件/滑軌與金屬機殼": "2059 6805 1569",
  "有色金屬/鋁錠貿易": "3115",
  "特用化學/電子材料": "4722 1709 4764",
};
const byCode = new Map<string, string>();
for (const [group, codes] of Object.entries(references))
  for (const code of codes.split(" ")) {
    if (byCode.has(code)) throw Error("重複產業參考 " + code);
    byCode.set(code, group);
  }
type Stock = { code: string; name: string };
export function instrument({ code, name }: Stock): string | undefined {
  if (/^02\d{3}[0-9A-Z]$/.test(code)) return /正[二2]/.test(name) ? "槓桿ETN" : "指數投資證券/ETN";
  if (!/^00\d{3}[0-9A-Z]?$/.test(code)) return;
  const style = code.endsWith("R") ? "反向" : code.endsWith("L") ? "槓桿" : "";
  const asset =
    code === "00674R" || /黃金/.test(name)
      ? "黃金"
      : /原油|石油/.test(name)
        ? "原油"
        : /美元指/.test(name)
          ? "美元指數"
          : /美債|年美債/.test(name)
            ? "美債"
            : /台灣|臺灣|台指|加權/.test(name)
              ? "台股指數"
              : /NASDAQ|道瓊|S&P500/.test(name)
                ? "美股指數"
                : /日本/.test(name)
                  ? "日本股指"
                  : "";
  return (asset || name.replace(/(正2|反1)$/, "")) + style + "ETF";
}
export const primaryGroup = (code: string) => byCode.get(code);
export const generic = (category: string) =>
  /^(其他(?!電子業)|未分類|待確認|個股事件|電子零組件\/半導體個股整理|機械\/車用與金屬加工|資訊服務\/網通與工業電腦)/.test(
    category,
  );
export function classifier(date: string, root = "data") {
  const read = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
  const baskets = new Map<string, string[]>();
  if (existsSync(join(root, "sector-baskets.json")))
    for (const b of read("sector-baskets.json").baskets) {
      for (const [code] of b.members) baskets.set(code, [...(baskets.get(code) ?? []), b.canonical]);
    }
  const files = (dir: string, re: RegExp) =>
    existsSync(join(root, dir))
      ? readdirSync(join(root, dir))
          .filter((f) => re.test(f))
          .sort()
          .reverse()
      : [];
  const history = new Map<string, Map<string, number>>();
  for (const file of files("analysis-history", /^\d{4}-\d\d-\d\d\.json$/)
    .filter((f) => f.slice(0, 10) < date)
    .slice(0, 40)) {
    try {
      const a = read("analysis-history/" + file);
      if (a.date !== file.slice(0, 10)) continue;
      for (const g of [...a.gainers, ...a.losers]) {
        if (generic(g.category) || /ETF|ETN/.test(g.category)) continue;
        for (const label of g.stocks) {
          const code = label.match(/\((\w+)\)$/)?.[1];
          if (!code) continue;
          const counts = history.get(code) ?? new Map<string, number>();
          counts.set(g.category, (counts.get(g.category) ?? 0) + 1);
          history.set(code, counts);
        }
      }
    } catch {
      console.warn("略過無法讀取的歷史分類", file);
    }
  }
  const month = files("revenue-history", /^\d{4}-\d\d\.json$/).find((f) => f.slice(0, 7) < date.slice(0, 7));
  const industries = month ? read("revenue-history/" + month).stocks : {};
  return (s: Stock) => {
    const prior = [...(history.get(s.code) ?? [])].sort((a, b) => b[1] - a[1]);
    const sector = industries?.[s.code]?.ind;
    const base = instrument(s) ?? byCode.get(s.code) ?? baskets.get(s.code)?.[0];
    const stable = prior[0]?.[1] >= 2 && prior[0][1] > (prior[1]?.[1] ?? 0) ? prior[0][0] : undefined;
    const category = base ?? (sector && sector !== "其他" ? sector : stable);
    return {
      category,
      previous: prior
        .slice(0, 2)
        .map(([name]) => name)
        .filter((n) => n !== category),
    };
  };
}
