import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WINDOWS, useHome } from './home.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-agy-'));
useHome(home);
process.env.FIRE_RING_DATA_DIR = path.join(home, 'data');
process.env.FIRE_RING_ANTIGRAVITY_HOME = path.join(home, '.gemini', 'antigravity');
process.env.NO_PROXY = '*';
const bin = path.join(home, '.gemini', 'bin');
const logs = path.join(home, '.gemini', 'antigravity-cli', 'log');
for (const dir of [process.env.FIRE_RING_DATA_DIR, bin, logs]) fs.mkdirSync(dir, { recursive: true });
const config = (proxy) => fs.writeFileSync(path.join(process.env.FIRE_RING_DATA_DIR, 'config.json'), JSON.stringify({ proxy, providers: { antigravity: true }, quota: { antigravity: true } }));
const PROXY = process.env.FIRE_RING_NETWORK_GUARD || 'http://127.0.0.1:9';
config({ mode: 'custom', url: PROXY });

const { writeConfig } = await import('../src/config.mjs');
const { _test, antigravityUsage, parseUsage, routeEnv } = await import('../src/antigravity-usage.mjs');
const { readAntigravityQuota } = await import('../src/provider-antigravity.mjs');
const { limitScopes, readQuota, usedUpLimits, exhaustedProviders } = await import('../src/quota.mjs');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const MIN = 60_000;
const at = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString();
// 用户本机 2026-12-15 `agy usage --json` 的真实格式
const answer = ({ five = 0.46, week = 0.62, fiveReset, weekReset }) => JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: week, reset_time: at(weekReset) },
    { id: 'gemini-5h', window: '5h', remaining_fraction: five, reset_time: at(fiveReset) }] },
  { name: 'Claude and GPT models', buckets: [
    { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
    { id: '3p-5h', window: '5h', remaining_fraction: 1 }] }] } } });
const file = (name) => JSON.stringify(path.join(home, name));
const fake = (body) => fs.writeFileSync(path.join(bin, WINDOWS ? 'agy.exe' : 'agy'), "const fs = require('node:fs');\n" + body + '\n', { mode: 0o755 });
_test.runWithNode();
const now = Date.now();
const fiveReset = now + 80 * MIN;
const weekReset = now + 5 * 24 * 60 * MIN;

test('读得出两组模型的 5 小时和每周剩余', () => {
  const groups = parseUsage(answer({ fiveReset, weekReset }));
  assert.deepEqual(groups.map((g) => [g.id, g.short, g.windows.map((w) => [w.kind, w.left])]),
    [['gemini', 'Gemini', [['five_hour', 0.46], ['weekly', 0.62]]], ['3p', 'Claude/GPT', [['five_hour', 1], ['weekly', 1]]]]);
  assert.equal(groups[1].windows[0].resetsAt, null);
  assert.deepEqual(parseUsage('{}'), []);
});

test('查询只带设置里的线路：别的代理和例外名单都去掉', () => {
  const env = { HOME: '/h', HTTPS_PROXY: 'http://other:1', all_proxy: 'socks5://other:2', NO_PROXY: '*', no_proxy: 'googleapis.com' };
  const set = routeEnv({ proxy: { host: '127.0.0.1', port: 9 } }, env);
  assert.deepEqual([set.HOME, set.HTTPS_PROXY, set.https_proxy, set.ALL_PROXY, set.all_proxy, set.HTTP_PROXY], ['/h', ...Array(5).fill('http://127.0.0.1:9')]);
  assert.ok(!('NO_PROXY' in set) && !('no_proxy' in set));
  assert.deepEqual(routeEnv({ proxy: null }, env), { HOME: '/h' });
});

test('没装命令行：照旧显示本机用量，并说明缺什么', () => {
  const q = readAntigravityQuota(now);
  assert.deepEqual([q.kind, q.missingTool, q.windows], ['usage', true, []]);
});

test('查到后显示剩余额度；命令拿到的确实是设置里的代理，没有例外名单', async () => {
  fs.writeFileSync(path.join(home, 'answer'), answer({ fiveReset, weekReset }));
  fake(`fs.appendFileSync(${file('calls')}, [process.env.HTTPS_PROXY, process.env.NO_PROXY, process.argv.slice(2).join(' ')].join('|') + '\\n'); process.stdout.write(fs.readFileSync(${file('answer')}));`);
  readAntigravityQuota(now);
  await _test.settled();
  const q = readAntigravityQuota(now + 1000);
  assert.deepEqual(q.windows.map((w) => [w.group, w.kind, Math.round(w.leftPercent)]),
    [['gemini', 'five_hour', 46], ['gemini', 'weekly', 62], ['3p', 'five_hour', 100], ['3p', 'weekly', 100]]);
  assert.equal(q.source, 'cli');
  assert.deepEqual(fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n'), [PROXY + '||--log-file ' + (WINDOWS ? 'NUL' : '/dev/null') + ' usage --json']);
});

test('刚被拒绝：马上重查一次；还没查到新数时，对应的那一项先算用尽，另一组不受影响', async () => {
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const refusal = path.join(logs, 'cli-' + d.getFullYear() + two(d.getMonth() + 1) + two(d.getDate()) + '_000000.log');
  fs.writeFileSync(refusal, 'E' + two(d.getMonth() + 1) + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds())
    + '.0 1 x.go:1] Individual quota reached. Resets in ' + Math.round((fiveReset - d) / 1000) + 's.\n');
  const q = readAntigravityQuota(now + 2000);
  assert.deepEqual(limitScopes(q).map((s) => [s.scope, usedUpLimits(s).map((l) => l.kind)]), [['gemini', ['five_hour']], ['3p', []]]);
  assert.equal(exhaustedProviders(now + 2000).has('antigravity'), false);
  assert.deepEqual(readQuota(now + 3000)[0].usedUp.group, 'Gemini');
  await _test.settled();
  for (let i = 0; i < 5; i++) readAntigravityQuota(now + 4000 + i);   // 同一次拒绝只多查一次
  await _test.settled();
  assert.equal(fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n').length, 2);
  fs.rmSync(refusal);
});

test('偶尔断一次：马上沿同一线路再查一次就有了', async () => {
  fake(`if (fs.existsSync(${file('dropped')})) process.stdout.write(fs.readFileSync(${file('answer')})); else { fs.writeFileSync(${file('dropped')}, ''); console.error('Post: EOF'); process.exitCode = 1; }`);
  readAntigravityQuota(now + 12 * MIN);
  await _test.settled();
  assert.equal(antigravityUsage(now + 12 * MIN).failed, null);
  assert.ok(fs.existsSync(path.join(home, 'dropped')));
});

test('查不到时沿用旧数并标明；断网模式下不去查', async () => {
  fake(`console.error('boom'); fs.appendFileSync(${file('failed')}, 'x\\n'); process.exitCode = 1;`);
  readAntigravityQuota(now + 30 * MIN);
  await _test.settled();
  const q = readAntigravityQuota(now + 31 * MIN);
  assert.equal(q.stale, 'error');
  assert.equal(q.windows.length, 4);
  writeConfig({ proxy: { mode: 'off', url: PROXY } });
  readAntigravityQuota(now + 50 * MIN);
  await _test.settled();
  assert.equal(readAntigravityQuota(now + 51 * MIN).stale, 'offline');
  assert.equal(fs.readFileSync(path.join(home, 'failed'), 'utf8').trim().split('\n').length, 1);   // 不是断线，不马上重试
});

test('查询途中切到断网：停掉正在跑的那次，不再沿旧线路重试', async () => {
  writeConfig({ proxy: { mode: 'custom', url: PROXY } });
  fake(`fs.appendFileSync(${file('slow')}, 'x\\n'); setTimeout(() => {}, 20_000);`);
  const began = Date.now();
  readAntigravityQuota(now + 70 * MIN);
  setTimeout(() => writeConfig({ proxy: { mode: 'off', url: PROXY } }), 300);
  await _test.settled();
  assert.ok(Date.now() - began < 5000);
  assert.equal(antigravityUsage(now + 70 * MIN).failed, 'offline');
  assert.equal(fs.readFileSync(path.join(home, 'slow'), 'utf8').trim().split('\n').length, 1);
});
