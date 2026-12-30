import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readCodexGlobalReadState } from '../src/providers.mjs';
import { readSessions } from '../src/sessions.mjs';
import { createTracker, FINISHED_KEEP_MS } from '../src/status.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-stability-'));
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

test('http /state?rev= returns unchanged keepalive on long-poll timeout without resending full snapshot', async () => {
  const prevData = process.env.FIRE_RING_DATA_DIR;
  const prevPoll = process.env.FIRE_RING_LONG_POLL_MS;
  const prevRefresh = process.env.FIRE_RING_REFRESH_MS;
  const dataDir = path.join(tmpDir, 'http-data');
  fs.mkdirSync(dataDir, { recursive: true });
  process.env.FIRE_RING_DATA_DIR = dataDir;
  process.env.FIRE_RING_LONG_POLL_MS = '120';
  process.env.FIRE_RING_REFRESH_MS = '60000';

  const { startStateServer } = await import(`../src/http.mjs?t=${Date.now()}`);
  const server = startStateServer(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const token = fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim();
  const headers = { 'X-Bridge-Token': token };

  try {
    const firstRes = await fetch(`http://127.0.0.1:${port}/state`, { headers });
    assert.equal(firstRes.status, 200);
    const first = await firstRes.json();
    assert.ok(Array.isArray(first.sessions));
    assert.equal(first.unchanged, undefined);

    const keepaliveRes = await fetch(`http://127.0.0.1:${port}/state?rev=${first.rev}`, { headers });
    assert.equal(keepaliveRes.status, 200);
    const keepalive = await keepaliveRes.json();
    assert.equal(keepalive.rev, first.rev);
    assert.equal(keepalive.unchanged, true);
    assert.equal('sessions' in keepalive, false);
  } finally {
    server.close();
    if (prevData === undefined) delete process.env.FIRE_RING_DATA_DIR; else process.env.FIRE_RING_DATA_DIR = prevData;
    if (prevPoll === undefined) delete process.env.FIRE_RING_LONG_POLL_MS; else process.env.FIRE_RING_LONG_POLL_MS = prevPoll;
    if (prevRefresh === undefined) delete process.env.FIRE_RING_REFRESH_MS; else process.env.FIRE_RING_REFRESH_MS = prevRefresh;
  }
});
