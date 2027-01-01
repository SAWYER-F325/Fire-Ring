// What differs between macOS and Windows: where files live, how a terminal
// command is written, and how a path is shown. Everything else in the bridge is
// the same on both.
//
// hook-relay.mjs and statusline.mjs are started by other programs and import
// this too, so it stays small and imports nothing of ours.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WINDOWS = process.platform === 'win32';

const roaming = (env, home) => env.APPDATA || path.join(home, 'AppData', 'Roaming');
const local = (env, home) => env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

/** Fire Ring's own folder. */
export function dataDir({ windows = WINDOWS, env = process.env, home = os.homedir() } = {}) {
  if (env.FIRE_RING_DATA_DIR) return env.FIRE_RING_DATA_DIR;
  return windows ? path.join(local(env, home), 'Fire Ring') : path.join(home, 'Library', 'Application Support', 'Fire Ring');
}

/** The bridge's log, as the app writes it. */
export function logFile({ windows = WINDOWS, env = process.env, home = os.homedir() } = {}) {
  if (env.FIRE_RING_LOG_FILE) return env.FIRE_RING_LOG_FILE;
  return windows
    ? path.join(local(env, home), 'Fire Ring', 'Logs', 'bridge.log')
    : path.join(home, 'Library', 'Logs', 'Fire Ring', 'bridge.log');
}

/** Where another desktop app keeps its data. */
export function appSupport(name, { windows = WINDOWS, env = process.env, home = os.homedir() } = {}) {
  return windows ? path.join(roaming(env, home), ...name.split('/')) : path.join(home, 'Library', 'Application Support', name);
}

/** Grok Desktop's data; its Windows folder is named after its maker, not its identifier. */
export function grokDesktopData({ windows = WINDOWS, env = process.env, home = os.homedir() } = {}) {
  return windows ? path.join(roaming(env, home), 'grokapp', 'grok-app', 'data') : appSupport('com.grokapp.grok-app', { windows, env, home });
}

/** The folders in `dir` whose names start with `prefix`. */
export const foldersIn = (dir, prefix) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
};

/**
 * Where Claude's desktop app may keep its list of conversations. On Windows it
 * depends on how it was installed: the plain installer writes to AppData\Roaming,
 * the Store-style package has its own folder, and newer packages moved the list
 * out again to Claude-Data.
 */
export function claudeDesktopSessionRoots({ windows = WINDOWS, env = process.env, home = os.homedir() } = {}) {
  const plain = path.join(appSupport('Claude', { windows, env, home }), 'claude-code-sessions');
  if (!windows) return [plain];
  const base = local(env, home);
  return [
    plain,
    ...foldersIn(path.join(base, 'Packages'), 'Claude_').map((p) => path.join(p, 'LocalCache', 'Roaming', 'Claude', 'claude-code-sessions')),
    ...foldersIn(path.join(base, 'Claude-Data'), 'claude_').map((p) => path.join(p, 'claude-code-sessions')),
  ];
}

const posixQuote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
// Session ids and folders come from other programs' logs. PowerShell takes a
// single-quoted string literally; it also reads curly quotes as quotes.
const POWERSHELL_QUOTES = '\'\u2018\u2019\u201a\u201b';
// Entering a network folder signs in to that server, so only folders on this PC
// (WSL's included) are entered.
const ON_THIS_PC = /^(?:[A-Za-z]:[\\/]|[\\/]{2}wsl(?:\$|\.localhost)[\\/])/i;
const powershellQuote = (text) => `'${String(text).replace(new RegExp(`[${POWERSHELL_QUOTES}]`, 'g'), '$&$&')}'`;

/** The command that resumes a conversation in a terminal: zsh on macOS, PowerShell on Windows. */
export function resumeCommand(tool, id, cwd, { windows = WINDOWS } = {}) {
  if (windows) {
    const go = `${tool} --resume ${powershellQuote(id)}`;
    return ON_THIS_PC.test(cwd || '') ? `Set-Location -LiteralPath ${powershellQuote(cwd)}; ${go}` : go;
  }
  const go = `${tool} --resume ${posixQuote(id)}`;
  return cwd ? `cd ${posixQuote(cwd)} && ${go}` : go;
}

/**
 * The command a tool runs at its events, handing them to Fire Ring. On Windows
 * both tools give it to PowerShell, which runs a quoted program only after an &.
 */
export function hookCommand(provider, relay, { windows = WINDOWS, node = process.execPath } = {}) {
  const quote = windows ? powershellQuote : posixQuote;
  return `${windows ? '& ' : ''}${quote(node)} ${quote(relay)} --provider ${provider}`;
}

/** A folder as Cursor's editor gives it: on Windows, "/c:/Users/me/site". */
export function plainFolder(dir, { windows = WINDOWS } = {}) {
  return windows && /^\/[A-Za-z]:/.test(dir) ? path.win32.normalize(dir.slice(1)) : dir;
}

/**
 * The folder a file: link names. On Windows the drive comes as C: or c%3A, and
 * one version of Antigravity's command line left out a slash (file://C:/…);
 * connected to WSL, it names a folder in there (file:///home/me).
 */
export function folderOfLink(link, { windows = WINDOWS } = {}) {
  const { host, pathname } = new URL(link);
  const native = windows && (host || /^\/[A-Za-z](?::|%3A)/i.test(pathname));
  return native ? fileURLToPath(link, { windows: true }) : decodeURIComponent(pathname);
}

const RESUME = new RegExp(
  `^(?:Set-Location -LiteralPath '((?:[^${POWERSHELL_QUOTES}\\x00-\\x1f]|([${POWERSHELL_QUOTES}])\\2)*)'; )?`
  + "(?:claude|grok) --resume '[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}'$");

/**
 * Whether a command is one resumeCommand() writes on Windows, for a real
 * conversation. The shell runs nothing else: the text reaches it through a page,
 * from a local port any account on the PC could be answering.
 */
export function isResumeCommand(command) {
  const found = RESUME.exec(String(command));
  return Boolean(found) && (found[1] === undefined || ON_THIS_PC.test(found[1]));
}

/** A folder's name, whichever system wrote the path. */
export function folderName(dir) {
  return String(dir || '').split(/[\\/]/).filter(Boolean).pop() || '';
}

const wait = new Int32Array(new SharedArrayBuffer(4));

/**
 * Puts a finished temporary file in place. Windows refuses while another program
 * (the app reading it, a virus scanner) has the old one open, usually for a few
 * milliseconds, so it is tried again briefly.
 */
export function replaceFile(temp, file, { windows = WINDOWS, rename = fs.renameSync } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      rename(temp, file);
      return;
    } catch (error) {
      if (!windows || attempt >= 9 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      Atomics.wait(wait, 0, 0, 20);
    }
  }
}
