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

// 「等你」能留 8 天。每次打开 Fire Ring 都从头催的话，升级或重开后几天前的旧问题会一起连响三轮。
test('重开以后，早就在等的问题不从头再催一遍', () => {
  const { a, now, tick } = setup({ remind: 5 });
  const asked = now();
  const waits = (id, before) => s(id, 'waiting', { askedAt: asked - before });
  const list = [waits('三天前', 3 * 24 * 60 * 60_000), waits('七分钟前', 7 * 60_000), waits('刚才', 0)];
  a.observe(list);
  for (let i = 0; i < 10; i++) { tick(5 * 60_000); a.observe(list); }
  const reminded = (id) => a.latest().events.filter((e) => e.kind === 'remind' && e.session === id).length;
  assert.deepEqual(['三天前', '七分钟前', '刚才'].map(reminded), [0, MAX_REMINDERS - 1, MAX_REMINDERS]);
  // 从归档里恢复的旧问题也一样
  const back = waits('恢复的', 24 * 60 * 60_000);
  for (let i = 0; i < 5; i++) { a.observe([...list, back]); tick(5 * 60_000); }
  assert.equal(reminded('恢复的'), 0);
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

test('静音只关声音：通知照发，音量还记着；没有通知的那条就不用发了', () => {
  const { a, cfg } = setup({ muted: true, notify: { wait: true, done: false } });
  a.observe([s('a', 'running'), s('b', 'running')]);
  a.observe([s('a', 'waiting'), s('b', 'finished')]);
  assert.deepEqual(a.latest().events.map((e) => [e.kind, e.sound, e.notify]), [['wait', 'none', true]]);
  assert.equal(cfg.alerts.volume, 60);
  cfg.alerts.muted = false;
  a.observe([s('b', 'running')]);
  a.observe([s('b', 'finished')]);
  assert.equal(a.latest().events.at(-1).sound, 'fr-arp');
  assert.equal(normalizeAlerts().muted, false);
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

test('Antigravity 到点时日志里还有一次更晚的拒绝：写明是同一组就跟着那次等，否则各说各的', () => {
  for (const sameGroup of [true, false]) {
    const quotas = [agyCli(100)];
    const { a, tick } = setup({}, { quotas });
    const later = T0 + 3 * HOUR;
    const sessions = [s('x', 'stopped', { provider: 'antigravity', stop: { at: T0, reason: 'limit', resetsAt: later, scope: sameGroup ? 'gemini' : '3p' } })];
    const step = (q, ms) => { quotas[0] = q; tick(ms); a.observe(sessions); tick(9000); a.observe(sessions); };
    const recovered = () => a.latest().events.map((e) => e.title).filter((x) => x.includes('恢复'));
    a.observe(sessions);
    step(agyCli(0, T0 + HOUR), 6000);
    step(agyLog(later), HOUR + 60_000);
    assert.deepEqual(recovered(), sameGroup ? [] : ['Antigravity 的 Gemini 模型 额度恢复了']);
    step(agyNone, 2 * HOUR);
    assert.equal(recovered().length, sameGroup ? 1 : 2);
    assert.equal(a.latest().events.at(-1).session, 'x');
  }
});

test('Antigravity 两组模型分开数：各组只说自己停下的任务，看不出是哪组的不算', () => {
  const until = T0 + HOUR;
  const both = (g, c) => ({ ...agyCli(100), windows: [['gemini', 'Gemini 模型', g, until], ['3p', 'Claude 和 GPT 模型', c, T0 + 3 * HOUR]].map(([group, groupName, left, at]) =>
    ({ kind: 'weekly', group, groupName, groupShort: group, leftPercent: left, resetsAt: left < 100 ? at : null, reset: false })) });
  const quotas = [both(100, 100)];
  const { a, tick } = setup({}, { quotas });
  const stop = (id, resetsAt, scope) => s(id, 'stopped', { provider: 'antigravity', stop: { at: T0, reason: 'limit', resetsAt, scope } });
  const sessions = [stop('gemini-task', until, 'gemini'), stop('claude-task', T0 + 3 * HOUR, '3p'), stop('unsaid', until, null)];
  const step = (q, ms) => { quotas[0] = q; tick(ms); a.observe(sessions); tick(9000); a.observe(sessions); return a.latest().events.at(-1); };
  a.observe(sessions);
  assert.match(step(both(0, 100), 6000).body, /^1 个任务停下了/);
  step(both(0, 0), 6000);
  let last = step(both(100, 0), HOUR + 60_000);
  assert.deepEqual([last.title, last.session, last.resume ?? null], ['Antigravity 的 Gemini 模型 额度恢复了', 'gemini-task', null]);
  // Gemini 的任务还留在「待续」里，后恢复的另一组不再算它
  last = step(both(100, 100), 2 * HOUR);
  assert.deepEqual([last.title, last.session], ['Antigravity 的 Claude 和 GPT 模型 额度恢复了', 'claude-task']);
  assert.equal(last.body, '可以接着跑「任务 claude-task」，点一下回到对话');
});

// 一步一步走：读数、过多久、这时有哪些任务。返回到这时为止的「恢复」提醒。
const agyWalk = (sessions = []) => {
  const quotas = [agyCli(100)];
  const { a, tick } = setup({}, { quotas });
  a.observe(sessions);
  return (q, ms, now = sessions) => {
    quotas[0] = q; tick(ms); a.observe(now); tick(9000); a.observe(now);
    return a.latest().events.filter((e) => e.title.includes('恢复'));
  };
};
const agyStop = (id, at, resetsAt, scope) => s(id, 'stopped', { provider: 'antigravity', stop: { at, reason: 'limit', resetsAt, scope } });

test('Antigravity 读数还停在旧窗口，同组新任务又被拒绝、重置更晚：不提前说恢复', () => {
  const step = agyWalk();
  const old = (over) => ({ ...agyCli(over ? 100 : 0, T0 + HOUR), observedAt: T0 });
  step(old(false), 6000);
  const fresh = [agyStop('new', T0 + 50 * 60_000, T0 + 5 * HOUR, 'gemini')];
  step(old(false), 50 * 60_000, fresh);
  assert.deepEqual(step(old(true), 20 * 60_000, fresh), []);
  const [e, ...more] = step(old(true), 4 * HOUR, fresh);
  assert.deepEqual([e.title, e.session, more.length], ['Antigravity 的 Gemini 模型 额度恢复了', 'new', 0]);
});

test('Antigravity 两组只差 4 分钟重置、只剩后一组的日志：两组都说到', () => {
  const later = T0 + HOUR + 4 * 60_000;
  // 有任务写明后一组在等：各说各的
  const known = agyWalk([agyStop('c', T0, later, '3p')]);
  known(agyCli(0, T0 + HOUR), 6000);
  assert.deepEqual(known(agyLog(later), HOUR + 30_000).map((e) => e.title), ['Antigravity 的 Gemini 模型 额度恢复了']);
  const both = known(agyNone, 5 * 60_000);
  assert.deepEqual([both.length, both[1].title, both[1].session], [2, 'Antigravity 的 Claude 和 GPT 模型 额度恢复了', 'c']);
  // 看不出日志是哪一组：等它也过了，合起来说一次
  const unknown = agyWalk();
  unknown(agyCli(0, T0 + HOUR), 6000);
  assert.deepEqual(unknown(agyLog(later), HOUR + 30_000), []);
  assert.deepEqual(unknown(agyNone, 5 * 60_000).map((e) => e.title), ['Antigravity 额度恢复了']);
});

test('Antigravity 只有任务自己写着几点重置：到点也提醒；看不出是哪组的，点通知仍打开 Antigravity', () => {
  for (const scope of ['gemini', null]) {
    const step = agyWalk([agyStop('only', T0, T0 + HOUR, scope)]);
    assert.deepEqual(step(agyNone, 6000), []);
    const [e, ...more] = step(agyNone, HOUR + 60_000);
    assert.deepEqual([e.session, more.length], ['only', 0]);
  }
  const step = agyWalk([agyStop('unsaid', T0, T0 + HOUR, null)]);
  step(agyCli(0, T0 + HOUR), 6000);
  const [e, ...more] = step(agyCli(100), HOUR + 60_000);
  assert.deepEqual([e.title, e.session, e.body, more.length], ['Antigravity 的 Gemini 模型 额度恢复了', 'unsaid', '可以重新跑了', 0]);
});

test('Antigravity 读数停在旧窗口，新任务没写是哪组：也不提前说恢复', () => {
  const step = agyWalk();
  const old = (over) => ({ ...agyCli(over ? 100 : 0, T0 + HOUR), observedAt: T0 });
  step(old(false), 6000);
  const fresh = [agyStop('new', T0 + 50 * 60_000, T0 + 3 * HOUR, null)];
  step(old(false), 50 * 60_000, fresh);
  assert.deepEqual(step(old(true), 20 * 60_000, fresh), []);
  assert.deepEqual(step(old(true), 2 * HOUR, fresh).map((e) => [e.title, e.session]), [['Antigravity 额度恢复了', 'new']]);
});

test('Antigravity 日志先到、任务随后写明是同一组：只说一次', () => {
  const later = T0 + HOUR + 4 * 60_000;
  const step = agyWalk();
  step(agyCli(0, T0 + HOUR), 6000);
  step(agyLog(later), 60_000);
  const known = [agyStop('g', T0 + 60_000, later, 'gemini')];
  step(agyLog(later), 60_000, known);
  assert.deepEqual(step(agyNone, HOUR + 10 * 60_000, known).map((e) => [e.title, e.session]), [['Antigravity 的 Gemini 模型 额度恢复了', 'g']]);
});

test('Antigravity 较新的读数只有另一组：这一组任务自己写的重置时间照样算', () => {
  const only3p = { ...agyCli(100), observedAt: T0 + 30 * 60_000 };
  only3p.windows = only3p.windows.filter((w) => w.group === '3p');
  const step = agyWalk([agyStop('g', T0, T0 + HOUR, 'gemini')]);
  step(only3p, 6000);
  assert.deepEqual(step(only3p, HOUR + 60_000).map((e) => e.session), ['g']);
});

// 三轮审查都在这里找到漏洞，所以随机走几千遍：两组额度先后用尽、数据时有时无。
test('Antigravity 随机演练：不提前说恢复、不重复、不漏报', () => {
  const MIN = 60_000;
  for (let seed = 1; seed <= 3000; seed++) {
    let x = seed * 7919;
    const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
    const pickOf = (list) => list[Math.floor(rnd() * list.length)];
    // 每组被拒绝一到两次；第二次在第一次重置前后，重置更晚
    const refusals = [];
    for (const scope of rnd() < 0.5 ? ['gemini'] : ['gemini', '3p']) {
      let at = Math.round((1 + rnd() * 20) * MIN);
      let until = at + Math.round((30 + rnd() * 90) * MIN);
      refusals.push({ scope, at, until, said: rnd() < 0.8 });
      if (rnd() < 0.5) {
        at = until + Math.round((rnd() * 20 - 10) * MIN);
        until = Math.max(until, at) + Math.round((20 + rnd() * 90) * MIN);
        refusals.push({ scope, at, until, said: rnd() < 0.8 });
      }
    }
    // 两组恰好同一分钟重置、其中一个又没写明的，本机没法分清。
    if (refusals.some((r) => !r.said && refusals.some((o) => o.scope !== r.scope && Math.abs(o.until - r.until) < 1.5 * MIN))) continue;
    const limitedUntil = (scope, t) => Math.max(0, ...refusals.filter((r) => r.scope === scope && r.at <= t && r.until > t).map((r) => r.until));
    const quotas = [agyCli(100)];
    let writes = 0;
    const { a, tick } = setup({}, { quotas, onWaitingReset: () => { writes += 1; } });
    a.observe([]);
    let t = 0;
    let reading = null;   // 命令行上一次查到的：{ at, groups, until }
    let mode = pickOf(['cli', 'stale', 'none']);
    const end = Math.max(...refusals.map((r) => r.until)) + 20 * MIN;
    const said = [];
    let seen = a.latest().seq;
    while (t < end) {
      t += 30_000; tick(30_000);
      if (rnd() < 0.02) mode = pickOf(['cli', 'stale', 'none']);
      if (mode === 'cli' && (!reading || t - reading.at >= 10 * MIN)) {
        reading = { at: t, groups: rnd() < 0.8 ? ['gemini', '3p'] : [pickOf(['gemini', '3p'])], until: { gemini: limitedUntil('gemini', t), '3p': limitedUntil('3p', t) } };
      }
      const logged = Math.max(0, ...refusals.filter((r) => r.at <= t && r.until > t).map((r) => r.until));
      const sessions = refusals.map((r, i) => [r, i]).filter(([r]) => r.at <= t)
        .map(([r, i]) => agyStop('task' + i, T0 + r.at, T0 + r.until, r.said ? r.scope : null));
      if (mode !== 'none' && reading) {
        quotas[0] = { id: 'antigravity', state: 'ok', source: 'cli', observedAt: T0 + reading.at, windows: reading.groups.map((group) => {
          const out = reading.until[group] > t;
          return { kind: 'five_hour', group, groupName: group, groupShort: group, leftPercent: out ? 0 : 100, resetsAt: out ? T0 + reading.until[group] : null, reset: !out };
        }) };
      } else quotas[0] = logged ? agyLog(T0 + logged) : agyNone;
      a.observe(sessions);
      for (const e of a.latest().events.filter((event) => event.seq > seen)) {
        if (!e.title.includes('恢复')) continue;
        const where = '种子 ' + seed + '，第 ' + t / MIN + ' 分钟「' + e.title + '」 ' + JSON.stringify(refusals.map((r) => ({ ...r, at: r.at / MIN, until: r.until / MIN })));
        const scope = /Gemini|gemini/.test(e.title) ? 'gemini' : /3p|Claude/.test(e.title) ? '3p' : null;
        for (const g of scope ? [scope] : e.title.includes('有一项') ? [] : ['gemini', '3p']) assert.ok(limitedUntil(g, t) <= t + 1.5 * MIN, '说早了：' + where);
        if (e.session) assert.ok(refusals[Number(e.session.slice(4))].until <= t + 1.5 * MIN || !scope, '任务还不能跑：' + where);
        said.push({ t, scope, where });
      }
      seen = a.latest().seq;
    }
    const log = '种子 ' + seed + ' ' + JSON.stringify({ refusals: refusals.map((r) => ({ ...r, at: r.at / MIN, until: r.until / MIN })), said: said.map((e) => [e.t / MIN, e.scope]) });
    assert.ok(said.length <= refusals.length, '重复：' + log);
    assert.ok(writes <= 8 * refusals.length, '反复改写状态 ' + writes + ' 次：' + log);
    for (const scope of new Set(refusals.map((r) => r.scope))) {
      // 没写明是哪组的，两次混在一起时本机分不清，只要求不早报、不重复。
      if (refusals.some((r) => r.scope === scope && !r.said)) continue;
      const last = Math.max(...refusals.filter((r) => r.scope === scope).map((r) => r.until));
      assert.ok(said.some((e) => e.t >= last - 1.5 * MIN && (e.scope === scope || !e.scope)), '漏了 ' + scope + '：' + log);
    }
  }
});
