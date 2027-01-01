// DeepSeek Harness 的插件断了（合盖、它没开、Fire Ring 刚重开），只是暂时问不到，不等于你回答了。
// 没清掉的一直显示「等你」，连回来不再响一遍；清掉的不再冒出来。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { useHome } from './home.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-dsh-away-'));
const data = path.join(dir, 'data');
const cache = path.join(dir, 'cache');
useHome(dir);
const port = 46000 + Math.floor(Math.random() * 800);
Object.assign(process.env, { FIRE_RING_DATA_DIR: data, DSH_BRIDGE_CACHE_DIR: cache, FIRE_RING_PORT: String(port), FIRE_RING_REFRESH_MS: '20' });
for (const folder of [data, cache]) fs.mkdirSync(folder, { recursive: true });
fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
  providers: { claude: false, codex: false, dsh: true }, proxy: { mode: 'off' }, updates: { autoCheck: false }, onboarded: true,
}));
const [KEPT, CLEARED] = ['1', '2'].map((n) => n.repeat(8) + '-0000-4000-8000-000000000000');
const began = Date.now() - 60_000;
// What is waited for is known from the plugin alone: the files say nothing of it.
const write = (id, at) => {
  const file = path.join(cache, `session-${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ record: { identity: { cwd: '/tmp/p' }, rows: { title: { val: id.slice(0, 1) }, turnBoundary: { val: { lastTurn: 1, openTurnStartSeq: 1 } }, sessionListMetadata: { val: { lastPromptAt: began } } } } }));
  fs.utimesSync(file, new Date(at), new Date(at));
};
write(KEPT, began);
write(CLEARED, began);

test('the plugin falling silent is not an answer', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { startStateServer } = await import('../src/http.mjs');
  let server;
  const start = () => { server = startStateServer(port); server.emit('listening'); };   // the token is written once the port is held
  start();
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
  const call = (url, body) => new Promise((resolve) => {
    const token = fs.readFileSync(path.join(data, 'token'), 'utf8').trim();
    const req = Object.assign(new EventEmitter(), { url, method: body ? 'POST' : 'GET', headers: { host: `127.0.0.1:${port}`, 'x-bridge-token': token } });
    const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; },
      writeHead(code) { this.statusCode = code; return this; }, end(text) { resolve(JSON.parse(String(text || '{}'))); } });
    server.emit('request', req, res);
    if (body) { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); }
  });
  const reports = (pending) => call('/dsh-live', { running: [KEPT, CLEARED], pending });
  const statuses = async () => { const { sessions } = await call('/state'); return [KEPT, CLEARED].map((id) => sessions.find((s) => s.id === id)?.status).join(); };
  const looked = () => new Promise((resolve) => setTimeout(resolve, 100));   // it has read everything again by itself
  const rings = async () => (await call('/state')).alerts.events.filter((e) => e.kind === 'wait').length;

  await reports([]);
  await reports([KEPT, CLEARED]);
  assert.equal(await statuses(), 'waiting,waiting');
  await call('/dismiss?id=' + CLEARED + '&seen=waiting', {});
  assert.equal(await statuses(), 'waiting,running');
  const rung = await rings();

  t.mock.timers.tick(10 * 60_000);      // the lid was closed
  await looked();
  assert.equal(await statuses(), 'waiting,running', '断着的时候');
  await reports([KEPT, CLEARED]);
  assert.equal(await statuses(), 'waiting,running', '连回来以后');
  assert.equal(await rings(), rung, '同一个问题不再响一遍');

  server.close();                       // Fire Ring opened again, before the plugin has found it
  start();
  await looked();
  await reports([KEPT, CLEARED]);
  assert.equal(await statuses(), 'waiting,running', 'Fire Ring 重开以后');

  await reports([KEPT]);                // answered
  await reports([KEPT, CLEARED]);       // and asked something else
  assert.equal(await statuses(), 'waiting,waiting');
});
