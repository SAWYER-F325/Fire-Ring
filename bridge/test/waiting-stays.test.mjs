// 问了你、你还没回答的对话一直算「等你」：点进去看不算回答，放几天也不消失。
// 你回复了、归档了，或者自己清掉，才走。（2026-12-28 用户：点进「合同审查」没选，刘海上就没了）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { useHome } from './home.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-waiting-'));
const dataDir = path.join(home, 'data');
const port = 47000 + Math.floor(Math.random() * 800);
useHome(home);
Object.assign(process.env, {
  CODEX_HOME: path.join(home, '.codex'), FIRE_RING_DATA_DIR: dataDir, FIRE_RING_PORT: String(port), FIRE_RING_REFRESH_MS: '50',
  FIRE_RING_ANTIGRAVITY_HOME: path.join(home, 'agy'), FIRE_RING_CURSOR_HOME: path.join(home, 'cursor'), FIRE_RING_GROK_HOME: path.join(home, 'grok'),
});
const { claudeDesktopSessionRoots } = await import('../src/platform.mjs');
const project = path.join(home, '.claude', 'projects', 'p');
const codexDay = path.join(home, '.codex', 'sessions', '2026', '01', '01');
const desktop = path.join(claudeDesktopSessionRoots()[0], 'a', 'b');
for (const dir of [dataDir, project, codexDay, desktop]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
  providers: { claude: true, codex: false, dsh: false }, updates: { autoCheck: false }, onboarded: true,
}));
const { readClaudeSessions, readCodexSessions } = await import('../src/providers.mjs');
const { readGrokSessions, recordGrokHook } = await import('../src/provider-grok.mjs');
const { readCursorSessions, recordCursorHook } = await import('../src/provider-cursor.mjs');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 一个 Claude 桌面版对话，每行隔 1 秒，最后一行在 `ago` 毫秒前。 */
function talk(id, lines, { ago = 60_000, archived = false, focused = null } = {}) {
  const end = Date.now() - ago;
  const file = path.join(project, id + '.jsonl');
  fs.writeFileSync(file, lines.map((l, i) => JSON.stringify({ sessionId: id, cwd: '/tmp/x', entrypoint: 'claude-desktop',
    timestamp: new Date(end - (lines.length - 1 - i) * 1000).toISOString(), ...l }) + '\n').join(''));
  fs.utimesSync(file, end / 1000, end / 1000);
  app(id, { archived, focused });
}
const app = (id, { archived = false, focused = null } = {}) => fs.writeFileSync(path.join(desktop, 'local_' + id + '.json'),
  JSON.stringify({ cliSessionId: id, sessionId: 'local_' + id, title: id, isArchived: archived, lastFocusedAt: focused }));
const says = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const reply = (stop, content, id) => ({ type: 'assistant', message: { role: 'assistant', id, stop_reason: stop, content: [content] } });
const box = (input) => [reply('tool_use', { type: 'tool_use', id: 'w', name: 'mcp__ccd_turn__wrap_up', input: { recap: 'x', ...input } }),
  says([{ type: 'tool_result', tool_use_id: 'w', content: 'ok' }])];
const closing = reply('end_turn', { type: 'text', text: '好了' }, 'last');
const asking = [says('审一下合同'), ...box({ ask: '按哪一版改？', actions: [{ label: '第一版' }] }), closing];
const claude = (id) => readClaudeSessions().find((s) => s.id === id);

test('收尾时问了你一句，不管标没标「不答就做不下去」，都算在等你', () => {
  talk('ask', asking);
  talk('blocked', [says('做'), ...box({ ask: '选哪个？', blocked: true }), closing]);
  talk('plain', [says('做'), ...box({}), closing]);
  talk('settled', [says('做'), ...box({ ask: '选哪个？' }), ...box({}), closing]);   // 又收了一次尾，没再问
  assert.deepEqual(['ask', 'blocked', 'plain', 'settled'].map((id) => claude(id).waiting), [true, true, false, false]);
});

test('收尾的回复拆成几段、后台任务报完成、你只敲了个本地命令，都不算回答', () => {
  const thinking = reply('end_turn', { type: 'thinking', thinking: '' }, 'last');
  talk('parts', [...asking.slice(0, -1), thinking, closing]);
  talk('command', [...asking, says('<command-name>/model</command-name>'), says('<local-command-stdout>ok</local-command-stdout>')]);
  talk('answered', [...asking, says('第一版')]);
  const news = '<task-notification>\n<task-id>b1</task-id>\n</task-notification>';
  const more = reply('end_turn', { type: 'text', text: '后台那步也好了' }, 'more');
  talk('background', [...asking, says(news), more]);
  talk('background-now', [...asking, says(news, { origin: { kind: 'task-notification' } }), more]);
  talk('background-box', [...asking, says(news), ...box({}), more]);   // 又收了一次尾，没再问；你也没回答
  talk('background-running', [...asking, says(news)]);
  talk('answered', [...asking, says('第一版')]);
  talk('told', [...asking, says('用第一版', { isMeta: true, origin: { kind: 'peer' } }), more]);   // 派活的那个对话替你答了
  talk('picked', [...asking, says(news), reply('tool_use', { type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: {} }),
    says([{ type: 'tool_result', tool_use_id: 'q', content: '第一版' }]), more]);
  const waiting = (ids) => ids.filter((id) => claude(id).waiting);
  const open = ['parts', 'command', 'background', 'background-now', 'background-box', 'background-running'];
  assert.deepEqual(waiting(open), open);
  assert.deepEqual(waiting(['answered', 'told', 'picked']), []);
});

test('放了几天还在等你；普通的完成、归档了的、好几周前问的不留', () => {
  talk('old-ask', asking, { ago: 3 * DAY });
  talk('old-done', [says('做'), closing], { ago: 3 * DAY });
  talk('archived', asking, { archived: true });
  talk('old-archived', asking, { ago: 3 * DAY, archived: true });
  talk('ancient', asking, { ago: 20 * DAY });
  talk('ancient-touched', asking, { ago: 20 * DAY });          // 只是最近被点开过
  fs.utimesSync(path.join(project, 'ancient-touched.jsonl'), new Date(), new Date());
  assert.equal(claude('old-ask')?.waiting, true);
  assert.deepEqual(['old-done', 'archived', 'old-archived', 'ancient'].map(claude), [undefined, undefined, undefined, undefined]);
  assert.equal(claude('ancient-touched').waiting, false);
  // 问完又写了很长一段：从末尾往前多读一些，也认得出来；问的时间从提问算起
  talk('long', [...asking, { type: 'attachment', attachment: { text: 'x'.repeat(700_000) } }], { ago: 3 * DAY });
  assert.equal(claude('long')?.waiting, true);
  assert.equal(Math.round((Date.now() - claude('long').askedAt) / 1000), 3 * DAY / 1000 + 3);
});

test('Codex、Grok Build、Grok 也一样', () => {
  const rollout = (id, records, ago) => {
    const end = Date.now() - ago;
    const file = path.join(codexDay, `rollout-${id}.jsonl`);
    fs.writeFileSync(file, [{ type: 'session_meta', payload: { id, cwd: '/x', thread_source: 'user' } }, ...records]
      .map((r, i) => JSON.stringify({ ordinal: i + 1, timestamp: new Date(end).toISOString(), ...r }) + '\n').join(''));
    fs.utimesSync(file, end / 1000, end / 1000);
  };
  const event = (type) => ({ type: 'event_msg', payload: { type } });
  const question = { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'c', arguments: '{}' } };
  rollout('cx-ask', [event('task_started'), question, event('task_complete')], 3 * DAY);
  rollout('cx-done', [event('task_started'), event('task_complete')], 3 * DAY);
  rollout('cx-stopped', [event('task_started'), question, event('turn_aborted')], HOUR);
  const output = (call_id, text) => ({ type: 'response_item', payload: { type: 'function_call_output', call_id, output: text } });
  rollout('cx-busy', [event('task_started'), question, output('c', '{"accepted":true}'), output('other', 'ok'), event('task_complete')], HOUR);
  // 同一个对话后来写进了另一份记录：旧的那份里问过的话不算数了
  rollout('cx-moved', [event('task_started'), question, event('task_complete')], 4 * DAY);
  fs.renameSync(path.join(codexDay, 'rollout-cx-moved.jsonl'), path.join(codexDay, 'rollout-before.jsonl'));
  rollout('cx-moved', [event('task_started'), question, { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第一版' }] } }, event('task_complete')], 3 * DAY);
  const codex = new Map(readCodexSessions().map((s) => [s.id, s.waiting]));
  assert.deepEqual(Object.fromEntries(codex), { 'cx-ask': true, 'cx-stopped': false, 'cx-busy': true });

  const then = Date.now() - 3 * DAY;
  recordCursorHook({ conversation_id: 'cu-ask', hook_event_name: 'beforeShellExecution', requires_approval: true }, then);
  recordCursorHook({ conversation_id: 'cu-done', hook_event_name: 'stop' }, then);
  assert.deepEqual(readCursorSessions().map((s) => [s.id, s.waiting]), [['cu-ask', true]]);
  recordGrokHook({ session_id: 'gk-ask', hook_event_name: 'PermissionRequest' }, then);
  recordGrokHook({ session_id: 'gk-done', hook_event_name: 'Stop' }, then);
  assert.deepEqual(readGrokSessions().map((s) => [s.id, s.waiting]), [['gk-ask', true]]);
});

test('点进去看过还在；你清掉它，再点开也不回来；你回复了就去跑', async (t) => {
  for (const file of fs.readdirSync(project)) fs.rmSync(path.join(project, file));
  talk('review', asking);
  // 0.4.4 清掉一条时，记的是这条对话最后有动静的时间
  talk('cleared-before', asking);
  // 另外一条这会儿不在列表里（比如它的软件没开，或者你先断开了它）：哪天再出现，也还是清掉过的
  // 从 0.4.4 升级上来（或第一次接上）：它早就不列的旧提问不翻出来
  talk('days-ago', asking, { ago: 3 * DAY });
  talk('this-morning', asking, { ago: 5 * HOUR });
  // 一天前问的，后台那步一小时前刚报完成：0.4.4 列着它，升级后也得在
  const dayBefore = asking.map((l) => ({ ...l, timestamp: new Date(Date.now() - 30 * HOUR).toISOString() }));
  talk('still-going', [...dayBefore, says('<task-notification><task-id>b9</task-id></task-notification>'), reply('end_turn', { type: 'text', text: '后台那步好了' }, 'm9')], { ago: HOUR });
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ ignoredWaiting: {
    'cleared-before': claude('cleared-before').updatedAt, away: Date.now() - 30 * DAY,
  } }));
  const { startStateServer } = await import('../src/http.mjs');
  let server;
  const start = () => { server = startStateServer(port); server.emit('listening'); };   // 令牌在占到端口后才写出；测试环境未必真能监听
  start();
  t.after(() => { server.close(); setTimeout(() => process.exit(0), 50); });
  const call = (url, method = 'GET') => new Promise((resolve) => {
    const token = fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim();
    const req = Object.assign(new EventEmitter(), { url, method, headers: { host: `127.0.0.1:${port}`, 'x-bridge-token': token } });
    const res = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; },
      writeHead(code) { this.statusCode = code; return this; }, end(body) { resolve(String(body ?? '')); } };
    server.emit('request', req, res);
  });
  const status = async (id = 'review') => { await new Promise((r) => setTimeout(r, 300)); return JSON.parse(await call('/state')).sessions.find((s) => s.id === id)?.status; };
  const more = (...lines) => fs.appendFileSync(path.join(project, 'review.jsonl'), lines.map((l) => JSON.stringify({ sessionId: 'review', timestamp: new Date().toISOString(), ...l }) + '\n').join(''));
  assert.equal(await status('cleared-before'), 'idle', '升级前清掉的');
  assert.deepEqual([await status('days-ago'), await status('this-morning'), await status('still-going')], ['idle', 'waiting', 'waiting']);
  const kept = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).askedFrom;
  assert.ok(Math.abs(Date.now() - DAY - kept.claude) < 60_000);
  assert.deepEqual(Object.keys(kept), ['claude'], '没连接的工具，等接上那天再算');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).ignoredWaiting).sort(), ['away', 'cleared-before'],
    '清掉过的「等你」不能因为过了几天、这会儿没列出来就忘掉');
  fs.appendFileSync(path.join(project, 'cleared-before.jsonl'), JSON.stringify({ sessionId: 'cleared-before', timestamp: new Date().toISOString(), ...says('<command-name>/model</command-name>') }) + '\n');
  assert.equal(await status('cleared-before'), 'idle');
  assert.equal(await status(), 'waiting');
  app('review', { focused: Date.now() });
  assert.equal(await status(), 'waiting', '点进去看过，没回答');
  // 后台那步报完成、Claude 接着说了几句：一直在等你；响一声「完成」，不再响一次「等你」
  const rings = async () => JSON.parse(await call('/state')).alerts.events.map((e) => e.kind).join();
  const before = await rings();
  more(says('<task-notification><task-id>b0</task-id></task-notification>'));
  assert.equal(await status(), 'waiting');
  more(...box({}), reply('end_turn', { type: 'text', text: '后台那步好了' }, 'm0'));
  assert.equal(await status(), 'waiting');
  assert.equal(await rings(), [before, 'done'].filter(Boolean).join());
  await call('/dismiss?id=review&seen=waiting', 'POST');
  assert.equal(await status(), 'idle', '自己清掉');
  app('review', { focused: Date.now() + 1000 });
  assert.equal(await status(), 'idle', '再点开也不回来');
  more(says('<command-name>/model</command-name>'));
  assert.equal(await status(), 'idle', '敲个本地命令，不会又冒出来');
  more(says('<task-notification><task-id>b1</task-id></task-notification>'));
  assert.equal(await status(), 'running');
  more(reply('end_turn', { type: 'text', text: '后台那步也好了' }, 'more'));
  assert.equal(await status(), 'finished', '清掉的那句不再问');
  more(...asking.slice(1));
  assert.equal(await status(), 'waiting', '又问了一次，重新显示');
  more(says('第一版'));
  assert.equal(await status(), 'running');
  // 早就接上了的：几天前问的一直留着，重开 Fire Ring 也还在
  server.close();
  const file = path.join(dataDir, 'state.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...saved, askedFrom: { claude: Date.now() - 10 * DAY } }));
  start();
  assert.equal(await status('days-ago'), 'waiting');
  assert.ok(Date.now() - JSON.parse(fs.readFileSync(file, 'utf8')).askedFrom.claude > 9 * DAY, '记过一次就不再往后挪');
});
