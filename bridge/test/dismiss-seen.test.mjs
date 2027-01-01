// Clearing a finished row must not also clear a question that appeared after
// the page last looked: the page says what it saw, and only a "waiting" it saw
// is put aside.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { useHome } from './home.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-dismiss-'));
const dataDir = path.join(home, 'data');
const port = 47000 + Math.floor(Math.random() * 800);
useHome(home);
Object.assign(process.env, {
  CODEX_HOME: path.join(home, '.codex'),
  FIRE_RING_DATA_DIR: dataDir,
  FIRE_RING_PORT: String(port),
  FIRE_RING_REFRESH_MS: '100',
});
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
  providers: { claude: true, codex: false, dsh: false }, updates: { autoCheck: false }, onboarded: true,
}));

// A Claude session waiting on a question it asked.
const file = path.join(home, '.claude', 'projects', '-tmp-demo', 's1.jsonl');
fs.mkdirSync(path.dirname(file), { recursive: true });
const at = new Date().toISOString();
fs.writeFileSync(file, [
  { type: 'user', sessionId: 's1', cwd: '/tmp/demo', timestamp: at, message: { role: 'user', content: 'go' } },
  { type: 'assistant', sessionId: 's1', cwd: '/tmp/demo', timestamp: at, message: { role: 'assistant', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: {} }] } },
].map((r) => JSON.stringify(r)).join('\n') + '\n');

const { startStateServer } = await import('../src/http.mjs');
const server = startStateServer(port);
server.emit('listening');   // 令牌在占到端口后才写出；测试环境未必真能监听
test.after(() => { server.close(); setTimeout(() => process.exit(0), 50); });

// Tests run in the network sandbox, which allows no local connections, so
// requests are handed to the server's handler directly.
function call(url) {
  return new Promise((resolve) => {
    const token = fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim();
    const req = Object.assign(new EventEmitter(), { url, method: 'POST', headers: { host: `127.0.0.1:${port}`, 'x-bridge-token': token } });
    const res = {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; },
      writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers || {}); return this; },
      end(body) { resolve({ status: this.statusCode, body: String(body ?? '') }); },
    };
    server.emit('request', req, res);
  });
}
const ignored = () => {
  const file = path.join(dataDir, 'state.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).ignoredWaiting || {} : {};
};
const dismiss = (seen) => call(`/dismiss?id=s1${seen ? '&seen=' + seen : ''}`);
const settle = () => new Promise((r) => setTimeout(r, 400));

test('clearing a finished row leaves a newer question waiting', async () => {
  await settle();
  assert.equal((await dismiss('finished')).status, 200);
  assert.equal(ignored().s1, undefined);
});

test('clearing the question itself puts it aside', async () => {
  await dismiss('waiting');
  assert.ok('s1' in ignored());
});
