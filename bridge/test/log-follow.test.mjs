// Logs are read only from where the last refresh stopped. These check that
// reading in steps gives the same answer as reading the whole file once.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { useHome } from './home.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-follow-'));
useHome(home);
process.env.CODEX_HOME = path.join(home, '.codex');
process.env.FIRE_RING_CURSOR_HOME = path.join(home, '.cursor');
const { readClaudeSessions, readCodexSessions, parseClaude, parseCodex } = await import('../src/providers.mjs');
const { readCursorSessions } = await import('../src/provider-cursor.mjs');

const now = () => new Date().toISOString();
const line = (record) => JSON.stringify(record) + '\n';
const user = (text) => line({ type: 'user', sessionId: 's1', cwd: '/tmp/demo', timestamp: now(), message: { role: 'user', content: text } });
const done = () => line({ type: 'assistant', sessionId: 's1', cwd: '/tmp/demo', timestamp: now(), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } });

// mtime alone can stay the same within one tick; size always moves here.
const claudeFile = path.join(home, '.claude', 'projects', '-tmp-demo', 's1.jsonl');
const only = () => {
  const list = readClaudeSessions();
  assert.equal(list.length, 1);
  return list[0];
};

test('appended lines are picked up, a half-written line waits', () => {
  fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
  fs.writeFileSync(claudeFile, user('first ask'));
  assert.equal(only().running, true);

  const finish = done();
  fs.appendFileSync(claudeFile, finish.slice(0, 40));
  assert.equal(only().running, true, 'a line still being written changes nothing');

  fs.appendFileSync(claudeFile, finish.slice(40));
  const stepped = only();
  assert.equal(stepped.running, false);
  assert.equal(stepped.title, 'first ask');
  const whole = parseClaude(claudeFile);
  assert.equal(stepped.running, whole.running);
  assert.equal(stepped.title, whole.title);
  assert.equal(stepped.updatedAt, whole.updatedAt);
});

test('a replaced file is read again from the start', () => {
  const next = claudeFile + '.new';
  fs.writeFileSync(next, user('second ask'));
  fs.renameSync(next, claudeFile);
  const session = only();
  assert.equal(session.title, 'second ask');
  assert.equal(session.running, true);
});

test('a line longer than one read chunk is read whole', () => {
  const big = 'x'.repeat(9 * 1024 * 1024);
  fs.writeFileSync(claudeFile, user('big ask') + user(big) + done());
  const session = only();
  assert.equal(session.title, 'big ask');
  assert.equal(session.running, false);
});

test('codex logs read in steps match a whole read', () => {
  const file = path.join(home, '.codex', 'sessions', '2026', '12', '06', 'rollout-x.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, line({ type: 'session_meta', timestamp: now(), payload: { id: 'c1', cwd: '/tmp/shop', thread_source: 'user' } })
    + line({ type: 'event_msg', timestamp: now(), ordinal: 1, payload: { type: 'task_started' } }));
  assert.equal(readCodexSessions()[0].running, true);
  fs.appendFileSync(file, line({ type: 'event_msg', timestamp: now(), ordinal: 2, payload: { type: 'task_complete' } }));
  const stepped = readCodexSessions()[0];
  assert.equal(stepped.running, false);
  assert.equal(stepped.running, parseCodex(file).running);
});

test('a cursor session left on a question stops counting as running once stale', () => {
  const file = path.join(home, '.cursor', 'projects', 'demo', 'agent-transcripts', 'cur-1', 'cur-1.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, line({ role: 'user', message: { content: [{ type: 'text', text: 'fix it' }] } }));
  const mtime = fs.statSync(file).mtimeMs;
  const at = (minutes) => readCursorSessions(mtime + minutes * 60_000).find((s) => s.id === 'cur-1');
  assert.equal(at(1).running, true);
  const later = at(30);
  assert.equal(later.running, false, 'unchanged file, later refresh: no longer running');
  assert.equal(later.quietEnd, true, 'gone quiet, not finished: no completion alert');
});

// Windows stamps files by a clock that moves only every 16 ms.
const tick = () => new Promise((resolve) => setTimeout(resolve, 40));

test('a file rewritten in place without growing is read again', async () => {
  await tick();
  fs.writeFileSync(claudeFile, user('one') + done());
  assert.equal(only().running, false);
  const text = fs.readFileSync(claudeFile, 'utf8').replace('"end_turn"', '"tool_use"');
  await tick();
  fs.writeFileSync(claudeFile, text);
  assert.equal(only().running, true);
});

test('a same-size file put in place with the old times is read again', async () => {
  await tick();
  fs.writeFileSync(claudeFile, user('one') + done());
  assert.equal(only().running, false);
  const { atime, mtime } = fs.statSync(claudeFile);
  const next = claudeFile + '.new';
  await tick();
  fs.writeFileSync(next, fs.readFileSync(claudeFile, 'utf8').replace('"end_turn"', '"tool_use"'));
  fs.utimesSync(next, atime, mtime);
  fs.renameSync(next, claudeFile);
  assert.equal(only().running, true);
});

test('whether a file changed is judged by its length as well as its time', () => {
  // Two writes within one step of Windows' clock (about 15 ms) bear the same time.
  const src = new URL('../src/', import.meta.url);
  for (const name of fs.readdirSync(src).filter((n) => n.endsWith('.mjs'))) {
    fs.readFileSync(new URL(name, src), 'utf8').split('\n').forEach((line, i) => {
      const compares = /mtime(?:Ms)?\s*[!=]==|[!=]==\s*[\w.]*mtime/.test(line) || /':'\s*\+\s*[\w.]*mtime|key\s*=.*mtime|mtimeMs\s*\+\s*':'/.test(line);
      if (compares) assert.match(line, /size/, `${name}:${i + 1} 只比了修改时间，把文件长短也比上`);
    });
  }
});
