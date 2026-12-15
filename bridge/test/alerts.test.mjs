import assert from 'node:assert/strict';
import test from 'node:test';
import { createAlerts, MAX_REMINDERS } from '../src/alerts.mjs';
import { normalizeAlerts } from '../src/config.mjs';

// 2026-12-15 16:00（本机时间）；额度窗口的重置时间和真实数据一样是毫秒
const T0 = new Date(2026, 11, 15, 16, 0).getTime();
const HOUR = 3600_000;

function setup(alertPatch = {}, { codex = null, quotas = [], deepseek = null, waitingReset, onWaitingReset } = {}) {
  let t = T0;
  const alerts = normalizeAlerts(alertPatch);
  const cfg = { alerts, providers: { claude: true, codex: true, dsh: true } };
  const a = createAlerts({ now: () => t, config: () => cfg, quotas: () => [...(codex ? [codex] : []), ...quotas], deepseekBalance: () => deepseek, waitingReset, onWaitingReset });
  return { a, cfg, tick: (ms) => { t += ms; }, now: () => t };
}
const s = (id, status, extra = {}) => ({ id, status, provider: 'codex', title: '任务 ' + id, ...extra });
const kinds = (a) => a.latest().events.map((e) => e.kind);

test('第一次读取只当基线，不提醒', () => {
  const { a } = setup();
  a.observe([s('a', 'waiting'), s('b', 'finished')]);
  assert.deepEqual(kinds(a), []);
});

test('开始等你和一轮做完各提醒一次，带上默认声音', () => {
  const { a } = setup();
  a.observe([s('a', 'running'), s('b', 'running')]);
  a.observe([s('a', 'waiting'), s('b', 'finished')]);
  a.observe([s('a', 'waiting'), s('b', 'finished')]);
  const [wait, done] = a.latest().events;
  assert.equal(wait.kind, 'wait');
  assert.equal(wait.sound, 'fr-ask');
  assert.equal(wait.notify, true);
  assert.equal(wait.title, 'Codex 在等你');
  assert.equal(wait.body, '任务 a');
  assert.equal(done.kind, 'done');
  assert.equal(done.sound, 'fr-arp');
  assert.equal(done.notify, false);
  assert.equal(a.latest().events.length, 2);
});

test('关掉通知里的标题后只写概括', () => {
  const { a } = setup({ notify: { title: false } });
  a.observe([s('a', 'running')]);
  a.observe([s('a', 'waiting')]);
  const [e] = a.latest().events;
  assert.equal(e.title, 'Codex 有 1 个任务在等你');
  assert.equal(e.body, '点一下回到对话');
});

test('一直没处理时按间隔再次提醒，最多 3 次', () => {
  const { a, tick } = setup({ remind: 5 });
  a.observe([s('a', 'running')]);
  a.observe([s('a', 'waiting')]);
  for (let i = 0; i < 10; i++) { tick(5 * 60_000); a.observe([s('a', 'waiting')]); }
  assert.equal(kinds(a).filter((k) => k === 'remind').length, MAX_REMINDERS);
});

test('「不再提醒」时不重复提醒', () => {
  const { a, tick } = setup({ remind: 0 });
  a.observe([s('a', 'running')]);
  a.observe([s('a', 'waiting')]);
  tick(60 * 60_000);
  a.observe([s('a', 'waiting')]);
  assert.deepEqual(kinds(a), ['wait']);
});

test('暂停期间不提醒', () => {
  const { a, cfg, now, tick } = setup();
  cfg.alerts.pausedUntil = now() + 60_000;
  a.observe([s('a', 'running')]);
  a.observe([s('a', 'waiting')]);
  assert.deepEqual(kinds(a), []);
  tick(120_000);
  a.observe([s('b', 'running')]);
  a.observe([s('b', 'waiting')]);
  assert.deepEqual(kinds(a), ['wait']);
});

test('某个工具关掉「完成」后不提醒它的完成', () => {
  const { a } = setup({ tools: { codex: { done: false } } });
  a.observe([s('a', 'running'), s('b', 'running', { provider: 'claude' })]);
  a.observe([s('a', 'finished'), s('b', 'finished', { provider: 'claude' })]);
  const events = a.latest().events;
  assert.equal(events.length, 1);
  assert.equal(events[0].title, 'Claude Code 完成了');
});

test('没有声音也不发通知时什么都不产生', () => {
  const { a } = setup({ sounds: { done: 'none' }, notify: { done: false } });
  a.observe([s('a', 'running')]);
  a.observe([s('a', 'finished')]);
  assert.deepEqual(kinds(a), []);
});

test('Codex 额度降到设定值以下提醒一次，重置后再降才再提醒', () => {
  const codex = { id: 'codex', state: 'ok', windows: [{ kind: 'five_hour', leftPercent: 50, resetsAt: T0 + 4 * HOUR, reset: false }] };
  const { a, tick } = setup({ codexLow: 20 }, { codex });
  a.observe([]);
  codex.windows[0].leftPercent = 15;
  tick(61_000); a.observe([]);
  tick(61_000); a.observe([]);
  assert.deepEqual(kinds(a), ['quota']);
  assert.match(a.latest().events[0].title, /Codex 5 小时额度剩 15%/);
  codex.windows[0] = { kind: 'five_hour', leftPercent: 100, resetsAt: T0 + 9 * HOUR, reset: false };
  tick(61_000); a.observe([]);
  codex.windows[0].leftPercent = 10;
  tick(61_000); a.observe([]);
  assert.deepEqual(kinds(a), ['quota', 'quota']);
});

test('启动时额度已经很低，不在启动时提醒', () => {
  const codex = { id: 'codex', state: 'ok', windows: [{ kind: 'weekly', leftPercent: 5, resetsAt: T0 + 4 * HOUR, reset: false }] };
  const { a, tick } = setup({ codexLow: 20 }, { codex });
  a.observe([]);
  tick(61_000); a.observe([]);
  assert.deepEqual(kinds(a), []);
});

test('DeepSeek 余额低于设定金额时提醒一次', () => {
  const deepseek = { balances: [{ currency: 'CNY', total: 30 }] };
  const { a, tick } = setup({ dsLow: { on: true, amount: 10 } }, { deepseek });
  a.observe([]);
  deepseek.balances[0].total = 8.5;
  tick(61_000); a.observe([]);
  tick(61_000); a.observe([]);
  assert.deepEqual(kinds(a), ['quota']);
  assert.equal(a.latest().events[0].title, 'DeepSeek 余额只剩 ¥8.50');
});

test('设置里的值会被校正', () => {
  const n = normalizeAlerts({ sounds: { wait: 'evil', done: 'mac-Glass' }, volume: 900, remind: 7, codexLow: 55, dsLow: { amount: -3 } });
  assert.equal(n.sounds.wait, 'fr-ask');
  assert.equal(n.sounds.done, 'mac-Glass');
  assert.equal(n.volume, 100);
  assert.equal(n.remind, 10);
  assert.equal(n.codexLow, 20);
  assert.equal(n.dsLow.amount, 10);
});

test('一轮结束就响「完成」，你正看着它结束时也响', () => {
  const { a } = setup();
  a.observe([s('d', 'idle', { provider: 'dsh', turnEndedAt: null })]);
  a.observe([s('d', 'idle', { provider: 'dsh', turnEndedAt: 1234 })]);
  a.observe([s('d', 'idle', { provider: 'dsh', turnEndedAt: 1234 })]);
  const events = a.latest().events;
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'done');
  assert.equal(events[0].title, 'DeepSeek 完成了');
});

test('结束时间和状态都变了，只响一次', () => {
  const { a } = setup();
  a.observe([s('a', 'running', { turnEndedAt: null })]);
  a.observe([s('a', 'finished', { turnEndedAt: 999 })]);
  assert.deepEqual(kinds(a), ['done']);
});

test('每条提醒写一行日志：只有种类、编号和发了什么，没有标题和对话内容', () => {
  const { a } = setup({ volume: 40 });
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    a.observe([s('abcdef1234', 'running', { title: '不该进日志的标题' })]);
    a.observe([s('abcdef1234', 'finished', { title: '不该进日志的标题' })]);
  } finally {
    console.log = original;
  }
  const line = lines.find((l) => l.startsWith('[alert]'));
  assert.match(line, /#1 done abcdef12 声音=fr-arp 通知=否/);
  assert.doesNotMatch(line, /标题/);
  // App 直接取提醒时，声音和音量就在事件里
  const [e] = a.latest().events;
  assert.equal(e.sound, 'fr-arp');
  assert.equal(e.volume, 40);
});

test('额度和余额通知不指向对话：关掉标题后也不写「回到对话」', () => {
  const codex = { id: 'codex', state: 'ok', windows: [{ kind: 'five_hour', leftPercent: 50, resetsAt: T0 + 4 * HOUR, reset: false }] };
  const deepseek = { balances: [{ currency: 'CNY', total: 30 }] };
  const { a, tick } = setup({ codexLow: 20, dsLow: { on: true, amount: 10 }, notify: { title: false } }, { codex, deepseek });
  a.observe([]);
  codex.windows[0].leftPercent = 15;
  deepseek.balances[0].total = 8.5;
  tick(61_000); a.observe([]);
  const { events } = a.latest();
  assert.deepEqual(kinds(a), ['quota', 'quota']);
  for (const e of events) {
    assert.equal(e.session, null);
    assert.doesNotMatch(e.body, /对话/);
  }
  assert.match(events[0].body, /重置/);
  assert.match(events[1].body, /记得充值/);
});

test('同一个窗口的重置时间每次差几秒，不重复提醒；写对几点重置', () => {
  const codex = { id: 'codex', state: 'ok', windows: [{ kind: 'five_hour', leftPercent: 50, resetsAt: T0 + 4 * HOUR, reset: false }] };
  const { a, tick } = setup({ codexLow: 20 }, { codex });
  a.observe([]);
  for (const drift of [0, 3000, -2000]) {
    codex.windows[0] = { kind: 'five_hour', leftPercent: 9, resetsAt: T0 + 4 * HOUR + drift, reset: false };
    tick(61_000); a.observe([]);
  }
  assert.deepEqual(kinds(a), ['quota']);
  assert.equal(a.latest().events[0].body, '20:00 重置');
});

const usedUp = (id, kind, resetsAt) => ({ id, state: 'ok', windows: [{ kind, leftPercent: 0, resetsAt, reset: false }] });

test('每个工具的额度用完都提醒一次，写几点重置和停下了几个任务', () => {
  const quotas = ['claude', 'codex', 'antigravity', 'grok'].map((id) => ({ id, state: 'ok', windows: [] }));
  const { a, tick } = setup({}, { quotas });
  a.observe([]);
  quotas.splice(0, 4, usedUp('claude', 'five_hour', T0 + 2 * HOUR), usedUp('codex', 'weekly', T0 + 26 * HOUR),
    usedUp('antigravity', 'scoped', T0 + HOUR), usedUp('grok', 'billing', T0 + 3 * HOUR));
  const sessions = [s('a', 'stopped', { provider: 'claude', stop: { at: T0, reason: 'limit', resetsAt: T0 + 2 * HOUR } }), s('b', 'idle', { provider: 'claude', limitHidden: true }), s('c', 'finished', { provider: 'codex' })];
  tick(6000); a.observe(sessions);
  assert.deepEqual(kinds(a), []);   // 等几秒，数清楚停下了几个
  tick(9000); a.observe(sessions);
  tick(6000); a.observe(sessions);
  assert.deepEqual(a.latest().events.filter((e) => e.kind === 'quota').map((e) => [e.title, e.body, e.notify]), [
    ['Claude Code 5 小时额度用尽', '2 个任务停下了，18:00 重置', true],
    ['Codex 每周额度用尽', '明天 18:00 重置', true],
    ['Antigravity 有一项额度用尽', '17:00 重置', true],
    ['Grok 本期额度用尽', '19:00 重置', true],
  ]);
});

test('用完后重置、再用完，会再提醒；打开时已经用完的不提醒', () => {
  const quotas = [usedUp('claude', 'five_hour', T0 + HOUR)];
  const { a, tick } = setup({}, { quotas });
  a.observe([]);
  tick(6000); a.observe([]);
  assert.deepEqual(kinds(a), []);
  quotas[0] = { id: 'claude', state: 'limits_only', windows: [] };
  tick(HOUR); a.observe([]);
  quotas[0] = usedUp('claude', 'five_hour', T0 + 6 * HOUR);
  tick(6000); a.observe([]);
  tick(9000); a.observe([]);
  assert.deepEqual(kinds(a), ['quota']);
});

test('5 小时和每周一起用完，只提醒一条，按最晚的重置时间写', () => {
  const codex = { id: 'codex', state: 'ok', windows: [] };
  const { a, tick } = setup({ codexLow: 20 }, { codex });
  a.observe([]);
  codex.windows = [...usedUp('codex', 'five_hour', T0 + HOUR).windows, ...usedUp('codex', 'weekly', T0 + 50 * HOUR).windows];
  tick(6000); a.observe([]);
  tick(9000); a.observe([]);
  assert.deepEqual(a.latest().events.map((e) => e.title), ['Codex 每周额度用尽']);
});

test('关掉「额度用完时提醒」就不发；Codex 低额度提醒照旧', () => {
  const codex = { id: 'codex', state: 'ok', windows: [{ kind: 'five_hour', leftPercent: 50, resetsAt: T0 + HOUR, reset: false }] };
  const quotas = [];
  const { a, tick } = setup({ usedUp: false, codexLow: 20 }, { codex, quotas });
  a.observe([]);
  codex.windows[0].leftPercent = 0;
  quotas.push(usedUp('claude', 'five_hour', T0 + HOUR));
  tick(6000); a.observe([]);
  tick(9000); a.observe([]);
  assert.deepEqual(a.latest().events.map((e) => e.title), ['Codex 5 小时额度剩 0%']);
});

test('DeepSeek 余额用完提醒一次；第一次查到就是空的不提醒；充值后重新算', () => {
  const deepseek = { state: 'loading', balances: [] };
  const { a, tick } = setup({ dsLow: { on: false } }, { deepseek });
  a.observe([]);
  deepseek.balances = [{ currency: 'CNY', total: 0 }];
  tick(6000); a.observe([]);
  assert.deepEqual(kinds(a), []);
  deepseek.balances = [{ currency: 'CNY', total: 20 }];
  tick(6000); a.observe([]);
  deepseek.balances = [{ currency: 'CNY', total: 0.01 }];
  deepseek.available = false;
  tick(6000); a.observe([]);
  tick(6000); a.observe([]);
  assert.deepEqual(a.latest().events.map((e) => [e.title, e.body]), [['DeepSeek 余额用尽', '充值后才能继续用']]);
});

test('归档后再恢复：不会把早就结束、早就在等你的又响一遍', () => {
  const { a, tick } = setup();
  a.observe([s('a', 'running'), s('b', 'running')]);
  const done = s('a', 'finished', { turnEndedAt: 123 });
  const wait = s('b', 'waiting', { updatedAt: T0 });
  a.observe([done, wait]);
  assert.deepEqual(kinds(a), ['done', 'wait']);
  a.observe([]);                                  // 归档，从列表里消失
  tick(HOUR); a.observe([]);
  a.observe([{ ...done, status: 'idle' }, wait]); // 恢复
  assert.deepEqual(kinds(a), ['done', 'wait']);
  a.observe([{ ...done, status: 'running' }, wait]);
  a.observe([{ ...done, turnEndedAt: 456 }, wait]);   // 恢复后真的又跑完一轮，照常响
  assert.deepEqual(kinds(a), ['done', 'wait', 'done']);
});

test('Fire Ring 打开前就归档的，恢复后也不响', () => {
  const { a } = setup();
  a.observe([]);
  a.observe([s('x', 'finished', { updatedAt: T0 - HOUR }), s('y', 'waiting', { updatedAt: T0 - HOUR })]);
  assert.deepEqual(kinds(a), []);
});

test('额度用完停下的不响「完成」；出错停下的单独说一声', () => {
  const { a } = setup();
  a.observe([s('a', 'running'), s('b', 'running')]);
  a.observe([s('a', 'stopped', { stop: { at: T0, reason: 'limit', resetsAt: T0 + HOUR } }), s('b', 'stopped', { stop: { at: T0, reason: 'error', resetsAt: null } })]);
  assert.deepEqual(a.latest().events.map((e) => [e.kind, e.title]), [['stopped', 'Codex 出错停下了']]);
});

const free = (id) => ({ id, state: 'ok', windows: [{ kind: 'five_hour', leftPercent: 100, resetsAt: null, reset: true }] });
const halted = (id, at, resetsAt, extra = {}) => s(id, 'stopped', { stop: { at, reason: 'limit', resetsAt }, ...extra });

test('额度重置后提醒一次「恢复了」，点通知回到最近停下的任务', () => {
  const saved = [];
  const quotas = [usedUp('codex', 'five_hour', T0 + HOUR)];
  const { a, tick } = setup({}, { quotas, onWaitingReset: (w) => saved.push(w) });
  const sessions = [halted('a', T0 - 5000, T0 + HOUR), halted('b', T0 - 1000, T0 + HOUR)];
  a.observe(sessions);
  assert.deepEqual(saved, [{ codex: T0 + HOUR }]);
  tick(HOUR + 10_000); quotas[0] = free('codex'); a.observe(sessions);
  assert.deepEqual(kinds(a), []);             // 重置时间每次读到会差几十秒，晚一点再说
  tick(30_000); a.observe(sessions);
  tick(6000); a.observe(sessions);
  const [e, ...more] = a.latest().events;
  assert.deepEqual(more, []);
  assert.deepEqual([e.title, e.body, e.session], ['Codex 额度恢复了', '2 个任务可以接着跑，点一下回到最近的一个', 'b']);
  assert.deepEqual(saved.at(-1), {});
});

test('只停下一个任务时写出名字；没有停下的任务就说可以重新跑了', () => {
  for (const [list, body] of [[[halted('a', T0, T0 + HOUR)], '可以接着跑「任务 a」，点一下回到对话'], [[], '可以重新跑了']]) {
    const quotas = [usedUp('codex', 'five_hour', T0 + HOUR)];
    const { a, tick } = setup({}, { quotas });
    a.observe(list);
    tick(HOUR + 60_000); quotas[0] = free('codex'); a.observe(list);
    assert.deepEqual(a.latest().events.map((e) => e.body), [body]);
  }
});

test('重启后接着等重置；过了半天以上才打开的不再说', () => {
  for (const [late, expected] of [[HOUR, ['Codex 额度恢复了']], [13 * HOUR, []]]) {
    const { a, tick } = setup({}, { quotas: [free('codex')], waitingReset: { codex: T0 - late } });
    a.observe([]);
    assert.deepEqual(kinds(a), []);           // App 还没来取提醒，这时发会丢
    tick(6000); a.observe([]);
    assert.deepEqual(a.latest().events.map((e) => e.title), expected);
  }
});

test('已经接着跑了、还没到点就又能用、关了开关：都不说「恢复了」', () => {
  const run = (patch, wait, sessions) => {
    const quotas = [usedUp('codex', 'five_hour', T0 + HOUR)];
    const { a, tick } = setup(patch, { quotas });
    a.observe(sessions);
    tick(wait); quotas[0] = free('codex'); a.observe(sessions);
    tick(2 * HOUR); a.observe(sessions);
    return kinds(a);
  };
  assert.deepEqual(run({}, HOUR + 60_000, [s('a', 'running')]), []);
  assert.deepEqual(run({}, HOUR / 2, []), []);
  assert.deepEqual(run({ usedUp: false }, HOUR + 60_000, []), []);
});

test('5 小时和每周一起用尽：等每周也重置了才说恢复', () => {
  const five = usedUp('codex', 'five_hour', T0 + HOUR).windows[0];
  const week = usedUp('codex', 'weekly', T0 + 30 * HOUR).windows[0];
  const quotas = [{ id: 'codex', state: 'ok', windows: [five, week] }];
  const { a, tick } = setup({}, { quotas });
  a.observe([]);
  tick(2 * HOUR); quotas[0] = { id: 'codex', state: 'ok', windows: [week] }; a.observe([]);
  tick(6000); a.observe([]);
  assert.deepEqual(kinds(a), []);
  tick(29 * HOUR); quotas[0] = free('codex'); a.observe([]);
  assert.deepEqual(a.latest().events.map((e) => e.title), ['Codex 额度恢复了']);
});

test('Antigravity 两组模型各自用尽、各自恢复', () => {
  const agy = (gemini, other) => ({ id: 'antigravity', state: 'ok', source: 'cli', windows: [['gemini', 'Gemini 模型', gemini], ['3p', 'Claude 和 GPT 模型', other]].map(([group, groupName, left]) =>
    ({ kind: 'five_hour', group, groupName, groupShort: group, leftPercent: left, resetsAt: left < 100 ? T0 + HOUR : null, reset: false })) });
  const quotas = [agy(50, 100)];
  const { a, tick } = setup({}, { quotas });
  const step = (q, ms) => { quotas[0] = q; tick(ms); a.observe([]); tick(9000); a.observe([]); };
  a.observe([]);
  step(agy(0, 100), 6000);
  step(agy(0, 0), 6000);
  step(agy(100, 0), HOUR / 2);   // 提前重置了：是主动查到的，照样说
  step(agy(100, 100), HOUR);
  assert.deepEqual(a.latest().events.map((e) => e.title), [
    'Antigravity 的 Gemini 模型 5 小时额度用尽', 'Antigravity 的 Claude 和 GPT 模型 5 小时额度用尽',
    'Antigravity 的 Gemini 模型 额度恢复了', 'Antigravity 的 Claude 和 GPT 模型 额度恢复了']);
});

test('「恢复了」的通知带上「接着跑」：只有 Codex 有', () => {
  for (const [provider, value, expected] of [['codex', 'codex://threads/a', 'codex://threads/a?prompt=' + encodeURIComponent('继续')], ['claude', 'claude://code/continue?session=a', undefined]]) {
    const quotas = [usedUp(provider, 'five_hour', T0 + HOUR)];
    const { a, tick } = setup({}, { quotas });
    const list = [halted('a', T0, T0 + HOUR, { provider, open: { kind: 'url', value } })];
    a.observe(list);
    tick(HOUR + 60_000); quotas[0] = free(provider); a.observe(list);
    assert.equal(a.latest().events[0].resume, expected);
  }
});

const agyCli = (gemini, resetsAt) => ({ id: 'antigravity', state: 'ok', source: 'cli', windows: [['gemini', 'Gemini 模型', gemini], ['3p', 'Claude 和 GPT 模型', 100]].map(([group, groupName, left]) =>
  ({ kind: 'weekly', group, groupName, groupShort: group, leftPercent: left, resetsAt: left < 100 ? resetsAt : null, reset: false })) });
const agyNone = { id: 'antigravity', state: 'ok', source: 'local', windows: [] };
const agyLog = (resetsAt) => ({ id: 'antigravity', state: 'ok', source: 'log', windows: [{ kind: 'scoped', leftPercent: 0, resetsAt, reset: false }] });
const follow = (first) => {
  const quotas = [first];
  const { a, tick } = setup({}, { quotas });
  a.observe([]);
  return { titles: () => a.latest().events.map((e) => e.title), step: (q, ms) => { quotas[0] = q; tick(ms); a.observe([]); tick(9000); a.observe([]); } };
};

test('Antigravity 启动后第一次查到的「已用尽」是旧的，不提醒；重置后照样说', () => {
  const { step, titles } = follow(agyNone);
  step(agyCli(0, T0 + HOUR), 20_000);
  assert.deepEqual(titles(), []);
  step(agyCli(100), HOUR + 60_000);
  assert.deepEqual(titles(), ['Antigravity 的 Gemini 模型 额度恢复了']);
});

test('Antigravity 同一次用尽先从日志读到、再由命令行认出是哪组：只说一遍，恢复也只说一遍', () => {
  const { step, titles } = follow(agyNone);
  step(agyLog(T0 + HOUR), 6000);
  assert.equal(titles().length, 1);
  step(agyCli(0, T0 + HOUR + 30_000), 60_000);
  step(agyLog(T0 + HOUR), 60_000);       // 读数过期，又只剩日志
  step(agyCli(0, T0 + HOUR), 60_000);
  assert.equal(titles().length, 1);
  step(agyCli(100), HOUR);
  step(agyCli(100), 60_000);
  assert.deepEqual(titles().slice(1), ['Antigravity 的 Gemini 模型 额度恢复了']);
});

test('Antigravity 从日志读到用尽，重置之后命令行才第一次查到：恢复照样说', () => {
  const { step, titles } = follow(agyNone);
  step(agyLog(T0 + HOUR), 6000);
  step(agyCli(100), HOUR + 60_000);
  assert.deepEqual(titles(), ['Antigravity 有一项额度用尽', 'Antigravity 额度恢复了']);
});

test('Antigravity 的模型组用尽后命令行一直查不到：到点照样说恢复，只说一遍', () => {
  for (const between of [agyNone, agyLog(T0 + HOUR)]) {
    const { step, titles } = follow(agyCli(100));
    step(agyCli(0, T0 + HOUR), 6000);
    step(between, 60_000);
    assert.equal(titles().length, 1);
    step(agyNone, HOUR);
    step(agyNone, 60_000);
    step(agyCli(100), 60_000);
    assert.deepEqual(titles().slice(1), ['Antigravity 的 Gemini 模型 额度恢复了']);
  }
});

test('Antigravity 到点时日志里又有一次更晚的拒绝：先不说恢复，等那次过了再说', () => {
  const { step, titles } = follow(agyCli(100));
  step(agyCli(0, T0 + HOUR), 6000);
  step(agyLog(T0 + 3 * HOUR), HOUR);
  assert.equal(titles().some((x) => x.includes('恢复')), false);
  step(agyNone, 2 * HOUR);
  assert.equal(titles().filter((x) => x.includes('恢复')).length, 1);
});
