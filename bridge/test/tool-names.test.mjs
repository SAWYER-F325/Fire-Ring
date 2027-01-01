// 每个工具的名字写在后台和四个页面里，改名时要一起改；Cursor 改名 Grok Build 后，
// 新装的和更新上来的两种应用名都要认得。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const read = (file) => fs.readFileSync(new URL('../../' + file, import.meta.url), 'utf8');

test('Grok Build 在每一处都叫这个名字，提到 Cursor 的地方都写明是原来的名字', () => {
  const said = [
    [...read('app/index.html').matchAll(/cursor: '([^']+)', grok:/g)],
    [...read('app/panel.html').matchAll(/\['cursor', '([^']+)'\]/g)],
    [...read('app/settings.html').matchAll(/\['cursor', '([^']+)',/g)],
    [...read('bridge/src/alerts.mjs').matchAll(/cursor: '([^']+)',/g)],
    [...read('bridge/src/integrations.mjs').matchAll(/id: 'cursor',\s+name: '([^']+)'/g)],
    [...read('bridge/src/provider-cursor.mjs').matchAll(/const NAME = '([^']+)'/g)],
  ];
  for (const [i, found] of said.entries()) {
    assert.ok(found.length, '第 ' + (i + 1) + ' 处没找到名字，写法变了就改这条检查');
    for (const [, name] of found) assert.equal(name, 'Grok Build');
  }
  const plain = (text) => /\bCursor\b/.test(text.replace(/原 Cursor|formerly Cursor/g, ''));
  // 开源版里 README 在最外层，本机在 open-source/
  const pages = ['index', 'panel', 'settings', 'capture'].map((page) => 'app/' + page + '.html');
  const papers = ['README.md', 'README.en.md', 'CONTRIBUTING.md', 'LICENSES.md', 'open-source/README.md', 'open-source/README.en.md', 'open-source/CONTRIBUTING.md'];
  for (const file of [...pages, ...papers.filter((f) => fs.existsSync(new URL('../../' + f, import.meta.url)))]) {
    assert.ok(!plain(read(file)), file + '：给人看的字写 Grok Build，要提旧名写「原 Cursor」（英文 formerly Cursor）');
  }
  // 开源版还不带 windows/
  for (const dir of ['bridge/src/', 'windows/src/', 'app/'].filter((d) => fs.existsSync(new URL('../../' + d, import.meta.url)))) {
    for (const name of fs.readdirSync(new URL('../../' + dir, import.meta.url)).filter((n) => /\.(mjs|swift)$/.test(n))) {
      read(dir + name).split('\n').forEach((line, i) => {
        const code = line.replace(/(^|\s)(\/\/|\/?\*).*$/, '');       // 注释不给人看
        assert.ok(!(/[\u4e00-\u9fff]/.test(code) && plain(code)), `${dir}${name}:${i + 1} 给人看的字写 Grok Build`);
      });
    }
  }
});

test('新装的叫 Grok Build.app，更新上来的还叫 Cursor.app，两个都算装了', { skip: process.platform === 'win32' }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-names-'));
  const installed = () => execFileSync(process.execPath, ['--input-type=module', '-e',
    `const { detectTools } = await import(${JSON.stringify(new URL('../src/integrations.mjs', import.meta.url).href)});
     const { found, app } = detectTools().find((t) => t.id === 'cursor'); process.stdout.write(JSON.stringify([found, app]));`],
  { env: { ...process.env, HOME: home, FIRE_RING_DATA_DIR: path.join(home, 'data'), FIRE_RING_CURSOR_HOME: path.join(home, '.cursor') }, encoding: 'utf8' });
  try {
    if (installed() !== '[false,false]') return t.skip('这台 Mac 的「应用程序」里装着真的，试不出来');
    for (const name of ['Grok Build.app', 'Cursor.app']) {
      const app = path.join(home, 'Applications', name);
      fs.mkdirSync(app, { recursive: true });
      assert.equal(installed(), '[true,true]', name);
      fs.rmSync(app, { recursive: true });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
