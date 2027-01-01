import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { useHome } from './home.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-stopped-'));
useHome(home);
process.env.CODEX_HOME = path.join(home, '.codex');
process.env.FIRE_RING_DATA_DIR = path.join(home, 'data');
const day = path.join(home, '.codex', 'sessions', '2026', '12', '15');
const project = path.join(home, '.claude', 'projects', 'p');
for (const dir of [day, project, process.env.FIRE_RING_DATA_DIR]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(process.env.FIRE_RING_DATA_DIR, 'config.json'), JSON.stringify({ providers: { codex: true, claude: true } }));
const { parseCodex, readClaudeSessions, readCodexSessions } = await import('../src/providers.mjs');
const { exhaustedProviders, readCodexQuota, usedUpLimits } = await import('../src/quota.mjs');
const { createTracker, hideExhausted, statusOf, stopShows } = await import('../src/status.mjs');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const start = Date.now() - 60_000;
const resets = Math.floor(Date.now() / 1000) + 3 * 3600;
let n = 0;
const rec = (type, payload) => JSON.stringify({ type, ordinal: ++n, timestamp: new Date(start + n * 1000).toISOString(), payload });
const ev = (type, more = {}) => rec('event_msg', { type, ...more });
// 用户本机 2026-12-15 的真实顺序：99% → 空的一条 → 带错误的 task_complete
const limits = (used) => ev('token_count', { rate_limits: { limit_id: 'codex', primary: { used_percent: used, window_minutes: 300, resets_at: resets }, secondary: { used_percent: 22, window_minutes: 10080, resets_at: resets + 400_000 }, credits: { has_credits: false, unlimited: false, balance: '0' }, rate_limit_reached_type: null } });
const empty = () => ev('token_count', { rate_limits: { limit_id: 'premium', primary: null, secondary: null, credits: { has_credits: false, unlimited: false, balance: '0' }, rate_limit_reached_type: null } });
const refused = () => ev('task_complete', { last_agent_message: null, error: { message: 'You’ve hit your usage limit.', codex_error_info: 'usage_limit_exceeded' } });
const file = path.join(day, 'rollout-a.jsonl');
const write = (...lines) => fs.writeFileSync(file, [rec('session_meta', { id: 'thread-a', cwd: '/x/app' }), ...lines].join('\n') + '\n');

test('Codex 因为额度停下：不算完成，带上几点重置；接着跑就清掉', () => {
  write(ev('task_started'), limits(99), empty(), refused());
  const s = parseCodex(file);
  assert.equal(s.running, false);
  assert.equal(s.quietEnd, true);
  assert.deepEqual([s.stop.reason, s.stop.resetsAt], ['limit', resets * 1000]);
  const tracker = createTracker();
  tracker.update([{ ...s, running: true }]);
  tracker.update([s]);
  assert.equal(tracker.finishedAt(s.id), null);
  assert.equal(statusOf({ ...s, stopped: stopShows(s), finished: false }), 'stopped');
  write(ev('task_started'), limits(99), refused(), ev('task_started'));
  assert.deepEqual([parseCodex(file).running, parseCodex(file).stop], [true, null]);
  write(ev('task_started'), limits(99), refused(), ev('task_started'), ev('task_complete', { last_agent_message: 'ok' }));
  assert.deepEqual([parseCodex(file).quietEnd, parseCodex(file).stop], [false, null]);
});

test('别的错误也不算完成', () => {
  write(ev('task_started'), ev('task_complete', { last_agent_message: null, error: { message: 'stream disconnected', codex_error_info: { response_stream_disconnected: {} } } }));
  const s = parseCodex(file);
  assert.deepEqual([s.quietEnd, s.stop.reason, s.stop.resetsAt], [true, 'error', null]);
});

test('Codex 停下后补的那条空额度不会盖掉读数：按用完显示', () => {
  write(ev('task_started'), limits(99), empty(), refused());
  const q = readCodexQuota();
  assert.deepEqual(q.windows.map((w) => [w.kind, w.leftPercent]), [['five_hour', 0], ['weekly', 78]]);
  assert.deepEqual(usedUpLimits(q), [{ kind: 'five_hour', resetsAt: resets * 1000 }]);
  // Codex 的对话自己会写明是不是被额度停下的，不按工具一刀切。
  assert.equal(exhaustedProviders().has('codex'), false);
  write(ev('task_started'), limits(99), empty(), refused(), ev('task_started'), limits(3));
  assert.deepEqual(usedUpLimits(readCodexQuota()), []);
});

test('Claude 因为额度停下也显示待续', () => {
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(project, 'c.jsonl'), [
    { type: 'user', sessionId: 'c', cwd: '/x/app', timestamp: at, message: { role: 'user', content: 'hi' } },
    { type: 'assistant', sessionId: 'c', isApiErrorMessage: true, timestamp: at, message: { role: 'assistant', content: [] }, apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: resets, rateLimitType: 'five_hour' } } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const [s] = readClaudeSessions();
  assert.deepEqual([s.running, s.stop.reason, s.stop.resetsAt], [false, 'limit', resets * 1000]);
});

test('「待续」清掉后不再显示，再停一次会重新显示；重置 12 小时后自己消失', () => {
  const HOUR = 3600_000;
  const s = { running: false, stop: { at: 1000, reason: 'limit', resetsAt: 1000 + 5 * HOUR } };
  assert.equal(stopShows(s, undefined, 2000), true);
  assert.equal(stopShows(s, 1000, 2000), false);
  assert.equal(stopShows({ ...s, stop: { ...s.stop, at: 1500 } }, 1000, 2000), true);
  assert.equal(stopShows(s, undefined, 1000 + 16 * HOUR), true);
  assert.equal(stopShows(s, undefined, 1000 + 18 * HOUR), false);
  assert.equal(stopShows({ ...s, running: true }, undefined, 2000), false);
});

test('刘海和面板里「待续」都排在最后', () => {
  const read = (f) => fs.readFileSync(new URL('../../app/' + f, import.meta.url), 'utf8');
  assert.match(read('index.html'), /\['等你', waiting\], \['完成', finished\], \['在跑', running\], \['待续', stopped\]/);
  const panel = read('panel.html');
  assert.deepEqual([...panel.matchAll(/class="tab[^"]*" data-tab="(\w+)"/g)].map((m) => m[1]), ['waiting', 'running', 'finished', 'stopped']);
  assert.match(panel, /TAB_ORDER = \['waiting', 'running', 'finished', 'stopped'\]/);
});

test('「待续」和「完成」一样能全部清除，各清各的', () => {
  const read = (f) => fs.readFileSync(new URL('../../' + f, import.meta.url), 'utf8');
  for (const page of ['app/index.html', 'app/panel.html']) assert.match(read(page), /api\('\/dismiss-' \+ status/);
  for (const path of ['/dismiss-finished', '/dismiss-stopped']) assert.ok(read('bridge/src/http.mjs').includes("case '" + path + "'"));
});

const limitsOf = (five, fiveReset, week, weekReset) => ev('token_count', { rate_limits: { limit_id: 'codex', primary: { used_percent: five, window_minutes: 300, resets_at: fiveReset }, secondary: { used_percent: week, window_minutes: 10080, resets_at: weekReset } } });
const HOUR = 3600;

test('每周额度被拒：5 小时窗口先重置，不会提前算成恢复', () => {
  const nowS = Math.floor(Date.now() / 1000);
  write(ev('task_started'), limitsOf(40, nowS + HOUR, 99, nowS + 50 * HOUR), refused());
  const at = (h) => usedUpLimits(readCodexQuota((nowS + h * HOUR) * 1000)).map((l) => l.kind);
  assert.deepEqual([at(0), at(2), at(49), at(51)], [['weekly'], ['weekly'], ['weekly'], []]);
});

test('只有拒绝、没有读数：也算用尽，直到有新的读数', () => {
  write(ev('task_started'), refused());
  assert.deepEqual(usedUpLimits(readCodexQuota()), [{ kind: 'other', resetsAt: null }]);
  write(ev('task_started'), refused(), ev('task_started'), limits(3));
  assert.deepEqual(usedUpLimits(readCodexQuota()), []);
});

test('每周额度停住超过一天，待续还在，重置后 12 小时才收起；普通的旧对话不列', () => {
  const nowS = Math.floor(Date.now() / 1000);
  const DAY = 24 * HOUR;
  const old = (name, ...lines) => {
    const f = path.join(day, 'rollout-' + name + '.jsonl');
    fs.writeFileSync(f, [rec('session_meta', { id: name, cwd: '/x/app' }), ...lines].join('\n') + '\n');
    fs.utimesSync(f, nowS - 3 * DAY, nowS - 3 * DAY);
  };
  old('held', ev('task_started'), limitsOf(40, nowS - 2 * DAY, 99, nowS + DAY), refused());
  old('back', ev('task_started'), limitsOf(40, nowS - 2 * DAY, 99, nowS - HOUR), refused());
  // 停下和重置都已是很久以前
  const past = (line) => line.replace(/"timestamp":"[^"]+"/, '"timestamp":"' + new Date((nowS - 3 * DAY) * 1000).toISOString() + '"');
  old('gone', past(ev('task_started')), past(limitsOf(40, nowS - 2 * DAY, 99, nowS - DAY)), past(refused()));
  old('done', ev('task_started'), limits(3), ev('task_complete', { last_agent_message: 'ok' }));
  const ids = readCodexSessions().map((s) => s.id);
  assert.deepEqual(['held', 'back', 'gone', 'done'].map((id) => ids.includes(id)), [true, true, false, false]);
  for (const name of ['held', 'back', 'gone', 'done']) fs.rmSync(path.join(day, 'rollout-' + name + '.jsonl'));

  const c = path.join(project, 'old.jsonl');
  fs.writeFileSync(c, JSON.stringify({ type: 'assistant', sessionId: 'old', cwd: '/x', isApiErrorMessage: true, timestamp: new Date((nowS - 3 * DAY) * 1000).toISOString(), message: { role: 'assistant', content: [] }, apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: nowS + DAY, rateLimitType: 'seven_day' } } }) + '\n');
  fs.utimesSync(c, nowS - 3 * DAY, nowS - 3 * DAY);
  assert.ok(readClaudeSessions().some((s) => s.id === 'old' && stopShows(s)));
  fs.rmSync(c);
});

test('一条对话被额度拒绝，不影响另一条真正跑完的：照样算完成', () => {
  const tracker = createTracker();
  const hidden = new Set();
  const pass = (running, usedUp) => {
    const s = { id: 'a', provider: 'grok', running, quietEnd: false };
    hideExhausted([s], new Set(usedUp ? ['grok'] : []), hidden);
    tracker.update([s]);
    return s;
  };
  pass(true, false);
  const s = pass(true, true);
  assert.deepEqual([s.running, s.limitHidden], [false, true]);
  pass(false, false);                       // 额度又能用了，它也跑完了
  assert.notEqual(tracker.finishedAt('a'), null);
  pass(true, false); pass(true, true); pass(false, true);   // 额度用尽时断掉的，不算完成
  assert.equal(tracker.finishedAt('a'), null);
});

test('「接着跑」三个入口都先经过 App 的确认，没有一处直接打开带「继续」的链接', () => {
  const read = (f) => fs.readFileSync(new URL('../../' + f, import.meta.url), 'utf8');
  for (const page of ['app/index.html', 'app/panel.html']) {
    assert.match(read(page), /send\(\{ kind: 'resume', url: session\./);
    assert.doesNotMatch(read(page), /kind: '(openURL|url)', (url|value): session\.resume/);
  }
  assert.match(read('app/Alerts.swift'), /resumeID[\s\S]{0,200}ResumeTask\.open\(link\)/);
  assert.match(read('app/main.swift'), /case "resume":[\s\S]{0,200}ResumeTask\.open\(link\)/);
});

test('额度用尽后新开的对话自己没有读数：用同一账户上一次读数的重置时间，留到重置之后', () => {
  const nowS = Math.floor(Date.now() / 1000);
  const DAY = 24 * HOUR;
  const at = (line, s) => line.replace(/"timestamp":"[^"]+"/, '"timestamp":"' + new Date(s * 1000).toISOString() + '"');
  const put = (name, mtime, ...lines) => {
    const f = path.join(day, 'rollout-' + name + '.jsonl');
    fs.writeFileSync(f, [rec('session_meta', { id: name, cwd: '/x/app' }), ...lines].join('\n') + '\n');
    fs.utimesSync(f, mtime, mtime);
  };
  const stopOf = (id) => readCodexSessions().find((s) => s.id === id);
  // A 正常跑完时每周只剩 1%；之后新开的 B 直接被拒绝，已经停了两天
  put('a-full', nowS - 3 * DAY, at(limitsOf(40, nowS - 3 * DAY + HOUR, 99, nowS + DAY), nowS - 3 * DAY), at(ev('task_complete', { last_agent_message: 'ok' }), nowS - 3 * DAY));
  put('b-new', nowS - 2 * DAY, at(ev('task_started'), nowS - 2 * DAY), at(empty(), nowS - 2 * DAY), at(refused(), nowS - 2 * DAY));
  assert.equal(stopOf('b-new')?.stop.resetsAt, (nowS + DAY) * 1000);
  // 上一次读数的窗口在被拒绝之前就重置过了：不能拿来当这次的重置时间
  put('a-full', nowS - 3 * DAY, at(limitsOf(99, nowS - 3 * DAY + HOUR, 20, nowS + DAY), nowS - 3 * DAY));
  put('b-late', nowS - 60, at(ev('task_started'), nowS - 60), at(refused(), nowS - 60));
  assert.equal(stopOf('b-late').stop.resetsAt, null);
  for (const name of ['a-full', 'b-new', 'b-late']) fs.rmSync(path.join(day, 'rollout-' + name + '.jsonl'));
});

test('上一次读数的窗口早就重置了，又被拒绝：照样算用尽，重置时间写不知道', () => {
  const nowS = Math.floor(Date.now() / 1000);
  write(ev('task_started'), limitsOf(99, nowS - 2 * HOUR, 99, nowS - HOUR), ev('task_started'), refused());
  assert.deepEqual(usedUpLimits(readCodexQuota()), [{ kind: 'other', resetsAt: null }]);
  assert.equal(parseCodex(file).stop.resetsAt, null);
  assert.deepEqual(usedUpLimits(readCodexQuota((nowS + 8 * 24 * HOUR) * 1000)), []);
});
