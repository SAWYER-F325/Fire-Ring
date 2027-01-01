// Cursor 和 Grok 的事件经 hook-relay.mjs 转给后台。在 Windows 上 Cursor 只报开始和结束，
// 开始那条丢了，这一轮就不显示「在跑」，做完也没有提醒：提示词再长也得送到。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { proofOf } from '../src/hello.mjs';

const relay = fileURLToPath(new URL('../src/hook-relay.mjs', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-relay-'));
const sent = path.join(dir, 'sent.json');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const TOKEN = 'the-token-of-this-run';
fs.writeFileSync(path.join(dir, 'token'), TOKEN + '\n');

// Stands in for the network: who listens on the port is up to the test, and
// everything said to it lands in a file.
const hello = new URL('../src/hello.mjs', import.meta.url).href;
const listener = (answer, { sameConnection = true, busyMs = 0 } = {}) => 'data:text/javascript,' + encodeURIComponent(`
  import fs from 'node:fs';
  import http from 'node:http';
  import { proofOf } from '${hello}';
  const said = [];
  const one = {};
  http.request = (options, answered) => {
    const heard = {};
    return {
      on(event, run) { heard[event] = run; },
      destroy() { this.gone = true; },
      end(body) {
        heard.socket(${sameConnection} ? one : {});
        if (this.gone) { heard.error(new Error('gone')); return; }
        said.push({ ...options, agent: undefined, body });
        fs.writeFileSync(process.env.SENT, JSON.stringify(said));
        if (${busyMs} > options.timeout) { heard.timeout(); return; }
        const answer = (${answer})(options.path, proofOf);
        setTimeout(() => answered({ statusCode: 200, setEncoding() {}, on(event, run) { if (event === 'data') run(answer); if (event === 'end') run(); } }), ${busyMs});
      },
    };
  };`);
const honest = `(url, proofOf) => (url.startsWith('/hello?q=') ? proofOf('${TOKEN}', url.slice(9)) : '{}')`;
const fireRing = listener(honest);

async function relayed(network, event) {
  fs.rmSync(sent, { force: true });
  const child = spawn(process.execPath, ['--import', network, relay, '--provider', 'cursor'], { env: { ...process.env, SENT: sent, FIRE_RING_DATA_DIR: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
  let printed = '';
  child.stdout.on('data', (chunk) => { printed += chunk; });
  child.stdin.end(JSON.stringify(event));
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 0);
  assert.equal(printed, '{}\n');
  return fs.existsSync(sent) ? JSON.parse(fs.readFileSync(sent, 'utf8')) : [];
}

test('粘贴了很长内容的提示词，开始那条照样送到，只截短文字', async () => {
  const said = await relayed(fireRing, { hook_event_name: 'beforeSubmitPrompt', conversation_id: 'a', prompt: '看看这段日志 ' + '很长'.repeat(200_000) });
  assert.deepEqual(said.map((one) => one.path.split('?')[0]), ['/hello', '/hook']);
  const { body, headers } = said[1];
  assert.equal(headers['X-Bridge-Token'], TOKEN);
  assert.ok(Buffer.byteLength(body) < 64 * 1024);           // what the bridge accepts
  const event = JSON.parse(body);
  assert.equal(event.hook_event_name, 'beforeSubmitPrompt');
  assert.ok(event.prompt.startsWith('看看这段日志'));
});

// 后台读系统代理、看最前面是谁时会卡住一会儿（最长 3 秒）。这时丢了「停」，任务就一直停在「在跑」。
test('后台正忙、过两秒多才答话，事件照样送到', async () => {
  const said = await relayed(listener(honest, { busyMs: 2500 }), { hook_event_name: 'stop', conversation_id: 'a' });
  assert.deepEqual(said.map((one) => one.path.split('?')[0]), ['/hello', '/hook']);
});

// Fire Ring 退出后，同一台电脑的另一个登录用户可以占住这个端口。
test('端口上不是 Fire Ring：内容和令牌都不发', async () => {
  const event = { hook_event_name: 'beforeSubmitPrompt', conversation_id: 'a', prompt: '只给我自己看的话' };
  for (const answer of ["() => '{}'", "(url) => url.slice(9)", "(url, proofOf) => proofOf('a guess', url.slice(9))", "(url, proofOf) => proofOf('', url.slice(9))"]) {
    const said = await relayed(listener(answer), event);
    assert.equal(said.length, 1, '只该问一句对方是不是 Fire Ring：' + answer);
    assert.match(said[0].path, /^\/hello\?q=[0-9a-f-]{36}$/);
    assert.doesNotMatch(JSON.stringify(said), new RegExp(TOKEN + '|只给我自己看'));
  }
  // 证明完连接就断了，再连上的可能是别人
  assert.deepEqual((await relayed(listener(honest, { sameConnection: false }), event)).map((one) => one.path.split('?')[0]), ['/hello']);
  // 连令牌文件都没有（从没开过）：空令牌谁都算得出来，一句都不问
  fs.renameSync(path.join(dir, 'token'), path.join(dir, 'token.away'));
  assert.deepEqual(await relayed(listener("(url, proofOf) => proofOf('', url.slice(9))"), event), []);
  fs.renameSync(path.join(dir, 'token.away'), path.join(dir, 'token'));
});

test('证明里没有令牌，每次问都不一样', () => {
  assert.notEqual(proofOf(TOKEN, 'a'), proofOf(TOKEN, 'b'));
  assert.ok(!proofOf(TOKEN, 'a').includes(TOKEN));
});
