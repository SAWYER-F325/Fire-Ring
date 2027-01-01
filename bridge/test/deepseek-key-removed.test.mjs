// 删掉或换掉 DeepSeek 的 Key 时，可能正有一次查询在路上。它晚到的结果不能再写回来。
// 钥匙串和网络都是假的：真的 Key 不读，什么也不发出去。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { useHome } from './home.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-key-'));
useHome(dir);
process.env.FIRE_RING_DATA_DIR = path.join(dir, 'data');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const world = globalThis.__world = { asked: [] };
const STUBS = {
  'node:child_process': `export const execFile = (file, args, options, done) => done(null, 'sk-made-up-for-this-test');
    export const spawn = () => ({ on(what, run) { if (what === 'close') setImmediate(run, 0); }, stdin: { end() {} } });`,
  './egress.mjs': `export class EgressError extends Error {}
    export const currentRoute = () => ({});
    export const getThroughEgress = () => new Promise((answer, fail) => globalThis.__world.asked.push({ answer, fail }));`,
  './shell.mjs': `export const askShell = async (what) => (what === 'key-read' ? 'sk-made-up-for-this-test' : true);`,
};
registerHooks({
  resolve: (name, context, next) => (STUBS[name] && context.parentURL?.endsWith('/src/deepseek-balance.mjs') ? { url: 'stub:' + name, shortCircuit: true } : next(name, context)),
  load: (url, context, next) => (url.startsWith('stub:') ? { format: 'module', source: STUBS[url.slice(5)], shortCircuit: true } : next(url, context)),
});
const { deepseekBalance, deleteKey, lastBalance, refreshBalanceNow, saveKey } = await import('../src/deepseek-balance.mjs');
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const balance = (total) => ({ status: 200, headers: {}, body: JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: total, granted_balance: '0', topped_up_balance: total }] }) });
const onDisk = () => JSON.parse(fs.readFileSync(path.join(process.env.FIRE_RING_DATA_DIR, 'deepseek-balance.json'), 'utf8'));

test('a balance that arrives after its key was removed or replaced is thrown away', async () => {
  deepseekBalance();
  await settle();
  assert.equal(await deleteKey(async () => 0), true);
  world.asked.shift().answer(balance('88.00'));
  await settle();
  assert.equal(lastBalance().state, 'no_key');
  assert.deepEqual([onDisk().lastGood, onDisk().history], [null, []]);

  const first = refreshBalanceNow();
  await settle();
  assert.equal(await saveKey('sk-another-made-up-key-00'), true);
  const second = refreshBalanceNow();
  world.asked.shift().answer(balance('88.00'));   // the account before
  await first;
  await settle();
  assert.deepEqual(onDisk().history, []);
  world.asked.shift().answer(balance('5.00'));
  assert.equal((await second).balances[0].total, 5);
  assert.deepEqual(onDisk().history.map((h) => h.total), [5]);
});
