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
import { commandState, openConversations } from './commands.mjs';
import { follow, forgetOthers, parseWhole } from './log-follow.mjs';
import { claudeDesktopSessionRoots, resumeCommand } from './platform.mjs';
import { WAIT_KEEP_MS, stopShows } from './status.mjs';
import { staysUp } from './stays-up.mjs';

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
// a weekly limit can be a week away; one with an unanswered question, 8 days.
const HELD_AGE_MS = 8.5 * 24 * 60 * 60 * 1000;
const HELD_TAIL_BYTES = 256 * 1024;
const WAIT_TAIL_BYTES = 16 * 1024 * 1024;
// A "running" session whose log has not moved for this long crashed or was
// closed. It leaves the running list without counting as a completion.
const STALE_MS = 20 * 60 * 1000;
// Work left running in the background after a turn ends still counts as running.
// commandState() tells whether a command (a render, a check) is still going; until
// it knows, one counts for this long after it starts.
const BACKGROUND_WORK_MS = 60 * 60 * 1000;
// An agent sent off on its own keeps a log. The longest it was seen to go without
// writing while busy is 20 minutes; past this it hit a limit or was closed.
const AGENT_QUIET_MS = 30 * 60 * 1000;
// What finished is reported, and moments later the conversation goes on about it:
// one end, not two.
const REPORTED_MS = 5_000;
// Nothing written for this long: whatever ends now is not the turn that just ended.
const JUST_NOW_MS = 60_000;
const CLAUDE_DESKTOP_BUNDLE = 'com.anthropic.claudefordesktop';

// The desktop app keeps one metadata file per conversation, keyed by its own
// local_ id. That id, not the transcript's, is what its deep link accepts.
const desktopFiles = new Map(); // file -> { mtime, size, entry }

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
  for (const file of claudeDesktopSessionRoots().flatMap((root) => desktopSessionFiles(root))) {
    try {
      const { mtimeMs: mtime, size } = fs.statSync(file);
      let known = desktopFiles.get(file);
      if (!known || known.mtime !== mtime || known.size !== size) {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        known = { mtime, size, entry: { cli: raw.cliSessionId, id: raw.sessionId, title: raw.title, focused: raw.lastFocusedAt, archived: raw.isArchived === true } };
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
  // Opened again lately, but the question in it is weeks old.
  if (session.waiting && !stillWaits(session)) return { ...session, waiting: false };
  if (!session.running || session.backgroundOnly || session.helped || Date.now() - mtime < STALE_MS) return session;
  return { ...session, running: false, quietEnd: true, stale: true };
}

const agentWrites = new Map(); // an agent's log, or a folder of them -> { at: last write seen, looked }
/** When the agents that log to `place` last wrote something; looks again only when what it knows is getting old. */
function lastAgentWrite(place) {
  const now = Date.now();
  const known = agentWrites.get(place);
  if (known && (now - known.at < STALE_MS || now - known.looked < 10_000)) return known.at;
  let at = 0;
  const look = (file, depth) => {
    try {
      const stat = fs.statSync(file);
      if (stat.isDirectory()) { if (depth < 4) for (const name of fs.readdirSync(file)) look(path.join(file, name), depth + 1); }
      else if (file.endsWith('.jsonl')) at = Math.max(at, stat.mtimeMs);
    } catch {
      /* not there yet, or gone */
    }
  };
  look(place, 0);
  agentWrites.set(place, { at, looked: now });
  return at;
}

/** Counts what the conversation left running in the background, and the agents a long turn is waiting for. */
function withBackground({ work, commandDoneAt, askedFrom, answeredAt, agentsIn, ...session }, mtime) {
  const now = Date.now();
  const wrote = (place) => now - lastAgentWrite(place) < AGENT_QUIET_MS;
  // Silent for long: its turn may have been cut off without a word, by a crash or a restart.
  const silent = session.running && now - mtime >= STALE_MS;
  // Asked about while the turn goes on too, so that it is known when the turn ends.
  const commands = new Map(work.filter((w) => w.command && !w.reported).map((w) => [w, commandState({ ...w, session: session.id })]));
  if (session.running && !silent) return session;
  if (silent && wrote(agentsIn)) return { ...session, helped: true };
  const going = work.filter((w) => {
    if (w.reported) return !w.failed && now - Math.max(w.reported, mtime) < REPORTED_MS;
    if (w.place) return now - w.at < AGENT_QUIET_MS || wrote(w.place);
    return commands.get(w)?.running ?? now - w.at < BACKGROUND_WORK_MS;
  });
  // They asked something while a command was going, and it is answered: that rings by
  // itself, the command goes on. So one that never ends (a server whose name does not
  // say so, see stays-up.mjs) cannot keep the conversation from ever ringing again.
  const answered = now - answeredAt < REPORTED_MS && going.every((w) => w.command && !w.reported && w.at < askedFrom);
  if (going.length && answered) return { ...session, running: false, quietEnd: false };
  if (going.length) return { ...session, running: true, backgroundOnly: true, quietEnd: false, stop: null };
  // A command is done and Claude cannot go on about it: it was restarted meanwhile
  // and no longer knows of it, or its limit is used up.
  const states = [...commands.values()];
  const done = states.some(({ endedAt }) => now - endedAt < JUST_NOW_MS) || session.stop && now - commandDoneAt < JUST_NOW_MS;
  if (done) return { ...session, running: false, quietEnd: false };
  if (silent || !work.length) return session;
  // Stopped by the person, or closed together with Claude: not done. Claude may leave
  // word of that for when it is opened again; anything written since is another matter.
  const lost = states.some(({ lostAt }) => lostAt > mtime) || work.some((w) => w.failed && mtime - w.reported < 1000);
  return { ...session, quietEnd: session.quietEnd || lost || now - mtime > JUST_NOW_MS };
}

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

function tailOf(file, size, most = HELD_TAIL_BYTES) {
  const length = Math.min(size, most);
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buffer, 0, length, size - length); } finally { fs.closeSync(fd); }
  return buffer;
}

const heldTails = new Map(); // file -> { mtime, size, hit }: whether its end mentions a limit or an unanswered question

const stillWaits = ({ askedAt, updatedAt }) => Date.now() - (askedAt || updatedAt) <= WAIT_KEEP_MS;

/** Whether the end of a log leaves a question for the person open; reads further back until that is plain. */
function endsWaiting(kind, file, size) {
  for (let length = HELD_TAIL_BYTES; ; length *= 4) {
    const tail = tailOf(file, size, length);
    if (kind.asks.some((mark) => tail.includes(mark))) {
      const state = kind.start();
      for (const line of tail.toString('utf8').split('\n')) kind.line(state, line);   // the first may be cut: not JSON, skipped
      if (kind.waits(state)) return true;
      if (kind.answered(state)) return false;
    } else if (tail.includes(kind.reply)) return false;
    if (length >= size || length >= WAIT_TAIL_BYTES) return false;
  }
}

// log -> when what its conversation left in the background was last seen going. A
// render goes on for hours without a word in the log, while newer ones pile up.
const workedAt = new Map();

/** The logs to list: the recent ones, and older ones that may still matter (`held`): they end at a usage limit or a question, or have something going. */
function listedFiles(kind, root, limitMark) {
  const now = Date.now();
  const all = recentFiles(root, Infinity, HELD_AGE_MS).filter(({ file }) => !kind.never?.(file));
  const isRecent = ({ file, mtime }, i) => (i < MAX_FILES && now - mtime <= MAX_AGE_MS) || now - workedAt.get(file) <= MAX_AGE_MS;
  const recent = all.filter(isRecent);
  const older = all.filter((f, i) => !isRecent(f, i));
  const held = older.filter(({ file, mtime, size }) => {
    if (kind.isOpen?.(file)) return true;
    let known = heldTails.get(file);
    if (!known || known.mtime !== mtime || known.size !== size) {
      let hit = false;
      try {
        hit = tailOf(file, size).includes(limitMark) || endsWaiting(kind, file, size);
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
const stillHeld = (session) => session.waiting && stillWaits(session)
  || session.stop?.reason === 'limit' && stopShows(session);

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
    askedCall: null,
    askedTime: null,
    lastUserAt: -1,
    pendingApproval: null,
    // The latest turn ended with an error instead of an answer: { at, reason, resetsAt }.
    stop: null,
    windows: [],   // the last limits reported, to tell when the used-up one resets
  }),
  line: codexLine,
  waits: codexWaits,
  answered: (s) => s.lastUserAt >= 0,
  asks: ['"name":"request_user_input', 'approval_request"'],
  never: (file) => codexHead(file).exec,
  reply: '"role":"user"',
  result: codexResult,
};

export function parseCodex(file) {
  const session = parseWhole(CODEX, file);
  return session?.agentOf ? null : session;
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
    if (kind === 'turn_aborted') {
      s.lastAborted = Math.max(s.lastAborted, ordinal);
      s.lastUserAt = s.position;   // stopping it puts its question away too
    }
    if (typeof kind === 'string' && kind.endsWith('approval_request')) {
      s.pendingApproval = record.payload.call_id || kind;
      s.askedTime = s.updatedAt;
    }
    if (kind === 'task_complete' || kind === 'turn_aborted') s.pendingApproval = null;
    return;
  }
  if (record.type === 'response_item' && record.payload) {
    const item = record.payload;
    if (item.type === 'function_call' && String(item.name || '').startsWith('request_user_input')) {
      Object.assign(s, { askedAt: s.position, askedCall: item.call_id, askedTime: s.updatedAt });
    }
    // The synchronous form returns the answer itself; the async one only says it was sent.
    if (item.type === 'function_call_output' && item.call_id === s.askedCall && s.askedAt > s.lastUserAt && !String(item.output || '').includes('"accepted"')) s.lastUserAt = s.position;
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

function codexWaits(s) {
  return s.askedAt > s.lastUserAt || s.pendingApproval !== null;
}

function codexResult(s, file) {
  const { meta, title, lastStart, lastComplete, lastAborted, updatedAt, stop } = s;
  if (!meta) return null;
  // Codex runs internal review/subagent threads through the same log format;
  // they are not conversations the user started.
  const source = meta.source && typeof meta.source === 'object' ? meta.source : {};
  const threadSource = String(meta.thread_source || '');
  // An agent a conversation sent off: not listed, but while it works, so does that conversation.
  const parent = source.subagent?.thread_spawn?.parent_thread_id;
  if (parent) return { id: String(meta.id || ''), agentOf: String(parent), running: lastStart > Math.max(lastComplete, lastAborted), done: lastComplete > lastAborted && !stop };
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
    running: running && !codexWaits(s),   // it may still say a word after asking
    waiting: codexWaits(s),
    askedAt: codexWaits(s) ? s.askedTime : null,
    updatedAt,
    open: { kind: 'url', value: 'codex://threads/' + id },
    threadRoot: meta.session_id ? String(meta.session_id) : undefined,
  };
}

// Codex Desktop puts every thread that finishes on its unread list and drops it
// from there once you look at it. Newer builds (merged into
// ChatGPT.app) store this in .codex-global-state.sqlite instead of .json.
const CODEX_STATE_DIR = process.env.CODEX_HOME || path.join(HOME, '.codex');
const CODEX_STATE_DB = path.join(CODEX_STATE_DIR, '.codex-global-state.sqlite');
const CODEX_STATE_FILE = path.join(CODEX_STATE_DIR, '.codex-global-state.json');
const codexRead = { key: '', missingSqliteKey: '', mtime: -1, unread: null };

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

// A thread was opened when it is seen to leave the list. One that was never on it
// says nothing (it finished in a terminal or an editor, or as you watched), and
// neither does the time of the file, which holds all the app's other settings too.
function takeUnread(cache, key, unread, mtime) {
  const source = key.split(':')[0];
  cache.openedAt ??= new Map();
  if (cache.unread && cache.source === source) for (const id of cache.unread) if (!unread?.has(id)) cache.openedAt.set(id, mtime);
  for (const id of unread || []) cache.openedAt.delete(id);
  Object.assign(cache, { key, source, unread, mtime });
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
        takeUnread(cache, key, res.unread, dbMtime);
        cache.missingSqliteKey = '';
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
      takeUnread(cache, key, unread, jsonStat.mtimeMs);
    } catch {
      /* being rewritten; keep what we had */
    }
  }
  return cache.unread ? cache : null;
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

const codexHeads = new Map(); // file -> what its very start says: whose log it is, and whether another program ran it
function codexHead(file) {
  if (!codexHeads.has(file)) {
    const head = Buffer.alloc(4096);
    try {
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
    } catch {
      return {};   // removed meanwhile
    }
    const text = head.toString('utf8');
    if (!text.includes('"session_meta"')) return {};   // just made, still empty
    codexHeads.set(file, { id: (text.match(/"id":"([^"]+)"/) || text.match(/"session_id":"([^"]+)"/))?.[1], exec: /"originator":"codex_exec"|"source":"exec"/.test(text) });
  }
  return codexHeads.get(file);
}

export function readCodexSessions() {
  const out = [];
  const names = codexTitleCache.map;
  const files = listedFiles(CODEX, CODEX_ROOT, 'usage_limit');
  const newer = files.some((f) => f.held) ? recentFiles(CODEX_ROOT, Infinity, HELD_AGE_MS) : [];
  forgetOthers(CODEX, files);
  const agentOf = new Map();   // an agent's own id -> who sent it
  const helped = new Set();    // conversations with an agent at work
  const brokeOff = new Map();  // conversations with one that stopped before it was done -> when
  for (const { file, mtime, size, held } of files) {
    let session = follow(CODEX, file, mtime, size);
    if (session?.agentOf) {
      agentOf.set(session.id, session.agentOf);
      if (session.running && Date.now() - mtime < AGENT_QUIET_MS) helped.add(session.agentOf);
      else if (session.running || !session.done) brokeOff.set(session.agentOf, Math.max(mtime, brokeOff.get(session.agentOf) || 0));
      continue;
    }
    if (session?.stop?.reason === 'limit' && !session.stop.resetsAt) {
      session = { ...session, stop: { ...session.stop, resetsAt: accountReset(session) } };
    }
    if (!session || (held && !stillHeld(session))) continue;
    // An old log of a conversation that went on in another one says nothing any more.
    if (held && newer.some((f) => f.mtime > mtime && codexHead(f.file).id === session.id)) continue;
    const known = names.get(session.id);
    if (known && known.source && String(known.source).startsWith('guardian')) continue;
    if (known && known.name) session = { ...session, title: known.name };
    out.push({ ...settle(session, mtime), updatedAt: session.updatedAt || mtime, mtime, file });
  }
  // Codex forks one thread into several rollout files sharing meta.id; keep the
  // file that was written most recently (mtime, not the last record's time).
  const byId = new Map();
  for (const session of out) {
    const previous = byId.get(session.id);
    if (!previous || session.mtime > previous.mtime) byId.set(session.id, session);
  }
  // An agent may have been sent by another agent: it counts for the conversation at the top.
  for (const id of helped) if (agentOf.has(id)) helped.add(agentOf.get(id));
  for (const [id, at] of brokeOff) if (agentOf.has(id)) brokeOff.set(agentOf.get(id), Math.max(at, brokeOff.get(agentOf.get(id)) || 0));
  for (const session of byId.values()) {
    if (session.stop || session.running) continue;
    if (helped.has(session.id)) {
      Object.assign(session, { running: true, backgroundOnly: true, quietEnd: false, stale: false });
      workedAt.set(session.file, Date.now());
    } else if (brokeOff.get(session.id) > session.mtime) session.quietEnd = true;   // not done, just over
  }
  const openedAt = readCodexGlobalReadState()?.openedAt;
  return [...byId.values()].map(({ mtime, file, ...rest }) =>
    openedAt?.has(rest.id) ? { ...rest, viewedAt: openedAt.get(rest.id) } : rest);
}

/* ── Claude Code ───────────────────────────────────────────────────── */

// Tools that stop a turn until the person answers: a question to choose from,
// or a plan to approve. While one is unanswered the session waits on them.
const ASKS_USER = new Set(['AskUserQuestion', 'ExitPlanMode']);
// The desktop app's end-of-turn box. A question in it (`ask`) waits for an answer,
// whether or not the work can go on without one (`blocked`).
const WRAP_UP = 'mcp__ccd_turn__wrap_up';
// Tools that send agents off on their own; what each answers when they went.
const SENDS_AGENTS = new Set(['Agent', 'Task', 'Workflow', 'SendMessage']);
const AGENT_SENT = /^Async agent launched[\s\S]*?\bagentId: ([A-Za-z0-9_-]+)|"resumedAgentId":"([A-Za-z0-9_-]+)"|^Workflow launched in background\. Task ID: ([A-Za-z0-9_-]+)/;

const CLAUDE = {
  name: 'claude',
  isOpen: (file) => openConversations().has(path.basename(file, '.jsonl')),
  start: () => ({
    lines: 0,
    sessionId: '',
    cwd: '',
    title: '',
    customTitle: '',
    entrypoint: '',
    turn: 'closed', // open | closed | interrupted
    turns: 0,         // how many were started
    messageId: '',    // the reply being written
    updatedAt: 0,
    limitedUntil: 0, // a usage limit refused the last request until then
    stop: null,      // the latest turn ended with an error: { at, reason, resetsAt }
    pendingAsk: null, // a question or plan approval nobody has answered yet
    asked: 0,         // the turn whose end-of-turn box asked them something still unanswered
    askedAt: null,    // when the open question was put
    answered: false,  // whether they, or a box without a question, settled any yet
    background: new Map(), // background task id -> { at: started, command, agent / folder: where its agents log, reported }
    commandDoneAt: 0,      // when one of those commands was last reported finished
    lastAsk: 0,            // when the person last said something
    askedFrom: 0,          // the same, if the latest turn deals with it; 0 if it deals with something older
    answeredAt: 0,         // when that turn was finished
    commandCalls: new Map(), // tool call id -> a command that may go on in the background
    agentCalls: new Set(),      // tool calls that may send an agent off
  }),
  line: claudeLine,
  waits: claudeWaits,
  answered: (s) => s.answered,
  asks: [...ASKS_USER, WRAP_UP],
  reply: '"kind":"human"',
  result: claudeResult,
};

export function parseClaude(file) {
  const session = parseWhole(CLAUDE, file);
  return session && withBackground(session, fs.statSync(file).mtimeMs);
}

function claudeLine(s, line) {
  if (!line.trim()) return;
  s.lines += 1;
  let forThem = false;   // reports something started since they last asked
  // A finished background task is reported by a <task-notification>, written
  // as a user message, a queued command or a queue entry depending on timing.
  if (line.includes('task-notification')) {
    const queued = line.startsWith('{"type":"queue-operation"');
    const at = Date.parse(line.match(/"timestamp":"([^"]+)"/)?.[1]) || Date.now();
    for (const [, id] of line.matchAll(/<task-notification>[\s\S]*?<task-id>([A-Za-z0-9_-]+)<\/task-id>/g)) {
      const task = s.background.get(id);
      // In the middle of a turn, Claude goes on with that turn: its end is what counts.
      if (task?.command && s.turn !== 'open' && line.includes('<status>completed')) s.commandDoneAt = task.reported ?? at;
      if (task?.at >= s.lastAsk) forThem = true;
      if (task && queued) Object.assign(task, { reported: task.reported ?? at, failed: /<status>(?!completed)/.test(line) });
      else s.background.delete(id);
    }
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
      s.commandCalls.clear();
      s.agentCalls.clear();
      Object.assign(s, { turn: 'closed', stop: null, limitedUntil: 0, pendingAsk: null, asked: 0, askedAt: null });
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
  if (record.type === 'user' && isReply(record)) Object.assign(s, { asked: 0, answered: true });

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
    s.commandDoneAt = 0;   // it goes on about it itself
    // The parts of one reply are separate records, each already saying how it ends.
    const { id } = record.message;
    if (s.turn !== 'open' && !(id && id === s.messageId)) s.turns += 1;
    s.messageId = id || '';
    const content = Array.isArray(record.message.content) ? record.message.content : [];
    for (const part of content) {
      if (!part || part.type !== 'tool_use') continue;
      if (part.name === 'TaskStop' && part.input && part.input.task_id) s.background.delete(String(part.input.task_id));
      if (SENDS_AGENTS.has(part.name)) s.agentCalls.add(part.id);
      else if (part.input && typeof part.input.command === 'string' && !staysUp(part.input.command)) {
        s.commandCalls.set(part.id, { at: Date.parse(record.timestamp) || Date.now(), command: part.input.command });
      }
      if (ASKS_USER.has(part.name)) Object.assign(s, { pendingAsk: part.id, askedAt: s.updatedAt });
      if (part.name === WRAP_UP && part.input) {
        // A box without a question takes back one from the same turn, not from an
        // earlier one: work that finished in the background is no answer.
        if (part.input.blocked === true || String(part.input.ask || '').trim()) Object.assign(s, { asked: s.turns, askedAt: s.updatedAt });
        else if (s.asked === s.turns) Object.assign(s, { asked: 0, answered: true });
      }
    }
    const stop = record.message.stop_reason;
    const moreToCome = stop === 'tool_use' || stop === 'pause_turn'
      || content.some((part) => part && part.type === 'tool_use');
    s.turn = moreToCome ? 'open' : 'closed';
    if (!moreToCome && s.askedFrom) s.answeredAt = s.updatedAt;
  } else if (record.type === 'user' && !record.isMeta) {
    const parts = Array.isArray(record.message.content) ? record.message.content : [];
    const results = parts.filter((part) => part && part.type === 'tool_result');
    if (s.pendingAsk && results.some((part) => part.tool_use_id === s.pendingAsk)) Object.assign(s, { pendingAsk: null, asked: 0, answered: true });
    // A command's result says whether it goes on in the background; a
    // <task-notification> carrying <task-id>x</task-id> reports it finished.
    for (const part of results) {
      if (s.agentCalls.delete(part.tool_use_id)) {
        const text = textOf(part.content);
        const [, agent, again, flow] = text.match(AGENT_SENT) || [];
        if (agent || again || flow) s.background.set(agent || again || flow, { at: s.updatedAt, agent: agent || again, folder: text.match(/^Transcript dir: (.+)$/m)?.[1].trim() });
        continue;
      }
      const call = s.commandCalls.get(part.tool_use_id);
      if (!call) continue;
      s.commandCalls.delete(part.tool_use_id);
      const id = record.toolUseResult?.backgroundTaskId;
      if (id) s.background.set(id, call);
    }
    const text = textOf(record.message.content).replace(/\s+/g, ' ').trim();
    if (text.startsWith('[Request interrupted')) {
      s.turn = 'interrupted';
    } else if (!/^<(command-|local-command|task-notification>.*<status>stopped)/.test(text)) {
      // Local slash commands write a user record but never start a turn; nor does word
      // of what was stopped when Claude was closed, given when it is opened again.
      if (s.turn !== 'open') Object.assign(s, { turns: s.turns + 1, askedFrom: forThem ? s.lastAsk : 0, answeredAt: 0 });
      if (isReply(record)) s.askedFrom = s.lastAsk = s.updatedAt;
      s.turn = 'open';
    }
    if (!s.title && text && !text.startsWith('<')) s.title = text.slice(0, 80);
  }
}

// Waiting on the person: an open question, or a turn that ended asking them something.
function claudeWaits(s) {
  // One from an earlier turn stays open while a report from the background is dealt with.
  return claudeAsks(s) || (s.asked > 0 && (s.turn === 'closed' || s.asked !== s.turns));
}
function claudeAsks(s) {
  return s.turn === 'open' && s.pendingAsk !== null;
}

/**
 * Whether a user record is someone's reply: a message from the person, or from
 * another Claude session working with this one. Reports of background work,
 * local commands and a summary of what was said so far answer nothing.
 */
function isReply({ isMeta, isCompactSummary, origin, message }) {
  if (isCompactSummary) return false;
  if (Array.isArray(message.content) && message.content.some((part) => part && part.type === 'tool_result')) return false;
  if (origin && origin.kind) return origin.kind !== 'task-notification';
  const text = textOf(message.content).trimStart();
  if (isMeta) return text.startsWith('Another Claude session');
  return !/^<(task-notification|scheduled-task|command-|local-command)/.test(text);
}

function claudeResult(s, file) {
  if (s.lines === 0) return null;
  const { cwd, title, customTitle, entrypoint, turn, updatedAt, limitedUntil, stop, background } = s;
  // The file's name is the conversation's own id. A fork nobody has written in yet
  // still carries the original's id on every line: none of those turns are its own.
  const sessionId = path.basename(file, '.jsonl');
  const copied = Boolean(s.sessionId) && s.sessionId !== sessionId;

  const open = entrypoint === 'claude-desktop'
    ? { kind: 'app', value: CLAUDE_DESKTOP_BUNDLE }
    : { kind: 'terminal', value: resumeCommand('claude', sessionId, cwd) };

  // A message that arrives while the limit holds is never answered: not running.
  const blocked = turn === 'open' && limitedUntil > Date.now();
  const asking = claudeAsks(s);
  const waitingOnUser = claudeWaits(s);
  // The turn may be over while work it started still runs in the background: withBackground() looks.
  const agentsIn = path.join(file.slice(0, -'.jsonl'.length), 'subagents');
  const work = copied ? [] : [...background].map(([id, { at, reported, failed, command, agent, folder }]) => ({
    id, at, reported, failed, command, place: folder || (agent && path.join(agentsIn, 'agent-' + agent + '.jsonl')),
  }));
  return {
    id: sessionId,
    provider: 'claude',
    providerName: 'Claude',
    title: customTitle || title || (cwd ? path.basename(cwd) : 'Claude 会话'),
    project: cwd,
    cwd,
    running: !copied && turn === 'open' && !blocked && !asking,
    quietEnd: copied || turn === 'interrupted' || blocked,
    // Cut short by an error, and nothing has started it again since.
    stop: stop && !copied && (turn === 'interrupted' || blocked) ? stop : null,
    backgroundOnly: false,
    work,
    commandDoneAt: copied ? 0 : s.commandDoneAt,
    askedFrom: s.askedFrom,
    answeredAt: s.answeredAt,
    agentsIn,
    waiting: waitingOnUser && !copied,
    // Kept through the turns that go on around it, so a question put aside stays aside.
    askedAt: (s.pendingAsk !== null || s.asked > 0) && !copied ? s.askedAt : null,
    updatedAt,
    open,
  };
}

export function readClaudeSessions() {
  const out = [];
  const files = listedFiles(CLAUDE, CLAUDE_ROOT, 'rate_limit_info');
  const desktopById = desktopSessions();
  forgetOthers(CLAUDE, files);
  for (const { file, mtime, size, held } of files) {
    const session = follow(CLAUDE, file, mtime, size);
    if (!session || desktopById.get(session.id)?.archived) continue;
    const settled = settle(withBackground(session, mtime), mtime);
    if (settled.backgroundOnly || settled.helped) workedAt.set(file, Date.now());
    else if (held && !stillHeld(session)) continue;
    out.push({ ...linkToDesktop(settled, desktopById), updatedAt: session.updatedAt || mtime });
  }
  return out;
}
