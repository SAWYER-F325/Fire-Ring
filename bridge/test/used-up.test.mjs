import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { useHome } from './home.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-usedup-'));
useHome(home);
process.env.FIRE_RING_DATA_DIR = path.join(home, 'data');
process.env.FIRE_RING_ANTIGRAVITY_HOME = path.join(home, '.gemini', 'antigravity');
const cliLog = path.join(home, '.gemini', 'antigravity-cli', 'log');
const appLog = path.join(home, '.gemini', 'antigravity', 'log');
for (const dir of [cliLog, appLog, process.env.FIRE_RING_DATA_DIR]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(process.env.FIRE_RING_DATA_DIR, 'config.json'), JSON.stringify({ providers: { antigravity: true, claude: true } }));
const { exhaustedProviders, readClaudeQuota, usedUpLimits } = await import('../src/quota.mjs');
const { antigravityUsedUpUntil, readAntigravityQuota } = await import('../src/provider-antigravity.mjs');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const two = (n) => String(n).padStart(2, '0');
const stamp = (d) => 'E' + two(d.getMonth() + 1) + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds());
const nameOf = (d) => 'cli-' + d.getFullYear() + two(d.getMonth() + 1) + two(d.getDate()) + '_' + two(d.getHours()) + two(d.getMinutes()) + two(d.getSeconds()) + '.log';
// 用户本机 2026-12-05 的真实格式
const refusal = (d, left) => stamp(d) + '.551834     516 errorreport.go:282] agent executor error: generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ' + left + '.: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in ' + left + '.\n';

test('Antigravity 日志里的「额度用完」读得出恢复时间，别的 429 不算', () => {
  const at = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  const file = path.join(cliLog, nameOf(at));
  fs.writeFileSync(file, stamp(at).replace('E', 'I') + '.0 1 http_helpers.go:1] Failed to make code assist backend request: {\n    "status": "RESOURCE_EXHAUSTED"\n}\n');
  assert.equal(antigravityUsedUpUntil(), null);
  fs.appendFileSync(file, refusal(at, '3h54m47s'));
  const until = at.getTime() + ((3 * 60 + 54) * 60 + 47) * 1000;
  assert.equal(antigravityUsedUpUntil(), until);
  assert.equal(antigravityUsedUpUntil(until + 1), null);
  const q = readAntigravityQuota();
  assert.deepEqual(usedUpLimits(q), [{ kind: 'scoped', resetsAt: until }]);
  // 只是其中一组模型用完，别的模型可能还在跑：不把它的任务当成停了
  assert.equal(exhaustedProviders().has('antigravity'), false);
  fs.rmSync(file);
});

test('Antigravity 桌面版日志跨年也算对', () => {
  const opened = new Date(2026, 11, 31, 22, 0, 0);
  const at = new Date(2027, 0, 1, 1, 0, 0);
  const file = path.join(appLog, nameOf(opened));
  fs.writeFileSync(file, refusal(at, '2h0m0s'));
  fs.utimesSync(file, at, at);
  assert.equal(antigravityUsedUpUntil(at.getTime() + 1000), at.getTime() + 2 * 3600_000);
  fs.rmSync(file);
});

test('Codex：窗口满了算用完；还有加购余额时能继续跑，不算；点名的限制没有窗口也算', () => {
  const full = { kind: 'five_hour', leftPercent: 0, resetsAt: 5, reset: false };
  const codex = (extra) => ({ id: 'codex', state: 'ok', windows: [full], credits: null, refused: false, ...extra });
  assert.equal(usedUpLimits(codex()).length, 1);
  assert.equal(usedUpLimits(codex({ credits: { unlimited: false, balance: '12.5' } })).length, 0);
  assert.equal(usedUpLimits(codex({ credits: { unlimited: false, balance: '12.5' }, refused: true })).length, 1);
  assert.deepEqual(usedUpLimits(codex({ windows: [], refused: true })), [{ kind: 'other', resetsAt: null }]);
  assert.deepEqual(usedUpLimits({ id: 'cursor', state: 'unknown', windows: [] }), []);
});

test('终端里的 Claude 状态栏还有余量，但别处刚被拒：按用完算', () => {
  const resetsAt = Math.floor(Date.now() / 1000) + 1800;
  fs.writeFileSync(path.join(process.env.FIRE_RING_DATA_DIR, 'claude-usage.json'), JSON.stringify({
    observedAt: Date.now(), rate_limits: { five_hour: { used_percentage: 60, resets_at: resetsAt }, seven_day: { used_percentage: 10, resets_at: resetsAt } } }));
  const project = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'a.jsonl'), JSON.stringify({ type: 'assistant', isApiErrorMessage: true, timestamp: new Date().toISOString(),
    apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour' } } }) + '\n');
  assert.deepEqual(usedUpLimits(readClaudeQuota()), [{ kind: 'five_hour', resetsAt: resetsAt * 1000 }]);
  // Claude 的对话自己会写明是不是被额度停下的，不按工具一刀切。
  assert.equal(exhaustedProviders().has('claude'), false);
});
