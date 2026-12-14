// 后台对每个请求都核对令牌（本机端口整台 Mac 共用，来源也能随便填）。
// 这里守着每个调用方都带上令牌：漏一处，那个入口在装好的 App 里就会一直 403。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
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
  assert.match(read('bridge/src/hook-relay.mjs'), /'X-Bridge-Token': readToken\(\)/);
});

test('后台的每个异步请求处理都接住了出错', () => {
  const http = read('bridge/src/http.mjs');
  const route = http.slice(http.indexOf('function route(req, res)'));
  const thens = (route.match(/\.then\(/g) || []).length;
  const catches = (route.match(/\.catch\(fail\)/g) || []).length;
  assert.equal(catches, thens, 'http.mjs 的 route() 里每个 .then(...) 都要接 .catch(fail)，否则一次出错就会让整个后台退出');
});
