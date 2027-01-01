// Other agents, read from the logs they already write.
//
// Codex Desktop / CLI  → ~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl
//   session_meta carries id + cwd; task_started / task_complete carry the state;
//   codex://threads/<id> opens that thread.
//
// Claude Code → ~/.claude/projects/<encoded-cwd>/<session-id>.jsonl
//   the last event tells whether a turn is still open; resuming goes through
//   `claude --resume <id>` in the session's folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { follow, forgetOthers, parseWhole } from './log-follow.mjs';
import { stopShows } from './status.mjs';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node < 22.13 without unflagged sqlite */ }

const HOME = os.homedir();
const CODEX_ROOT = process.env.CODEX_HOME ? path.join(process.env.CODEX_HOME, 'sessions') : path.join(HOME, '.codex', 'sessions');
const CLAUDE_ROOT = path.join(HOME, '.claude', 'projects');

const CODEX_DB = process.env.CODEX_HOME
  ? path.join(process.env.CODEX_HOME, 'state_5.sqlite')
  : path.join(HOME, '.codex', 'state_5.sqlite');

const MAX_AGE_MS = 24 * 60 * 60 * 1000; // 一天前的会话不放进列表
const MAX_FILES = 24;
// A task its usage limit stopped stays listed until after the reset, which for
// a weekly limit can be a week away.
const HELD_AGE_MS = 8.5 * 24 * 60 * 60 * 1000;
const HELD_TAIL_BYTES = 256 * 1024;
// A "running" session whose log has not moved for this long crashed or was
// closed. It leaves the running list without counting as a completion.
const STALE_MS = 20 * 60 * 1000;
// Work left running in the background after a turn ends (a long build, a
// check). Some never report back (a dev server), so after this long with
// nothing written it no longer counts as running.
const BACKGROUND_STALE_MS = 60 * 60 * 1000;
// A background task counts as work for this long after it starts.
const BACKGROUND_WORK_MS = 60 * 60 * 1000;
// Commands meant to stay up (preview servers, watchers) are not work in progress.
const STAYS_UP = /http\.server|\bserve\b|\bdev\b|--watch|\bwatch\b|tail -f|preview|vite|webpack-dev|nodemon/i;
const CLAUDE_DESKTOP_BUNDLE = 'com.anthropic.claudefordesktop';

// The desktop app keeps one metadata file per conversation, keyed by its own
// local_ id. That id, not the transcript's, is what its deep link accepts.
const DESKTOP_SESSIONS_ROOT = path.join(HOME, 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
const desktopFiles = new Map(); // file -> { mtime, entry }

function desktopSessionFiles(dir, depth = 0, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && depth < 3) desktopSessionFiles(full, depth + 1, out);
    else if (entry.name.startsWith('local_') && entry.name.endsWith('.json')) out.push(full);
  }
  return out;
}

// Reads the whole folder: call it once per refresh, not per conversation. Every
// refresh does, so that opening a conversation in the app clears it at once.
function desktopSessions() {
  const next = new Map();
  for (const file of desktopSessionFiles(DESKTOP_SESSIONS_ROOT)) {
    try {
      const mtime = fs.statSync(file).mtimeMs;
      let known = desktopFiles.get(file);
      if (!known || known.mtime !== mtime) {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        known = { mtime, entry: { cli: raw.cliSessionId, id: raw.sessionId, title: raw.title, focused: raw.lastFocusedAt } };
        desktopFiles.set(file, known);
      }
      if (known.entry.cli && known.entry.id) next.set(known.entry.cli, known.entry);
    } catch {
      /* being rewritten; the next scan picks it up */
    }
  }
  return next;
}

function linkToDesktop(session, desktopById) {
  if (session.open?.kind !== 'app') return session;
  const desktop = desktopById.get(session.id);
  if (!desktop) return session;
  return {
    ...session,
    title: desktop.title || session.title,
    open: { kind: 'url', value: 'claude://code/continue?session=' + encodeURIComponent(desktop.id) },
    // When you last opened this conversation in the app.
    viewedAt: Number.isFinite(desktop.focused) ? desktop.focused : null,
  };
}

function settle(session, mtime) {
  const limit = session.backgroundOnly ? BACKGROUND_STALE_MS : STALE_MS;
  if (!session.running || Date.now() - mtime < limit) return session;
  return { ...session, running: false, quietEnd: true, stale: true };
}

const shellQuote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;

function walk(dir, out = [], depth = 0) {
  if (depth > 4) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Claude subagent transcripts share the parent's session id.
      if (entry.name !== 'subagents') walk(full, out, depth + 1);
    }
    else if (entry.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

/** The Codex logs written most recently, newest first. */
export function latestCodexFiles(limit, maxAge = MAX_AGE_MS) {
  return recentFiles(CODEX_ROOT, limit, maxAge);
}

function recentFiles(root, limit = MAX_FILES, maxAge = MAX_AGE_MS) {
  const now = Date.now();
  const files = [];
  for (const file of walk(root)) {
    try {
      const stat = fs.statSync(file);
      if (now - stat.mtimeMs > maxAge) continue;
      files.push({ file, mtime: stat.mtimeMs, size: stat.size });
    } catch {
      /* ignore */
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return files.slice(0, limit);
}

function tailOf(file, size) {
  const length = Math.min(size, HELD_TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buffer, 0, length, size - length); } finally { fs.closeSync(fd); }
  return buffer;
}

const heldTails = new Map(); // file -> { mtime, size, hit }: whether its end mentions a limit

/** The logs to list: the recent ones, and older ones that may end at a usage limit (`held`). */
function listedFiles(root, limitMark) {
  const all = recentFiles(root, Infinity, HELD_AGE_MS);
  const now = Date.now();
  const recent = all.filter((f) => now - f.mtime <= MAX_AGE_MS).slice(0, MAX_FILES);
  const older = all.slice(recent.length);
  const held = older.filter(({ file, mtime, size }) => {
    let known = heldTails.get(file);
    if (!known || known.mtime !== mtime || known.size !== size) {
      let hit = false;
      try {
        hit = tailOf(file, size).includes(limitMark);
      } catch {
        /* removed meanwhile */
      }
      known = { mtime, size, hit };
      heldTails.set(file, known);
    }
    return known.hit;
  });
  const there = new Set(older.map((f) => f.file));
  for (const file of heldTails.keys()) if (file.startsWith(root) && !there.has(file)) heldTails.delete(file);
  return [...recent, ...held.map((f) => ({ ...f, held: true }))];
}
const stillHeld = (session) => session.stop?.reason === 'limit' && stopShows(session);

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
    .join(' ')
    .trim();
}

function firstLine(text) {
  return text.split('\n').find((line) => line.trim().length > 0) ?? '';
}

/* ── Codex ─────────────────────────────────────────────────────────── */

// Codex keeps the conversation's short name (the one its own sidebar shows) in
// state_5.sqlite -> threads.name. The rollout log only has the raw prompt, so
// the name is read from there and cached briefly.
let codexTitleCache = { at: 0, map: new Map() };

async function codexThreadNames() {
  if (Date.now() - codexTitleCache.at < 30_000) return codexTitleCache.map;
  const map = new Map();
  let db;
  try {
    if (!DatabaseSync) return map;
    db = new DatabaseSync(CODEX_DB, { readOnly: true });
    const rows = db.prepare('select id, name, thread_source from threads order by updated_at desc').all();
    for (const row of rows) {
      if (!row.id) continue;
      const previous = map.get(row.id);
      if (!previous || !previous.name) map.set(row.id, { name: row.name || '', source: row.thread_source || '' });
    }
  } catch {
    /* database busy or unavailable: fall back to the prompt */
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  codexTitleCache = { at: Date.now(), map };
  return map;
}

export async function primeCodexTitles() {
  await codexThreadNames();
}

const CODEX = {
  name: 'codex',
  start: () => ({
    meta: null,
    title: '',
    lastStart: -1,
    lastComplete: -1,
    lastAborted: -1,
    updatedAt: 0,
    // Waiting on the person: a question sent with request_user_input (the async
    // form ends the turn and leaves the question on screen), or an approval
    // request still unanswered. Positions are line numbers, so "later" is plain.
    position: 0,
    askedAt: -1,
    lastUserAt: -1,
    pendingApproval: null,
    // The latest turn ended with an error instead of an answer: { at, reason, resetsAt }.
    stop: null,
    windows: [],   // the last limits reported, to tell when the used-up one resets
  }),
  line: codexLine,
  result: codexResult,
};

export function parseCodex(file) {
  return parseWhole(CODEX, file);
}

export const isUsageLimit = (error) => Boolean(error) && JSON.stringify(error.codex_error_info ?? '').includes('usage_limit');

/**
 * The window a "usage limit" refusal at `at` (ms) is about: the fullest one, if
 * near full. One that had already reset by then says nothing about the refusal.
 */
export function refusedWindow(windows, at) {
  const [fullest] = windows.filter((w) => Number(w.resets_at) * 1000 > at)
    .sort((a, b) => b.used_percent - a.used_percent || b.resets_at - a.resets_at);
  return fullest && fullest.used_percent >= NEARLY_FULL ? fullest : null;
}
const usedUpReset = (windows, at) => {
  const window = refusedWindow(windows, at);
  return window ? window.resets_at * 1000 : null;
};
// The last reading before a refusal can still be a little short of 100%.
export const NEARLY_FULL = 95;

function codexLine(s, line) {
  if (!line.trim()) return;
  s.position += 1;
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  if (record.timestamp) {
    const at = Date.parse(record.timestamp);
    if (Number.isFinite(at) && at > s.updatedAt) s.updatedAt = at;
  }
  // A subagent forked with the parent's history repeats the parent's
  // session_meta right after its own; the first one says whose log this is.
  if (record.type === 'session_meta' && record.payload) {
    if (!s.meta) s.meta = record.payload;
    return;
  }
  if (record.type === 'event_msg' && record.payload) {
    const kind = record.payload.type;
    const ordinal = typeof record.ordinal === 'number' ? record.ordinal : 0;
    if (kind === 'task_started') {
      s.lastStart = Math.max(s.lastStart, ordinal);
      s.stop = null;
      if (s.askedAt >= 0) s.lastUserAt = s.position;   // a new turn means the conversation moved on
    }
    if (kind === 'token_count' && record.payload.rate_limits) {
      const windows = [record.payload.rate_limits.primary, record.payload.rate_limits.secondary].filter(Boolean);
      if (windows.length) s.windows = windows;
    }
    if (kind === 'task_complete') {
      s.lastComplete = Math.max(s.lastComplete, ordinal);
      // A turn cut short (the usage limit above all) is also written as complete, with the error beside it.
      const { error } = record.payload;
      s.stop = !error ? null : {
        at: Date.parse(record.timestamp) || s.updatedAt,
        reason: isUsageLimit(error) ? 'limit' : 'error',
        resetsAt: isUsageLimit(error) ? usedUpReset(s.windows, Date.parse(record.timestamp) || s.updatedAt) : null,
      };
    }
    if (kind === 'turn_aborted') s.lastAborted = Math.max(s.lastAborted, ordinal);
    if (typeof kind === 'string' && kind.endsWith('approval_request')) s.pendingApproval = record.payload.call_id || kind;
    if (kind === 'task_complete' || kind === 'turn_aborted') s.pendingApproval = null;
    return;
  }
  if (record.type === 'response_item' && record.payload) {
    const item = record.payload;
    if (item.type === 'function_call' && String(item.name || '').startsWith('request_user_input')) s.askedAt = s.position;
    // The synchronous form returns the answer itself; the async one only says it was sent.
    if (item.type === 'function_call_output' && s.askedAt > s.lastUserAt && !String(item.output || '').includes('"accepted"')) s.lastUserAt = s.position;
    if (item.type === 'function_call_output' && s.pendingApproval && item.call_id === s.pendingApproval) s.pendingApproval = null;
    // Any later message from the person answers it, including the reply
    // Codex records when an option is picked (<send_user_message_question_reply>).
    if (item.type === 'message' && item.role === 'user' && textOf(item.content).trim()) s.lastUserAt = s.position;
  }
  if (!s.title && record.type === 'response_item' && record.payload && record.payload.type === 'message') {
    if (record.payload.role === 'user') {
      const text = textOf(record.payload.content).replace(/\s+/g, ' ').trim();
      if (text && !text.startsWith('<') && !text.startsWith('You are')) {
        s.title = text.replace(/[#*`>\-]+\s?/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
      }
    }
  }
}

function codexResult(s, file) {
  const { meta, title, lastStart, lastComplete, lastAborted, updatedAt, askedAt, lastUserAt, pendingApproval, stop } = s;
  if (!meta) return null;
  // Codex runs internal review/subagent threads through the same log format;
  // they are not conversations the user started.
  const source = meta.source && typeof meta.source === 'object' ? meta.source : {};
  const threadSource = String(meta.thread_source || '');
  if (source.subagent || threadSource.startsWith('guardian') || threadSource === 'subagent') return null;
  // `codex exec` runs started by another program (e.g. Claude Code asking Codex
  // for one image): each is a step of that program's task, which shows its own
  // status. Listing them would mark "finished" while the real task still runs.
  if (meta.source === 'exec' || meta.originator === 'codex_exec') return null;
  // meta.id is this rollout's own thread id; meta.session_id is the shared root.
  const id = String(meta.id || meta.session_id || path.basename(file, '.jsonl'));
  const cwd = typeof meta.cwd === 'string' ? meta.cwd : '';
  const running = lastStart > Math.max(lastComplete, lastAborted);
  const quietEnd = lastAborted > Math.max(lastStart, lastComplete) || (Boolean(stop) && !running);

  return {
    id,
    provider: 'codex',
    quietEnd,
    stop: running ? null : stop,
    providerName: 'Codex',
    title: title || (cwd ? path.basename(cwd) : 'Codex 会话'),
    project: cwd,
    cwd,
    running,
    waiting: askedAt > lastUserAt || pendingApproval !== null,
    updatedAt,
    open: { kind: 'url', value: 'codex://threads/' + id },
    threadRoot: meta.session_id ? String(meta.session_id) : undefined,
  };
}

// Codex Desktop lists the threads that finished while you were elsewhere and
// drops each one from that list once you open it. Newer builds (merged into
// ChatGPT.app) store this in .codex-global-state.sqlite instead of .json.
const CODEX_STATE_DIR = process.env.CODEX_HOME || path.join(HOME, '.codex');
const CODEX_STATE_DB = path.join(CODEX_STATE_DIR, '.codex-global-state.sqlite');
const CODEX_STATE_FILE = path.join(CODEX_STATE_DIR, '.codex-global-state.json');
let codexRead = { key: '', missingSqliteKey: '', mtime: -1, unread: null };

function statSafe(file) {
  try { return fs.statSync(file); } catch { return null; }
}

function extractCodexUnread(state) {
  if (!state || !state.unreadByIdentity || typeof state.unreadByIdentity !== 'object') return null;
  const unread = new Set();
  for (const hosts of Object.values(state.unreadByIdentity)) {
    for (const ids of Object.values(hosts || {})) if (Array.isArray(ids)) ids.forEach((id) => unread.add(id));
  }
  return unread;
}

function readCodexStateFromSqlite(dbFile) {
  if (!DatabaseSync) return { status: 'missing' };
  let db;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const row = db.prepare("select value from settings where scope = 'global' and key = 'electron-thread-read-state-v1'").get()
      || db.prepare("select value from settings where key = 'electron-thread-read-state-v1' limit 1").get();
    if (!row || typeof row.value !== 'string') return { status: 'missing' };
    const unread = extractCodexUnread(JSON.parse(row.value));
    return unread ? { status: 'ok', unread } : { status: 'missing' };
  } catch (error) {
    const msg = String(error?.message || '');
    if (/no such table/i.test(msg)) return { status: 'missing' };
    return { status: 'error' };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function readCodexGlobalReadState(dbFile = CODEX_STATE_DB, jsonFile = CODEX_STATE_FILE, cache = codexRead) {
  const dbStat = statSafe(dbFile);
  const walStat = dbStat ? statSafe(dbFile + '-wal') : null;
  const dbMtime = dbStat ? Math.max(dbStat.mtimeMs, walStat ? walStat.mtimeMs : 0) : -1;
  const jsonStat = statSafe(jsonFile);
  const jsonMtime = jsonStat ? jsonStat.mtimeMs : -1;

  if (dbStat && dbMtime >= jsonMtime) {
    const key = `sqlite:${dbStat.mtimeMs}:${dbStat.size}:${walStat ? walStat.mtimeMs : 0}:${walStat ? walStat.size : 0}`;
    if (key === cache.key && cache.unread) return cache;
    if (key !== cache.missingSqliteKey) {
      const res = readCodexStateFromSqlite(dbFile);
      if (res.status === 'ok') {
        cache.key = key;
        cache.missingSqliteKey = '';
        cache.mtime = dbMtime;
        cache.unread = res.unread;
        return cache;
      }
      if (res.status === 'missing') {
        cache.missingSqliteKey = key;
      } else if (cache.unread && cache.key.startsWith('sqlite:')) {
        return cache; // transient lock/busy: keep last sqlite reading
      }
    }
  }

  if (!jsonStat) return cache.unread ? cache : null;
  const key = `json:${jsonStat.mtimeMs}:${jsonStat.size}`;
  if (key !== cache.key) {
    try {
      const raw = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
      const unread = extractCodexUnread(raw['electron-thread-read-state-v1']);
      cache.key = key;
      cache.mtime = jsonStat.mtimeMs;
      cache.unread = unread;
    } catch {
      /* being rewritten; keep what we had */
    }
  }
  return cache.unread ? cache : null;
}

function codexReadState() {
  return readCodexGlobalReadState();
}

// A conversation opened after the limit was used up is refused without ever
// getting a reading of its own. The limit is the account's, so the last reading
// any conversation wrote before the refusal says when it resets.
const refusalResets = new Map(); // session id + stop time -> { resetsAt, readAt }
const LOOK_AGAIN_MS = 10 * 60_000;   // when nothing was found
function accountReset({ id, stop }) {
  const key = id + ':' + stop.at;
  const known = refusalResets.get(key);
  if (known && (known.resetsAt || Date.now() - known.readAt < LOOK_AGAIN_MS)) return known.resetsAt;
  let last = null;
  for (const { file, size } of recentFiles(CODEX_ROOT, Infinity, HELD_AGE_MS)) {
    let lines = [];
    try { lines = tailOf(file, size).toString('utf8').split('\n'); } catch { /* removed meanwhile */ }
    for (const line of lines) {
      if (!line.includes('"rate_limits"')) continue;
      try {
        const { timestamp, payload } = JSON.parse(line);
        const at = Date.parse(timestamp);
        const windows = [payload.rate_limits.primary, payload.rate_limits.secondary].filter(Boolean);
        if (windows.length && at <= stop.at && !(last && last.at > at)) last = { at, windows };
      } catch {
        /* cut by the tail, or not a reading */
      }
    }
  }
  const resetsAt = last ? usedUpReset(last.windows, stop.at) : null;
  refusalResets.set(key, { resetsAt, readAt: Date.now() });
  return resetsAt;
}

export function readCodexSessions() {
  const out = [];
  const names = codexTitleCache.map;
  const files = listedFiles(CODEX_ROOT, 'usage_limit');
  forgetOthers(CODEX, files);
  for (const { file, mtime, size, held } of files) {
    let session = follow(CODEX, file, mtime, size);
    if (session?.stop?.reason === 'limit' && !session.stop.resetsAt) {
      session = { ...session, stop: { ...session.stop, resetsAt: accountReset(session) } };
    }
    if (!session || (held && !stillHeld(session))) continue;
    const known = names.get(session.id);
    if (known && known.source && String(known.source).startsWith('guardian')) continue;
    if (known && known.name) session = { ...session, title: known.name };
    out.push({ ...settle(session, mtime), updatedAt: session.updatedAt || mtime, mtime });
  }
  // Codex forks one thread into several rollout files sharing meta.id; keep the
  // file that was written most recently (mtime, not the last record's time).
  const byId = new Map();
  for (const session of out) {
    const previous = byId.get(session.id);
    if (!previous || session.mtime > previous.mtime) byId.set(session.id, session);
  }
  // A thread off the unread list has been opened; the list's last write is the
  // latest moment that could have happened.
  const read = codexReadState();
  return [...byId.values()].map(({ mtime, ...rest }) =>
    read && !read.unread.has(rest.id) ? { ...rest, viewedAt: read.mtime } : rest);
}

/* ── Claude Code ───────────────────────────────────────────────────── */

// Tools that stop a turn until the person answers: a question to choose from,
// or a plan to approve. While one is unanswered the session waits on them.
const ASKS_USER = new Set(['AskUserQuestion', 'ExitPlanMode']);
// The desktop app's end-of-turn box; `blocked` marks the session as waiting on them.
const WRAP_UP = 'mcp__ccd_turn__wrap_up';

const CLAUDE = {
  name: 'claude',
  start: () => ({
    lines: 0,
    sessionId: '',
    cwd: '',
    title: '',
    customTitle: '',
    entrypoint: '',
    turn: 'closed', // open | closed | interrupted
    updatedAt: 0,
    limitedUntil: 0, // a usage limit refused the last request until then
    stop: null,      // the latest turn ended with an error: { at, reason, resetsAt }
    pendingAsk: null, // a question or plan approval nobody has answered yet
    blockedOnUser: false, // the turn ended asking for a decision
    background: new Map(), // background task id -> when it started, until reported done
    backgroundCalls: new Map(), // tool call id -> when it asked to run in the background
  }),
  line: claudeLine,
  result: claudeResult,
};

export function parseClaude(file) {
  return parseWhole(CLAUDE, file);
}

function claudeLine(s, line) {
  if (!line.trim()) return;
  s.lines += 1;
  // A finished background task is reported by a <task-notification>, written
  // as a user message, a queued command or a queue entry depending on timing.
  if (line.includes('task-notification')) {
    for (const note of line.matchAll(/<task-notification>[\s\S]*?<task-id>([A-Za-z0-9_-]+)<\/task-id>/g)) s.background.delete(note[1]);
  }
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  if (record.sessionId && record.sessionId !== s.sessionId) {
    // A fork starts as a copy of another conversation, down to its ids. What that
    // one was waiting for or had running in the background is not the fork's.
    if (s.sessionId) {
      s.background.clear();
      s.backgroundCalls.clear();
      Object.assign(s, { turn: 'closed', stop: null, limitedUntil: 0, pendingAsk: null, blockedOnUser: false });
    }
    s.sessionId = record.sessionId;
  }
  if (record.cwd) s.cwd = record.cwd;
  if (record.timestamp) {
    const at = Date.parse(record.timestamp);
    if (Number.isFinite(at) && at > s.updatedAt) s.updatedAt = at;
  }
  if (record.entrypoint) s.entrypoint = record.entrypoint;
  if (record.type === 'custom-title' && record.customTitle) s.customTitle = record.customTitle;
  if (record.isSidechain || !record.message) return;

  // Transcripts carry many bookkeeping records (attachments, snapshots,
  // titles). Only user and assistant messages move the turn.
  if (record.type === 'assistant' && record.isApiErrorMessage) {
    // An API error (a usage limit above all) ends the turn without finishing it.
    const limit = record.apiErrorParams && record.apiErrorParams.rate_limit_info;
    const refused = Boolean(limit && limit.status === 'rejected');
    if (refused) s.limitedUntil = (Number(limit.resetsAt) || 0) * 1000;
    s.stop = { at: Date.parse(record.timestamp) || s.updatedAt, reason: refused ? 'limit' : 'error', resetsAt: refused ? s.limitedUntil || null : null };
    s.turn = 'interrupted';
  } else if (record.type === 'assistant') {
    s.limitedUntil = 0;
    s.stop = null;
    // A new turn after the one that asked: whoever started it (you, or a
    // message from another Claude session), the question is no longer open.
    if (s.turn === 'closed') s.blockedOnUser = false;
    const content = Array.isArray(record.message.content) ? record.message.content : [];
    for (const part of content) {
      if (!part || part.type !== 'tool_use') continue;
      if (part.name === 'TaskStop' && part.input && part.input.task_id) s.background.delete(String(part.input.task_id));
      if (part.input && part.input.run_in_background === true && !STAYS_UP.test(String(part.input.command || ''))) {
        s.backgroundCalls.set(part.id, Date.parse(record.timestamp) || Date.now());
      }
      if (ASKS_USER.has(part.name)) s.pendingAsk = part.id;
      if (part.name === WRAP_UP && part.input && part.input.blocked === true) s.blockedOnUser = true;
    }
    const stop = record.message.stop_reason;
    const moreToCome = stop === 'tool_use' || stop === 'pause_turn'
      || content.some((part) => part && part.type === 'tool_use');
    s.turn = moreToCome ? 'open' : 'closed';
  } else if (record.type === 'user' && !record.isMeta) {
    const parts = Array.isArray(record.message.content) ? record.message.content : [];
    const results = parts.filter((part) => part && part.type === 'tool_result');
    if (s.pendingAsk && results.some((part) => part.tool_use_id === s.pendingAsk)) s.pendingAsk = null;
    // "Command running in background with ID: x" starts one; a
    // <task-notification> carrying <task-id>x</task-id> reports it finished.
    // Only a call that asked to run in the background starts one, not any
    // output that happens to quote the message.
    for (const part of results) {
      if (!s.backgroundCalls.has(part.tool_use_id)) continue;
      const started = textOf(part.content).match(/running in background with ID: ([A-Za-z0-9_-]+)/);
      if (started) s.background.set(started[1], s.backgroundCalls.get(part.tool_use_id));
    }
    if (!results.length) s.blockedOnUser = false;   // a new message from the person is their answer
    const text = textOf(record.message.content).replace(/\s+/g, ' ').trim();
    if (text.startsWith('[Request interrupted')) {
      s.turn = 'interrupted';
    } else if (!text.startsWith('<command-') && !text.startsWith('<local-command')) {
      // Local slash commands write a user record but never start a turn.
      s.turn = 'open';
    }
    if (!s.title && text && !text.startsWith('<')) s.title = text.slice(0, 80);
  }
}

function claudeResult(s, file) {
  if (s.lines === 0) return null;
  const { cwd, title, customTitle, entrypoint, turn, updatedAt, limitedUntil, stop, pendingAsk, blockedOnUser, background } = s;
  // The file's name is the conversation's own id. A fork nobody has written in yet
  // still carries the original's id on every line: none of those turns are its own.
  const sessionId = path.basename(file, '.jsonl');
  const copied = Boolean(s.sessionId) && s.sessionId !== sessionId;

  const open = entrypoint === 'claude-desktop'
    ? { kind: 'app', value: CLAUDE_DESKTOP_BUNDLE }
    : { kind: 'terminal', value: `cd ${shellQuote(cwd)} && claude --resume ${shellQuote(sessionId)}` };

  // A message that arrives while the limit holds is never answered: not running.
  const blocked = turn === 'open' && limitedUntil > Date.now();
  // Waiting on the person: an open question, or a turn that ended asking for a decision.
  const asking = turn === 'open' && pendingAsk !== null;
  const waitingOnUser = asking || (turn === 'closed' && blockedOnUser);
  // The turn is over but work it started is still running in the background.
  const now = Date.now();
  const busy = [...background.values()].some((startedAt) => now - startedAt < BACKGROUND_WORK_MS);
  const backgroundOnly = turn !== 'open' && busy && !waitingOnUser;
  return {
    id: sessionId,
    provider: 'claude',
    providerName: 'Claude',
    title: customTitle || title || (cwd ? path.basename(cwd) : 'Claude 会话'),
    project: cwd,
    cwd,
    running: !copied && ((turn === 'open' && !blocked && !asking) || backgroundOnly),
    quietEnd: copied || (turn === 'interrupted' && !backgroundOnly) || blocked,
    // Cut short by an error, and nothing has started it again since.
    stop: stop && !copied && !backgroundOnly && (turn === 'interrupted' || blocked) ? stop : null,
    backgroundOnly: backgroundOnly && !copied,
    waiting: waitingOnUser && !copied,
    updatedAt,
    open,
  };
}

export function readClaudeSessions() {
  const out = [];
  const files = listedFiles(CLAUDE_ROOT, 'rate_limit_info');
  const desktopById = desktopSessions();
  forgetOthers(CLAUDE, files);
  for (const { file, mtime, size, held } of files) {
    const session = follow(CLAUDE, file, mtime, size);
    if (!session || (held && !stillHeld(session))) continue;
    out.push({ ...linkToDesktop(settle(session, mtime), desktopById), updatedAt: session.updatedAt || mtime });
  }
  return out;
}
