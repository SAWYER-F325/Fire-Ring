import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-tasks-'));
process.env.FIRE_RING_DATA_DIR = dataDir;
process.env.FIRE_RING_REFRESH_MS = '800';

const { createTasks, parseTaskText, TASKS_FILE } = await import('../src/tasks.mjs');
const { createAlerts } = await import('../src/alerts.mjs');
const { normalizeAlerts, normalizeTaskPrefs, readConfig, reloadConfig, writeConfig } = await import('../src/config.mjs');

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const MINUTE = 60_000;
const at = (hour, minute = 0, day = 8) => new Date(2026, 11, day, hour, minute).getTime();
const START = at(13);
const readFile = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function setup({ start = START, settings } = {}) {
  const dir = fs.mkdtempSync(path.join(dataDir, 'store-'));
  const file = path.join(dir, 'tasks.json');
  const prefs = normalizeTaskPrefs(settings);
  let now = start;
  let paused = 0;
  const open = () => createTasks({ now: () => now, file, prefs: () => prefs, pausedUntil: () => paused });
  return {
    tasks: open(), open, file, prefs, now: () => now,
    advance: (ms) => { now += ms; },
    pause: (until) => { paused = until; },
    stored: () => readFile(file),
  };
}

test('识别本地钟点、明天和今晚，保留任务文字', () => {
  const examples = [
    ['15:00 写周报', at(15)],
    ['15：30 写周报', at(15, 30)],
    ['3点 写周报', at(15)],
    ['3点半 写周报', at(15, 30)],
    ['3点15 写周报', at(15, 15)],
    ['3点15分 写周报', at(15, 15)],
    ['下午3点 写周报', at(15)],
    ['晚上8点 写周报', at(20)],
    ['上午10点 写周报', at(10, 0, 9)],
    ['中午12点 写周报', at(12, 0, 9)],
    ['早上9点 写周报', at(9, 0, 9)],
    ['今晚8点 写周报', at(20)],
    ['明天3点 写周报', at(15, 0, 9)],
    ['明早 写周报', at(9, 0, 9)],
    ['明天上午 写周报', at(9, 0, 9)],
    ['明天下午 写周报', at(14, 0, 9)],
    ['今晚 写周报', at(20)],
    ['  写周报  15:30之前  交给客户  ', at(15, 30), '写周报  15:30之前  交给客户'],
    ['明早9点开会', at(9, 0, 9), '开会'],
    ['明早 9点开会', at(9, 0, 9), '开会'],
    ['明晚 8点 写周报', at(20, 0, 9)],
    ['今晚 8点 写周报', at(20)],
    ['明天 3点 写周报', at(15, 0, 9)],
    ['明天下午 3点 写周报', at(15, 0, 9)],
    ['明晚八点 写周报', at(20, 0, 9)],
    ['后天上午10点 写周报', at(10, 0, 10)],
    ['下午两点半 写周报', at(14, 30)],
    ['明天下午三点一刻 写周报', at(15, 15, 9)],
    ['晚上十点半 写周报', at(22, 30)],
    ['中午1点 写周报', at(13)],
    ['两点 写周报', at(14)],
    ['一点半 写周报', at(13, 30)],
    ['3点钟 写周报', at(15)],
    ['明晚 写周报', at(20, 0, 9)],
    ['开会改到3点', at(15), '开会改到3点'],
    ['约了 3点开会', at(15), '约了 3点开会'],
    ['3点前把报价单发给客户', at(15), '把报价单发给客户'],
    ['下午3点前台集合', at(15), '前台集合'],
    ['3点', at(15), '3点'],
  ];
  for (const [input, dueAt, text = '写周报'] of examples) {
    assert.deepEqual(parseTaskText(input, START), { text, dueAt }, input);
  }
  assert.deepEqual(parseTaskText('15:00 写周报', at(16)), { text: '写周报', dueAt: at(15, 0, 9) });
  // 没说上午下午的一点到七点按下午算：今天 15:00 过了就是明天 15:00。
  assert.deepEqual(parseTaskText('3点 写周报', at(16)), { text: '写周报', dueAt: at(15, 0, 9) });
  assert.deepEqual(parseTaskText('3点 写周报', at(2)), { text: '写周报', dueAt: at(15) });
  // 八点到十二点：今天这个钟点过了，先看晚上，再到明天。
  assert.deepEqual(parseTaskText('9点 开会', at(13)), { text: '开会', dueAt: at(21) });
  assert.deepEqual(parseTaskText('9点 开会', at(22)), { text: '开会', dueAt: at(9, 0, 9) });
  assert.deepEqual(parseTaskText('今晚 写周报', at(21)), { text: '写周报', dueAt: at(20) });
  // 夹在句子中间的光秃秃「N点」多半是数量，不当钟点。
  for (const input of ['买3个苹果', '  写周报  ', '25:30 写周报', '3点60分 写周报', '整理3点修改意见', '有一点问题', '快一点做完', '明天 写周报']) {
    assert.deepEqual(parseTaskText(input, START), { text: input.trim(), dueAt: null });
  }
});

test('识别阿拉伯和中文数字的相对时间', () => {
  const examples = [
    ['半小时后', 30], ['20分钟后', 20], ['两个小时后', 120], ['两分钟后', 2], ['1小时后', 60], ['一个半小时后', 90], ['2个小时后', 120],
    ...['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'].map((n, i) => [n + '分钟后', i + 1]),
    ['十五分钟后', 15], ['二十分钟后', 20], ['三十分钟后', 30], ['四十分钟后', 40], ['五十分钟后', 50],
  ];
  for (const [input, minutes] of examples) {
    assert.deepEqual(parseTaskText(input + ' 看一下部署', START), { text: '看一下部署', dueAt: START + minutes * MINUTE }, input);
  }
});

test('任务设置校验字段范围和默认值，写入时浅合并', () => {
  const defaults = { on: true, every: 30, from: 540, to: 1320, sound: 'fr-kalimba', notify: false };
  assert.deepEqual(normalizeTaskPrefs(), defaults);
  assert.deepEqual(normalizeTaskPrefs({ on: 0, every: 20, from: -1, to: 1440, sound: 'other', notify: 'yes' }), defaults);
  const custom = { on: false, every: 0, from: 1439, to: 0, sound: 'none', notify: true };
  assert.deepEqual(normalizeTaskPrefs(custom), custom);
  assert.deepEqual(writeConfig({ tasks: custom }).tasks, custom);
  assert.deepEqual(writeConfig({ tasks: { sound: 'mac-Glass' } }).tasks, { ...custom, sound: 'mac-Glass' });
  reloadConfig();
  assert.deepEqual(readConfig().tasks, { ...custom, sound: 'mac-Glass' });
});

test('同一时间只有一件正在做，切换或放下会更新时刻', () => {
  const { tasks, advance, now } = setup();
  const first = tasks.add('  写周报  ', { focus: true });
  assert.deepEqual(first, {
    id: first.id, text: '写周报', createdAt: START, doneAt: null, focus: true, focusSince: START,
    putDownAt: START, dueAt: null, every: null, snoozeUntil: 0, mutedToday: false, quiet: false,
  });
  assert.match(first.id, /^[0-9a-f-]{36}$/);
  advance(MINUTE);
  const second = tasks.add('核对报价', { focus: true });
  let [a, b] = tasks.view().tasks;
  assert.deepEqual(a, { ...first, focus: false, focusSince: null, putDownAt: now() });
  assert.deepEqual(b, second);

  advance(MINUTE);
  assert.equal(tasks.focus(first.id), true);
  [a, b] = tasks.view().tasks;
  assert.equal(a.focus, true);
  assert.equal(a.focusSince, now());
  assert.deepEqual(b, { ...second, focus: false, focusSince: null, putDownAt: now() });
  advance(MINUTE);
  assert.equal(tasks.focus(first.id), true);
  assert.deepEqual(tasks.view().tasks, [a, b]);
  assert.equal(tasks.focus(''), true);
  assert.deepEqual(tasks.view().tasks[0], { ...a, focus: false, focusSince: null, putDownAt: now() });
});

test('新增和编辑会裁剪文字，编辑文字本身不会重新识别时间', () => {
  const { tasks, now, stored } = setup();
  assert.equal(tasks.add('  '), null);
  const task = tasks.add(' ' + '表'.repeat(210) + ' 3点 ');
  assert.equal(task.text, '表'.repeat(200));
  assert.equal(task.dueAt, at(15));
  assert.equal(tasks.update(task.id, { text: '  4点 说一声  ', every: 15 }), true);
  assert.equal(tasks.update(task.id, { text: ' ', every: 12 }), true);
  assert.equal(tasks.view().tasks[0].text, '4点 说一声');
  assert.equal(tasks.view().tasks[0].every, 15);
  assert.equal(tasks.view().tasks[0].dueAt, at(15));
  tasks.update(task.id, { dueAt: now() });
  tasks.tick();
  tasks.snooze([task.id], 10);
  tasks.muteToday([task.id]);
  assert.equal(tasks.update(task.id, { dueAt: null, every: null }), true);
  const [entry] = stored().tasks;
  assert.equal(entry.lastRemindedAt, null);
  assert.equal(entry.ignored, 0);
  assert.equal(entry.snoozeUntil, 0);
  assert.equal(entry.mutedDay, '2026-12-08', '取消定时不解除今天的「不再提醒」');
  assert.equal(entry.dueAt, null);
  assert.equal(entry.every, null);
});

test('定了时间就解除今天的「不再提醒」，取消定时不会把放着的事又催起来', () => {
  const { tasks, advance, stored } = setup();
  const timed = tasks.add('15点 交报价');
  tasks.muteToday([timed.id]);
  // 重新选回原来的 15:00，也要算数。
  assert.equal(tasks.update(timed.id, { dueAt: at(15) }), true);
  assert.equal(stored().tasks[0].mutedDay, null);
  advance(at(15) - START);
  assert.deepEqual(tasks.tick().ids, [timed.id]);

  const later = setup();
  const idle = later.tasks.add('明天9点 整理发票');
  later.advance(40 * MINUTE);
  later.tasks.muteToday([idle.id]);
  later.tasks.update(idle.id, { dueAt: null });
  later.advance(10 * MINUTE);
  assert.equal(later.tasks.tick(), null, '今天已经说了不再提醒，取消定时后也不能按间隔催');
});

test('间隔提醒到满 30 分钟才发，正在做的跳过，每五秒最多计算一次', () => {
  const { tasks, advance } = setup();
  const dropped = tasks.add('写周报');
  tasks.add('正在做的事', { focus: true });
  assert.equal(tasks.tick(), null);
  advance(30 * MINUTE - 5_000);
  assert.equal(tasks.tick(), null);
  advance(4_999);
  assert.equal(tasks.tick(), null);
  advance(1);
  assert.deepEqual(tasks.tick(), { seq: 1, at: at(13, 30), ids: [dropped.id] });
  tasks.add('13:30 现在到点');
  assert.equal(tasks.tick(), null);
  advance(4_999);
  assert.equal(tasks.tick(), null);
  advance(1);
  assert.equal(tasks.tick().seq, 2);
});

test('稍后提醒、今天静音和批量操作', () => {
  const { tasks, advance, now, stored } = setup();
  const a = tasks.add('写周报');
  const b = tasks.add('核对报价');
  assert.equal(tasks.snooze([a.id, 'missing'], 45), false);
  assert.equal(tasks.view().tasks[0].snoozeUntil, 0);
  assert.equal(tasks.snooze([a.id], 45), true);
  assert.equal(tasks.muteToday([b.id]), true);
  assert.equal(stored().tasks[1].mutedDay, '2026-12-08');
  assert.equal(tasks.view().tasks[1].mutedToday, true);
  // 「45 分钟后再说」：到 13:45 准时提醒一次，之后回到每 30 分钟。
  advance(30 * MINUTE);
  assert.equal(tasks.tick(), null);
  advance(15 * MINUTE);
  assert.deepEqual(tasks.tick(), { seq: 1, at: now(), ids: [a.id] });
  advance(25 * MINUTE);
  assert.equal(tasks.tick(), null);
  advance(5 * MINUTE);
  assert.deepEqual(tasks.tick(), { seq: 2, at: now(), ids: [a.id] });
  advance(at(9, 0, 9) - now());
  assert.equal(tasks.view().tasks[1].mutedToday, false);
  assert.deepEqual(tasks.tick().ids, [a.id, b.id]);
});

test('间隔提醒限于设置时段，显式时间越过时段和零间隔', () => {
  const { tasks, advance } = setup({ start: at(22, 1) });
  tasks.add('写周报');
  const due = tasks.add('23:00 核对报价');
  tasks.update(due.id, { every: 0 });
  advance(30 * MINUTE);
  assert.equal(tasks.tick(), null);
  advance(29 * MINUTE);
  assert.deepEqual(tasks.tick().ids, [due.id]);
  advance(30 * MINUTE);
  assert.equal(tasks.tick(), null);
});

test('间隔时段支持跨午夜，也支持起止相同表示全天', () => {
  const crossed = setup({ start: at(23, 40), settings: { from: 1320, to: 120 } });
  const first = crossed.tasks.add('跨午夜');
  crossed.advance(30 * MINUTE);
  assert.deepEqual(crossed.tasks.tick().ids, [first.id]);
  const second = crossed.tasks.add('时段外');
  crossed.advance(150 * MINUTE);
  assert.equal(crossed.tasks.tick(), null);
  crossed.advance(at(22, 0, 9) - crossed.now());
  assert.deepEqual(crossed.tasks.tick().ids, [first.id, second.id]);

  const allDay = setup({ start: at(2), settings: { from: 500, to: 500 } });
  const task = allDay.tasks.add('全天');
  allDay.advance(30 * MINUTE);
  assert.deepEqual(allDay.tasks.tick().ids, [task.id]);
});

test('相差两分钟的到点提醒提前合并，重启后原定时刻也不重发', () => {
  const { tasks, open, advance, stored } = setup({ settings: { every: 0 } });
  const later = tasks.add('13:32 写周报');
  advance(MINUTE);
  const earlier = tasks.add('13:30 核对报价');
  advance(29 * MINUTE);
  assert.deepEqual(tasks.tick(), { seq: 1, at: at(13, 30), ids: [earlier.id, later.id] });
  assert.deepEqual(stored().tasks.map((task) => [task.lastRemindedAt, task.ignored]), [[at(13, 30), 1], [at(13, 30), 1]]);
  const reopened = open();
  advance(2 * MINUTE);
  assert.equal(reopened.tick(), null);
});

test('相差十分钟的到点提醒分别发，间隔快到的也会合并', () => {
  const { tasks, advance } = setup();
  const first = tasks.add('13:30 核对报价');
  const second = tasks.add('13:40 写周报');
  advance(2 * MINUTE);
  const interval = tasks.add('联系客户');
  advance(28 * MINUTE);
  assert.deepEqual(tasks.tick().ids, [first.id, interval.id]);
  advance(10 * MINUTE);
  assert.deepEqual(tasks.tick().ids, [second.id]);
});

test('提前合并只包含在接下来三分钟内满足时段条件的任务', () => {
  const opening = setup({ start: at(8, 10) });
  const interval = opening.tasks.add('开窗后提醒');
  const due = opening.tasks.add('08:58 定时提醒');
  opening.advance(48 * MINUTE);
  assert.deepEqual(opening.tasks.tick().ids, [due.id, interval.id]);

  const closing = setup({ start: at(21, 32) });
  closing.tasks.add('间隔提醒');
  const leaving = closing.tasks.add('21:59 定时提醒');
  closing.advance(27 * MINUTE);
  assert.deepEqual(closing.tasks.tick().ids, [leaving.id]);
});

test('三次没理后进入安静状态，查看、切入和稍后提醒都可恢复', () => {
  for (const action of ['touch', 'focus', 'snooze', 'muteToday']) {
    const { tasks, advance, stored } = setup();
    const { id } = tasks.add('写周报');
    for (let i = 1; i <= 3; i += 1) {
      advance(30 * MINUTE);
      assert.equal(tasks.tick().seq, i);
    }
    assert.equal(tasks.view().quiet, 1);
    assert.equal(tasks.view().tasks[0].quiet, true);
    advance(30 * MINUTE);
    assert.equal(tasks.tick(), null);
    const before = stored().tasks[0];
    if (action === 'focus') assert.equal(tasks.focus(id), true);
    else assert.equal(tasks[action]([id], 15), true);
    assert.equal(tasks.view().quiet, 0);
    assert.equal(tasks.view().tasks[0].quiet, false);
    assert.equal(stored().tasks[0].ignored, 0);
    if (action === 'touch') assert.deepEqual(stored().tasks[0], { ...before, ignored: 0 });
  }
});

test('切入时清除暂缓和当天静音，暂停和关闭功能不消耗提醒次数', () => {
  const { tasks, advance, prefs, now, pause, stored } = setup();
  const { id } = tasks.add('写周报');
  tasks.snooze([id], 5);
  tasks.muteToday([id]);
  tasks.focus(id);
  assert.equal(tasks.view().tasks[0].snoozeUntil, 0);
  assert.equal(tasks.view().tasks[0].mutedToday, false);
  tasks.focus(null);

  pause(now() + 60 * MINUTE);
  advance(30 * MINUTE);
  assert.equal(tasks.tick(), null);
  assert.equal(stored().tasks[0].ignored, 0);
  advance(30 * MINUTE);
  prefs.on = false;
  assert.equal(tasks.tick(), null);
  assert.equal(tasks.view().on, false);
  assert.equal(stored().tasks[0].ignored, 0);
  assert.equal(stored().tasks[0].lastRemindedAt, null);
  prefs.on = true;
  advance(5_000);
  assert.deepEqual(tasks.tick().ids, [id]);
});

test('休眠五小时后只补发一条合并提醒，按放下时刻排序', () => {
  const { tasks, advance, now, stored } = setup();
  const oldest = tasks.add('写周报');
  advance(2 * MINUTE);
  const newer = tasks.add('发送报价单');
  advance(2 * MINUTE);
  const due = tasks.add('17:00 到点的事');
  assert.equal(tasks.tick(), null);
  advance(5 * 60 * MINUTE);
  assert.deepEqual(tasks.tick(), { seq: 1, at: now(), ids: [due.id, oldest.id, newer.id] });
  advance(5_000);
  assert.equal(tasks.tick(), null);
  assert.deepEqual(stored().tasks.map((task) => task.ignored), [1, 1, 1]);
});

test('有显式时间的任务到点前跳过间隔，提醒后跟随自己的间隔', () => {
  const { tasks, advance } = setup();
  const due = tasks.add('14:00 写周报');
  tasks.update(due.id, { every: 15 });
  advance(59 * MINUTE);
  assert.equal(tasks.tick(), null);
  advance(MINUTE);
  assert.deepEqual(tasks.tick().ids, [due.id]);
  advance(14 * MINUTE);
  assert.equal(tasks.tick(), null);
  advance(MINUTE);
  assert.deepEqual(tasks.tick().ids, [due.id]);
  tasks.update(due.id, { every: 0 });
  advance(30 * MINUTE);
  assert.equal(tasks.tick(), null);
});

test('完成计入当天，可在两分钟边界撤销，七天后下次写盘清理', () => {
  const { tasks, advance, stored } = setup();
  const { id } = tasks.add('写周报', { focus: true });
  assert.equal(tasks.done(id), true);
  assert.equal(tasks.view().doneToday, 1);
  assert.equal(tasks.view().tasks[0].focus, false);
  advance(2 * MINUTE);
  assert.equal(tasks.undo(id), true);
  assert.equal(tasks.view().tasks[0].focus, false);
  assert.equal(tasks.view().doneToday, 0);

  tasks.done(id);
  advance(2 * MINUTE + 1);
  assert.equal(tasks.undo(id), false);
  assert.equal(tasks.view().doneToday, 1);
  assert.deepEqual(tasks.view().tasks, []);
  advance(7 * 24 * 60 * MINUTE);
  assert.equal(tasks.view().doneToday, 0);
  assert.ok(stored().tasks.some((task) => task.id === id));
  const next = tasks.add('新任务');
  assert.deepEqual(stored().tasks.map((task) => task.id), [next.id]);
  assert.equal(tasks.remove(next.id), true);
  assert.equal(tasks.remove('missing'), false);
});

test('原子写盘失败保留原列表，重启恢复任务、提醒和序号，损坏文件以空列表启动', (t) => {
  const { tasks, open, file, advance, now } = setup();
  const a = tasks.add('写周报');
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('rename test'); });
  assert.throws(() => tasks.add('未写入'), /rename test/);
  rename.mock.restore();
  assert.deepEqual(tasks.view().tasks, [a]);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['tasks.json']);

  advance(30 * MINUTE);
  assert.deepEqual(tasks.tick(), { seq: 1, at: now(), ids: [a.id] });
  const reopened = open();
  assert.deepEqual(reopened.view(), tasks.view());
  advance(30 * MINUTE);
  assert.deepEqual(reopened.tick(), { seq: 2, at: now(), ids: [a.id] });
  // 读不懂的条目跳过，其余照常读。
  const kept = readFile(file);
  fs.writeFileSync(file, JSON.stringify({ ...kept, tasks: [{}, ...kept.tasks] }));
  assert.deepEqual(open().view().tasks.map((task) => task.id), [a.id]);
  for (const invalid of ['null', '{"version":1,"tasks":"x"}']) {
    fs.writeFileSync(file, invalid);
    assert.deepEqual(open().view(), { on: true, doneToday: 0, quiet: 0, alert: null, tasks: [] });
  }
  // 整个文件读不出来：改名留着，不被下一次写盘盖掉。
  fs.writeFileSync(file, '{"version":');
  assert.deepEqual(open().view().tasks, []);
  assert.ok(fs.readdirSync(path.dirname(file)).some((name) => name.startsWith('tasks.json.broken-')));
});

test('正在做的事不按间隔催，写明的时间到了照样提醒', () => {
  const { tasks, advance, now } = setup();
  const doing = tasks.add('13:20 发报价', { focus: true });
  assert.equal(tasks.view().tasks[0].focus, true);
  advance(20 * MINUTE);
  assert.deepEqual(tasks.tick(), { seq: 1, at: now(), ids: [doing.id] });
  advance(60 * MINUTE);
  assert.equal(tasks.tick(), null);
});

test('间隔设成不提醒时，「再说」到点也会提醒一次', () => {
  const { tasks, advance, now } = setup({ settings: { every: 0 } });
  const due = tasks.add('13:10 核对报价');
  advance(10 * MINUTE);
  assert.deepEqual(tasks.tick().ids, [due.id]);
  assert.equal(tasks.snooze([due.id], 30), true);
  advance(29 * MINUTE);
  assert.equal(tasks.tick(), null);
  advance(MINUTE);
  assert.deepEqual(tasks.tick(), { seq: 2, at: now(), ids: [due.id] });
  advance(2 * 60 * MINUTE);
  assert.equal(tasks.tick(), null);
});

test('文件里有读不懂的内容先备份原文件，备份不了就不写入', (t) => {
  const { tasks, open, file } = setup();
  const a = tasks.add('写周报');
  const backups = () => fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith('tasks.json.broken-'));
  const good = readFile(file);
  for (const content of ['{"version":1,"tasks":"x"}', JSON.stringify({ ...good, tasks: [{ id: '<b>', text: 'x' }, ...good.tasks] })]) {
    for (const name of backups()) fs.rmSync(path.join(path.dirname(file), name));
    fs.writeFileSync(file, content);
    const reopened = open();
    assert.equal(backups().length, 1, content);
    assert.equal(fs.readFileSync(path.join(path.dirname(file), backups()[0]), 'utf8'), content);
    reopened.add('新的一件');
  }
  // 第二次读到的是原来那份加一条坏条目：好的照留，再加一件。
  assert.deepEqual(open().view().tasks.map((task) => task.text), [a.text, '新的一件']);

  fs.writeFileSync(file, '{"version":1,"tasks":"x"}');
  const copy = t.mock.method(fs, 'copyFileSync', () => { throw new Error('disk full'); });
  const frozen = open();
  copy.mock.restore();
  assert.throws(() => frozen.add('不能盖掉原文件'), /备份不了/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"version":1,"tasks":"x"}');
});

test('任务提醒发出单件和多件内容，遵守隐私、刘海开关、音量和暂停', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const config = { alerts: normalizeAlerts({ volume: 35 }), tasks: normalizeTaskPrefs() };
  const alerts = createAlerts({ now: () => START, config: () => config });
  const a = { id: 'a', text: '写周报', dueAt: null };
  const b = { id: 'b', text: '核对报价', dueAt: START };
  const byId = new Map([[a.id, a], [b.id, b]]);
  const emit = (ids, islandEnabled = true) => alerts.tasks({ ids, at: START }, byId, { islandEnabled });
  emit(['a']);
  emit(['b']);
  emit(['b', 'a']);
  const [regular, due, many] = alerts.latest().events;
  assert.deepEqual(regular, {
    at: START, seq: 1, kind: 'task', session: null, sound: 'fr-kalimba', volume: 35,
    notify: false, title: '还有 1 件事放着没做完', body: '写周报', tasks: ['a'],
  });
  assert.equal(due.title, '到点了：核对报价');
  assert.equal(due.body, '核对报价');
  assert.equal(many.title, '还有 2 件事放着没做完');
  assert.equal(many.body, '核对报价 等 2 件');
  assert.deepEqual(many.tasks, ['b', 'a']);

  config.alerts.notify.title = false;
  config.tasks.sound = 'none';
  emit(['a'], false);
  const privateAlert = alerts.latest().events.at(-1);
  assert.equal(privateAlert.notify, true);
  assert.equal(privateAlert.title, '有事放着没做完');
  assert.equal(privateAlert.body, '点一下看看');
  assert.equal(privateAlert.sound, 'none');

  config.tasks.notify = true;
  config.tasks.sound = 'fr-kalimba';
  config.alerts.volume = 0;
  emit(['a']);
  assert.equal(alerts.latest().events.at(-1).notify, true);
  assert.equal(alerts.latest().events.at(-1).sound, 'none');
  config.alerts.pausedUntil = START + MINUTE;
  emit(['b'], false);
  assert.equal(alerts.latest().seq, 5);
  assert.equal(log.mock.callCount(), 5);
  for (const { arguments: args } of log.mock.calls) {
    assert.match(args.join(' '), / task /);
    assert.doesNotMatch(args.join(' '), /核对报价|写周报/);
  }
});

test('HTTP 任务接口校验参数，修改后唤醒长轮询并联动任务提醒', async (t) => {
  writeConfig({ proxy: { mode: 'off' }, updates: { autoCheck: false }, tasks: normalizeTaskPrefs() });
  const { startStateServer } = await import('../src/http.mjs');
  let now = START;
  t.mock.method(Date, 'now', () => now);
  const listen = t.mock.method(http.Server.prototype, 'listen', function () { return this; });
  const timers = t.mock.method(globalThis, 'setInterval', () => ({ unref() {} }));
  const log = t.mock.method(console, 'log', () => {});
  const server = startStateServer(47821);
  const refresh = timers.mock.calls.find(({ arguments: args }) => args[1] === 800).arguments[0];
  listen.mock.restore();
  timers.mock.restore();

  // 令牌在后台占到端口之后才写出去。
  assert.ok(!fs.existsSync(TASKS_FILE.replace(/tasks\.json$/, 'token')));
  server.emit('listening');
  const TOKEN = fs.readFileSync(TASKS_FILE.replace(/tasks\.json$/, 'token'), 'utf8').trim();
  const PLUGIN_TOKEN = fs.readFileSync(TASKS_FILE.replace(/tasks\.json$/, 'plugin-token'), 'utf8').trim();
  if (process.platform !== 'win32') {   // Windows has no such bits
    assert.equal(fs.statSync(TASKS_FILE.replace(/tasks\.json$/, 'token')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(TASKS_FILE)).mode & 0o777, 0o700);
  }
  function call(url, { method = 'POST', body, origin, token = TOKEN } = {}) {
    return new Promise((resolve) => {
      const req = Object.assign(new EventEmitter(), {
        url, method, headers: { host: '127.0.0.1:47821', ...(origin && { origin }), ...(token && { 'x-bridge-token': token }) },
      });
      const res = Object.assign(new EventEmitter(), {
        headers: {}, statusCode: 200,
        setHeader(key, value) { this.headers[key] = value; },
        writeHead(status, headers) {
          this.statusCode = status;
          Object.assign(this.headers, headers);
          return this;
        },
        end(data) { resolve({ status: this.statusCode, body: data ? JSON.parse(data) : null, headers: this.headers }); },
      });
      server.emit('request', req, res);
      if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  }

  const get = (url) => call(url, { method: 'GET' });
  async function rejected(url, opts, status) {
    const response = await call(url, opts);
    assert.equal(response.status, status);
    if (status !== 405) assert.deepEqual(response.body, { ok: false });
  }
  const initial = (await get('/state')).body;
  assert.deepEqual(initial.tasks, { on: true, doneToday: 0, quiet: 0, alert: null, tasks: [] });
  assert.deepEqual(initial.taskPrefs, normalizeTaskPrefs());

  const pendingAdd = get('/state?rev=' + initial.rev);
  const added = await call('/tasks/add', { body: { text: '20分钟后 看一下部署' } });
  assert.equal(added.status, 200);
  assert.equal(added.body.ok, true);
  const { task } = added.body;
  assert.equal(task.text, '看一下部署');
  assert.equal(task.dueAt, now + 20 * MINUTE);
  assert.deepEqual(added.body.tasks.tasks, [task]);
  const afterAdd = (await pendingAdd).body;
  assert.ok(afterAdd.rev > initial.rev);
  assert.deepEqual(afterAdd.tasks, added.body.tasks);
  assert.equal(readFile(TASKS_FILE).tasks[0].id, task.id);
  const query = '?id=' + task.id;

  // 本机端口整台 Mac 共用，别的账户也连得上，来源也能随便填：没带对令牌一律拒绝。
  for (const [opts, path] of [
    [{ token: '' }, '/state'], [{ token: '' }, '/alerts'], [{ token: '' }, '/tasks/remove' + query],
    [{ token: 'x'.repeat(TOKEN.length) }, '/state'], [{ token: TOKEN.slice(1) }, '/state'],
    [{ token: '', origin: 'dsh-app://app' }, '/state'], [{ token: '', origin: 'http://localhost:3000' }, '/tasks/remove' + query],
    [{ token: '', origin: 'null' }, '/state'], [{ origin: 'https://example.com' }, '/state'],
  ]) {
    const response = await call(path, { method: 'GET', ...opts });
    assert.equal(response.status, 403, JSON.stringify({ path, ...opts }));
    assert.equal(response.body, null);
  }
  // 不是 ASCII 的令牌也只会被拒，不会让后台出错退出。
  assert.equal((await call('/state', { method: 'GET', token: 'é'.repeat(TOKEN.length / 2) + 'x'.repeat(TOKEN.length % 2) })).status, 403);
  assert.equal((await call('/state', { method: 'GET', token: 'é' + TOKEN.slice(1) })).status, 403);
  // DeepSeek 插件的钥匙只能做插件那几件事，读状态时看不到会话、任务和设置。
  const pluginState = await call('/state', { method: 'GET', token: PLUGIN_TOKEN, origin: 'dsh-app://app' });
  assert.equal(pluginState.status, 200);
  assert.deepEqual(Object.keys(pluginState.body).sort(), ['islandEnabled', 'pendingOpen', 'rev']);
  for (const path of ['/tasks/remove' + query, '/alerts', '/diagnostics', '/config', '/reset', '/tasks/parse?text=x']) {
    assert.equal((await call(path, { token: PLUGIN_TOKEN, origin: 'dsh-app://app' })).status, 403, path);
  }
  assert.equal((await call('/log?m=x', { token: PLUGIN_TOKEN, origin: 'dsh-app://app' })).status, 200);
  // 拿着插件钥匙发坏数据：只回错误，后台不会退出。
  const weird = { running: [{ toString: 1 }, 42, null], pending: { toString: 1 } };
  assert.equal((await call('/dsh-live', { body: weird, token: PLUGIN_TOKEN, origin: 'dsh-app://app' })).status, 200);
  assert.ok([200, 400, 500].includes((await call('/alerts/prefs', { body: { sounds: { toString: 1 }, tools: { toString: 1 } } })).status));
  assert.ok([200, 400].includes((await call('/hook?provider=cursor', { body: { toString: 1, hook_event_name: { toString: 1 } } })).status));
  assert.equal((await get('/state')).status, 200);
  // 网页跨域前的预检带不了令牌：只放行我们认识的来源。
  const preflight = await call('/tasks/add', { method: 'OPTIONS', token: '', origin: 'null' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['Access-Control-Allow-Origin'], 'null');
  assert.equal((await call('/tasks/add', { method: 'OPTIONS', token: '' })).status, 403);
  assert.equal((await call('/tasks/add', { method: 'OPTIONS', token: '', origin: 'https://example.com' })).status, 403);
  assert.equal(readFile(TASKS_FILE).tasks[0].id, task.id);
  await rejected('/tasks/add', { body: { text: ' ' } }, 400);
  await rejected('/tasks/add', { body: { text: 'x'.repeat(4096) } }, 400);
  await rejected('/tasks/update', { body: { id: task.id, every: 42 } }, 400);
  await rejected('/tasks/done', {}, 400);
  await rejected('/tasks/done?id=missing', {}, 404);
  await rejected('/tasks/snooze', { body: { ids: [task.id], minutes: 0 } }, 400);
  await rejected('/tasks/snooze', { body: { ids: [task.id], minutes: 1441 } }, 400);
  await rejected('/tasks/snooze', { body: { ids: [task.id], minutes: 1.5 } }, 400);
  await rejected('/tasks/snooze', { body: { ids: [task.id, 'missing'], minutes: 15 } }, 404);
  await rejected('/tasks/mute-today', { body: { ids: 'missing' } }, 400);
  await rejected('/tasks/touch', { body: { ids: [42] } }, 400);
  await rejected('/tasks/prefs', { body: { from: 1440 } }, 400);

  const focused = (await call('/tasks/focus' + query)).body;
  assert.equal(focused.ok, true);
  assert.equal(focused.tasks.tasks[0].focus, true);
  assert.equal((await call('/tasks/focus?id=')).body.tasks.tasks[0].focus, false);

  const updated = (await call('/tasks/update', { body: { id: task.id, every: 60 } })).body;
  assert.equal(updated.ok, true);
  assert.equal(updated.tasks.tasks[0].every, 60);
  const snoozed = (await call('/tasks/snooze', { body: { ids: [task.id], minutes: 15 } })).body;
  assert.equal(snoozed.tasks.tasks[0].snoozeUntil, now + 15 * MINUTE);
  const muted = (await call('/tasks/mute-today', { body: { ids: [task.id] } })).body;
  assert.equal(muted.tasks.tasks[0].mutedToday, true);
  assert.equal((await call('/tasks/touch', { body: { ids: [task.id] } })).body.ok, true);

  const completed = (await call('/tasks/done' + query)).body;
  assert.equal(completed.ok, true);
  assert.equal(completed.tasks.doneToday, 1);
  assert.equal(completed.tasks.tasks[0].doneAt, now);
  assert.deepEqual((await get('/state')).body.tasks, completed.tasks);
  assert.equal((await call('/tasks/undo' + query)).body.tasks.doneToday, 0);
  await call('/tasks/update', { body: { id: task.id, dueAt: now } });

  const beforePrefs = (await get('/state')).body;
  const pendingPrefs = get('/state?rev=' + beforePrefs.rev);
  const updatedPrefs = (await call('/tasks/prefs', { body: { sound: 'none' } })).body;
  assert.deepEqual(updatedPrefs, { ok: true, prefs: { ...normalizeTaskPrefs(), sound: 'none' } });
  const afterPrefs = (await pendingPrefs).body;
  assert.ok(afterPrefs.rev > beforePrefs.rev);
  assert.deepEqual(afterPrefs.taskPrefs, updatedPrefs.prefs);

  await call('/island?enabled=0');
  // App 还没来取过提醒：先不算，免得刚启动就到点的那条被 App 当成旧的跳过。
  now += 5_000;
  refresh();
  assert.equal((await get('/state')).body.tasks.alert, null);
  await get('/alerts');
  const beforeRefresh = (await get('/state')).body;
  const pendingReminder = get('/state?rev=' + beforeRefresh.rev);
  now += 5_000;
  refresh();
  const afterReminder = (await pendingReminder).body;
  assert.deepEqual(afterReminder.tasks.alert, { seq: 1, at: now, ids: [task.id] });
  const [event] = afterReminder.alerts.events;
  assert.equal(event.kind, 'task');
  assert.equal(event.notify, true);
  assert.equal(event.title, '到点了：看一下部署');
  assert.deepEqual(event.tasks, [task.id]);

  const reset = (await call('/reset')).body;
  assert.deepEqual(reset.config.tasks, normalizeTaskPrefs());
  assert.equal((await get('/state')).body.tasks.tasks[0].id, task.id);
  const removed = (await call('/tasks/remove' + query)).body;
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.tasks.tasks, []);
  const taskLogs = log.mock.calls.map(({ arguments: args }) => args.join(' ')).filter((line) => line.startsWith('[tasks]'));
  assert.ok(taskLogs.includes('[tasks] add ' + task.id.slice(0, 8)));
  assert.ok(taskLogs.includes('[tasks] done ' + task.id.slice(0, 8)));
  assert.ok(taskLogs.every((line) => !line.includes('看一下部署')));
});
