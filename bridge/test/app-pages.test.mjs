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
// name is shown in full however long it is, and clicking the name renames it.
test('panel: 记一件事 is always there, names are never cut off, clicking a name renames it', () => {
  const html = fs.readFileSync(path.join(appDir, 'panel.html'), 'utf8');
  const field = html.match(/<label class="addField" id="addField"[^>]*>/);
  assert.ok(field, '面板里要有常驻的「记一件事」输入框（#addField）');
  assert.doesNotMatch(field[0], /\bhidden\b/, '「记一件事」输入框不能默认隐藏');
  assert.doesNotMatch(html, /\$\('addField'\)\.hidden\s*=/, '不要在脚本里把「记一件事」输入框藏起来：有事没事它都应该在');
  const title = html.match(/\.taskTitle\s*\{[^}]*\}/);
  assert.ok(title, '找不到 .taskTitle 的样式');
  assert.doesNotMatch(title[0], /nowrap|ellipsis/, '事情的名字要整段显示，不能一行截断加省略号');
  assert.match(html, /class="taskTitle" data-task-act="rename"/, '点名字就进入改名');
  assert.doesNotMatch(title[0], /cursor:\s*text/, '名字悬停时不要变成打字的竖条：先点一下，进了改名框才是竖条');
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
