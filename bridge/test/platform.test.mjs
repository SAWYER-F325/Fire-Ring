// The Windows side of platform.mjs and the proxy reading, run from any system:
// path.join uses this system's separator, so expectations are joined the same way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appSupport, claudeDesktopSessionRoots, dataDir, folderName, folderOfLink, grokDesktopData, hookCommand, isResumeCommand, logFile, plainFolder, replaceFile, resumeCommand } from '../src/platform.mjs';
import { proxyFromRegistry, proxyFromScutil } from '../src/egress.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fire-ring-platform-'));
const env = { APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local') };
const windows = { windows: true, env, home };
const mac = { windows: false, env: {}, home };
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('Fire Ring keeps its files where each system expects them', () => {
  assert.equal(dataDir(windows), path.join(env.LOCALAPPDATA, 'Fire Ring'));
  assert.equal(logFile(windows), path.join(env.LOCALAPPDATA, 'Fire Ring', 'Logs', 'bridge.log'));
  assert.equal(appSupport('Claude', windows), path.join(env.APPDATA, 'Claude'));
  assert.equal(dataDir(mac), path.join(home, 'Library', 'Application Support', 'Fire Ring'));
  assert.equal(logFile(mac), path.join(home, 'Library', 'Logs', 'Fire Ring', 'bridge.log'));
  assert.equal(dataDir({ ...windows, env: { ...env, FIRE_RING_DATA_DIR: 'D:\\x' } }), 'D:\\x');
});

test("Claude's desktop conversations are looked for wherever its installer put them", () => {
  const packaged = path.join(env.LOCALAPPDATA, 'Packages', 'Claude_abc123');
  const moved = path.join(env.LOCALAPPDATA, 'Claude-Data', 'claude_xyz');
  for (const dir of [packaged, moved, path.join(env.LOCALAPPDATA, 'Packages', 'Other_1')]) fs.mkdirSync(dir, { recursive: true });
  assert.deepEqual(claudeDesktopSessionRoots(windows), [
    path.join(env.APPDATA, 'Claude', 'claude-code-sessions'),
    path.join(packaged, 'LocalCache', 'Roaming', 'Claude', 'claude-code-sessions'),
    path.join(moved, 'claude-code-sessions'),
  ]);
  assert.equal(claudeDesktopSessionRoots(mac).length, 1);
});

test('a resume command cannot be broken out of', () => {
  assert.equal(resumeCommand('claude', 'a1', "C:\\it's here", { windows: true }), "Set-Location -LiteralPath 'C:\\it''s here'; claude --resume 'a1'");
  // PowerShell also ends a string at a curly quote.
  assert.equal(resumeCommand('claude', 'a\u2019; calc', '', { windows: true }), "claude --resume 'a\u2019\u2019; calc'");
  assert.equal(resumeCommand('claude', "a'b", "/it's", { windows: false }), "cd '/it'\\''s' && claude --resume 'a'\\''b'");
});

test('the shell runs a resume command and nothing else', () => {
  const id = '01234567-89ab-4cde-8f01-23456789abcd';
  const write = (cwd, session = id) => resumeCommand('claude', session, cwd, { windows: true });
  for (const cwd of ["C:\\it's here", 'D:\\\u2018项目\u2019\\站', '\\\\wsl.localhost\\Ubuntu\\home\\me', '']) assert.ok(isResumeCommand(write(cwd)), cwd);
  // A network folder is left out, however it is spelled: entering it signs in there.
  for (const cwd of ['\\\\evil.example\\share', '//evil.example/share', 'FileSystem::\\\\evil.example\\share']) {
    assert.equal(write(cwd), `claude --resume '${id}'`);
    assert.equal(isResumeCommand(`Set-Location -LiteralPath '${cwd}'; claude --resume '${id}'`), false);
  }
  assert.ok(isResumeCommand(resumeCommand('grok', id, 'C:\\a', { windows: true })));
  for (const session of ['x&calc', '--settings=x.json', id + '&calc']) assert.equal(isResumeCommand(write('C:\\a', session)), false);
  for (const command of ['calc', `${write('C:\\a')}; calc`, `calc; ${write('')}`, `Set-Location -LiteralPath 'C:\\a'; calc; claude --resume '${id}'`,
    `Set-Location -LiteralPath 'C:\\a\u2019; calc; \u2018'; claude --resume '${id}'`, `${write('')}\ncalc`, `Set-Location -LiteralPath 'C:\\a\nb'; claude --resume '${id}'`, undefined]) {
    assert.equal(isResumeCommand(command), false, String(command));
  }
});

test('a folder is named the same whichever system wrote the path', () => {
  assert.equal(folderName('C:\\Users\\me\\site\\'), 'site');
  assert.equal(folderName('/Users/me/site'), 'site');
  assert.equal(folderName(''), '');
});

test('replacing a file waits out another program reading it, on Windows only', () => {
  const busy = (times) => () => { if (times-- > 0) throw Object.assign(new Error('busy'), { code: 'EPERM' }); };
  replaceFile('a', 'b', { windows: true, rename: busy(3) });
  assert.throws(() => replaceFile('a', 'b', { windows: true, rename: busy(50) }), /busy/);
  assert.throws(() => replaceFile('a', 'b', { windows: false, rename: busy(1) }), /busy/);
});

test("Windows' proxy setting is read, and switched off means none", () => {
  const settings = (enabled, server) => 'HKEY_CURRENT_USER\\Software\\...\\Internet Settings\r\n'
    + `    ProxyEnable    REG_DWORD    0x${enabled}\r\n    ProxyServer    REG_SZ    ${server}\r\n    ProxyOverride    REG_SZ    <local>\r\n`;
  assert.deepEqual(proxyFromRegistry(settings(1, '127.0.0.1:8080')), { host: '127.0.0.1', port: 8080 });
  assert.deepEqual(proxyFromRegistry(settings(1, 'http=a:1;https=b:2;socks=c:3')), { host: 'b', port: 2 });
  assert.deepEqual(proxyFromRegistry(settings(1, 'http://proxy.local:3128/')), { host: 'proxy.local', port: 3128 });
  assert.equal(proxyFromRegistry(settings(0, '127.0.0.1:8080')), null);
  assert.equal(proxyFromRegistry(settings(1, 'http=a:1;ftp=b:2')), null);     // Windows sends HTTPS directly too
  assert.equal(proxyFromRegistry(settings(1, '')), null);
  // Switched on but not one we can use: stop, never go out directly.
  for (const server of ['socks=127.0.0.1:1080', 'http=a:1;socks=c:3', 'socks5://127.0.0.1:1080', 'https://127.0.0.1:8080', '[::1]:8080', 'proxy.corp']) {
    assert.ok(proxyFromRegistry(settings(1, server))?.error, server);
  }
  assert.equal(proxyFromRegistry('    ProxyEnable    REG_DWORD    0x0\r\n'), null);
  assert.match(proxyFromRegistry('    ProxyEnable    REG_DWORD    0x0\r\n    AutoConfigURL    REG_SZ    http://127.0.0.1/proxy.pac\r\n').error, /自动代理脚本/);
  assert.match(proxyFromRegistry(settings(1, 'http=a:1') + '    AutoConfigURL    REG_SZ    http://127.0.0.1/proxy.pac\r\n').error, /自动代理脚本/);
});

test("the Mac's proxy settings: the HTTPS proxy, or, with a script alone, nothing rather than a direct connection", () => {
  const settings = (...lines) => '<dictionary> {\n' + lines.map((line) => '  ' + line + '\n').join('') + '}\n';
  assert.deepEqual(proxyFromScutil(settings('HTTPSEnable : 1', 'HTTPSPort : 8080', 'HTTPSProxy : 127.0.0.1')), { host: '127.0.0.1', port: 8080 });
  assert.equal(proxyFromScutil(settings('HTTPSEnable : 0', 'ProxyAutoConfigEnable : 0')), null);
  assert.match(proxyFromScutil(settings('ProxyAutoConfigEnable : 1', 'ProxyAutoConfigURLString : http://127.0.0.1/p.pac')).error, /自动代理脚本/);
});

test("each tool's own way of writing a folder on Windows is understood", () => {
  for (const link of ['file:///C:/Users/me/My%20site', 'file://C:/Users/me/My%20site']) assert.equal(folderOfLink(link, windows), 'C:\\Users\\me\\My site');
  assert.equal(folderOfLink('file:///c%3A/Users/me/%E7%AB%99', windows), 'c:\\Users\\me\\站');
  assert.equal(folderOfLink('file:///home/me/My%20site', windows), '/home/me/My site');
  assert.equal(folderOfLink('file:///Users/me/My%20site', mac), '/Users/me/My site');
  assert.equal(plainFolder('/c:/Users/me/site', windows), 'c:\\Users\\me\\site');
  assert.equal(plainFolder('C:\\Users\\me', windows), 'C:\\Users\\me');
  assert.equal(plainFolder('/Users/me/site', mac), '/Users/me/site');
  assert.equal(grokDesktopData(windows), path.join(env.APPDATA, 'grokapp', 'grok-app', 'data'));
});

test('the command given to a tool runs in the shell that tool uses', () => {
  const node = "C:\\it's\\node.exe";
  assert.equal(hookCommand('cursor', 'C:\\a b\\hook-relay.mjs', { windows: true, node }), "& 'C:\\it''s\\node.exe' 'C:\\a b\\hook-relay.mjs' --provider cursor");
  assert.equal(hookCommand('grok', 'C:\\a b\\hook-relay.mjs', { windows: true, node }), "& 'C:\\it''s\\node.exe' 'C:\\a b\\hook-relay.mjs' --provider grok");
  assert.equal(hookCommand('grok', "/it's/hook-relay.mjs", { windows: false, node: '/node' }), "'/node' '/it'\\''s/hook-relay.mjs' --provider grok");
});
