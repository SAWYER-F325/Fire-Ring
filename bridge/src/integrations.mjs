// Which AI tools are on this computer, and connecting Fire Ring to DeepSeek Harness.
//
// Claude Code and Codex need nothing installed: Fire Ring reads the files they
// already write. DeepSeek Harness gets a small plugin (integrations/
// deepseek-harness) so its desktop window can report questions waiting on you
// and open a conversation when you click it in the notch.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_TOKEN_FILE, readConfig, writeSecret } from './config.mjs';
import { WINDOWS, claudeDesktopSessionRoots, grokDesktopData, hookCommand } from './platform.mjs';

const HOME = os.homedir();
const exists = (p) => {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
};

const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME, '.codex');
const DSH_HOME = path.join(HOME, '.dsh');
const DSH_PROFILE = path.join(DSH_HOME, 'profiles', 'desktop');
const PLUGIN_NAME = '@local/dsh-sessions';
// Kept inside DeepSeek Harness's own folder: no spaces in the path (its package
// manager links by path), and it survives Fire Ring updates.
const PLUGIN_HOME = path.join(DSH_HOME, 'plugins', 'fire-ring');
const PLUGIN_LINK = path.join(DSH_PROFILE, 'node_modules', '@local', 'dsh-sessions');

const agyHome = () => process.env.FIRE_RING_ANTIGRAVITY_HOME || path.join(os.homedir(), '.gemini', 'antigravity');
const cursorHome = () => process.env.FIRE_RING_CURSOR_HOME || path.join(os.homedir(), '.cursor');
const grokHome = () => process.env.FIRE_RING_GROK_HOME || path.join(os.homedir(), '.grok');
const grokDesktopHome = () => process.env.FIRE_RING_GROK_DESKTOP_HOME || grokDesktopData();

const HOOK_RELAY = fileURLToPath(new URL('./hook-relay.mjs', import.meta.url));
const isOurHook = (cmd, provider) => typeof cmd === 'string' && cmd.includes('hook-relay.mjs') && cmd.includes('--provider ' + provider);

// Cursor starts a PowerShell for every event on Windows, slow and in some
// versions with a window that takes the keyboard: there, only the start and end.
const CURSOR_EVENTS = WINDOWS ? ['beforeSubmitPrompt', 'stop'] : [
  'beforeSubmitPrompt', 'afterAgentThought', 'beforeShellExecution', 'afterShellExecution',
  'beforeMCPExecution', 'afterMCPExecution', 'afterFileEdit', 'afterAgentResponse', 'stop',
];
const GROK_EVENTS = [
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure',
  'Notification', 'Stop', 'SessionEnd',
];

export function cursorHookState() {
  const file = path.join(cursorHome(), 'hooks.json');
  const data = readJson(file);
  const hooks = data && data.hooks && typeof data.hooks === 'object' ? data.hooks : null;
  if (!hooks) return 'off';
  const has = Object.values(hooks).some((list) => Array.isArray(list) && list.some((e) => isOurHook(e && e.command, 'cursor')));
  return has ? 'on' : 'off';
}

export function connectCursorHooks() {
  const dir = cursorHome();
  const file = path.join(dir, 'hooks.json');
  fs.mkdirSync(dir, { recursive: true });
  const before = readToChange(file);
  const data = before || { version: 1, hooks: {} };
  const known = data.hooks === undefined || isPlain(data.hooks) && CURSOR_EVENTS.every((ev) => data.hooks[ev] === undefined || Array.isArray(data.hooks[ev]));
  if (!known) throw new Error(notOurs(file));
  if (before && !exists(file + '.fire-ring-backup')) {
    fs.copyFileSync(file, file + '.fire-ring-backup');
  }
  data.version = data.version || 1;
  data.hooks ??= {};
  const cmd = hookCommand('cursor', HOOK_RELAY);
  for (const ev of CURSOR_EVENTS) {
    const list = data.hooks[ev] ?? [];
    if (!list.some((e) => isOurHook(e && e.command, 'cursor'))) {
      list.push({ command: cmd });
    }
    data.hooks[ev] = list;
  }
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  console.log('[setup] Cursor hooks connected');
  return cursorHookState();
}

export function disconnectCursorHooks() {
  const file = path.join(cursorHome(), 'hooks.json');
  const data = readJson(file);
  if (data && data.hooks && typeof data.hooks === 'object') {
    for (const [ev, list] of Object.entries(data.hooks)) {
      if (!Array.isArray(list)) continue;
      const filtered = list.filter((e) => !isOurHook(e && e.command, 'cursor'));
      if (filtered.length) data.hooks[ev] = filtered;
      else delete data.hooks[ev];
    }
    const onlyOurs = Object.keys(data.hooks).length === 0 && Object.keys(data).every((key) => key === 'version' || key === 'hooks');
    if (onlyOurs && !exists(file + '.fire-ring-backup')) {
      fs.rmSync(file, { force: true });
    } else {
      fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
    }
  }
  console.log('[setup] Cursor hooks removed');
  return cursorHookState();
}

export function grokHookState() {
  return exists(path.join(grokHome(), 'hooks', 'fire-ring.json')) ? 'on' : 'off';
}

export function connectGrokHooks() {
  const dir = path.join(grokHome(), 'hooks');
  fs.mkdirSync(dir, { recursive: true });
  const cmd = hookCommand('grok', HOOK_RELAY);
  const hooks = {};
  for (const ev of GROK_EVENTS) {
    const entry = { hooks: [{ type: 'command', command: cmd }] };
    if (['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Notification'].includes(ev)) entry.matcher = '*';
    hooks[ev] = [entry];
  }
  fs.writeFileSync(path.join(dir, 'fire-ring.json'), JSON.stringify({ hooks }, null, 2) + '\n');
  console.log('[setup] Grok hooks connected');
  return grokHookState();
}

export function disconnectGrokHooks() {
  fs.rmSync(path.join(grokHome(), 'hooks', 'fire-ring.json'), { force: true });
  console.log('[setup] Grok hooks removed');
  return grokHookState();
}

/** The plugin as shipped: inside the app, or in the repository when run by hand. */
function pluginSource() {
  const candidates = [
    process.env.FIRE_RING_RESOURCES && path.join(process.env.FIRE_RING_RESOURCES, 'integrations', 'deepseek-harness'),
    fileURLToPath(new URL('../../integrations/deepseek-harness', import.meta.url)),
  ].filter(Boolean);
  return candidates.find((p) => exists(path.join(p, 'package.json'))) || null;
}

// Where each one's installer puts it unless told otherwise.
const PROGRAMS = path.join(process.env.LOCALAPPDATA || '', 'Programs');
const WINDOWS_APPS = {
  'DeepSeek Harness.app': [path.join(PROGRAMS, 'DeepSeek Harness', 'DeepSeek Harness.exe')],
  'Antigravity.app': [path.join(PROGRAMS, 'antigravity', 'Antigravity.exe')],
  'Cursor.app': [path.join(PROGRAMS, 'cursor', 'Cursor.exe'), path.join(process.env.ProgramFiles || '', 'cursor', 'Cursor.exe')],
  'Grok.app': [path.join(process.env.LOCALAPPDATA || '', 'Grok', 'grok-app.exe')],
};
const appInstalled = (name) => (WINDOWS ? WINDOWS_APPS[name] || [] : [path.join('/Applications', name), path.join(HOME, 'Applications', name)]).some(exists);

// Cursor until 2026-11-30; an update leaves the old name on the app, a new install does not.
const grokBuildInstalled = () => appInstalled('Grok Build.app') || appInstalled('Cursor.app');

const codexAppInstalled = () => appInstalled('Codex.app')
  || ['/Applications', path.join(HOME, 'Applications')].some((dir) =>
    exists(path.join(dir, 'ChatGPT.app', 'Contents', 'Frameworks', 'Codex Framework.framework'))
    || exists(path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli')));

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));   // Windows editors may put a mark in front
  } catch {
    return null;
  }
}

const isPlain = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const notOurs = (file) => `${file} 里的内容读不懂，没有改动它。请先把这个文件改对，再连接`;

/** A settings file of the person's own, about to be added to: one that is there but cannot be read is left alone. */
function readToChange(file) {
  const data = readJson(file);
  if (isPlain(data)) return data;
  if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error(notOurs(file));
  return null;
}

function dshPluginState() {
  if (!exists(DSH_PROFILE)) return 'no_profile';
  const pkg = readJson(path.join(DSH_PROFILE, 'package.json')) || {};
  const dep = pkg.dependencies && pkg.dependencies[PLUGIN_NAME];
  const bundled = pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles) && pkg.dsh.profile.bundles.includes(PLUGIN_NAME);
  if (!dep || !bundled) return 'off';
  return exists(path.join(PLUGIN_LINK, 'package.json')) ? 'on' : 'broken';
}

/** What the setup screen shows about each tool: installed here, and connected to Fire Ring. */
export function detectTools() {
  const { providers } = readConfig();
  return [
    {
      id: 'claude',
      name: 'Claude Code',
      found: exists(path.join(HOME, '.claude', 'projects')) || claudeDesktopSessionRoots().some(exists),
      app: appInstalled('Claude.app'),
      connected: providers.claude,
    },
    {
      id: 'codex',
      name: 'Codex',
      found: exists(path.join(CODEX_HOME, 'sessions')),
      app: codexAppInstalled(),
      connected: providers.codex,
    },
    {
      id: 'dsh',
      name: 'DeepSeek Harness',
      found: exists(DSH_HOME),
      app: appInstalled('DeepSeek Harness.app'),
      plugin: dshPluginState(),
      pluginLocation: PLUGIN_HOME,
      connected: providers.dsh,
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      found: exists(path.join(agyHome(), 'conversation_summaries.db')) || appInstalled('Antigravity.app'),
      app: appInstalled('Antigravity.app'),
      connected: providers.antigravity,
    },
    {
      id: 'cursor',
      name: 'Grok Build',
      found: exists(cursorHome()) || grokBuildInstalled(),
      app: grokBuildInstalled(),
      hook: cursorHookState(),
      connected: providers.cursor,
    },
    {
      id: 'grok',
      name: 'Grok',
      found: exists(path.join(grokHome(), 'sessions')) || exists(path.join(grokDesktopHome(), 'sessions_index.json')) || appInstalled('Grok.app'),
      app: appInstalled('Grok.app'),
      hook: grokHookState(),
      connected: providers.grok,
    },
  ];
}

// Written with forward slashes on Windows too, the way pnpm writes it.
const linkTo = (dir) => 'link:' + dir.split(path.sep).join('/');

// pnpm-lock.yaml keeps the profile's own dependencies under `importers: .:`.
// Only that one entry is touched; anything unexpected leaves the file alone.
function lockWithPlugin(text, target) {
  const entry = `      '${PLUGIN_NAME}':\n        specifier: ${linkTo(target)}\n        version: ${linkTo(path.relative(DSH_PROFILE, target))}\n`;
  const existing = new RegExp(`      '${PLUGIN_NAME.replace('/', '\\/')}':\\n        specifier: [^\\n]*\\n        version: [^\\n]*\\n`);
  if (existing.test(text)) return text.replace(existing, entry);
  if (text.includes('\n  .:\n    dependencies:\n')) return text.replace('\n  .:\n    dependencies:\n', '\n  .:\n    dependencies:\n' + entry);
  if (text.includes('\n  .: {}\n')) return text.replace('\n  .: {}\n', '\n  .:\n    dependencies:\n' + entry);
  return null;
}

function lockWithoutPlugin(text) {
  const existing = new RegExp(`      '${PLUGIN_NAME.replace('/', '\\/')}':\\n        specifier: [^\\n]*\\n        version: [^\\n]*\\n`);
  let next = text.replace(existing, '');
  next = next.replace(/\n {2}\.:\n {4}dependencies:\n(?! {6})/, '\n  .: {}\n');
  return next;
}

// 插件跑在 DeepSeek Harness 的窗口里，读不到文件，安装时把插件专用的钥匙写进它的 client.js。
// 这把钥匙只能做插件那几件事（见 http.mjs 的 PLUGIN_PATHS），写入时从头到尾只有你能读。
const TOKEN_MARK = '__FIRE_RING_TOKEN__';
function pluginClient(source) {
  const token = fs.readFileSync(PLUGIN_TOKEN_FILE, 'utf8').trim();
  if (!/^[A-Za-z0-9-]{16,}$/.test(token)) throw new Error('Fire Ring 的插件钥匙读不出来');
  return fs.readFileSync(path.join(source, 'client.js'), 'utf8').replaceAll(TOKEN_MARK, token);
}

function installPlugin(source) {
  const client = pluginClient(source);
  // 复制过去的 client.js 只有占位符；带钥匙的内容另写成私有新文件，再整个换上。
  // 逐个复制，不用 fs.cpSync：它在 Windows 上会读错中文用户名的文件夹。
  for (const entry of fs.readdirSync(source, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const from = path.join(entry.parentPath, entry.name);
    const to = path.join(PLUGIN_HOME, path.relative(source, from));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  writeSecret(path.join(PLUGIN_HOME, 'client.js'), client);
}

/**
 * Fire Ring 更新后，DeepSeek Harness 里的插件还是旧的：已连接时换成 App 带的新版。
 * 只换插件自己的文件，DeepSeek Harness 的配置不动。重启 DeepSeek Harness 后生效。
 */
export function syncDeepSeekPlugin() {
  const source = pluginSource();
  if (!source || !exists(path.join(PLUGIN_HOME, 'package.json')) || dshPluginState() !== 'on') return false;
  const same = (name) => {
    try {
      const installed = fs.readFileSync(path.join(PLUGIN_HOME, name));
      return name === 'client.js' ? installed.toString('utf8') === pluginClient(source)
        : fs.readFileSync(path.join(source, name)).equals(installed);
    } catch {
      return false;
    }
  };
  if (['client.js', 'index.js', 'package.json', 'cordis.patch.yml'].every(same)) return false;
  installPlugin(source);
  console.log('[setup] DeepSeek Harness plugin updated; restart DeepSeek Harness to load it');
  return true;
}

/** Takes away the link and never what it points at. A folder in its place is not ours: it stays as it is. */
function removeLink() {
  if (fs.lstatSync(PLUGIN_LINK, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(PLUGIN_LINK);
}

/** Installs the plugin into DeepSeek Harness. DSH must be restarted afterwards. */
export function connectDeepSeek() {
  const source = pluginSource();
  if (!source) throw new Error('找不到随 App 附带的 DeepSeek 插件');
  if (!exists(DSH_PROFILE)) throw new Error('没有找到 DeepSeek Harness 的配置（~/.dsh/profiles/desktop），请先打开一次 DeepSeek Harness');

  fs.rmSync(PLUGIN_HOME, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(PLUGIN_HOME), { recursive: true });
  installPlugin(source);

  const pkgFile = path.join(DSH_PROFILE, 'package.json');
  const pkg = readJson(pkgFile);
  if (!pkg) throw new Error('DeepSeek Harness 的 package.json 读不出来');
  fs.copyFileSync(pkgFile, pkgFile + '.fire-ring-backup');
  pkg.dependencies = { ...(pkg.dependencies || {}), [PLUGIN_NAME]: linkTo(PLUGIN_HOME) };
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
  if (!bundles.includes(PLUGIN_NAME)) bundles.push(PLUGIN_NAME);
  pkg.dsh.profile.bundles = bundles;
  fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');

  const lockFile = path.join(DSH_PROFILE, 'pnpm-lock.yaml');
  if (exists(lockFile)) {
    const next = lockWithPlugin(fs.readFileSync(lockFile, 'utf8'), PLUGIN_HOME);
    if (next) {
      fs.copyFileSync(lockFile, lockFile + '.fire-ring-backup');
      fs.writeFileSync(lockFile, next);
    }
  }

  const linkDir = path.dirname(PLUGIN_LINK);
  fs.mkdirSync(linkDir, { recursive: true });
  removeLink();
  if (exists(PLUGIN_LINK)) fs.renameSync(PLUGIN_LINK, PLUGIN_LINK + '.before-fire-ring-' + Date.now());
  // A junction, which needs no administrator, takes only a full path.
  if (WINDOWS) fs.symlinkSync(PLUGIN_HOME, PLUGIN_LINK, 'junction');
  else fs.symlinkSync(path.relative(linkDir, PLUGIN_HOME), PLUGIN_LINK);
  console.log('[setup] DeepSeek Harness plugin connected at ' + PLUGIN_HOME);
  return dshPluginState();
}

/** Takes the plugin out of DeepSeek Harness again. */
export function disconnectDeepSeek() {
  const pkgFile = path.join(DSH_PROFILE, 'package.json');
  const pkg = readJson(pkgFile);
  // A plugin of that name from somewhere else is not ours to take out.
  const from = pkg?.dependencies?.[PLUGIN_NAME];
  if (from && from !== linkTo(PLUGIN_HOME)) {
    console.log('[setup] left alone: ' + PLUGIN_NAME + ' in DeepSeek Harness is not the one Fire Ring installed');
    return dshPluginState();
  }
  if (pkg) {
    if (pkg.dependencies) delete pkg.dependencies[PLUGIN_NAME];
    const bundles = pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles;
    if (Array.isArray(bundles)) pkg.dsh.profile.bundles = bundles.filter((b) => b !== PLUGIN_NAME);
    fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');
  }
  const lockFile = path.join(DSH_PROFILE, 'pnpm-lock.yaml');
  if (exists(lockFile)) fs.writeFileSync(lockFile, lockWithoutPlugin(fs.readFileSync(lockFile, 'utf8')));
  removeLink();
  fs.rmSync(PLUGIN_HOME, { recursive: true, force: true });
  console.log('[setup] DeepSeek Harness plugin removed');
  return dshPluginState();
}

export const _test = { lockWithPlugin, lockWithoutPlugin };
