import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { useHome } from './home.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-stability-'));
const dataDir = path.join(tmpDir, 'data');
const codexHome = path.join(tmpDir, '.codex');
const port = 47000 + Math.floor(Math.random() * 800);
useHome(tmpDir);
Object.assign(process.env, {
  CODEX_HOME: codexHome, FIRE_RING_DATA_DIR: dataDir, FIRE_RING_PORT: String(port),
  FIRE_RING_LONG_POLL_MS: '120', FIRE_RING_REFRESH_MS: '30',
});
const { readCodexGlobalReadState, readCodexSessions } = await import('../src/providers.mjs');
const { readSessions } = await import('../src/sessions.mjs');
const { createTracker, FINISHED_KEEP_MS } = await import('../src/status.mjs');
const { createAlerts } = await import('../src/alerts.mjs');
const { normalizeAlerts } = await import('../src/config.mjs');
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('codex read state: reads sqlite WAL updates and falls back to json when absent', () => {
  const dbFile = path.join(tmpDir, 'codex-state.sqlite');
  const jsonFile = path.join(tmpDir, 'codex-state.json');
  const cache = { key: '', missingSqliteKey: '', mtime: -1, unread: null };

  // Legacy json fallback when sqlite does not exist.
  fs.writeFileSync(jsonFile, JSON.stringify({
    'electron-thread-read-state-v1': {
      unreadByIdentity: { u1: { local: ['legacy-1'] } },
    },
  }));
  const fromJson = readCodexGlobalReadState(dbFile, jsonFile, cache);
  assert.ok(fromJson);
  assert.equal(fromJson.unread.has('legacy-1'), true);

  // Create sqlite in WAL mode with newer timestamp; sqlite should take precedence.
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key));');
  const put = db.prepare('INSERT OR REPLACE INTO settings (scope, key, value) VALUES (?, ?, ?)');
  put.run('global', 'electron-thread-read-state-v1', JSON.stringify({
    unreadByIdentity: { u1: { local: ['thread-a', 'thread-b'] } },
  }));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(dbFile, future, future);
  if (fs.existsSync(dbFile + '-wal')) fs.utimesSync(dbFile + '-wal', future, future);

  const firstSql = readCodexGlobalReadState(dbFile, jsonFile, cache);
  assert.ok(firstSql);
  assert.equal(firstSql.unread.has('thread-a'), true);
  assert.equal(firstSql.unread.has('thread-b'), true);
  assert.equal(firstSql.unread.has('legacy-1'), false);

  // Update via WAL (without checkpointing main db file) and bump WAL mtime.
  put.run('global', 'electron-thread-read-state-v1', JSON.stringify({
    unreadByIdentity: { u1: { local: ['thread-b'] } },
  }));
  const walFile = dbFile + '-wal';
  assert.equal(fs.existsSync(walFile), true);
  const newer = new Date(Date.now() + 10000);
  fs.utimesSync(walFile, newer, newer);

  const secondSql = readCodexGlobalReadState(dbFile, jsonFile, cache);
  assert.ok(secondSql);
  assert.equal(secondSql.unread.has('thread-a'), false);
  assert.equal(secondSql.unread.has('thread-b'), true);
  assert.ok(secondSql.mtime >= firstSql.mtime);

  db.close();
});

test('codex read state: falls back to json if sqlite lacks the read-state key and caches missing key', () => {
  const dbFile = path.join(tmpDir, 'empty-state.sqlite');
  const jsonFile = path.join(tmpDir, 'fallback-state.json');
  const cache = { key: '', missingSqliteKey: '', mtime: -1, unread: null };

  fs.writeFileSync(jsonFile, JSON.stringify({
    'electron-thread-read-state-v1': {
      unreadByIdentity: { u1: { local: ['from-json'] } },
    },
  }));
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL);');
  db.close();
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(dbFile, future, future);

  const res = readCodexGlobalReadState(dbFile, jsonFile, cache);
  assert.ok(res);
  assert.equal(res.unread.has('from-json'), true);
  assert.ok(cache.missingSqliteKey.startsWith('sqlite:'));
  const cachedMissingKey = cache.missingSqliteKey;

  const res2 = readCodexGlobalReadState(dbFile, jsonFile, cache);
  assert.equal(res2.unread.has('from-json'), true);
  assert.equal(cache.missingSqliteKey, cachedMissingKey);

  // Once sqlite gains the key and advances mtime, sqlite takes over.
  const db2 = new DatabaseSync(dbFile);
  db2.prepare('INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)').run(
    'global',
    'electron-thread-read-state-v1',
    JSON.stringify({ unreadByIdentity: { u1: { local: ['from-sqlite-later'] } } }),
  );
  db2.close();
  const later = new Date(Date.now() + 10000);
  fs.utimesSync(dbFile, later, later);

  const res3 = readCodexGlobalReadState(dbFile, jsonFile, cache);
  assert.equal(res3.unread.has('from-sqlite-later'), true);
  assert.equal(res3.unread.has('from-json'), false);
  assert.equal(cache.missingSqliteKey, '');
});

function writeDshSession(dir, id, { title = 'test', running = false, pending = 0, lastPromptAt = 0 } = {}) {
  const full = path.join(dir, `session-${id}.json`);
  fs.writeFileSync(full, JSON.stringify({
    record: {
      identity: { cwd: '/tmp/proj' },
      rows: {
        title: { val: title },
        turnBoundary: { val: { lastTurn: 1, openTurnStartSeq: running ? 1 : null } },
        sessionStats: { val: { turns: 1 } },
        userQuestions: { val: { questions: { active: Array.from({ length: pending }, (_, i) => ({ id: i })) } } },
        sessionListMetadata: { val: { lastPromptAt } },
      },
    },
  }));
  return full;
}

test('dsh sessions: filters old idle sessions by lastPromptAt, preserves active/keepIds, and caches unchanged files', () => {
  const cacheDir = path.join(tmpDir, 'dsh-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const now = 10_000_000_000;
  const recent = now - 60_000;
  const old = now - 48 * 60 * 60 * 1000;

  writeDshSession(cacheDir, 'old-idle', { title: 'old', lastPromptAt: old });
  writeDshSession(cacheDir, 'old-kept', { title: 'kept', lastPromptAt: old });
  writeDshSession(cacheDir, 'old-running', { title: 'run', running: true, lastPromptAt: old });
  writeDshSession(cacheDir, 'old-pending', { title: 'wait', pending: 1, lastPromptAt: old });
  const recentFile = writeDshSession(cacheDir, 'recent-1', { title: 'recent-1', lastPromptAt: recent });
  writeDshSession(cacheDir, 'recent-2', { title: 'recent-2', lastPromptAt: recent - 1000 });
  writeDshSession(cacheDir, 'recent-3', { title: 'recent-3', lastPromptAt: recent - 2000 });

  const first = readSessions({ cacheDir, now, maxAgeMs: 24 * 60 * 60 * 1000, maxIdle: 2, keepIds: new Set(['old-kept']) });
  const ids = new Set(first.map((s) => s.id));
  assert.equal(ids.has('old-idle'), false);
  assert.equal(ids.has('old-kept'), true);
  assert.equal(ids.has('old-running'), true);
  assert.equal(ids.has('old-pending'), true);
  assert.equal(ids.has('recent-1'), true);
  assert.equal(ids.has('recent-2'), true);
  assert.equal(ids.has('recent-3'), false);

  // Unchanged file hits the mtime+size cache.
  const second = readSessions({ cacheDir, now, maxAgeMs: 24 * 60 * 60 * 1000, maxIdle: 2, keepIds: new Set(['old-kept']) });
  assert.equal(first.find((s) => s.id === 'recent-1'), second.find((s) => s.id === 'recent-1'));

  // Modifying the file invalidates the cache.
  writeDshSession(cacheDir, 'recent-1', { title: 'recent-1-updated', lastPromptAt: recent });
  const bumped = new Date(Date.now() + 2000);
  fs.utimesSync(recentFile, bumped, bumped);
  const third = readSessions({ cacheDir, now, maxAgeMs: 24 * 60 * 60 * 1000, maxIdle: 2, keepIds: new Set(['old-kept']) });
  assert.equal(third.find((s) => s.id === 'recent-1')?.title, 'recent-1-updated');
});

test('dsh sessions: evicts deleted files with trailing slash and preserves running->finished transition past 24h', () => {
  const cacheDir = path.join(tmpDir, 'dsh-trailing');
  fs.mkdirSync(cacheDir, { recursive: true });
  const now = 20_000_000_000;
  const old = now - 48 * 60 * 60 * 1000;

  const file = writeDshSession(cacheDir, 'long-run', { title: 'long', running: true, lastPromptAt: old });
  const tracker = createTracker({ now: () => now });
  const pass1 = readSessions({ cacheDir: cacheDir + path.sep, now, keepIds: tracker.runningIds() });
  assert.equal(pass1.length, 1);
  tracker.update(pass1);
  assert.equal(tracker.runningIds().has('long-run'), true);

  writeDshSession(cacheDir, 'long-run', { title: 'long', running: false, lastPromptAt: old });
  const bumped = new Date(Date.now() + 3000);
  fs.utimesSync(file, bumped, bumped);
  const pass2 = readSessions({ cacheDir: cacheDir + path.sep, now, keepIds: new Set([...tracker.finishedIds(), ...tracker.runningIds()]) });
  assert.equal(pass2.length, 1);
  tracker.update(pass2);
  assert.notEqual(tracker.finishedAt('long-run'), null);

  fs.unlinkSync(file);
  const pass3 = readSessions({ cacheDir: cacheDir + path.sep, now });
  assert.equal(pass3.length, 0);
});

test('tracker: prunes expired finished entries at startup and during runtime (24h window)', () => {
  assert.equal(FINISHED_KEEP_MS, 24 * 60 * 60 * 1000);
  let t = 5_000_000_000;
  const saved = [];
  const tracker = createTracker({
    now: () => t,
    finished: {
      stale: t - FINISHED_KEEP_MS - 10_000,
      fresh: t - 10_000,
    },
    onChange: (f) => saved.push(f),
  });

  assert.equal(tracker.finishedAt('stale'), null);
  assert.notEqual(tracker.finishedAt('fresh'), null);
  tracker.update([]);
  assert.equal(saved.length, 1);
  assert.deepEqual(Object.keys(saved[0]), ['fresh']);

  t += FINISHED_KEEP_MS;
  tracker.update([]);
  assert.equal(tracker.finishedAt('fresh'), null);
  assert.equal(tracker.finishedIds().size, 0);
  assert.deepEqual(saved.at(-1), {});
});

test('codex: only a thread seen to leave the unread list was opened; other settings written to the same file say nothing', () => {
  const day = path.join(codexHome, 'sessions', '2026', '01', '01');
  fs.mkdirSync(day, { recursive: true });
  const at = new Date().toISOString();
  for (const [id, source, originator] of [['opened', 'vscode', 'Codex Desktop'], ['unread', 'vscode', 'Codex Desktop'],
    ['watched', 'vscode', 'Codex Desktop'], ['in-terminal', 'cli', 'codex_cli_rs']]) {
    fs.writeFileSync(path.join(day, `rollout-${id}.jsonl`), [
      { timestamp: at, type: 'session_meta', payload: { id, cwd: '/tmp/x', source, originator } },
      { timestamp: at, ordinal: 1, type: 'event_msg', payload: { type: 'task_started' } },
      { timestamp: at, ordinal: 2, type: 'event_msg', payload: { type: 'task_complete' } },
    ].map((r) => JSON.stringify(r) + '\n').join(''));
  }
  const file = path.join(codexHome, '.codex-global-state.json');
  let wrote = Math.ceil(Date.now() / 1000) * 1000;
  const opened = (unread, others = {}) => {
    fs.writeFileSync(file, JSON.stringify({ ...others, 'electron-thread-read-state-v1': { unreadByIdentity: { u1: { local: unread } } } }));
    wrote += 10_000;
    fs.utimesSync(file, new Date(wrote), new Date(wrote));
    const sessions = readCodexSessions();
    assert.equal(sessions.length, 4);
    return Object.fromEntries(sessions.filter((s) => s.viewedAt).map((s) => [s.id, s.viewedAt]));
  };
  assert.deepEqual(opened(['opened', 'unread']), {});
  assert.deepEqual(opened(['opened', 'unread'], { theme: 'dark' }), {}, '改了别的设置，不算看过任何一条');
  const when = { opened: wrote + 10_000 };
  assert.deepEqual(opened(['unread'], { theme: 'dark' }), when);
  assert.deepEqual(opened(['unread'], { theme: 'light' }), when, '看过的时间不跟着别的设置往后挪');
  assert.deepEqual(opened(['opened', 'unread']), {}, '又完成了一轮，还没看');
});

test('tracker: a quick turn in a DeepSeek conversation that was off the list for days still counts as finished', () => {
  let t = 5_000_000_000;
  const tracker = createTracker({ now: () => t });
  const session = (completedTurns) => ({ id: 'dsh-1', provider: 'dsh', running: false, completedTurns });
  tracker.update([session(3)]);
  for (let hour = 0; hour < 30; hour += 1) { t += 60 * 60 * 1000; tracker.update([]); }   // too old to be listed
  tracker.update([session(4)]);   // answered between two reads
  assert.equal(tracker.finishedAt('dsh-1'), t);
});

test('dsh: after a restart too, a quick turn in a conversation left off the list finishes and rings once', () => {
  const cacheDir = path.join(tmpDir, 'dsh-restart');
  fs.mkdirSync(cacheDir, { recursive: true });
  let now = 30_000_000_000;
  const tracker = createTracker({ now: () => now });
  const config = { alerts: normalizeAlerts({}), providers: { dsh: true } };
  const alerts = createAlerts({ now: () => now, config: () => config, quotas: () => [], deepseekBalance: () => null });
  const read = () => {
    const sessions = readSessions({ cacheDir, now, maxIdle: 1, onSkipped: (s) => tracker.baseline(s.id, s.completedTurns) })
      .map((s) => ({ id: s.id, provider: 'dsh', title: s.title, running: s.running, completedTurns: s.completedTurns }));
    tracker.update(sessions);
    for (const s of sessions) Object.assign(s, { finishedAt: tracker.finishedAt(s.id), turnEndedAt: tracker.endedAt(s.id), status: tracker.finishedAt(s.id) ? 'finished' : 'idle' });
    alerts.observe(sessions);
    return sessions.map((s) => s.id);
  };
  const DAY = 24 * 60 * 60 * 1000;
  const turn = (id, lastTurn, lastPromptAt) => {
    const file = writeDshSession(cacheDir, id, { lastPromptAt });
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.record.rows.turnBoundary.val.lastTurn = lastTurn;
    fs.writeFileSync(file, JSON.stringify(data) + ' '.repeat(lastTurn));   // another size, so it is read anew
  };
  turn('days-old', 3, now - 3 * DAY);
  turn('newest', 1, now - 1000);
  turn('past-the-limit', 1, now - 2000);
  assert.deepEqual(read(), ['newest']);
  now += 5000;
  turn('days-old', 4, now);
  read(); read();
  assert.deepEqual(alerts.latest().events.map((e) => [e.kind, e.session]), [['done', 'days-old']]);
});

// Tests run in the network sandbox, which allows no local connections, so
// requests are handed to the server's handler directly.
test('http /state?rev= returns unchanged keepalive on long-poll timeout, and puts small things right then', async (t) => {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    providers: { claude: false, codex: false, dsh: true }, quota: { dsh: true }, proxy: { mode: 'off' }, updates: { autoCheck: false }, onboarded: true,
  }));
  const { CACHE_DIR } = await import('../src/sessions.mjs');
  const { lastBalance } = await import('../src/deepseek-balance.mjs');
  const { startStateServer } = await import('../src/http.mjs');
  assert.ok(CACHE_DIR.startsWith(tmpDir));
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const asking = writeDshSession(CACHE_DIR, 'asking', { pending: 1, lastPromptAt: Date.now() });
  assert.equal(lastBalance().state, 'loading');
  const server = startStateServer(port);
  server.emit('listening');   // the token is written once the port is held
  t.after(() => { server.close(); setTimeout(() => process.exit(0), 50); });
  const get = (url) => new Promise((resolve) => {
    const token = fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim();
    const req = Object.assign(new EventEmitter(), { url, method: 'GET', headers: { host: `127.0.0.1:${port}`, 'x-bridge-token': token } });
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; },
      writeHead(code) { this.statusCode = code; return this; },
      end(body) { resolve({ status: this.statusCode, body: JSON.parse(String(body)) }); },
    });
    server.emit('request', req, res);
  });
  await new Promise((resolve) => setTimeout(resolve, 200));

  const first = await get('/state');
  assert.equal(first.status, 200);
  assert.ok(Array.isArray(first.body.sessions));
  assert.equal(first.body.unchanged, undefined);

  const keepalive = await get('/state?rev=' + first.body.rev);
  assert.equal(keepalive.status, 200);
  assert.equal(keepalive.body.rev, first.body.rev);
  assert.equal(keepalive.body.unchanged, true);
  assert.equal('sessions' in keepalive.body, false);

  // A restart must not land on a number some page already holds.
  assert.ok(first.body.rev > 1e12, '版本号要从启动时间数起，不能从 0');
  // Since when something waits is put right when the poll runs out, though it wakes nobody by itself.
  const later = new Date(Math.ceil(Date.now() / 1000) * 1000 + 60_000);
  fs.utimesSync(asking, later, later);
  const settled = await get('/state?rev=' + first.body.rev);
  assert.equal(settled.body.sessions?.[0]?.updatedAt, later.getTime());
  // No page has asked for /quota, yet the balance was looked up (here: as far as being offline).
  assert.equal(lastBalance().state, 'offline', '余额要由后台自己定时问，不能靠面板页来取');
});
