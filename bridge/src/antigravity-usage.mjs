// What is left of Antigravity's limits, from its own command line tool:
// `agy usage --json`. The tool uses its own sign-in; Fire Ring never sees or
// touches it, and keeps only the percentages and reset times. The query costs
// no quota and leaves no conversation behind.
//
// The tool goes online along the route set in Fire Ring (egress.mjs) and only
// along it: the proxy is handed to it, and any other proxy setting is removed.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from './config.mjs';
import { currentRoute } from './egress.mjs';
import { WINDOWS, foldersIn } from './platform.mjs';

const REFRESH_MS = 10 * 60_000;
const RETRY_MS = 3 * 60_000;
const TIMEOUT_MS = 60_000;
const ROUTE_CHECK_MS = 500;
const KEEP_MS = 24 * 60 * 60_000;   // an older reading may be shown, with its time, this long
const STATE_FILE = path.join(DATA_DIR, 'antigravity-usage.json');
const KINDS = { '5h': 'five_hour', weekly: 'weekly' };
export const GROUPS = { gemini: ['Gemini 模型', 'Gemini'], '3p': ['Claude 和 GPT 模型', 'Claude/GPT'] };

let reading = null;        // { observedAt, groups }
let failed = null;         // why the latest query failed, or null
let triedAt = 0;
let inflight = null;

try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (Number(saved.observedAt) && Array.isArray(saved.groups)) reading = saved;
} catch {
  /* nothing saved yet */
}

/** The command line tool, or null when it is not installed. */
export function agyPath() {
  const own = process.env.FIRE_RING_ANTIGRAVITY_HOME;
  const name = WINDOWS ? 'agy.exe' : 'agy';
  const places = own ? [path.join(path.dirname(own), 'bin', name)] : WINDOWS ? windowsPlaces(name) : [
    path.join(os.homedir(), '.gemini', 'bin', name),
    path.join(os.homedir(), '.local', 'bin', name),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  return places.find((file) => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; } }) || null;
}

// Its own installer's folder first: the copy in .gemini can be an old one that has no `usage`.
function windowsPlaces(name) {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return [
    path.join(local, 'agy', 'bin', name),
    path.join(os.homedir(), '.gemini', 'bin', name),
    ...foldersIn(path.join(local, 'Microsoft', 'WinGet', 'Packages'), 'Google.AntigravityCLI_').map((dir) => path.join(dir, name)),
  ];
}

/** The environment for the tool: Fire Ring's route and no other. */
export function routeEnv(route, env = process.env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) if (!/^(https?|all|no|ftp)_proxy$/i.test(name)) out[name] = value;
  if (route.proxy) {
    const url = 'http://' + route.proxy.host + ':' + route.proxy.port;
    for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) { out[name] = url; out[name.toLowerCase()] = url; }
  }
  return out;
}

/** The groups of models with their windows; models in one group share its limits. */
export function parseUsage(text) {
  const groups = [];
  for (const g of JSON.parse(text)?.command?.data?.groups || []) {
    const windows = [];
    let id = null;
    for (const b of g.buckets || []) {
      const kind = KINDS[b.window];
      if (!kind || !Number.isFinite(b.remaining_fraction)) continue;
      id ??= String(b.id || '').replace(/-(weekly|5h)$/, '') || String(g.name);
      windows.push({ kind, left: Math.max(0, Math.min(1, b.remaining_fraction)), resetsAt: Date.parse(b.reset_time) || null });
    }
    if (!windows.length) continue;
    windows.sort((a, b) => Object.values(KINDS).indexOf(a.kind) - Object.values(KINDS).indexOf(b.kind));
    const [name, short] = GROUPS[id] || [String(g.name), String(g.name)];
    groups.push({ id, name, short, windows });
  }
  return groups;
}

const log = (text) => console.log('[antigravity] ' + new Date().toISOString().slice(0, 19).replace('T', ' ') + 'Z ' + text);

// On Windows its updater flashes a black window; it stays off for these queries only.
const QUIET = WINDOWS ? { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } : {};
let command = (file) => [file];

const routeKey = (route) => (route.offline ? 'off' : route.error ? 'error' : route.proxy ? route.proxy.host + ':' + route.proxy.port : 'direct');

/**
 * One query along `route`: { groups, why, dropped }. If the route is changed
 * meanwhile the query is stopped and its answer thrown away ({ moved }). What
 * the tool prints on failure may name the account, so only its kind is kept.
 */
function ask(file, route) {
  const moved = () => routeKey(currentRoute()) !== routeKey(route);
  return new Promise((resolve) => {
    const [program, ...before] = command(file);
    const child = execFile(program, [...before, '--log-file', WINDOWS ? 'NUL' : '/dev/null', 'usage', '--json'],
      { env: { ...routeEnv(route), ...QUIET }, cwd: os.tmpdir(), timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        clearInterval(watch);
        if (moved()) { resolve({ moved: true }); return; }
        let groups = [];
        try { groups = parseUsage(stdout); } catch { /* an error message, not JSON */ }
        const dropped = Boolean(error?.killed) || /\bEOF\b|connection re|proxyconnect|timeout/i.test(stdout + stderr);
        resolve({ groups, dropped, why: dropped ? 'connection dropped' : 'exit ' + (error?.code ?? 0) });
      });
    const watch = setInterval(() => { if (moved()) child.kill('SIGKILL'); }, ROUTE_CHECK_MS);
  });
}

async function refresh(file) {
  let groups = [];
  for (let drops = 0; ;) {
    const route = currentRoute();   // read again before every query
    if (route.offline || route.error) {
      failed = route.offline ? 'offline' : 'egress_down';
      return;
    }
    const answer = await ask(file, route);
    if (answer.moved) continue;
    if (answer.groups.length) { groups = answer.groups; break; }
    // The connection is dropped now and then (seen twice in a dozen queries): ask once more.
    if (answer.dropped && (drops += 1) < 2) continue;
    if (!failed) log('agy usage gave no numbers: ' + answer.why);
    failed = 'error';
    return;
  }
  failed = null;
  reading = { observedAt: Date.now(), groups };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(reading));
  } catch {
    /* the in-memory copy still works */
  }
}

/**
 * The latest reading at once, or null; a fresh one is fetched in the background
 * once it is older than `maxAge`. `missing`: the tool is not installed.
 */
export function antigravityUsage(now = Date.now(), maxAge = REFRESH_MS) {
  const file = agyPath();
  if (!file) return { missing: true, failed: null, observedAt: null, groups: [] };
  const due = failed ? triedAt + RETRY_MS : (triedAt || reading?.observedAt || 0) + maxAge;
  if (!inflight && now >= due) {
    triedAt = now;
    inflight = refresh(file).finally(() => { inflight = null; });
  }
  const fresh = reading && now - reading.observedAt <= KEEP_MS;
  return { missing: false, failed, observedAt: fresh ? reading.observedAt : null, groups: fresh ? reading.groups : [] };
}

export const _test = {
  settled: () => inflight || Promise.resolve(),
  /** The stand-in for the tool is a script, which Windows cannot start by itself. */
  runWithNode: () => { command = (file) => [process.execPath, file]; },
};
