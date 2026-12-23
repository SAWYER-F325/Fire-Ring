// Every page in app/ has to be copied into the app bundle, or the window that
// loads it stays blank in the built app while working from the source folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const appDir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'app');

test('build.sh copies every page in app/', () => {
  const build = fs.readFileSync(path.join(appDir, 'build.sh'), 'utf8');
  const pages = fs.readdirSync(appDir).filter((name) => name.endsWith('.html'));
  assert.ok(pages.length > 0);
  for (const page of pages) {
    assert.ok(build.includes('"$APP_DIR/' + page + '"'), page + ' 没有被 app/build.sh 复制进 App：在 cp 那一行加上 "$APP_DIR/' + page + '"');
  }
});

// A class defined twice at the top level of one page's styles means two parts
// of the page share a name by accident: the later rule silently restyles the
// other one (a 3px spark once hid the balance curve, a time picker once
// squashed the 「弹出停留」 switch). Media-query overrides are indented
// deeper and are not counted.
test('no page defines the same class twice at the top level of its styles', () => {
  for (const page of fs.readdirSync(appDir).filter((name) => name.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(appDir, page), 'utf8');
    const seen = new Map();
    for (const style of html.matchAll(/<style>([\s\S]*?)<\/style>/g)) {
      for (const match of style[1].matchAll(/^ {2}\.([A-Za-z][\w-]*)\s*\{/gm)) {
        seen.set(match[1], (seen.get(match[1]) || 0) + 1);
      }
    }
    const twice = [...seen].filter(([, count]) => count > 1).map(([name]) => '.' + name);
    assert.deepEqual(twice, [], page + ' 里 ' + twice.join('、') + ' 定义了不止一次：如果是两样不同的东西，给新的那个换个名字；如果是同一样，合成一条');
  }
});

// Fire Ring's windows sit above the menu bar, and the Pinyin candidate box
// sits at menu-bar level unless the text field says how high its window is.
// Without that, typing Chinese in the panel or the quick note shows no
// candidates. Every web view has to be the subclass that reports it.
test('every web view tells the input method its window level', () => {
  const swift = fs.readFileSync(path.join(appDir, 'main.swift'), 'utf8');
  const subclass = swift.match(/final class AcceptsFirstMouseWebView: WKWebView \{[\s\S]*?\n\}/);
  assert.ok(subclass, 'main.swift 里找不到 AcceptsFirstMouseWebView');
  assert.match(subclass[0], /@objc func windowLevel\(\) -> Int/, 'AcceptsFirstMouseWebView 要实现 windowLevel()，输入法的候选框才会摆在 Fire Ring 窗口上面');
  const plain = swift.match(/\bWKWebView\(frame/g) || [];
  assert.equal(plain.length, 0, '新建网页视图请用 AcceptsFirstMouseWebView(frame:configuration:)，不要直接用 WKWebView(frame:)，否则打中文时看不到候选框');
});

// 「手上的事」 in the panel: the box for a new thing never goes away, a task's
// name is shown in full however long it is. Clicking anywhere on a row starts
// it and the circle finishes it, in the notch and the panel alike; renaming is in 「⋯」.
test('panel: 记一件事 is always there, names are never cut off, a row means the same in the notch and the panel', () => {
  const html = fs.readFileSync(path.join(appDir, 'panel.html'), 'utf8');
  const field = html.match(/<label class="addField" id="addField"[^>]*>/);
  assert.ok(field, '面板里要有常驻的「记一件事」输入框（#addField）');
  assert.doesNotMatch(field[0], /\bhidden\b/, '「记一件事」输入框不能默认隐藏');
  assert.doesNotMatch(html, /\$\('addField'\)\.hidden\s*=/, '不要在脚本里把「记一件事」输入框藏起来：有事没事它都应该在');
  const title = html.match(/\.taskTitle\s*\{[^}]*\}/);
  assert.ok(title, '找不到 .taskTitle 的样式');
  assert.doesNotMatch(title[0], /nowrap|ellipsis/, '事情的名字要整段显示，不能一行截断加省略号');
  assert.match(html, /<div class="taskTitle">/, '点名字和点整行一样是「开始做」，不要给名字单独加动作；改名在「⋯」里');
  assert.match(html, /class="linkBtn" data-task-act="rename">改名</, '「⋯」里要有「改名」');
  assert.match(html, /class="tick" data-task-act="done"/, '面板：点圆圈是做完了');
  const notch = fs.readFileSync(path.join(appDir, 'index.html'), 'utf8');
  assert.match(notch, /class="tick" data-tact="done"/, '刘海：点圆圈也是做完了，和面板一样');
  assert.match(notch, /<div class="row burnable" data-tact="focus">/, '刘海：点整行是开始做，和面板一样');
  assert.doesNotMatch(title[0], /cursor:\s*text/, '名字悬停时不要变成打字的竖条');
  const add = html.match(/  \.addField \{[^}]*\}/);
  assert.ok(add && !/cursor:\s*text/.test(add[0]), '「记一件事」没点进去时不要显示打字的竖条');
  assert.match(html, /\.addField \.taskInput:not\(:focus\) \{ cursor: pointer; \}/, '「记一件事」的输入区没点进去时也要是手指光标');
  assert.match(html, /  \.taskBody \{[^}]*cursor: pointer/, '任务整行（含名字）悬停是手指光标');
  assert.match(html, /<textarea class="taskInput" id="taskInput"/, '「记一件事」要用会变高的多行框，长句子打的时候看得全');
  const finish = html.match(/function finishRename\(save\) \{[\s\S]*?\n  \}/);
  assert.ok(finish, '找不到 finishRename');
  assert.match(finish[0], /removeAttribute\('data-rename'\)/, '保存或取消一次就要摘掉 data-rename：列表动画时编辑框还留着，之后失焦会把取消的文字又存进去');
  assert.match(finish[0], /field\?\.closest\('\[data-task\]'\)/, '保存改名要用编辑框所在那一行的任务，不能用全局记的 renaming：动画中连点两件时会把 A 的字存到 B 上');
});

// 时间不能一直按分钟数下去（「3000 分钟前」）：三个页面和系统通知都用同一种写法。
test('times past an hour are written in hours or days everywhere', async () => {
  const { spanText } = await import('../src/alerts.mjs');
  const MIN = 60000;
  const cut = (page, start, end) => {
    const html = fs.readFileSync(path.join(appDir, page), 'utf8');
    const from = html.indexOf(start);
    assert.ok(from >= 0, page + ' 里找不到 ' + start);
    return html.slice(from, html.indexOf(end, from) + end.length);
  };
  for (const page of ['index.html', 'panel.html']) {
    const span = new Function('MINUTE', cut(page, 'function span(ms) {', '\n  }') + '; return span;')(MIN);
    for (const m of [0, 5, 59, 60, 95, 128, 1439, 1440, 3000]) assert.equal(span(m * MIN), spanText(m * MIN), page + ' ' + m + ' 分钟');
  }
  assert.deepEqual([5, 128, 3000].map((m) => spanText(m * MIN)), ['5 分钟', '2 小时 8 分', '2 天']);
  const since = {
    'index.html': (m) => new Function('MINUTE', cut('index.html', 'function ago(ms) {', '\n  }') + '; return ago;')(MIN)(m * MIN),
    'panel.html': (m) => new Function(cut('panel.html', 'const ago = (t) => {', '\n  };') + '; return ago;')()(Date.now() - m * MIN),
    'settings.html': (m) => new Function(cut('settings.html', 'const ago = (t) => {', '\n  };') + '; return ago;')()(Date.now() - m * MIN),
  };
  for (const [page, ago] of Object.entries(since)) {
    assert.deepEqual([0, 5, 190, 3000].map(ago), ['刚刚', '5 分钟前', '3 小时前', '2 天前'], page);
  }
});

// 到点提醒被 AI 的卡片顶掉后要补弹。后台已经记成提醒过，这里漏了就再也没有了。
test('notch: a reminder pushed aside by an AI card comes back, unless it was dealt with', () => {
  const html = fs.readFileSync(path.join(appDir, 'index.html'), 'utf8');
  const cut = (name) => html.match(new RegExp('  function ' + name + '\\([\\s\\S]*?\\n  \\}\\n'))[0];
  const later = Date.now() + 2 * 60000;
  const run = (task, change = {}, page = {}) => new Function('task', 'change', 'page', `
    const heldTasks = new Map(); let heldTimer = null, showList = false, burning = 0, shownNow = page.shownNow !== false;
    let taskPeekIds = null, lastSignature = null; const peekMs = 6000, TASK_PEEK_MS = 15000;
    let now = { id: 'a', focus: false, dueAt: null, snoozeUntil: 0, mutedToday: false, ...task };
    const taskById = () => (now && !now.doneAt ? now : undefined), armPeek = () => {}, render = () => {};
    ${cut('holdTasks')} ${cut('popHeldTasks')}
    holdTasks(['a']); now = { ...now, ...change }; popHeldTasks();
    return { shown: taskPeekIds !== null, kept: heldTasks.size };
  `)(task, change, page);
  assert.equal(run({}).shown, true);
  assert.equal(run({ focus: true, dueAt: Date.now() - 1000 }).shown, true, '正在做的事写了时间，也要补弹');
  assert.equal(run({ dueAt: later }).shown, true, '快到点、提前一起提醒的，也要补弹');
  for (const change of [{ doneAt: 1 }, { focus: true }, { mutedToday: true }, { snoozeUntil: later }, { dueAt: later }]) {
    assert.equal(run({}, change).shown, false, '已经处理过的不补弹：' + JSON.stringify(change));
  }
  assert.deepEqual(run({}, {}, { shownNow: false }), { shown: false, kept: 1 }, '全屏里收起时先留着，退出全屏再弹');
  // 凡是会收掉提醒卡片、又不是你在卡片上点的，都要先记下。
  for (const name of ['checkArrivals', 'showDemo', 'openTarget', 'updateVisibility']) {
    assert.match(cut(name), /holdTasks\(taskPeekIds\)/, name + ' 收掉提醒卡片之前要先 holdTasks(taskPeekIds)');
  }
});

test('panel: time left until a reset is written in days past a day', () => {
  const html = fs.readFileSync(path.join(appDir, 'panel.html'), 'utf8');
  const until = new Function(html.match(/  function untilText\(ms\) \{[\s\S]*?\n  \}/)[0] + '; return untilText;')();
  const at = (minutes) => until(Date.now() + minutes * 60000);
  assert.deepEqual([12, 180, 132, 2874].map(at), ['还有 12 分钟', '还有 3 小时', '还有 2 小时 12 分', '还有 2 天']);
});

test('notch: only tasks actually visible in the list count as seen', () => {
  const html = fs.readFileSync(path.join(appDir, 'index.html'), 'utf8');
  const body = html.match(/  function markSeen\(\) \{[\s\S]*?\n  \}\n/)[0];
  // 十行，每行 40 高，露出来 120：滚到 160 时只看得到第 4、5、6 行。
  const left = (scrollTop) => new Function('scrollTop', `
    const ids = Array.from({ length: 10 }, (_, i) => String(i));
    const heldTasks = new Map(ids.map((id) => [id, {}])), showList = true;
    const lines = ids.map((id, i) => ({ offsetTop: 58 + i * 40, offsetHeight: 40, dataset: { task: id } }));
    const box = { offsetTop: 58, scrollTop, clientHeight: 120, querySelectorAll: () => lines };
    const cardHost = { querySelector: () => box };
    ${body}
    markSeen();
    return [...heldTasks.keys()].join('');
  `)(scrollTop);
  assert.equal(left(0), '3456789');
  assert.equal(left(160), '0123789', '滚出上沿的也没看到，要留着补弹');
});
