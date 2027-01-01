// 后台对每个请求都核对令牌（本机端口整台 Mac 共用，来源也能随便填）。
// 这里守着每个调用方都带上令牌：漏一处，那个入口在装好的 App 里就会一直 403。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { useHome } from './home.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('页面只通过带令牌的 api() 访问后台', () => {
  const pages = fs.readdirSync(path.join(root, 'app')).filter((name) => name.endsWith('.html'));
  for (const page of pages) {
    const html = read('app/' + page);
    if (!html.includes('127.0.0.1:47821')) continue;
    const fetches = html.match(/fetch\(/g) || [];
    assert.equal(fetches.length, 1, page + '：访问后台只能用 api()，不要直接 fetch(ENDPOINT …)，否则带不上 X-Bridge-Token');
    assert.match(html, /fetch\(ENDPOINT \+ path, \{[\s\S]{0,120}'X-Bridge-Token': window\.__BRIDGE_TOKEN__/, page + '：api() 必须带 X-Bridge-Token');
  }
});

test('App 原生请求都经过 bridgeRequest()', () => {
  for (const file of fs.readdirSync(path.join(root, 'app')).filter((name) => name.endsWith('.swift'))) {
    const swift = read('app/' + file);
    const direct = swift.split('\n').filter((line) => line.includes('bridgeURL') && !line.includes('static let bridgeURL')
      && !line.includes('URL(string: bridgeURL + path)'));
    assert.deepEqual(direct, [], file + '：请用 Self.bridgeRequest(path) 构造请求，它会带上令牌');
  }
});

test('DeepSeek 插件的请求都带令牌，安装时写入真实令牌', () => {
  const client = read('integrations/deepseek-harness/client.js');
  assert.equal((client.match(/fetch\(/g) || []).length, 1, 'client.js：访问后台只能用 call()，它会带上令牌');
  assert.match(client, /const TOKEN = '__FIRE_RING_TOKEN__';/);
  assert.match(read('bridge/src/integrations.mjs'), /installPlugin\(source\)[\s\S]*installPlugin\(source\)/, '连接和更新插件都要经过 installPlugin()');
});

test('钩子转发带令牌', () => {
  assert.match(read('bridge/src/hook-relay.mjs'), /'X-Bridge-Token': token/);
});

// 后台没在跑的时候，端口上可能是同一台电脑另一个登录用户的程序：事项、DeepSeek 的 Key 都不能往那里发。
test('Mac 外壳给的是空令牌时，页面什么都不发', async () => {
  for (const page of fs.readdirSync(path.join(root, 'app')).filter((name) => name.endsWith('.html'))) {
    const html = read('app/' + page);
    if (!html.includes('127.0.0.1:47821')) continue;
    const source = html.match(/^ {2}const api = [\s\S]*?;$/m);
    assert.ok(source, page + '：找不到 api()');
    const asked = [];
    const api = (window) => new Function('window', 'ENDPOINT', 'fetch', source[0] + ' return api;')(window, 'http://here', async (url) => { asked.push(url); });
    await assert.rejects(api({ __BRIDGE_TOKEN__: '' })('/tasks/add', { method: 'POST' }), page);
    assert.deepEqual(asked, [], page + '：令牌是空的就不能发');
    await api({ __BRIDGE_TOKEN__: 'a' })('/state');
    await api({})('/state');                       // Windows：要不要放行由外壳管
    assert.equal(asked.length, 2, page);
  }
});

test('Mac 外壳：自己启动的后台占住端口以后才有令牌，后台一停就收回', () => {
  const swift = read('app/main.swift');
  const token = swift.slice(swift.indexOf('enum BridgeToken {'));
  assert.match(token, /static func current\(\) -> String \{\s*guard let earlier else \{ return "" \}\s*let token = onDisk\(\)\s*return token == earlier \? "" : token/);
  assert.match(swift, /let token = BridgeToken\.current\(\)\s*guard !token\.isEmpty, let url/, 'bridgeRequest()：没有令牌就不发');
  const bridge = read('app/Bridge.swift');
  assert.match(bridge, /BridgeToken\.bridgeStarting\(\)\s*try process\.run\(\)/, '记下启动前文件里的旧令牌，要在启动后台之前');
  for (const where of ['func stop() {', 'private func exited(code: Int32) {']) {
    const body = bridge.slice(bridge.indexOf(where));
    assert.ok(body.slice(0, body.indexOf('\n    }')).includes('BridgeToken.bridgeStopped()'), where + ' 里要收回令牌');
  }
});

test('后台的每个异步请求处理都接住了出错', () => {
  const http = read('bridge/src/http.mjs');
  const route = http.slice(http.indexOf('function route(req, res)'));
  const thens = (route.match(/\.then\(/g) || []).length;
  const catches = (route.match(/\.catch\(fail\)/g) || []).length;
  assert.equal(catches, thens, 'http.mjs 的 route() 里每个 .then(...) 都要接 .catch(fail)，否则一次出错就会让整个后台退出');
});

test('/hello 不带令牌也答，别的都不答；网页来的不理', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-hello-'));
  useHome(dir);
  Object.assign(process.env, { FIRE_RING_DATA_DIR: dir, FIRE_RING_PORT: '0' });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ providers: {}, proxy: { mode: 'off' }, updates: { autoCheck: false }, onboarded: true }));
  const { startStateServer } = await import('../src/http.mjs');
  const { proofOf } = await import('../src/hello.mjs');
  const server = startStateServer(0);
  server.emit('listening');   // the token is written once the port is held
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
  const ask = (url, headers = {}) => new Promise((resolve) => {
    const res = Object.assign(new EventEmitter(), { code: 200, setHeader() {}, writeHead(code) { this.code = code; return this; }, end(text) { resolve([this.code, text]); } });
    server.emit('request', Object.assign(new EventEmitter(), { url, method: 'GET', headers: { host: '127.0.0.1:1', ...headers } }), res);
  });
  const token = fs.readFileSync(path.join(dir, 'token'), 'utf8').trim();
  assert.deepEqual(await ask('/hello?q=abc'), [200, proofOf(token, 'abc')]);
  assert.equal((await ask('/hello?q=abc', { origin: 'null' }))[0], 403);
  assert.equal((await ask('/state'))[0], 403);
});
