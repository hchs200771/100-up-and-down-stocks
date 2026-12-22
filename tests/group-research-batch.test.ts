// @ts-nocheck
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, copyFileSync, symlinkSync, readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { related, plan, validateBatch, compactTask } from '../scripts/group-research-batch.mjs';
const a = { category: 'CCL/銅箔基板與上游材料', direction: 'gainer', tradingDate: '2026-12-18' };
const b = { ...a, category: 'CCL/銅箔基板' };
const result = t => ({ category: t.category, direction: t.direction, story: '分析', confidence: 'low', keyDrivers: ['需求'], stockNotes: [] });
test('strict matching respects direction, date and explicit pairs', () => {
  assert.equal(related(a, b), true);
  assert.equal(related(a, { ...b, direction: 'loser' }), false);
  assert.equal(related(a, { ...b, tradingDate: '2026-12-17' }), false);
  assert.equal(related(a, { ...b, category: 'PCB設備' }), false);
  assert.equal(related(a, a), false);
});
test('selection pairs once and preserves all files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'group-batch-test-'));
  try {
    const files = [a,b,b].map((t,i) => { const f = join(dir, `${i}.json`); writeFileSync(f, JSON.stringify(t)); return f; });
    assert.deepEqual(plan(files), [[files[0], files[1]], [files[2]]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('batch results require complete unique matching identities and schema', () => {
  const valid = { results: [result(b), result(a)] };
  assert.equal(validateBatch(valid, [a,b]), true);
  assert.equal(validateBatch({ results: [result(a)] }, [a,b]), false);
  assert.equal(validateBatch({ results: [result(a),result(a)] }, [a,b]), false);
  assert.equal(validateBatch({ results: [result(a),{...result(b), direction:'loser'}] }, [a,b]), false);
  assert.equal(validateBatch({ results: [result(a),{...result(b), story:''}] }, [a,b]), false);
  assert.equal(validateBatch({ results: [result(a),{...result(b), extra:true}] }, [a,b]), false);
  assert.equal(validateBatch({ results: [result(a),{...result(b), stockNotes:[{stock:'x'}]}] }, [a,b]), false);
});

test('compact task preserves research and risk inputs without mutation', () => {
  const task = { ...a, stocks: ['甲(1111)'], timestamp: 'duplicate', preliminaryStory: '線索', queryHints: ['需求'], retreatSignal: true,
    members: [{ code: '1111', name: '甲', pct: 9, dayTradeRatio: 41, flags: { attention: true }, overnightDump: true, chips: { foreignNet: -10, trustNet: -5, foreignRatio: -2, strength: { foreign: { zScore: 9 } }, dealerNet: 4 } }],
    stageSignals: { groupAvgPct: 9, retreatSignal: true, instNetDirection: 'sell' } };
  const original = structuredClone(task);
  const compact = compactTask(task);
  assert.deepEqual(task, original);
  assert.equal(compact.stocks, undefined);
  assert.equal(compact.members[0].chips.strength, undefined);
  assert.equal(compact.members[0].chips.foreignNet, -10);
  assert.equal(compact.members[0].dayTradeRatio, 41);
  assert.equal(compact.members[0].flags.attention, true);
  assert.equal(compact.stageSignals.retreatSignal, true);
  assert.equal(compact.preliminaryStory, '線索');
});

test('rejects stock notes assigned to the wrong group', () => {
  const ta = { ...a, members: [{ code: '1111', name: '甲公司' }] };
  const tb = { ...b, members: [{ code: '2222', name: '乙公司' }] };
  assert.equal(validateBatch({ results: [{ ...result(ta), stockNotes: [{ stock: '乙公司(2222)', note: '風險' }] }, result(tb)] }, [ta, tb]), false);
  assert.equal(validateBatch({ results: [{ ...result(ta), stockNotes: [{ stock: '甲公司(1111)', note: '風險' }] }, result(tb)] }, [ta, tb]), true);
});

test('offline worker integration splits a pair and falls back to original files on failure', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'group-worker-test-')));
  try {
    mkdirSync(join(dir, 'scripts/prompts'), { recursive: true });
    mkdirSync(join(dir, 'tasks'));
    mkdirSync(join(dir, 'results'));
    for (const file of ['run-codex-group-workers.sh', 'group-research-batch.mjs']) copyFileSync(join('scripts', file), join(dir, 'scripts', file));
    copyFileSync('scripts/prompts/group-research-worker-codex.md', join(dir, 'scripts/prompts/group-research-worker-codex.md'));
    symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
    writeFileSync(join(dir, 'scripts/claude-report-worker.ts'), `
      import fs from 'node:fs';
      const input = fs.readFileSync(0, 'utf8');
      const data = JSON.parse(input.match(/\\x60\\x60\\x60json\\s*([\\s\\S]*?)\\s*\\x60\\x60\\x60/)[1]);
      const batch = Array.isArray(data);
      fs.appendFileSync(process.env.CALLS, batch ? 'batch\\n' : 'single\\n');
      if (!batch) fs.appendFileSync(process.env.INPUTS, JSON.stringify(data) + '\\n');
      if (batch && process.env.FAIL_BATCH === '1') process.exit(1);
      const make = t => ({ category:t.category, direction:t.direction, story:'分析', confidence:'low', keyDrivers:['需求'], stockNotes:[{stock:t.members[0].name,note:'風險'}] });
      fs.writeFileSync(process.argv[4], JSON.stringify(batch ? {results:data.map(make).reverse()} : make(data)));
    `);
    for (const [i, task] of [a,b].entries()) writeFileSync(join(dir, 'tasks', `${i}.json`), JSON.stringify({ ...task, members: [{code: `${i}111`, name: `公司${i}`}, {code:'2'}, {code:'3'}] }));
    for (const [enabled, fail] of [['0','0'], ['1','0'], ['1','1'], ['1','compact']]) {
      const calls = join(dir, 'calls'); writeFileSync(calls, '');
      const inputs = join(dir, 'inputs'); writeFileSync(inputs, '');
      const helper = join(dir, 'scripts/group-research-batch.mjs');
      copyFileSync('scripts/group-research-batch.mjs', helper);
      if (fail === 'compact') writeFileSync(helper, readFileSync(helper, 'utf8').replace("} else if (command === 'compact') {", "} else if (command === 'compact') { process.exit(1);"));
      const run = spawnSync('bash', [join(dir, 'scripts/run-codex-group-workers.sh'), '1'], { encoding: 'utf8', timeout: 15000, env: { ...process.env, CODEX_GROUP_TASK_DIR: join(dir, 'tasks'), CODEX_GROUP_RESULT_DIR: join(dir, 'results'), CODEX_GROUP_POLL_INTERVAL:'1', CODEX_GROUP_WORKER_MAX_ATTEMPTS:'1', CALLS:calls, INPUTS:inputs, FAIL_BATCH:fail === 'compact' ? '1' : fail, CODEX_GROUP_BATCH_ENABLED:enabled } });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(readFileSync(calls, 'utf8'), enabled === '0' ? 'single\nsingle\n' : fail === '0' ? 'batch\n' : 'batch\nsingle\nsingle\n', run.stdout + run.stderr);
      if (enabled === '0' || fail === 'compact') {
        const captured = readFileSync(inputs, 'utf8').trim().split('\n').map(JSON.parse);
        assert.deepEqual(captured, [0,1].map(i => JSON.parse(readFileSync(join(dir, 'tasks', `${i}.json`), 'utf8'))));
      }
      for (const i of [0,1]) {
        const output = JSON.parse(readFileSync(join(dir, 'results', `${i}.json`), 'utf8'));
        assert.equal(output.category, [a,b][i].category);
        assert.equal(output.stockNotes[0].stock, `公司${i}`);
      }
    }
  } finally { rmSync(dir, { recursive:true, force:true }); }
});
