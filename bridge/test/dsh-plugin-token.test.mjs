// 连接和更新 DeepSeek 插件时，把本机令牌写进插件的 client.js，文件只留给你自己。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WINDOWS, useHome } from './home.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-小明-'));
useHome(home);
process.env.FIRE_RING_DATA_DIR = path.join(home, 'data');
fs.mkdirSync(process.env.FIRE_RING_DATA_DIR, { recursive: true });
const TOKEN = '0b9c5a7e-1111-4222-8333-944455556666';
fs.writeFileSync(path.join(process.env.FIRE_RING_DATA_DIR, 'plugin-token'), TOKEN + '\n');
const profile = path.join(home, '.dsh', 'profiles', 'desktop');
fs.mkdirSync(profile, { recursive: true });
fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: 'desktop', dependencies: {} }));
const { connectDeepSeek, disconnectDeepSeek, syncDeepSeekPlugin } = await import('../src/integrations.mjs');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('插件装上后带着本机令牌，更新时令牌照样写进去', () => {
  const client = path.join(home, '.dsh', 'plugins', 'fire-ring', 'client.js');
  assert.equal(connectDeepSeek(), 'on');
  const installed = fs.readFileSync(client, 'utf8');
  assert.ok(installed.includes(`const TOKEN = '${TOKEN}';`));
  assert.ok(!installed.includes('__FIRE_RING_TOKEN__'));
  for (const name of ['index.js', 'package.json', path.join('locale', 'zh.json')]) assert.ok(fs.existsSync(path.join(path.dirname(client), name)), name);
  if (!WINDOWS) assert.equal(fs.statSync(client).mode & 0o777, 0o600);   // Windows has no such bits
  assert.equal(syncDeepSeekPlugin(), false);

  // 旧版插件（没写令牌）在 Fire Ring 更新后会被换掉。
  fs.writeFileSync(client, installed.replace(TOKEN, '__FIRE_RING_TOKEN__'), { mode: 0o644 });
  assert.equal(syncDeepSeekPlugin(), true);
  assert.ok(fs.readFileSync(client, 'utf8').includes(`const TOKEN = '${TOKEN}';`));
  if (!WINDOWS) assert.equal(fs.statSync(client).mode & 0o777, 0o600);   // Windows has no such bits
});

test('同名的位置上放着你自己的文件夹：断开时不碰它，连接时挪到旁边，都不删', () => {
  const place = path.join(profile, 'node_modules', '@local', 'dsh-sessions');
  assert.equal(disconnectDeepSeek(), 'off');
  assert.equal(fs.lstatSync(place, { throwIfNoEntry: false }), undefined, '自己放的链接要拿走');
  fs.mkdirSync(place, { recursive: true });
  fs.writeFileSync(path.join(place, 'mine.js'), 'mine');
  disconnectDeepSeek();
  assert.equal(fs.readFileSync(path.join(place, 'mine.js'), 'utf8'), 'mine');
  assert.equal(connectDeepSeek(), 'on');
  assert.ok(fs.lstatSync(place).isSymbolicLink());
  const aside = fs.readdirSync(path.dirname(place)).find((name) => name.startsWith('dsh-sessions.before-fire-ring-'));
  assert.equal(fs.readFileSync(path.join(path.dirname(place), aside, 'mine.js'), 'utf8'), 'mine');
});

test('DeepSeek Harness 里同名的插件是从别处装的：断开时配置也不动', () => {
  const file = path.join(profile, 'package.json');
  const theirs = JSON.stringify({ name: 'desktop', dependencies: { '@local/dsh-sessions': 'link:/Users/me/dev/sessions' }, dsh: { profile: { bundles: ['@local/dsh-sessions'] } } });
  fs.writeFileSync(file, theirs);
  disconnectDeepSeek();
  assert.equal(fs.readFileSync(file, 'utf8'), theirs);
});
