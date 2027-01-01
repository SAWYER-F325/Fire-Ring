import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-extra-providers-'));
const agyRoot = path.join(home, 'antigravity');
const cursorRoot = path.join(home, 'cursor');
const grokRoot = path.join(home, 'grok');
const grokDesktopRoot = path.join(home, 'grok-desktop');
const dataDir = path.join(home, 'data');

process.env.FIRE_RING_DATA_DIR = dataDir;
process.env.FIRE_RING_ANTIGRAVITY_HOME = agyRoot;
process.env.FIRE_RING_CURSOR_HOME = cursorRoot;
process.env.FIRE_RING_GROK_HOME = grokRoot;
process.env.FIRE_RING_GROK_DESKTOP_HOME = grokDesktopRoot;

fs.mkdirSync(agyRoot, { recursive: true });
fs.mkdirSync(cursorRoot, { recursive: true });
fs.mkdirSync(grokRoot, { recursive: true });
fs.mkdirSync(grokDesktopRoot, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

const { readAntigravitySessions, readAntigravityQuota } = await import('../src/provider-antigravity.mjs');
const { readCursorSessions, readCursorQuota, recordCursorHook, clearCursorHooksForTest } = await import('../src/provider-cursor.mjs');
const { readGrokSessions, readGrokQuota, recordGrokHook, clearGrokHooksForTest } = await import('../src/provider-grok.mjs');
const {
  cursorHookState, connectCursorHooks, disconnectCursorHooks,
  grokHookState, connectGrokHooks, disconnectGrokHooks,
} = await import('../src/integrations.mjs');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('Antigravity reads top-level conversations, ignores subagents and untitled CLI runs, detects waiting', () => {
  const dbPath = path.join(agyRoot, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      workspace_uris text NOT NULL DEFAULT "",
      not_fully_idle numeric NOT NULL DEFAULT 0,
      killed numeric NOT NULL DEFAULT 0,
      nesting_depth integer NOT NULL DEFAULT 0,
      parent_conversation_id text NOT NULL DEFAULT "",
      last_modified_time datetime NOT NULL
    );
  `);
  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
  const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?)`);
  insert.run('conv-run', 'Refactoring Build', 'CASCADE_RUN_STATUS_RUNNING', '', '["file:///Users/demo/my%20app"]', 1, 0, 0, '', iso(-10_000));
  insert.run('conv-wait', 'Confirm Plan', 'CASCADE_RUN_STATUS_IDLE', '', '["file:///Users/demo/web"]', 0, 0, 0, '', iso(-20_000));
  insert.run('conv-sub', 'Child Task', 'CASCADE_RUN_STATUS_RUNNING', '', '', 1, 0, 1, 'conv-run', iso(-5_000));
  insert.run('conv-headless', '', 'CASCADE_RUN_STATUS_IDLE', 'CORTEX_TRAJECTORY_SOURCE_CLI', '', 0, 0, 0, '', iso(-5_000));
  db.close();

  const logDir = path.join(agyRoot, 'brain', 'conv-wait', '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'transcript.jsonl'),
    JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: { tool: 'ask_question' } }) + '\n');

  const sessions = readAntigravitySessions(now);
  assert.deepEqual(sessions.map((s) => s.id), ['conv-run', 'conv-wait']);
  assert.equal(sessions[0].running, true);
  assert.equal(sessions[0].cwd, '/Users/demo/my app');
  assert.equal(sessions[1].waiting, true);
  assert.equal(sessions[1].running, false);
});

test('Cursor reads local transcripts and merges real-time hook transitions', () => {
  clearCursorHooksForTest();
  const now = Date.now();
  const tDir = path.join(cursorRoot, 'projects', 'Users-demo-web', 'agent-transcripts', 'c-1');
  fs.mkdirSync(tDir, { recursive: true });
  fs.writeFileSync(path.join(tDir, 'c-1.jsonl'), [
    JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '<timestamp>now</timestamp>\n<user_query>\n修复登录页样式\n</user_query>' }] } }),
    JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text: '好了' }] } }),
  ].join('\n') + '\n');

  let list = readCursorSessions(now);
  assert.equal(list.length, 1);
  assert.equal(list[0].title, '修复登录页样式');
  assert.equal(list[0].running, false);
  assert.deepEqual(list[0].open, { kind: 'url', value: 'cursor://anysphere.cursor-deeplink/agent?id=c-1' });

  recordCursorHook({ hook_event_name: 'beforeSubmitPrompt', conversation_id: 'c-2', workspace_roots: [home], prompt: '加一个导出按钮' }, now);
  list = readCursorSessions(now + 500);
  const c2 = list.find((s) => s.id === 'c-2');
  assert.equal(c2.running, true);
  assert.equal(c2.title, '加一个导出按钮');
  assert.deepEqual(c2.open, { kind: 'url', value: 'cursor://anysphere.cursor-deeplink/agent?id=c-2' });

  recordCursorHook({ hook_event_name: 'stop', conversation_id: 'c-2' }, now + 2000);
  const c2Done = readCursorSessions(now + 2500).find((s) => s.id === 'c-2');
  assert.equal(c2Done.running, false);
});

test('a conversation whose id would not survive in a link only brings its app forward', () => {
  clearCursorHooksForTest();
  recordCursorHook({ hook_event_name: 'stop', conversation_id: 'x&id=../y' });
  assert.equal(readCursorSessions().find((s) => s.id === 'x&id=../y').open.kind, 'app');
  clearCursorHooksForTest();
});

test('on Windows a long task keeps running while its transcript grows, wherever the app says that is', { skip: process.platform !== 'win32' }, () => {
  clearCursorHooksForTest();
  const now = Date.now();
  const file = path.join(home, 'elsewhere.jsonl');
  fs.writeFileSync(file, '{}\n');
  const began = now - 60 * 60_000;
  for (const [id, transcript_path] of [['c-grows', file], ['c-gone', path.join(home, 'missing.jsonl')]]) {
    recordCursorHook({ hook_event_name: 'beforeSubmitPrompt', conversation_id: id, prompt: 'x', transcript_path }, began);
  }
  const running = Object.fromEntries(readCursorSessions(now).map((s) => [s.id, s.running]));
  assert.equal(running['c-grows'], true);
  assert.equal(running['c-gone'], false);
  clearCursorHooksForTest();
});

test('Cursor hook connect preserves existing user hooks and disconnect removes only Fire Ring entries', () => {
  const hooksFile = path.join(cursorRoot, 'hooks.json');
  const existing = { version: 1, hooks: { stop: [{ command: '/usr/local/bin/other-tool --flag' }] } };
  fs.writeFileSync(hooksFile, JSON.stringify(existing, null, 2));

  assert.equal(cursorHookState(), 'off');
  assert.equal(connectCursorHooks(), 'on');
  const afterConnect = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
  assert.equal(afterConnect.hooks.stop.length, 2);
  assert.equal(afterConnect.hooks.stop[0].command, '/usr/local/bin/other-tool --flag');

  assert.equal(disconnectCursorHooks(), 'off');
  const afterDisconnect = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
  assert.deepEqual(afterDisconnect.hooks, existing.hooks);
});

test('连接 Grok Build 时，读不懂的 hooks.json 一个字都不动；开头带标记的照样认得', () => {
  const hooksFile = path.join(cursorRoot, 'hooks.json');
  const mine = { version: 1, hooks: { stop: [{ command: 'mine' }] } };
  for (const broken of ['{ "hooks": { "stop": [ // 我的', '[]', '', '{"hooks":{"stop":{"mine":1}}}', '{"hooks":[1]}']) {
    fs.writeFileSync(hooksFile, broken);
    assert.throws(() => connectCursorHooks(), /没有改动它/);
    assert.equal(fs.readFileSync(hooksFile, 'utf8'), broken);
  }
  fs.writeFileSync(hooksFile, '\uFEFF' + JSON.stringify(mine));
  assert.equal(connectCursorHooks(), 'on');
  assert.equal(JSON.parse(fs.readFileSync(hooksFile, 'utf8')).hooks.stop[0].command, 'mine');
  assert.equal(disconnectCursorHooks(), 'off');
  assert.deepEqual(JSON.parse(fs.readFileSync(hooksFile, 'utf8')).hooks, mine.hooks);

  // 文件是 Fire Ring 新建的，你后来在里面加了别的：断开时只拿走自己的
  for (const name of [hooksFile, hooksFile + '.fire-ring-backup']) fs.rmSync(name, { force: true });
  connectCursorHooks();
  fs.writeFileSync(hooksFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(hooksFile, 'utf8')), theme: 'mine' }));
  disconnectCursorHooks();
  assert.deepEqual(JSON.parse(fs.readFileSync(hooksFile, 'utf8')), { version: 1, hooks: {}, theme: 'mine' });
  fs.rmSync(hooksFile);
  connectCursorHooks();
  disconnectCursorHooks();
  assert.equal(fs.existsSync(hooksFile), false);
});

test('Grok reads CLI updates.jsonl, deduplicates with Grok Desktop, and handles standalone hooks cleanly', () => {
  clearGrokHooksForTest();
  const now = Date.now();
  const cliDir = path.join(grokRoot, 'sessions', '%2Ftmp%2Fproj', 'grok-cli-1');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(path.join(cliDir, 'summary.json'), JSON.stringify({
    info: { id: 'grok-cli-1', cwd: '/tmp/proj' },
    session_summary: '排查接口超时',
    updated_at: new Date(now - 5000).toISOString(),
  }));
  fs.writeFileSync(path.join(cliDir, 'updates.jsonl'), [
    JSON.stringify({ timestamp: Math.floor((now - 4000) / 1000), params: { update: { sessionUpdate: 'tool_call' } } }),
  ].join('\n') + '\n');

  // Desktop index referencing the same agentSessionId + a desktop-only session
  fs.writeFileSync(path.join(grokDesktopRoot, 'sessions_index.json'), JSON.stringify([
    { id: 'desk-link', title: '桌面端标题', agentSessionId: 'grok-cli-1', updatedAt: new Date(now - 3000).toISOString(), archived: false },
    { id: 'desk-only', title: '纯桌面会话', agentSessionId: null, updatedAt: new Date(now - 2000).toISOString(), archived: false },
  ]));
  const deskMsgDir = path.join(grokDesktopRoot, 'sessions', 'desk-only');
  fs.mkdirSync(deskMsgDir, { recursive: true });
  fs.writeFileSync(path.join(deskMsgDir, 'messages.json'), JSON.stringify([
    { id: 'm1', role: 'user', content: 'hi' },
  ]));

  const sessions = readGrokSessions(now);
  assert.equal(sessions.length, 2);
  const linked = sessions.find((s) => s.id === 'grok-cli-1');
  assert.equal(linked.title, '桌面端标题');
  assert.equal(linked.running, true);
  assert.equal(linked.open.value, 'com.grokapp.desktop');

  const deskOnly = sessions.find((s) => s.id === 'desk-only');
  assert.equal(deskOnly.running, true);

  recordGrokHook({ hook_event_name: 'Stop', session_id: 'grok-hook-only', cwd: '/tmp/proj' }, now);
  assert.equal(readGrokSessions(now + 1000).find((s) => s.id === 'grok-hook-only').running, false);

  // Standalone Grok hook file lifecycle
  const otherHook = path.join(grokRoot, 'hooks', 'other.json');
  fs.mkdirSync(path.dirname(otherHook), { recursive: true });
  fs.writeFileSync(otherHook, '{"hooks":{}}');
  assert.equal(grokHookState(), 'off');
  assert.equal(connectGrokHooks(), 'on');
  assert.equal(fs.existsSync(otherHook), true);
  assert.equal(disconnectGrokHooks(), 'off');
  assert.equal(fs.existsSync(otherHook), true);
});

test('Antigravity, Cursor, and Grok quota readers return local real-time usage and billing windows', () => {
  const now = Date.now();
  // Antigravity transcript token usage
  const agyLog = path.join(agyRoot, 'brain', 'conv-run', '.system_generated', 'logs');
  fs.mkdirSync(agyLog, { recursive: true });
  fs.writeFileSync(path.join(agyLog, 'transcript.jsonl'), JSON.stringify({
    type: 'PLANNER_RESPONSE', created_at: new Date(now - 60_000).toISOString(),
    model: 'gemini-4-neon', input_tokens: 1200, cache_read_tokens: 8000, output_tokens: 600,
  }) + '\n');
  const aq = readAntigravityQuota(now);
  assert.equal(aq.state, 'ok');
  assert.equal(aq.localUsage.fiveHour.messages, 1);
  assert.equal(aq.localUsage.fiveHour.totalTokens, 9800);

  // Cursor local membership from state.vscdb
  const cursorDbPath = path.join(home, 'cursor-state.vscdb');
  process.env.FIRE_RING_CURSOR_STORAGE_DB = cursorDbPath;
  const cdb = new DatabaseSync(cursorDbPath);
  cdb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);');
  cdb.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('cursorAuth/stripeMembershipType', 'pro');
  cdb.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('cursorAuth/stripeSubscriptionStatus', 'active');
  cdb.close();
  const cq = readCursorQuota(now);
  assert.equal(cq.state, 'ok');
  assert.equal(cq.plan, 'pro');

  // Grok desktop account_billing_cache.json + CLI usage.json
  fs.writeFileSync(path.join(grokDesktopRoot, 'account_billing_cache.json'), JSON.stringify({
    available: true,
    subscriptionTier: 'SuperGrok',
    creditUsagePercent: 12,
    remainingPercent: 88,
    resetsAt: new Date(now + 3 * 86_400_000).toISOString(),
    products: [{ productId: 2, label: 'Grok Build', usedPercent: 12 }],
    fetchedAt: new Date(now - 60_000).toISOString(),
  }));
  const gUsageDir = path.join(grokRoot, 'sessions', '%2Ftmp%2Fproj', 'grok-cli-1');
  fs.writeFileSync(path.join(gUsageDir, 'usage.json'), JSON.stringify({
    updatedAt: new Date(now - 30_000).toISOString(),
    session: { primaryModelId: 'grok-4.7-build', turnCount: 2, totalTokens: 54000 },
    turns: [{ endedAt: new Date(now - 30_000).toISOString(), totalTokens: 54000, primaryModelId: 'grok-4.7-build' }],
  }));
  const gq = readGrokQuota(now);
  assert.equal(gq.state, 'ok');
  assert.equal(gq.plan, 'SuperGrok');
  assert.equal(gq.windows[0].leftPercent, 88);
  assert.equal(gq.extras[0].label, 'Grok Build');
  assert.equal(gq.localUsage.fiveHour.totalTokens, 54000);
});

// 用户本机 2026-12-05 的真实格式：最后一步类型 17，metadata 开头是时间，正文里有原因。
const agyStep = (type, atMs, text = '') => {
  const varint = (n) => { const out = []; for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128); return [...out, n]; };
  const time = [8, ...varint(Math.floor(atMs / 1000)), 16, 1];
  return [type, Buffer.from([10, time.length, ...time, 24, 5]), Buffer.concat([Buffer.from([0x22, 0xff, 0x67]), Buffer.from(text), Buffer.from([0x52, 0])])];
};
const AGY_LIMIT = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h54m47s.{ "metadata": { "model": "gemini-4-carbon-high" } }';
function agyConversation(id, { title = id, ago = 60_000, status = 'CASCADE_RUN_STATUS_IDLE', source = '', root = agyRoot, steps }) {
  const list = new DatabaseSync(path.join(agyRoot, 'conversation_summaries.db'));
  list.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, title, status, source, '', 0, 0, 0, '', new Date(Date.now() - ago).toISOString());
  list.close();
  fs.mkdirSync(path.join(root, 'conversations'), { recursive: true });
  const file = path.join(root, 'conversations', id + '.db');
  fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, metadata blob, step_payload blob)');
  steps.forEach((step, i) => db.prepare('INSERT INTO steps VALUES (?,?,?,?)').run(i, ...step));
  db.close();
}
const agyOf = (id) => readAntigravitySessions().find((s) => s.id === id);

test('Antigravity 被额度停在半路：算待续，带上几点重置；继续之后就清掉', async () => {
  const { stopShows } = await import('../src/status.mjs');
  const at = Math.floor(Date.now() / 1000) * 1000 - 60_000;
  const resetsAt = at + (3 * 3600 + 54 * 60 + 47) * 1000;
  agyConversation('stop-limit', { steps: [agyStep(15, at - 5000), agyStep(17, at, AGY_LIMIT)] });
  const s = agyOf('stop-limit');
  assert.deepEqual(s.stop, { at, reason: 'limit', resetsAt, scope: 'gemini' });
  assert.deepEqual([s.running, s.quietEnd, stopShows(s)], [false, true, true]);
  // 别的错误
  agyConversation('stop-error', { steps: [agyStep(17, at, 'Agent execution terminated due to error.')] });
  assert.deepEqual(agyOf('stop-error').stop, { at, reason: 'error', resetsAt: null, scope: null });
  // 出错后自己重试、又接着跑完的，和还在重试的，都不算
  agyConversation('stop-limit', { steps: [agyStep(17, at, AGY_LIMIT), agyStep(15, at + 1000)] });
  assert.deepEqual([agyOf('stop-limit').stop, agyOf('stop-limit').quietEnd], [null, false]);
  agyConversation('stop-error', { status: 'CASCADE_RUN_STATUS_RUNNING', steps: [agyStep(17, at, 'API error (attempt 1)')] });
  assert.deepEqual([agyOf('stop-error').stop, agyOf('stop-error').running], [null, true]);
  // 读的时候不在 Antigravity 的文件夹里留下东西
  assert.deepEqual(fs.readdirSync(path.join(agyRoot, 'conversations')).filter((n) => !n.endsWith('.db')), []);
});

test('Antigravity 每周额度停住几天的还在列表里，普通的旧对话不列；命令行跑得多也不挤掉桌面版的', () => {
  const DAY = 24 * 60 * 60_000;
  const at = Date.now() - 3 * DAY;
  agyConversation('week-held', { ago: 3 * DAY, steps: [agyStep(17, at, AGY_LIMIT.replace('3h54m47s', '4d2h'))] });
  agyConversation('week-old', { ago: 3 * DAY, steps: [agyStep(15, at)] });
  agyConversation('week-gone', { ago: 3 * DAY, steps: [agyStep(17, at, AGY_LIMIT)] });
  for (let i = 0; i < 40; i++) agyConversation('titled-' + i, { source: 'CORTEX_TRAJECTORY_SOURCE_CLI', ago: 1000, root: path.join(home, 'antigravity-cli'), steps: [agyStep(15, Date.now())] });
  const ids = readAntigravitySessions().map((s) => s.id);
  assert.deepEqual(['week-held', 'week-old', 'week-gone', 'stop-error'].map((id) => ids.includes(id)), [true, false, false, true]);
});

test('Antigravity 有标题的命令行对话，文件在另一个文件夹里，也认得出待续；每组模型分得清', () => {
  const at = Date.now() - 60_000;
  const cli = { source: 'CORTEX_TRAJECTORY_SOURCE_CLI', ago: 500, root: path.join(home, 'antigravity-cli') };
  agyConversation('cli-stop', { ...cli, steps: [agyStep(17, at, AGY_LIMIT.replace('gemini-4-carbon-high', 'claude-opus'))] });
  agyConversation('cli-unsaid', { ...cli, steps: [agyStep(17, at, AGY_LIMIT.replace(/\{.*/, ''))] });
  assert.deepEqual([agyOf('cli-stop').stop.scope, agyOf('cli-unsaid').stop.scope], ['3p', null]);
});

test('Antigravity 正在写的对话也读得到最新一步', () => {
  const at = Date.now() - 60_000;
  agyConversation('writing', { steps: [agyStep(15, at)] });
  assert.equal(agyOf('writing').stop, null);
  const writer = new DatabaseSync(path.join(agyRoot, 'conversations', 'writing.db'));
  try {
    writer.prepare('INSERT INTO steps VALUES (?,?,?,?)').run(1, ...agyStep(17, at, AGY_LIMIT));
    assert.equal(agyOf('writing').stop?.reason, 'limit');   // 还在 -wal 里，没并进主文件
    writer.prepare('INSERT INTO steps VALUES (?,?,?,?)').run(2, ...agyStep(15, at));
    assert.equal(agyOf('writing').stop, null);
  } finally { writer.close(); }
});

test('旧一点的 Node 打不开带参数的地址时，退回普通只读打开', () => {
  const src = fs.readFileSync(new URL('../src/provider-antigravity.mjs', import.meta.url), 'utf8');
  assert.match(src, /ERR_INVALID_ARG_TYPE'\) throw error;\s+return new DatabaseSync\(file, \{ readOnly: true \}\)/);
  assert.throws(() => new DatabaseSync({}, { readOnly: true }), { code: 'ERR_INVALID_ARG_TYPE' });
});
