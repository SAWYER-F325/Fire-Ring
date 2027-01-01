// On Windows the download itself is what gets installed, so a file that failed its
// check, or broke off half-way, must never be offered as ready. Runs as Windows
// on any system: nothing here touches the network or starts an installer.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

Object.defineProperty(process, 'platform', { value: 'win32' });
process.env.FIRE_RING_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-redownload-'));
Object.assign(process.env, { FIRE_RING_REPO: 'someone/fire-ring', FIRE_RING_VERSION: '0.1.0' });
const { _test, checkForUpdate, downloadUpdate, updateStatus } = await import('../src/update.mjs');
test.after(() => fs.rmSync(process.env.FIRE_RING_DATA_DIR, { recursive: true, force: true }));

const NAME = 'Fire-Ring-0.2.0-windows-x64.exe';
const GOOD = 'the installer';
const asset = (name) => ({ name, browser_download_url: 'https://github.com/' + name, size: 1 });
const release = { tag_name: 'v0.2.0', assets: [asset(NAME), asset(NAME + '.sha256')] };
const github = (installer) => ({
  get: async () => ({ status: 200, body: JSON.stringify(release) }),
  download: async (url, file) => {
    if (url.endsWith('.sha256')) { fs.writeFileSync(file, crypto.createHash('sha256').update(GOOD).digest('hex') + '  ' + NAME); return; }
    installer(file);
  },
});
const phase = () => updateStatus().phase;

test('只有 Mac 安装包的新版本，在 Windows 上当作没有', async () => {
  _test.answerWith({ get: async () => ({ status: 200, body: JSON.stringify({ tag_name: 'v0.3.0', assets: [asset('FireRing-0.3.0-arm64.zip')] }) }) });
  await checkForUpdate();
  assert.equal(phase(), 'latest');
  assert.equal(updateStatus().latest, null);
  _test.answerWith({ get: async () => { throw new Error('断了'); } });
  await checkForUpdate();
  assert.equal(updateStatus().latest, null);         // so the page has nothing to offer
});

for (const [name, installer] of [
  ['校验不过', (file) => fs.writeFileSync(file, 'something else')],
  ['中途断线', (file) => { fs.writeFileSync(file, 'the inst'); throw new Error('断了'); }],
]) {
  test('重新下载' + name + '，再检查更新也不会说成已经下好', async () => {
    _test.answerWith(github((file) => fs.writeFileSync(file, GOOD)));
    await checkForUpdate();
    await downloadUpdate();
    assert.equal(phase(), 'ready');
    assert.equal(fs.readFileSync(updateStatus().staged, 'utf8'), GOOD);
    await checkForUpdate();
    assert.equal(phase(), 'ready');                  // a later check keeps a good download

    _test.answerWith(github(installer));
    await downloadUpdate();
    assert.equal(phase(), 'error');
    await checkForUpdate();
    assert.equal(phase(), 'available');
    assert.equal(updateStatus().staged, null);
  });
}
