// The local endpoint every surface reads: the notch, the menu-bar panel and the
// DSH plugin.
//
// Sessions are read and turn transitions are decided on one timer, never inside
// a request, so three pollers cannot change the outcome. Requests are served
// from the latest snapshot.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { readSessions } from './sessions.mjs';
import { readCodexSessions, readClaudeSessions, primeCodexTitles } from './providers.mjs';
import { readAntigravitySessions } from './provider-antigravity.mjs';
import { readCursorSessions, recordCursorHook } from './provider-cursor.mjs';
import { readGrokSessions, recordGrokHook } from './provider-grok.mjs';
import { createTracker, hideExhausted, openedSince, resumeUrl, statusOf, stopShows } from './status.mjs';
import { connectedQuota, exhaustedProviders, readQuota } from './quota.mjs';
import { createAlerts } from './alerts.mjs';
import { createTasks, parseTaskText } from './tasks.mjs';
import { dshIsFrontmost } from './focus.mjs';
import { currentSessionId } from './store.mjs';
import { proofOf } from './hello.mjs';
import { DATA_DIR, PROVIDER_IDS, PLUGIN_TOKEN_FILE, STATE_FILE, TASK_INTERVALS, TOKEN_FILE, VERSION, normalizeAlerts, writeSecret, normalizeTaskPrefs, readConfig, resetPreferences, validProxyUrl, writeConfig } from './config.mjs';
import { buildDiagnostics } from './diagnostics.mjs';
import { currentRoute } from './egress.mjs';
import { checkForUpdate, downloadUpdate, startUpdateChecks, updateStatus } from './update.mjs';
import {
  connectCursorHooks, connectDeepSeek, connectGrokHooks, detectTools,
  disconnectCursorHooks, disconnectDeepSeek, disconnectGrokHooks, syncDeepSeekPlugin,
} from './integrations.mjs';
import { deepseekBalance, deleteKey, hasKey, lastBalance, refreshBalanceNow, saveKey, validKeyShape } from './deepseek-balance.mjs';
import { WINDOWS } from './platform.mjs';

// Small JSON bodies keep private inputs out of URLs.
function readJsonBody(req, limit = 2048, { destroyOnLimit = true } = {}) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        if (destroyOnLimit) req.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > limit) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

export const STATE_PORT = Number(process.env.FIRE_RING_PORT ?? 47821);

const REFRESH_MS = Number(process.env.FIRE_RING_REFRESH_MS ?? 800);
const LONG_POLL_MS = Number(process.env.FIRE_RING_LONG_POLL_MS ?? 25_000);
const PEEK_SECONDS_DEFAULT = 6;
const validPeekSeconds = (n) => Number.isInteger(n) && n >= 3 && n <= 12;
const PENDING_OPEN_TTL_MS = 30_000;
const PENDING_INTERACTION_TTL_MS = 30 * 60_000;

const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const LOCAL_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/;
const DSH_ORIGIN = 'dsh-app://app'; // the DSH desktop page, where the plugin runs

// 刘海的选项：全屏 App 里怎样。
const NOTCH_CHOICES = {
  fullscreen: ['hide', 'waiting', 'show'],
};
const pick = (value, choices) => (choices.includes(value) ? value : choices[0]);

function readState() {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
  } catch {
    /* first run: defaults */
  }
  return {
    islandEnabled: raw.islandEnabled !== false,
    autoPeek: raw.autoPeek !== false,
    peekWait: raw.peekWait !== false,
    peekSeconds: validPeekSeconds(raw.peekSeconds) ? raw.peekSeconds : PEEK_SECONDS_DEFAULT,
    fullscreen: pick(raw.fullscreen, NOTCH_CHOICES.fullscreen),
    finishedAt: raw.finishedAt && typeof raw.finishedAt === 'object' ? raw.finishedAt : {},
    // 手动清掉的「等你」：id -> 清掉的是哪一次提问（见 askOf）。之后再问一次会重新显示。
    ignoredWaiting: raw.ignoredWaiting && typeof raw.ignoredWaiting === 'object' ? raw.ignoredWaiting : {},
    // 额度用尽、在等重置的工具：重置时提醒一次。
    waitingReset: raw.waitingReset && typeof raw.waitingReset === 'object' ? raw.waitingReset : {},
    // 手动清掉的「待续」：id -> 那次停下的时间。之后再停一次会重新显示。
    clearedStops: raw.clearedStops && typeof raw.clearedStops === 'object' ? raw.clearedStops : {},
    // 每个工具：这个时间以后没再有过动静的对话，问过你的也不算「等你」，见 startListening。
    askedFrom: raw.askedFrom && typeof raw.askedFrom === 'object' ? raw.askedFrom : {},
  };
}

const notchPrefs = (state) => ({
  islandEnabled: state.islandEnabled,
  autoPeek: state.autoPeek,
  peekWait: state.peekWait,
  peekSeconds: state.peekSeconds,
  fullscreen: state.fullscreen,
});

function writeState(next) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2));
  } catch (error) {
    console.error('state write failed:', error.message);
  }
}

// Every request has to carry a token. The loopback port is shared by every
// account on the Mac, and any program can write whatever Origin it likes, so the
// Origin alone proves nothing. The data folder, and so the token files, can be
// read by this account only.
//
// The main token is new on every start and is written only once this bridge
// holds the port. While the bridge is down, a program of another account may sit
// on the port, so nobody sends anything there before knowing it is ours: the app
// and its pages wait for the bridge the app itself started, and the hook relay
// asks /hello for a proof only this bridge can give.
//
// The DeepSeek Harness plugin cannot read files; its token is written into the
// plugin when it is installed, so it stays the same and may do only what the
// plugin needs (PLUGIN_PATHS), seeing no sessions or tasks. It sends no more than
// conversation ids, so it does not ask for the proof.
function privateDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(DATA_DIR, 0o700); } catch { /* keep going with what we have */ }
}

function loadPluginToken() {
  try {
    const existing = fs.readFileSync(PLUGIN_TOKEN_FILE, 'utf8').trim();
    if (/^[A-Za-z0-9-]{16,}$/.test(existing)) {
      try { fs.chmodSync(PLUGIN_TOKEN_FILE, 0o600); } catch { /* read-only volume */ }
      return existing;
    }
  } catch {
    /* first run */
  }
  const token = crypto.randomUUID();
  writeSecret(PLUGIN_TOKEN_FILE, token);
  return token;
}

const PLUGIN_PATHS = new Set(['/state', '/island', '/dsh-live', '/opened', '/log']);

const sameSecret = (given, secret) => {
  if (typeof given !== 'string' || !secret) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

export function startStateServer(port = STATE_PORT) {
  privateDataDir();
  const token = crypto.randomUUID();
  const pluginToken = loadPluginToken();
  let state = readState();
  let pendingOpen = null; // { id, at }, consumed by the DSH plugin
  // DeepSeek Harness 界面上的实时状态，由插件上报；比它写到硬盘的缓存早一两秒。
  let dshLive = null;     // { at, running: Set, pending: Set }
  const LIVE_FRESH_MS = 15_000;
  const liveDsh = () => (dshLive && Date.now() - dshLive.at < LIVE_FRESH_MS ? dshLive : null);
  // 插件断了（合盖、DeepSeek Harness 没开）只是暂时问不到，不等于你回答了：这条对话在那之后没有新动静，就当还在等。
  const asksLive = (s) => Boolean(dshLive?.pending.has(s.id)) && (liveDsh() !== null || s.updatedAt <= dshLive.at);
  const pendingInteractions = new Map(); // reported by the DSH plugin
  const rejectedOrigins = new Map();   // key -> { at, count }

  const tracker = createTracker({
    finished: state.finishedAt,
    onChange: (finishedAt) => {
      state = { ...state, finishedAt };
      writeState(state);
    },
  });

  const alerts = createAlerts({
    quotas: () => connectedQuota(),
    // 余额只有问了 DeepSeek 才知道，面板关着时没有页面来取，所以由这里带着问（它自己限着 10 分钟一次）。不显示余额时不联网。
    deepseekBalance: () => (readConfig().quota.dsh ? deepseekBalance() : lastBalance()),
    waitingReset: state.waitingReset,
    onWaitingReset: (waitingReset) => {
      state = { ...state, waitingReset };
      writeState(state);
    },
  });
  const tasks = createTasks();
  // 任务提醒等 App 第一次来取提醒、记下起点之后再算，免得刚启动就到点的那条被当成旧的跳过。
  // 没有 App 来取（单独跑后台时）最多等 15 秒。
  const startedAt = Date.now();
  let alertsPolled = false;
  let demo = { seq: 0, kind: null };   // 设置里「试一下」让刘海弹出的演示

  let snapshot = [];
  // 每次启动都从不同的数数起：不然重启前后恰好同号，页面会以为手上的就是最新的。
  let revision = Date.now();
  let fingerprint = '';
  const waiters = new Set();

  // The surfaces long-poll: a held request is answered the moment anything they
  // show changes, so a change never waits for the next poll. What only shifts a
  // little (since when something waits) goes along, or with `settle` at the
  // latest when a poll runs out. Returns whether there was anything new.
  let published = '';
  function publish({ settle = false } = {}) {
    const shown = snapshot
      .map((s) => [s.id, s.status, s.title, s.project, s.finishedAt, s.lastPromptAt, s.open?.value, s.resume, s.backgroundOnly])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const cfg = readConfig();
    const next = JSON.stringify([notchPrefs(state), updateBadge(), cfg.providers, cfg.quota, cfg.quotaOrder, cfg.theme, cfg.alerts.muted,
      alerts.latest().seq, demo.seq, shown, tasks.view(), cfg.tasks]);
    if (next === fingerprint && !(settle && JSON.stringify(snapshot) !== published)) return false;
    fingerprint = next;
    published = JSON.stringify(snapshot);
    revision += 1;
    for (const wake of [...waiters]) wake();
    return true;
  }

  // A short summary of the update state, so the menu panel can show a badge
  // without asking separately.
  function updateBadge() {
    const u = updateStatus();
    // 线路用不了就一直检查不了更新，不说的话你不会知道。
    if (u.phase === 'error' && currentRoute().error) return { phase: 'blocked', version: '' };
    return ['available', 'downloading', 'ready'].includes(u.phase) && u.latest
      ? { phase: u.phase, version: u.latest.version }
      : null;
  }

  function ignoreAsk(s) {
    state = { ...state, ignoredWaiting: { ...state.ignoredWaiting, [s.id]: askOf(s) } };
    writeState(state);
  }
  // 是哪一次提问：知道提问时间的看那个时间，不知道的看这条对话最后一次有动静的时间。
  const askOf = (s) => s.askedAt ?? (s.waitingRaw ? s.updatedAt ?? null : undefined);

  // 第一次接上一个工具（或从 0.4.4 升级上来）时，已经一天没动静的旧提问不翻出来：那时你多半早就看过、不管了。
  // 看的是多久没动静，不是哪天问的：0.4.4 就按这个列，它本来列着的「等你」升级后都要在。DeepSeek 报的是它界面上此刻在等的，不用管。
  function startListening(providers) {
    const added = PROVIDER_IDS.filter((id) => id !== 'dsh' && providers[id] && !(id in state.askedFrom));
    if (!added.length) return;
    const from = Date.now() - 24 * 60 * 60_000;
    state = { ...state, askedFrom: { ...state.askedFrom, ...Object.fromEntries(added.map((id) => [id, from])) } };
    writeState(state);
  }

  function decorate() {
    const now = Date.now();
    const staleBefore = now - PENDING_INTERACTION_TTL_MS;
    for (const [id, at] of pendingInteractions) if (at < staleBefore) pendingInteractions.delete(id);
    for (const s of snapshot) {
      // 原始的「等你」判断只算一次存下来；decorate 可能在同一份数据上再跑。
      if (s.provider === 'dsh') s.waitingRaw = s.pendingQuestions > 0 || pendingInteractions.has(s.id) || asksLive(s);
      else if (s.waitingRaw === undefined) s.waitingRaw = Boolean(s.waiting);
      s.waiting = s.waitingRaw && !(s.updatedAt < state.askedFrom[s.provider]);
      const ignored = state.ignoredWaiting[s.id];
      if (ignored !== undefined) {
        // 0.4.4 记的是清掉时这条对话最后有动静的时间：还没有新动静，清的就是现在这一句。
        if (s.askedAt && ignored === s.updatedAt) ignoreAsk(s);
        if (state.ignoredWaiting[s.id] === askOf(s)) s.waiting = false;
        else if (s.waitingRaw || s.provider !== 'dsh' || dshLive) forgetIgnored(s.id);   // 你回答了，或者又问了别的。刚启动、插件还没报过的不算
      }
      s.finishedAt = tracker.finishedAt(s.id);
      s.turnEndedAt = tracker.endedAt(s.id);
      s.finished = s.finishedAt !== null;
      s.stopped = stopShows(s, state.clearedStops[s.id]);
      s.status = statusOf(s);
      // 「接着跑」：额度重置后才给。
      s.resume = s.status === 'stopped' && s.stop.resetsAt && s.stop.resetsAt <= Date.now() ? resumeUrl(s) : null;
    }
  }

  // 清掉「待续」：记下是哪一次停下的，之后再停一次会重新显示。
  function clearStops(sessions) {
    const cutoff = Date.now() - 8 * 24 * 60 * 60_000;
    const kept = Object.entries(state.clearedStops).filter(([, at]) => at > cutoff);
    const now = sessions.map((s) => [s.id, s.stop.at]);
    state = { ...state, clearedStops: Object.fromEntries([...kept, ...now]) };
    writeState(state);
  }

  function forgetIgnored(id) {
    if (!(id in state.ignoredWaiting)) return;
    const next = { ...state.ignoredWaiting };
    delete next[id];
    state = { ...state, ignoredWaiting: next };
    writeState(state);
  }

  // A completion you have already opened in its own app is cleared here too.
  // DeepSeek: only after you left that conversation and came back to it, so a
  // turn that ends while you watch still shows as finished.
  const lookingAtDsh = (s) => dshIsFrontmost() && currentSessionId() === s.id;
  const awayAfterFinish = new Set();
  function clearViewed(sessions) {
    for (const s of sessions) {
      const finished = tracker.finishedAt(s.id);
      if (finished === null) { awayAfterFinish.delete(s.id); continue; }
      let looking = null;
      if (s.provider === 'dsh') {
        looking = lookingAtDsh(s);
        if (!looking) awayAfterFinish.add(s.id);
      }
      if (!openedSince(s, finished, { lookingAt: () => looking, wasAway: () => awayAfterFinish.has(s.id) })) continue;
      awayAfterFinish.delete(s.id);
      tracker.dismiss(s.id);
      console.log('[auto] cleared after opening it in', s.providerName || s.provider, s.id.slice(0, 8));
    }
  }

  const hiddenByLimit = new Set();
  function refresh() {
    const { providers } = readConfig();
    const live = liveDsh();
    const keepIds = new Set([
      ...tracker.finishedIds(),
      ...tracker.runningIds(),
      ...(live?.running ?? []),
      ...(dshLive?.pending ?? []),
      ...pendingInteractions.keys(),
    ]);
    const onSkipped = (s) => tracker.baseline(s.id, s.completedTurns);
    const dsh = (providers.dsh ? readSessions({ keepIds, onSkipped }) : []).map((s) => ({
      id: s.id,
      provider: 'dsh',
      providerName: 'DeepSeek',
      title: s.title,
      project: s.project,
      cwd: s.cwd,
      // 插件在线时以界面上的状态为准，否则看缓存
      running: live ? live.running.has(s.id) : s.running,
      completedTurns: s.completedTurns,
      waiting: false,
      pendingQuestions: s.pendingQuestions,
      lastPromptAt: s.lastPromptAt,
      updatedAt: s.cacheMtime,
      open: { kind: 'dsh' },
    }));
    let codex = [];
    let claude = [];
    let antigravity = [];
    let cursor = [];
    let grok = [];
    if (providers.codex) try { codex = readCodexSessions(); } catch { codex = []; }
    if (providers.claude) try { claude = readClaudeSessions(); } catch { claude = []; }
    if (providers.antigravity) try { antigravity = readAntigravitySessions(); } catch { antigravity = []; }
    if (providers.cursor) try { cursor = readCursorSessions(); } catch { cursor = []; }
    if (providers.grok) try { grok = readGrokSessions(); } catch { grok = []; }

    const sessions = [...dsh, ...codex, ...claude, ...antigravity, ...cursor, ...grok]
      .sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || b.updatedAt - a.updatedAt);
    // Nothing can run on a platform whose usage limit is used up.
    hideExhausted(sessions, exhaustedProviders(), hiddenByLimit);
    tracker.update(sessions);
    clearViewed(sessions);
    snapshot = sessions;
    startListening(providers);
    decorate();
    logChanges();
    try { alerts.observe(snapshot); } catch (error) { console.error('alerts failed:', error.message); }
    try {
      const fired = alertsPolled || Date.now() - startedAt > 15_000 ? tasks.tick() : null;
      if (fired) {
        const byId = new Map(tasks.view().tasks.map((task) => [task.id, task]));
        alerts.tasks(fired, byId, { islandEnabled: state.islandEnabled });
      }
    } catch (error) {
      console.error('task reminders failed:', error.message);
    }
    publish();
  }

  // Each change of a session's status, with why, so a wrong state can be traced
  // later. Ids and statuses only; no conversation content.
  const lastStatus = new Map();
  let firstPass = true;
  function logChanges() {
    for (const s of snapshot) {
      const before = lastStatus.get(s.id);
      if (before === s.status) continue;
      lastStatus.set(s.id, s.status);
      if (firstPass || (!before && s.status === 'idle')) continue;
      const why = s.limitHidden ? '额度用尽，按不在跑处理'
        : s.stale ? '超过 20 分钟没有新记录'
          : s.waiting ? '在等你'
            : s.status === 'stopped' ? (s.stop.reason === 'limit' ? '额度用尽，待续' : '出错，待续')
            : s.quietEnd ? '被打断或额度拒绝'
              : s.status === 'finished' ? '这一轮结束'
                : s.status === 'running' ? '开始运行' : '';
      console.log('[status] ' + new Date().toISOString().slice(11, 19) + ' ' + (s.providerName || s.provider) + ' ' + s.id.slice(0, 8)
        + ' ' + (before || '新') + ' → ' + s.status + (why ? '（' + why + '）' : ''));
    }
    firstPass = false;
  }

  if (readConfig().providers.dsh) {
    try { syncDeepSeekPlugin(); } catch (error) { console.error('plugin update failed:', error.message); }
  }
  startUpdateChecks(() => publish());
  const readTitles = () => { if (readConfig().providers.codex) primeCodexTitles().catch(() => {}); };
  readTitles();
  const titleTimer = setInterval(readTitles, 25_000);
  titleTimer.unref();
  refresh();
  const refreshTimer = setInterval(() => {
    try { refresh(); } catch (error) { console.error('refresh failed:', error.message); }
  }, REFRESH_MS);
  refreshTimer.unref();

  async function writeTask(action, req, param, json) {
    const invalid = () => json({ ok: false }, 400);
    let id = param('id');
    let body;
    if (['add', 'update', 'snooze', 'mute-today', 'touch', 'prefs'].includes(action)) {
      body = await readJsonBody(req, 4096, { destroyOnLimit: false });
      if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid();
    }
    let ok;
    let task;
    let ids = [];
    switch (action) {
      case 'add':
        if (typeof body.text !== 'string' || (Object.hasOwn(body, 'focus') && typeof body.focus !== 'boolean')) return invalid();
        task = tasks.add(body.text, { focus: body.focus });
        if (!task) return invalid();
        id = task.id;
        ok = true;
        break;
      case 'update':
        id = body.id;
        if (typeof id !== 'string' || !id.trim()
          || (Object.hasOwn(body, 'text') && typeof body.text !== 'string')
          || (Object.hasOwn(body, 'dueAt') && body.dueAt !== null && (typeof body.dueAt !== 'number' || !Number.isFinite(new Date(body.dueAt).getTime())))
          || (Object.hasOwn(body, 'every') && body.every !== null && !TASK_INTERVALS.includes(body.every))) return invalid();
        ok = tasks.update(id, body);
        break;
      case 'focus':
        if (id && !id.trim()) return invalid();
        ok = tasks.focus(id);
        break;
      case 'done':
      case 'undo':
      case 'remove':
        if (!id?.trim()) return invalid();
        ok = tasks[action](id);
        break;
      case 'snooze':
      case 'mute-today':
      case 'touch':
        ids = body.ids;
        if (!Array.isArray(ids) || ids.some((value) => typeof value !== 'string' || !value.trim())) return invalid();
        if (action === 'snooze') {
          if (!Number.isInteger(body.minutes) || body.minutes < 1 || body.minutes > 1440) return invalid();
          ok = tasks.snooze(ids, body.minutes);
        } else {
          ok = action === 'mute-today' ? tasks.muteToday(ids) : tasks.touch(ids);
        }
        break;
      case 'prefs': {
        const normalized = normalizeTaskPrefs(body);
        if (Object.entries(body).some(([key, value]) => !Object.hasOwn(normalized, key) || normalized[key] !== value)) return invalid();
        const { tasks: prefs } = writeConfig({ tasks: { ...readConfig().tasks, ...body } });
        console.log('[tasks] prefs');
        publish();
        return json({ ok: true, prefs });
      }
    }
    if (!ok) return json({ ok: false }, 404);
    const prefixes = (id ? [id] : ids).map((value) => value.slice(0, 8));
    console.log('[tasks] ' + [action, ...prefixes].join(' '));
    publish();
    return json({ ok: true, tasks: tasks.view(), ...(task && { task }) });
  }

  // Pages we know (our own file:// pages, local previews, the DeepSeek Harness
  // window) get CORS headers; any other web page is turned away. Then the token
  // decides, for pages and programs alike. A preflight cannot carry the token;
  // the request that follows must.
  const knownOrigin = (origin) => origin === 'null' || LOCAL_ORIGIN.test(origin) || origin === DSH_ORIGIN;
  function access(req) {
    if (!LOCAL_HOST.test(req.headers.host ?? '')) return { ok: false, why: 'host' };
    const origin = req.headers.origin;
    if (origin && !knownOrigin(origin)) return { ok: false, origin, why: 'origin' };
    if (req.method === 'OPTIONS') return origin ? { ok: true, origin } : { ok: false, why: 'preflight' };
    const given = req.headers['x-bridge-token'];
    if (sameSecret(given, token)) return { ok: true, origin };
    const pathname = (req.url || '').split('?')[0];
    if (pathname === '/hello' && !origin) return { ok: true };   // asked before the token is shown
    if (sameSecret(given, pluginToken) && PLUGIN_PATHS.has(pathname)) return { ok: true, origin, plugin: true };
    return { ok: false, origin, why: 'token' };
  }

  // A request that trips over bad input gets a 500; it never takes the bridge
  // (and with it every status, alert and reminder) down.
  const failed = (res, error) => {
    console.error('request failed:', error && error.message);
    if (!res.headersSent) res.writeHead(500);
    if (!res.writableEnded) res.end();
  };
  const server = http.createServer((req, res) => {
    try {
      route(req, res);
    } catch (error) {
      failed(res, error);
    }
  });

  function route(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const allowed = access(req);
    if (!allowed.ok) {
      // 每种来源和路径第一次立刻记，之后每分钟最多记一次累计次数；最多记 50 种，日志不会被刷满。
      const key = allowed.why + ' ' + (allowed.origin ?? `host:${req.headers.host}`) + ' ' + (req.url || '').split('?')[0].slice(0, 40);
      const seen = rejectedOrigins.get(key);
      if (seen) {
        seen.count += 1;
        if (Date.now() - seen.at >= 60_000) {
          seen.at = Date.now();
          console.log('[security] rejected', key.slice(0, 120), '×' + seen.count);
        }
      } else if (rejectedOrigins.size < 50) {
        rejectedOrigins.set(key, { at: Date.now(), count: 1 });
        console.log('[security] rejected', key.slice(0, 120));
      }
      res.writeHead(403).end();
      return;
    }
    if (allowed.origin) {
      res.setHeader('Access-Control-Allow-Origin', allowed.origin);
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      res.setHeader('Access-Control-Allow-Headers', 'X-Bridge-Token');
      res.setHeader('Access-Control-Max-Age', '600');
      res.writeHead(204).end();
      return;
    }

    const url = new URL(req.url, 'http://127.0.0.1');
    const param = (name) => url.searchParams.get(name);
    if (url.pathname === '/hello') return res.end(proofOf(token, String(param('q') ?? '').slice(0, 64)));
    const json = (body, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const fail = (error) => failed(res, error);

    if (url.pathname === '/quota') {
      if (req.method !== 'GET') return json({ error: 'GET only' }, 405);
      return json({ quota: readQuota(), at: Date.now() });
    }

    // Everything the settings window shows.
    if (url.pathname === '/app') {
      if (req.method !== 'GET') return json({ error: 'GET only' }, 405);
      hasKey().then((deepseekKey) => json({
        version: VERSION,
        update: updateStatus(),
        config: readConfig(),
        notch: notchPrefs(state),
        route: currentRoute(),
        tools: detectTools().map((t) => (t.id === 'dsh' ? { ...t, live: Boolean(liveDsh()) } : t)),
        deepseek: { hasKey: deepseekKey, ...lastBalance() },
        at: Date.now(),
      })).catch(fail);
      return;
    }

    // 导出诊断信息：已经打码，不含对话内容
    if (url.pathname === '/diagnostics') {
      if (req.method !== 'GET') return json({ error: 'GET only' }, 405);
      hasKey().then((deepseekKey) => {
        const u = updateStatus();
        const text = buildDiagnostics({
          version: VERSION,
          route: currentRoute(),
          tools: detectTools().map((t) => ({ id: t.id, found: t.found, connected: t.connected, plugin: t.plugin })),
          config: readConfig(),
          notch: notchPrefs(state),
          deepseek: { hasKey: deepseekKey, state: lastBalance().state },
          update: { phase: u.phase, repo: u.repo, autoCheck: u.autoCheck, error: u.error || null },
        });
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(text);
      }).catch(fail);
      return;
    }

    // The app reads alerts itself, so a sound never waits on the notch page
    // (which macOS slows down while the notch is hidden or covered).
    if (url.pathname === '/alerts') {
      alertsPolled = true;
      return json(alerts.latest());
    }

    if (url.pathname === '/state') {
      if (req.method !== 'GET') return json({ error: 'GET only' }, 405);
      const reply = () => {
        const open = pendingOpen && Date.now() - pendingOpen.at < PENDING_OPEN_TTL_MS ? pendingOpen.id : null;
        // The plugin only needs these two: no sessions, tasks or settings.
        if (allowed.plugin) return json({ rev: revision, pendingOpen: open, islandEnabled: notchPrefs(state).islandEnabled });
        json({
          rev: revision,
          sessions: snapshot,
          pendingOpen: open,
          ...notchPrefs(state),
          alerts: alerts.latest(),
          muted: readConfig().alerts.muted,
          demo,
          version: VERSION,
          update: updateBadge(),
          providers: readConfig().providers,
          quotaShown: readConfig().quota,
          quotaOrder: readConfig().quotaOrder,
          theme: readConfig().theme,
          tasks: tasks.view(),
          taskPrefs: readConfig().tasks,
          at: Date.now(),
        });
      };
      const revParam = param('rev');
      if (revParam === null || revParam === '' || Number(revParam) !== revision) return reply();
      const finish = () => {
        clearTimeout(timer);
        waiters.delete(finish);
        reply();
      };
      const timer = setTimeout(() => {
        if (publish({ settle: true })) return;   // answered along with everyone else
        waiters.delete(finish);
        json({ rev: revision, unchanged: true, at: Date.now() });
      }, LONG_POLL_MS);
      waiters.add(finish);
      res.on('close', () => {
        clearTimeout(timer);
        waiters.delete(finish);
      });
      return;
    }

    // 输入框里写了时间，先告诉页面会几点提醒；只读，不记下任何东西。
    if (url.pathname === '/tasks/parse') {
      if (req.method !== 'GET') return json({ error: 'GET only' }, 405);
      const { text, dueAt } = parseTaskText((param('text') || '').slice(0, 400));
      return json({ text, dueAt });
    }

    const writes = ['/open', '/opened', '/dismiss', '/dismiss-finished', '/dismiss-stopped', '/pending', '/island', '/autopeek', '/peek-seconds', '/notch-prefs', '/alerts/prefs', '/demo', '/reset', '/dsh-live', '/hook', '/log',
      '/config', '/update/check', '/update/download', '/setup/deepseek', '/setup/provider',
      '/deepseek/key', '/deepseek/recheck',
      '/tasks/add', '/tasks/update', '/tasks/focus', '/tasks/done', '/tasks/undo', '/tasks/remove',
      '/tasks/snooze', '/tasks/mute-today', '/tasks/touch', '/tasks/prefs'];
    if (!writes.includes(url.pathname)) return json({ error: 'not found' }, 404);

    switch (url.pathname) {
      case '/tasks/add':
      case '/tasks/update':
      case '/tasks/focus':
      case '/tasks/done':
      case '/tasks/undo':
      case '/tasks/remove':
      case '/tasks/snooze':
      case '/tasks/mute-today':
      case '/tasks/touch':
      case '/tasks/prefs':
        if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
        writeTask(url.pathname.slice('/tasks/'.length), req, param, json).catch((error) => {
          console.error('task write failed:', error.message);
          json({ ok: false }, 500);
        });
        return;
      case '/open': {
        const id = param('id');
        if (!id) return json({ error: 'POST /open?id=<session>' }, 400);
        pendingOpen = { id, at: Date.now() };
        return json({ ok: true, pending: id });
      }
      case '/opened': {
        const was = pendingOpen?.id ?? null;
        pendingOpen = null;
        return json({ ok: true, cleared: was });
      }
      case '/dismiss': {
        const id = param('id');
        if (id) {
          // 清掉一条「等你」：这条对话没有新动静之前，不再算等你。
          // 页面带上它当时看到的状态（seen）：它清的是一条「完成」时，
          // 这期间新出现的「等你」不能跟着被清掉。
          const session = snapshot.find((s) => s.id === id);
          const seen = param('seen');
          if (session && session.waitingRaw && (!seen || seen === 'waiting')) {
            ignoreAsk(session);
            console.log('[ui] waiting dismissed', (session.providerName || session.provider), id.slice(0, 8));
          }
          if (session && session.stopped && (!seen || seen === 'stopped')) {
            clearStops([session]);
          }
          if (seen !== 'stopped') tracker.dismiss(id);
          decorate();
          publish();
        }
        return json({ ok: true });
      }
      case '/dismiss-finished': {
        let cleared = 0;
        for (const s of snapshot) {
          if (tracker.finishedAt(s.id) === null) continue;
          tracker.dismiss(s.id);
          cleared += 1;
        }
        decorate();
        publish();
        return json({ ok: true, cleared });
      }
      case '/dismiss-stopped': {
        const stopped = snapshot.filter((s) => s.stopped);
        if (stopped.length) clearStops(stopped);
        decorate();
        publish();
        return json({ ok: true, cleared: stopped.length });
      }
      case '/pending': {
        const session = param('session');
        if (session && /^[0-9a-f-]{36}$/.test(session)) {
          if (param('on') !== '0') pendingInteractions.set(session, Date.now());
          else pendingInteractions.delete(session);
          decorate();
          publish();
        }
        return json({ ok: true, pending: pendingInteractions.size });
      }
      case '/island': {
        const enabled = param('enabled') !== '0';
        state = { ...state, islandEnabled: enabled };
        writeState(state);
        console.log('[ui] island', enabled ? 'enabled' : 'disabled');
        publish();
        return json({ ok: true, islandEnabled: enabled });
      }
      case '/autopeek': {
        const enabled = param('enabled') !== '0';
        state = { ...state, autoPeek: enabled };
        writeState(state);
        console.log('[ui] auto peek', enabled ? 'enabled' : 'disabled');
        publish();
        return json({ ok: true, autoPeek: enabled });
      }
      case '/peek-seconds': {
        const seconds = Number(param('value'));
        if (!validPeekSeconds(seconds)) return json({ error: 'POST /peek-seconds?value=3..12' }, 400);
        state = { ...state, peekSeconds: seconds };
        writeState(state);
        publish();
        return json({ ok: true, peekSeconds: seconds });
      }
      case '/notch-prefs': {
        if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
        const next = { ...state };
        if (param('peekWait') !== null) next.peekWait = param('peekWait') !== '0';
        for (const key of Object.keys(NOTCH_CHOICES)) {
          const value = param(key);
          if (value === null) continue;
          if (!NOTCH_CHOICES[key].includes(value)) return json({ error: key + ': ' + NOTCH_CHOICES[key].join(' | ') }, 400);
          next[key] = value;
        }
        state = next;
        writeState(state);
        publish();
        return json({ ok: true, notch: notchPrefs(state) });
      }
      case '/alerts/prefs': {
        if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
        readJsonBody(req).then((body) => {
          if (!body || typeof body !== 'object') return json({ error: 'JSON body' }, 400);
          const current = readConfig().alerts;
          const merged = normalizeAlerts({
            ...current,
            ...body,
            sounds: { ...current.sounds, ...(body.sounds || {}) },
            notify: { ...current.notify, ...(body.notify || {}) },
            tools: Object.fromEntries(PROVIDER_IDS.map((id) => [id, { ...current.tools[id], ...((body.tools || {})[id] || {}) }])),
            dsLow: { ...current.dsLow, ...(body.dsLow || {}) },
          });
          const config = writeConfig({ alerts: merged });
          return json({ ok: true, alerts: config.alerts });
        }).catch(fail);
        return;
      }
      case '/dsh-live': {
        if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
        readJsonBody(req, 64 * 1024).then((body) => {
          const ids = (list) => new Set((Array.isArray(list) ? list : []).filter((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)));
          if (!body || typeof body !== 'object') return json({ error: 'JSON body' }, 400);
          const wasOffline = !liveDsh();
          dshLive = { at: Date.now(), running: ids(body.running), pending: ids(body.pending) };
          if (wasOffline) console.log('[dsh] plugin reporting live status');
          try { refresh(); } catch (error) { console.error('refresh failed:', error.message); }
          return json({ ok: true });
        }).catch(fail);
        return;
      }
      case '/hook': {
        if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
        const provider = param('provider');
        if (!['cursor', 'grok'].includes(provider)) return json({ error: 'provider: cursor | grok' }, 400);
        readJsonBody(req, 64 * 1024).then((body) => {
          if (!body || typeof body !== 'object') return json({ error: 'JSON body' }, 400);
          const ok = provider === 'cursor' ? recordCursorHook(body) : recordGrokHook(body);
          if (ok) try { refresh(); } catch (error) { console.error('refresh failed:', error.message); }
          return json({ ok });
        }).catch(fail);
        return;
      }
      case '/reset': {
        if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
        const config = resetPreferences();
        state = { ...readState(), ...notchPrefs({ islandEnabled: true, autoPeek: true, peekWait: true, peekSeconds: PEEK_SECONDS_DEFAULT,
          fullscreen: 'hide' }), finishedAt: state.finishedAt };
        writeState(state);
        console.log('[ui] settings reset to defaults');
        publish();
        return json({ ok: true, config, notch: notchPrefs(state) });
      }
      case '/demo': {
        if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
        const kind = param('kind');
        if (!['wait', 'done'].includes(kind)) return json({ error: 'kind: wait | done' }, 400);
        demo = { seq: demo.seq + 1, kind };
        publish();
        return json({ ok: true });
      }
      case '/log':
        console.log('[ui]', (param('m') || '').slice(0, 300));
        return json({ ok: true });
      case '/config': {
        if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
        const patch = {};
        const mode = param('proxyMode');
        if (mode !== null) {
          if (!['system', 'custom', 'direct', 'off'].includes(mode)) return json({ error: 'proxyMode: system | custom | direct | off' }, 400);
          const proxyUrl = (param('proxyUrl') ?? readConfig().proxy.url).trim();
          if (mode === 'custom' && !validProxyUrl(proxyUrl)) return json({ error: '代理地址要写成 http://主机:端口' }, 400);
          patch.proxy = { mode, url: proxyUrl };
        }
        if (param('autoCheck') !== null) patch.updates = { autoCheck: param('autoCheck') !== '0' };
        for (const id of PROVIDER_IDS) {
          const value = param('quota_' + id);
          if (value !== null) patch.quota = { ...(patch.quota || {}), [id]: value !== '0' };
        }
        const orderParam = param('quotaOrder');
        if (orderParam !== null) {
          patch.quotaOrder = orderParam.split(',').map((s) => s.trim()).filter(Boolean);
        }
        if (param('onboarded') !== null) patch.onboarded = param('onboarded') !== '0';
        if (param('loginPrompt') !== null) patch.loginPrompt = param('loginPrompt') === 'never' ? 'never' : 'ask';
        if (param('theme') !== null) {
          if (!['dark', 'light', 'system'].includes(param('theme'))) return json({ error: 'theme: dark | light | system' }, 400);
          patch.theme = param('theme');
        }
        let config;
        try {
          config = writeConfig(patch);
        } catch (error) {
          return json({ error: error.message }, 409);
        }
        if (patch.proxy) {
          console.log('[config] network route: ' + currentRoute().label);
        }
        if (patch.quota || patch.quotaOrder || patch.theme) publish();   // the panel follows at once
        return json({ ok: true, config, route: currentRoute() });
      }
      case '/update/check':
        checkForUpdate().finally(() => publish());
        return json({ ok: true });
      case '/update/download':
        downloadUpdate().finally(() => publish());
        return json({ ok: true });
      // Connecting a tool: Fire Ring starts reading it and shows it everywhere.
      // DeepSeek Harness also gets its plugin installed (or removed).
      case '/setup/provider': {
        if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
        const id = param('id');
        const on = param('on') !== '0';
        if (!PROVIDER_IDS.includes(id)) return json({ error: 'id: ' + PROVIDER_IDS.join(' | ') }, 400);
        let plugin = null;
        try {
          if (id === 'dsh') plugin = on ? connectDeepSeek() : disconnectDeepSeek();
          if (id === 'cursor') plugin = on ? connectCursorHooks() : disconnectCursorHooks();
          if (id === 'grok') plugin = on ? connectGrokHooks() : disconnectGrokHooks();
        } catch (error) {
          return json({ ok: false, error: error.message }, 500);
        }
        const config = writeConfig({ providers: { [id]: on } });
        console.log('[setup] ' + id + (on ? ' connected' : ' disconnected'));
        readTitles();
        refresh();
        return json({ ok: true, providers: config.providers, plugin });
      }
      case '/setup/deepseek': {
        try {
          const plugin = param('on') === '0' ? disconnectDeepSeek() : connectDeepSeek();
          return json({ ok: true, plugin });
        } catch (error) {
          return json({ ok: false, error: error.message }, 500);
        }
      }
      // The DeepSeek API key: saved to the keychain and checked at once; the
      // answer says whether it worked, never what the key is.
      case '/deepseek/key': {
        if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
        if (param('clear') === '1') {
          deleteKey().then((gone) => { publish(); return gone ? json({ ok: true, hasKey: false }) : json({ ok: false, error: '没能删掉这个 Key' }, 500); }).catch(fail);
          return;
        }
        readJsonBody(req).then(async (body) => {
          const key = body && typeof body.key === 'string' ? body.key.trim() : '';
          if (!validKeyShape(key)) return json({ ok: false, error: 'API Key 的格式不对，应以 sk- 开头' }, 400);
          if (!(await saveKey(key))) return json({ ok: false, error: WINDOWS ? '没能存到这台电脑上' : '没能存进钥匙串' }, 500);
          console.log('[deepseek] API key saved to the keychain');
          const reading = await refreshBalanceNow();
          publish();
          return json({ ok: true, hasKey: true, state: reading.state });
        }).catch(fail);
        return;
      }
      case '/deepseek/recheck':
        refreshBalanceNow().then((reading) => { publish(); json({ ok: true, state: reading.state }); }).catch(fail);
        return;
    }
  }

  server.on('close', () => {
    clearInterval(titleTimer);
    clearInterval(refreshTimer);
  });
  server.on('error', (error) => {
    // Port already taken by another copy of the watcher: keep watching anyway.
    console.error('state server failed:', error.message);
  });
  // Only now that this bridge holds the port does the token go out.
  server.on('listening', () => writeSecret(TOKEN_FILE, token));
  server.listen(port, '127.0.0.1');
  return server;
}
