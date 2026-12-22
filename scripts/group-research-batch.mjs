import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Explicitly reviewed close equivalents only; broad shared words are insufficient.
const equivalents = [
  ['CCL/銅箔基板與上游材料', 'CCL/銅箔基板'],
  ['工業自動化/工具機設備', '工具機/CNC加工設備'],
];
export function related(a, b) {
  if (!a || !b || !['gainer', 'loser'].includes(a.direction) || a.direction !== b.direction || typeof a.category !== 'string' || typeof b.category !== 'string' || !a.category.trim() || !b.category.trim()) return false;
  if (typeof a.tradingDate !== 'string' || !a.tradingDate || a.tradingDate !== b.tradingDate || a.category === b.category) return false;
  return equivalents.some(pair => pair.includes(a.category) && pair.includes(b.category));
}
export function plan(files) {
  const tasks = files.map(file => ({ file, task: JSON.parse(fs.readFileSync(file, 'utf8')) }));
  const used = new Set();
  return tasks.map((item, i) => {
    if (used.has(i)) return null;
    const j = tasks.findIndex((other, k) => k > i && !used.has(k) && related(item.task, other.task));
    if (j < 0) return [item.file];
    used.add(j);
    return [item.file, tasks[j].file];
  }).filter(Boolean);
}
// Keep evidence and risk inputs while dropping duplicated lists and mechanical metrics.
export function compactTask(task) {
  const { stocks, timestamp, members, stageSignals, ...rest } = task;
  return {
    ...rest,
    ...(Array.isArray(members) ? { members: members.map(({ pct, chips, ...member }) => ({
      ...member,
      ...(chips ? { chips: Object.fromEntries(Object.entries(chips).filter(([key]) => ['foreignNet', 'trustNet', 'foreignRatio', 'trustRatio'].includes(key))) } : {}),
    })) } : {}),
    ...(stageSignals ? { stageSignals: Object.fromEntries(Object.entries(stageSignals).filter(([key]) => ['instNetDirection', 'consecutiveDaysInStrong', 'memberCountDelta', 'retreatSignal'].includes(key))) } : {}),
  };
}
function notesMatchTask(result, task) {
  if (!result.stockNotes.length) return true;
  if (!Array.isArray(task.members)) return false;
  return result.stockNotes.every(({ stock }) => task.members.some(member =>
    [member.code, member.name].some(value => typeof value === 'string' && value.trim() && stock.includes(value.trim()))));
}
function validResult(r) {
  return r && typeof r === 'object' && !Array.isArray(r) && Object.keys(r).sort().join(',') === 'category,confidence,direction,keyDrivers,stockNotes,story' &&
    typeof r.category === 'string' && ['gainer','loser'].includes(r.direction) && typeof r.story === 'string' && r.story.trim().length > 0 && ['high','medium','low'].includes(r.confidence) &&
    Array.isArray(r.keyDrivers) && r.keyDrivers.length >= 1 && r.keyDrivers.length <= 4 && r.keyDrivers.every(x => typeof x === 'string' && x.trim()) &&
    Array.isArray(r.stockNotes) && r.stockNotes.length <= 4 && r.stockNotes.every(x => x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).sort().join(',') === 'note,stock' && typeof x.stock === 'string' && x.stock.trim() && typeof x.note === 'string' && x.note.trim());
}
export function validateBatch(value, tasks) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).join(',') !== 'results' || !Array.isArray(value.results) || value.results.length !== tasks.length) return false;
  // Identity must be unique, otherwise outputs cannot be mapped safely.
  const keys = tasks.map(t => JSON.stringify([t.category, t.direction]));
  if (new Set(keys).size !== keys.length) return false;
  const found = new Set();
  for (const result of value.results) {
    if (!validResult(result)) return false;
    const key = JSON.stringify([result.category, result.direction]);
    if (!keys.includes(key) || found.has(key)) return false;
    if (!notesMatchTask(result, tasks[keys.indexOf(key)])) return false;
    found.add(key);
  }
  return found.size === tasks.length;
}
function main(args) {
  const [command, ...rest] = args;
  if (command === 'plan') {
    for (const batch of plan(rest)) console.log(batch.join('\t'));
  } else if (command === 'compact') {
    process.stdout.write(JSON.stringify(compactTask(JSON.parse(fs.readFileSync(rest[0], 'utf8')))));
  } else if (command === 'prompt') {
    const [template, ...files] = rest;
    let text = fs.readFileSync(template, 'utf8').replace('單一台股族群 task', '以下兩個高度相關、同方向的台股族群 task');
    text += '\n\n這兩組共用一次精準搜尋與同一份證據，必要時遵守上述第二次搜尋限制。請依各組成分股與差異獨立分析，保留各自原始 category 與 direction；結果以 {"results":[...]} 輸出，每個 task 恰有一個完整結果，不得合併分類。\n```json\n' + JSON.stringify(files.map(f => compactTask(JSON.parse(fs.readFileSync(f, 'utf8'))))) + '\n```\n';
    process.stdout.write(text);
  } else if (command === 'split') {
    const [output, resultDir, ...files] = rest;
    const tasks = files.map(f => JSON.parse(fs.readFileSync(f, 'utf8')));
    const value = JSON.parse(fs.readFileSync(output, 'utf8'));
    if (!validateBatch(value, tasks)) throw new Error('invalid or incomplete batch results');
    for (let i = 0; i < files.length; i++) {
      const result = value.results.find(r => r.category === tasks[i].category && r.direction === tasks[i].direction);
      fs.writeFileSync(path.join(resultDir, path.basename(files[i])), JSON.stringify(result, null, 2) + '\n');
    }
  } else throw new Error('unknown command');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
