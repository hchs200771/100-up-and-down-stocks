/** 把一批資料分組交給 Claude 改寫成短重點；單組失敗只警告，沒拿到結果的下次再補。 */
import { claudeStructured } from "./theme-tagger";

const numbers = (s: string) => (s.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map(x => Number(x.replace(/,/g, "")));
/** 改寫後出現、原文卻沒有的數字。12 以內的整數（第 1 季、3 家）寫法差異大、「明年」會換算成年份，這兩種不檢查。 */
export function madeUpNumbers(output: string, source: string): number[] {
  const known = new Set(numbers(source));
  return numbers(output).filter(n => !known.has(n) && !(Number.isInteger(n) && (n <= 12 || (n >= 2025 && n <= 2030))));
}

export async function claudeBatches<T extends { id: string }>(
  sources: string[], size: number, schema: object, promptOf: (rows: { id: string; text: string }[]) => string, label: string,
  ask: (prompt: string) => Promise<unknown[]> = prompt => claudeStructured(prompt, {
    type: "object", additionalProperties: false, required: ["items"], properties: { items: { type: "array", items: schema } },
  }, "items", "sonnet"),
): Promise<Map<number, T>> {
  const out = new Map<number, T>();
  const groups = Array.from({ length: Math.ceil(sources.length / size) }, (_, g) =>
    sources.slice(g * size, (g + 1) * size).map((text, i) => ({ id: String(g * size + i + 1), text })));
  const work = async () => {
    for (let group = groups.shift(); group; group = groups.shift()) {
      try {
        const ids = new Set(group.map(r => r.id));
        for (const row of await ask(promptOf(group)) as T[]) {
          if (!ids.has(row.id)) continue;
          const source = sources[Number(row.id) - 1], { id, ...rest } = row;
          const bad = madeUpNumbers(JSON.stringify(rest), source);
          if (bad.length) console.warn(`[${label}] 第 ${id} 筆出現原文沒有的數字 ${bad.join("、")}，不採用`);
          else out.set(Number(id) - 1, row);
        }
      } catch (e) { console.warn(`[${label}] 一批 ${group.length} 筆失敗，下次再補：${(e as Error).message}`); }
    }
  };
  await Promise.all(Array.from({ length: 8 }, work));
  return out;
}
