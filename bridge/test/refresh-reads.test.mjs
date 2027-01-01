// 后台每 0.8 秒刷新一次，多读一遍就一直多占处理器。这里数一轮刷新实际读了哪些文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { useHome } from './home.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-reads-'));
const data = path.join(home, 'data');
useHome(home);
process.env.CODEX_HOME = path.join(home, '.codex');
process.env.FIRE_RING_DATA_DIR = data;
process.env.FIRE_RING_ANTIGRAVITY_HOME = path.join(home, '.gemini', 'antigravity');
process.env.FIRE_RING_CURSOR_HOME = path.join(home, 'cursor');
const transcripts = path.join(home, '.claude', 'projects', 'p');
const { claudeDesktopSessionRoots } = await import('../src/platform.mjs');
const desktop = path.join(claudeDesktopSessionRoots()[0], 'a', 'b');
for (const dir of [data, transcripts, desktop]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ providers: { claude: true, codex: true, antigravity: true, cursor: true } }));
const { readClaudeSessions } = await import('../src/providers.mjs');
const { exhaustedProviders } = await import('../src/quota.mjs');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

/** 跑一遍 fn，返回它碰过的每个路径（重复的也各算一次）。 */
function pathsRead(t, fn) {
  const seen = [];
  const mocks = ['readdirSync', 'statSync', 'openSync', 'readFileSync'].map((name) => {
    const real = fs[name];
    return t.mock.method(fs, name, (p, ...rest) => { seen.push(String(p)); return real.call(fs, p, ...rest); });
  });
  try { fn(); } finally { for (const m of mocks) m.mock.restore(); }
  return seen;
}

test('不管列出几个 Claude 对话，一轮刷新只扫一遍桌面版的对话资料', (t) => {
  for (const id of ['one', 'two', 'three']) {
    fs.writeFileSync(path.join(transcripts, id + '.jsonl'), JSON.stringify({ type: 'user', sessionId: id, cwd: '/tmp/x', entrypoint: 'claude-desktop',
      timestamp: new Date().toISOString(), message: { role: 'user', content: 'hi' } }) + '\n');
    fs.writeFileSync(path.join(desktop, 'local_' + id + '.json'), JSON.stringify({ cliSessionId: id, sessionId: 'local_' + id, title: '标题 ' + id, lastFocusedAt: 1000 }));
  }
  let sessions;
  const seen = pathsRead(t, () => { sessions = readClaudeSessions(); });
  assert.deepEqual(sessions.map((s) => s.title).sort(), ['标题 one', '标题 three', '标题 two']);
  assert.equal(seen.filter((p) => p === desktop).length, 1);

  // 在桌面版里点开一个对话，下一轮刷新就要看得到
  const file = path.join(desktop, 'local_one.json');
  fs.writeFileSync(file, JSON.stringify({ cliSessionId: 'one', sessionId: 'local_one', title: '标题 one', lastFocusedAt: 2000 }));
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.equal(readClaudeSessions().find((s) => s.id === 'one').viewedAt, 2000);
});

test('刷新时判断哪个工具用尽了，不读用不上的 Claude、Codex、Antigravity 额度', (t) => {
  fs.writeFileSync(path.join(data, 'cursor-quota.json'), JSON.stringify({ observedAt: Date.now(),
    windows: [{ kind: 'monthly', slot: 'primary', utilization: 100, resets_at: Math.floor(Date.now() / 1000) + 3600 }] }));
  let out;
  const seen = pathsRead(t, () => { out = exhaustedProviders(); });
  assert.deepEqual([...out], ['cursor']);
  assert.deepEqual(seen.filter((p) => /\/\.(claude|codex|gemini)\//.test(p)), []);
});
