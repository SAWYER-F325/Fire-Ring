// 桌面版里分叉一个对话，会把原对话的记录整份抄成新文件，里面每行还写着原来的编号。
// 按里面的编号认，两份就成了同一个对话：一份在跑、一份没在跑，每次刷新都报一次「完成」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { useHome } from './home.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-fork-'));
useHome(home);
process.env.FIRE_RING_DATA_DIR = path.join(home, 'data');
const project = path.join(home, '.claude', 'projects', 'p');
const { claudeDesktopSessionRoots } = await import('../src/platform.mjs');
const desktop = path.join(claudeDesktopSessionRoots()[0], 'a', 'b');
for (const dir of [project, desktop]) fs.mkdirSync(dir, { recursive: true });
const { readClaudeSessions } = await import('../src/providers.mjs');
const { createTracker } = await import('../src/status.mjs');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const line = (id, type, message, extra = {}) => JSON.stringify({ type, sessionId: id, cwd: '/tmp/x', entrypoint: 'claude-desktop',
  timestamp: new Date().toISOString(), message: { role: type, ...message }, ...extra }) + '\n';
const user = (id, content) => line(id, 'user', { content });
const tool = (id, name, input = {}) => line(id, 'assistant', { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: name, name, input }] });
const done = (id) => line(id, 'assistant', { stop_reason: 'end_turn', content: [{ type: 'text', text: '好了' }] });
const file = (id) => path.join(project, id + '.jsonl');
const app = (id, title) => fs.writeFileSync(path.join(desktop, 'local_' + id + '.json'), JSON.stringify({ cliSessionId: id, sessionId: 'local_' + id, title }));
const one = (id) => readClaudeSessions().filter((s) => s.id === id);

test('任务跑到一半时分叉：原对话只响一次「完成」，分叉在你说话前不算在跑', () => {
  app('orig', '设计'); app('fork', '设计 (fork)');
  const soFar = user('orig', '做首页') + tool('orig', 'Bash');
  fs.writeFileSync(file('orig'), soFar);
  fs.writeFileSync(file('fork'), soFar);

  let rings = 0;
  const tracker = createTracker({ onChange: (finished) => { if (finished.orig || finished.fork) rings += 1; } });
  const refresh = () => tracker.update(readClaudeSessions());
  for (let i = 0; i < 3; i++) refresh();
  assert.deepEqual([one('orig').length, one('fork').length], [1, 1], '两份记录是两个对话，各列一次');
  assert.deepEqual([one('orig')[0].running, one('fork')[0].running], [true, false]);
  assert.equal(one('fork')[0].title, '设计 (fork)');
  assert.match(one('fork')[0].open.value, /local_fork$/, '点分叉要打开分叉，不是原对话');

  fs.appendFileSync(file('orig'), done('orig'));
  for (let i = 0; i < 5; i++) refresh();
  assert.equal(rings, 1);

  // 在分叉里说话之后，它照常算自己的
  fs.appendFileSync(file('fork'), user('fork', '换个方向'));
  refresh();
  assert.equal(one('fork')[0].running, true);
  fs.appendFileSync(file('fork'), done('fork'));
  for (let i = 0; i < 5; i++) refresh();
  assert.notEqual(tracker.finishedAt('fork'), null);
  assert.equal(one('fork')[0].running, false);
});

test('原对话在问你、或后台还有活没干完时分叉：都不算到分叉头上', () => {
  const asking = user('asks', '选一个') + tool('asks', 'AskUserQuestion');
  const busy = user('busy', '跑一下') + tool('busy', 'Bash', { run_in_background: true, command: 'x' })
    + line('busy', 'user', { content: [{ type: 'tool_result', tool_use_id: 'Bash', content: 'Command running in background with ID: b1' }] }, { toolUseResult: { backgroundTaskId: 'b1' } }) + done('busy');
  for (const [id, text] of [['asks', asking], ['busy', busy]]) {
    fs.writeFileSync(file(id), text);
    fs.writeFileSync(file(id + '2'), text);
    const [mine, fork] = [one(id)[0], one(id + '2')[0]];
    assert.ok(mine.waiting || mine.running, id);
    assert.deepEqual([fork.waiting, fork.running, fork.stop], [false, false, null], id);
    fs.appendFileSync(file(id + '2'), user(id + '2', '继续') + done(id + '2'));
    assert.deepEqual([one(id + '2')[0].waiting, one(id + '2')[0].running], [false, false], id + ' 分叉说完话也不带上原来的');
  }
});

test('万一同一个编号还是列了两次：有一份在跑就算在跑，不会每次刷新都响', () => {
  for (const pair of [[true, false], [false, true]]) {
    const tracker = createTracker();
    for (let i = 0; i < 5; i++) tracker.update(pair.map((running) => ({ id: 'a', running })));
    assert.equal(tracker.endedAt('a'), null);
  }
});
