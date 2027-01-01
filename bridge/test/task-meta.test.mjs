// The line under each task in the panel, and the task line in the notch, have
// to say when Fire Ring will remind you. A task you are working on with a time
// set once showed only 「做了 5 分钟」, so picking 「半小时后」 looked like it did
// nothing. These tests run the real functions out of the pages.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';

const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'app');

// Pull `function name(...) { ... }` or `const name = ...;` out of a page.
function pick(html, name) {
  const fn = html.indexOf('function ' + name + '(');
  if (fn >= 0) {
    let depth = 0;
    for (let i = html.indexOf('{', fn); i < html.length; i++) {
      if (html[i] === '{') depth++;
      else if (html[i] === '}' && --depth === 0) return html.slice(fn, i + 1);
    }
  }
  const decl = html.match(new RegExp('const ' + name + ' = [^\\n]*;'));
  assert.ok(decl, name + ' 在页面里找不到了：改了名字就同步改这个测试');
  return decl[0];
}

function load(page, names, extra = '') {
  const html = fs.readFileSync(path.join(appDir, page), 'utf8');
  const context = { Map, Date, Math, String, Number };
  vm.runInNewContext(extra + names.map((name) => pick(html, name)).join('\n') + '\nthis.out = { ' + names.join(', ') + ' };', context);
  return context.out;
}

const panel = load('panel.html', ['padTime', 'hhmm', 'dayTime', 'span', 'taskMeta', 'pickedAt', 'pickOk', 'startOfToday', 'rebasePick'], 'const flashes = new Map();\n');
const notch = load('index.html', ['MINUTE', 'span', 'two', 'clock', 'taskTime']);
const lines = {
  panel: (task) => panel.taskMeta(task)[0],
  notch: (task) => notch.taskTime(task),
};
const at = (ms) => { const d = new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };

for (const [where, line] of Object.entries(lines)) {
  test(where + ': a task you are working on shows when it will remind you', () => {
    const now = Date.now();
    const dueAt = now + 30 * 60000;
    const text = line({ focus: true, focusSince: now - 5 * 60000, dueAt, putDownAt: now });
    assert.ok(text.includes(at(dueAt)), '正在做、定了时间的事，说明里要写出提醒时间：' + text);
  });

  test(where + ': a task you set aside shows its reminder time', () => {
    const now = Date.now();
    const dueAt = now + 60 * 60000;
    const text = line({ focus: false, dueAt, putDownAt: now - 60000 });
    assert.ok(text.includes(at(dueAt)), text);
  });

  test(where + ': muting today is visible even on the task you are working on', () => {
    const now = Date.now();
    const text = line({ focus: true, focusSince: now - 5 * 60000, dueAt: now + 30 * 60000, mutedToday: true, putDownAt: now });
    assert.ok(text.includes('今天不再提醒'), text);
  });

  test(where + ': a reminder that just came due does not say 「过了 0 分钟」', () => {
    const now = Date.now();
    const text = line({ focus: false, dueAt: now - 10_000, putDownAt: now - 60 * 60000 });
    assert.ok(!text.includes('0 分钟'), text);
  });
}

test('panel: 「明天 09:00」 picked before midnight stays that day after midnight', () => {
  const today = new Date(2026, 11, 8).getTime();
  const at = panel.pickedAt({ today, day: 1, time: '09:00' });
  assert.equal(at, new Date(2026, 11, 9, 9, 0).getTime(), '选时间那天的「明天」，过了午夜再点「定好了」也不能往后顺延一天');
});

test('panel: an empty time cannot be submitted', () => {
  const today = new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate()).getTime();
  assert.equal(panel.pickOk({ today, day: 1, time: '' }), false);
  assert.equal(panel.pickOk({ today, day: 1, time: '09:00' }), true);
});

test('panel: after midnight, 「今天/明天」 are read from the new day, the chosen date stays put', () => {
  const today = panel.startOfToday();
  const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
  // 昨天打开时选的「明天」，现在就是今天：显示改成「今天」，日期不变。
  const draft = { today: yesterday.getTime(), day: 1, time: '23:59' };
  const before = panel.pickedAt(draft);
  panel.rebasePick(draft);
  assert.deepEqual([draft.today, draft.day], [today, 0]);
  assert.equal(panel.pickedAt(draft), before);
  // 昨天选的「今天」已经过去：不挪到今天，留着显示「时间已过」。
  const stale = { today: yesterday.getTime(), day: 0, time: '23:59' };
  panel.rebasePick(stale);
  assert.equal(panel.pickOk(stale), false);
});
