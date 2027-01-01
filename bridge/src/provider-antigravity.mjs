// Antigravity sessions, read strictly from its local SQLite summary database
// (~/.gemini/antigravity/conversation_summaries.db) and transcript tails for
// "waiting on you" detection.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { follow, forgetOthers } from './log-follow.mjs';
import { antigravityUsage } from './antigravity-usage.mjs';
import { folderOfLink } from './platform.mjs';
import { windowOf } from './window.mjs';
import { WAIT_KEEP_MS, stopShows } from './status.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  /* older Node without node:sqlite */
}

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STALE_MS = 20 * 60 * 1000;
const MAX_ROWS = 32;
// A task its usage limit stopped stays listed until after the reset, a week at
// most; one with an unanswered question, 8 days.
const HELD_AGE_MS = 8.5 * 24 * 60 * 60 * 1000;
const HELD_ROWS = 200;
const TAIL_BYTES = 48 * 1024;
const ANTIGRAVITY_BUNDLE = 'com.google.antigravity';

const agyHome = () => process.env.FIRE_RING_ANTIGRAVITY_HOME
  || path.join(os.homedir(), '.gemini', 'antigravity');

const transcriptCache = new Map(); // file -> { mtime, size, waiting }

function parseWorkspace(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let first = '';
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr) && arr.length) first = String(arr[0] || '');
  } catch {
    first = raw;
  }
  if (!first) return '';
  if (first.startsWith('file://')) {
    try {
      return folderOfLink(first);
    } catch {
      return first.replace(/^file:\/\//, '');
    }
  }
  return first;
}

function readWaitingFromTranscript(root, id) {
  const file = path.join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return false;
  }
  const hit = transcriptCache.get(file);
  if (hit && hit.mtime === stat.mtimeMs && hit.size === stat.size) return hit.waiting;

  let waiting = false;
  try {
    const length = Math.min(stat.size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const handle = fs.openSync(file, 'r');
    try {
      fs.readSync(handle, buffer, 0, length, stat.size - length);
    } finally {
      fs.closeSync(handle);
    }
    const lines = buffer.toString('utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec.type === 'USER_INPUT') {
        waiting = false;
        continue;
      }
      // Unanswered ask_question / RequestFeedback marks the conversation as waiting on user.
      const text = JSON.stringify(rec);
      if (text.includes('"ask_question"') || text.includes('"RequestFeedback":true')) {
        waiting = true;
      } else if (rec.type === 'PLANNER_RESPONSE' && rec.status === 'DONE') {
        waiting = false;
      }
    }
  } catch {
    waiting = false;
  }
  transcriptCache.set(file, { mtime: stat.mtimeMs, size: stat.size, waiting });
  return waiting;
}

/**
 * Opens a database of Antigravity's without leaving anything beside it: an
 * ordinary read-only open creates -wal and -shm files when there are none.
 * With nothing waiting in a -wal the file itself is complete.
 */
function openQuietly(file) {
  let pending = false;
  try { pending = fs.statSync(file + '-wal').size > 0; } catch { /* none */ }
  if (pending) return new DatabaseSync(file, { readOnly: true });
  const url = pathToFileURL(file);
  url.searchParams.set('immutable', '1');
  try {
    return new DatabaseSync(url, { readOnly: true });
  } catch (error) {
    // Node before 22.15 takes only a path; builds from source may use one.
    if (error.code !== 'ERR_INVALID_ARG_TYPE') throw error;
    return new DatabaseSync(file, { readOnly: true });
  }
}

const UNIT_MS = { d: 24 * 60 * 60_000, h: 60 * 60_000, m: 60_000, s: 1000 };
/** "3h54m47s" in ms. */
function waitMs(text) {
  let wait = 0;
  for (const [, n, unit] of text.matchAll(/(\d+)([dhms])/g)) wait += Number(n) * UNIT_MS[unit];
  return wait;
}

// Every conversation is a database of steps. A turn cut short ends in an error
// step (one that is retried is followed by others), with the reason in its text.
const ERROR_STEP = 17;

/** A step's time (ms): its metadata opens with { 1: { 1: seconds, 2: nanos } }. */
function stepTime(metadata) {
  const b = Buffer.from(metadata || []);
  if (b[0] !== 0x0a || b[2] !== 0x08) return null;
  let seconds = 0;
  for (let i = 3, scale = 1; i < b.length; i++, scale *= 128) {
    seconds += (b[i] & 127) * scale;
    if (!(b[i] & 128)) return seconds * 1000;
  }
  return null;
}

const stopCache = new Map(); // conversation database -> { key, stop }

/** Which group's limits (see GROUPS in antigravity-usage.mjs) a model counts against. */
const groupOf = (model) => (/^gemini/i.test(model) ? 'gemini' : '3p');

/** Where a conversation's own files are: the CLI keeps its apart, listed together with the app's. */
function homeOf(id) {
  const root = agyHome();
  const cli = path.join(path.dirname(root), 'antigravity-cli');
  return fs.existsSync(path.join(cli, 'conversations', id + '.db')) ? cli : root;
}

/**
 * { at, reason, resetsAt, scope } when the conversation's last turn was cut short
 * by an error, else null. `scope`: the model group that was refused, if it says.
 */
function readStop(root, id, updatedAt) {
  const file = path.join(root, 'conversations', id + '.db');
  const stamp = (f) => { try { const st = fs.statSync(f); return st.mtimeMs + ':' + st.size; } catch { return ''; } };
  const key = stamp(file) + '|' + stamp(file + '-wal');
  const known = stopCache.get(file);
  if (known && known.key === key) return known.stop;
  let stop = null;
  let db;
  try {
    db = openQuietly(file);
    const last = db.prepare('SELECT step_type, metadata, step_payload FROM steps ORDER BY idx DESC LIMIT 1').get();
    if (last && last.step_type === ERROR_STEP) {
      const text = Buffer.from(last.step_payload || []).toString('latin1');
      const at = stepTime(last.metadata) || updatedAt;
      const limit = /quota reached\b/i.test(text);
      const left = limit && /Resets in ((?:\d+[dhms])+)/i.exec(text);
      const model = limit && /"model":\s*"([^"]+)"/.exec(text);
      stop = { at, reason: limit ? 'limit' : 'error', resetsAt: left ? at + waitMs(left[1]) : null, scope: model ? groupOf(model[1]) : null };
    }
  } catch {
    return known ? known.stop : null;   // being written, or not there
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  stopCache.set(file, { key, stop });
  return stop;
}

export function readAntigravitySessions(now = Date.now()) {
  if (!DatabaseSync) return [];
  const root = agyHome();
  const dbPath = path.join(root, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return [];

  let rows = [];
  let db;
  try {
    db = openQuietly(dbPath);
    rows = db.prepare(`
      SELECT * FROM (SELECT conversation_id, title, status, source, workspace_uris,
             not_fully_idle, killed, last_modified_time,
             -- the app's and the CLI's are counted apart, so that many runs of one never hide the other's
             ROW_NUMBER() OVER (PARTITION BY source = 'CORTEX_TRAJECTORY_SOURCE_CLI' ORDER BY last_modified_time DESC) AS place
      FROM conversation_summaries
      WHERE nesting_depth = 0
        AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)
        -- untitled headless CLI sub-invocations (e.g. \`agy -p\` called by another agent)
        AND NOT (source = 'CORTEX_TRAJECTORY_SOURCE_CLI' AND TRIM(title) = '')
      ) WHERE place <= ? ORDER BY last_modified_time DESC
    `).all(HELD_ROWS);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }

  const out = [];
  for (const row of rows) {
    const id = String(row.conversation_id || '');
    if (!id) continue;
    const updatedAt = Date.parse(row.last_modified_time) || 0;
    if (!updatedAt || now - updatedAt > HELD_AGE_MS) continue;
    const held = row.place > MAX_ROWS || now - updatedAt > MAX_AGE_MS;
    const rawTitle = String(row.title || '').trim();
    const cwd = parseWorkspace(row.workspace_uris);
    const killed = Boolean(row.killed);
    const active = !killed && (row.status === 'CASCADE_RUN_STATUS_RUNNING' || Boolean(row.not_fully_idle));
    const home = homeOf(id);
    const stop = active || killed ? null : readStop(home, id, updatedAt);
    const waiting = !killed && now - updatedAt <= WAIT_KEEP_MS && readWaitingFromTranscript(home, id);
    if (held && !waiting && !(stop?.reason === 'limit' && stopShows({ stop }, undefined, now))) continue;
    const stale = active && now - updatedAt >= STALE_MS;
    const running = active && !stale && !waiting;

    out.push({
      id,
      provider: 'antigravity',
      providerName: 'Antigravity',
      title: rawTitle || (cwd ? path.basename(cwd) : 'Antigravity 会话'),
      project: cwd,
      cwd,
      running,
      waiting,
      quietEnd: killed || stale || stop !== null,
      stop,
      stale,
      updatedAt,
      open: { kind: 'app', value: ANTIGRAVITY_BUNDLE },
    });
  }
  return out;
}

const STALE_READING_MS = 15 * 60_000;
const FIVE_HOUR_MS = 5 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

const USAGE_LOG = {
  name: 'antigravity-usage',
  start: () => ({ entries: [] }),
  line(s, line) {
    if (!line.includes('PLANNER_RESPONSE') || !line.includes('output_tokens')) return;
    try {
      const rec = JSON.parse(line);
      if (rec.type !== 'PLANNER_RESPONSE') return;
      const at = Date.parse(rec.created_at) || 0;
      if (!at) return;
      const input = Number(rec.input_tokens) || 0;
      const cacheRead = Number(rec.cache_read_tokens) || 0;
      const output = Number(rec.output_tokens) || 0;
      s.entries.push({ at, model: typeof rec.model === 'string' ? rec.model : '', total: input + cacheRead + output, active: input + output });
    } catch { /* skip malformed */ }
  },
  result: (s) => s.entries,
};

// When a quota runs out, the app and the CLI both write the refusal to their
// own log, with how long until it resets:
//   E1205 05:39:00.551834 … Individual quota reached. … Resets in 3h54m47s.
// Other 429s in there are about something else and carry no "Resets in".
const REFUSAL = /^E(\d\d)(\d\d) (\d\d):(\d\d):(\d\d).*quota reached\b.*Resets in ((?:\d+[dhms])+)/i;
const LOG_NAME = /^cli-(\d{4})(\d\d)\d\d_\d{6}\.log$/;
const LOG_MAX_AGE_MS = 8 * DAY_MS;   // a weekly quota can last a week
const REFUSAL_MATCH_MS = 5 * 60_000;
const LOGS_PER_DIR = 300;   // the CLI opens one per run
const agyLogDirs = () => [
  path.join(agyHome(), 'log'),
  path.join(path.dirname(agyHome()), 'antigravity-cli', 'log'),
];

const REFUSAL_LOG = {
  name: 'antigravity-refusal',
  start: () => ({ refusals: [] }),
  line(s, line) {
    const m = line.includes('quota reached') && REFUSAL.exec(line);
    if (!m) return;
    const [, month, day, hour, minute, second, left] = m;
    s.refusals = [{ month: Number(month), day: Number(day), hour: Number(hour), minute: Number(minute), second: Number(second), wait: waitMs(left) }];
  },
  result: (s) => s.refusals,
};

/** When the quota Antigravity last refused a request for resets (ms), or null if none is used up. */
export function antigravityUsedUpUntil(now = Date.now()) {
  const files = [];
  for (const dir of agyLogDirs()) {
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => LOG_NAME.test(n)).sort().slice(-LOGS_PER_DIR); } catch { continue; }
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const st = fs.statSync(file);
        if (now - st.mtimeMs <= LOG_MAX_AGE_MS) files.push({ file, name, mtime: st.mtimeMs, size: st.size });
      } catch { /* removed meanwhile */ }
    }
  }
  forgetOthers(REFUSAL_LOG, files);
  let until = null;
  for (const { file, name, mtime, size } of files) {
    for (const r of follow(REFUSAL_LOG, file, mtime, size) || []) {
      const [, year, month] = LOG_NAME.exec(name).map(Number);
      // The lines carry no year; a log opened in December may run on into January.
      const at = new Date(year + (r.month < month ? 1 : 0), r.month - 1, r.day, r.hour, r.minute, r.second).getTime();
      if (at + r.wait > now && at + r.wait > (until || 0)) until = at + r.wait;
    }
  }
  return until;
}

let askedFor = null;   // the refusal a fresh reading was already asked for

/** What is left of each group's limits, put right by a refusal newer than the reading. */
function windowsLeft(now, maxAge) {
  const usedUpUntil = antigravityUsedUpUntil(now);
  // Antigravity just refused a request: the last reading is out of date.
  const news = usedUpUntil !== null && usedUpUntil !== askedFor;
  const usage = antigravityUsage(now, news ? 0 : maxAge);
  if (news) askedFor = usedUpUntil;
  const windows = usage.groups.flatMap((g) => g.windows.map((w) => ({
    ...windowOf(w.kind, (1 - w.left) * 100, w.resetsAt === null ? NaN : w.resetsAt / 1000, now),
    group: g.id, groupName: g.name, groupShort: g.short,
  })));
  if (usedUpUntil === null) return { usage, windows };
  if (!windows.length) return { usage, windows: [windowOf('scoped', 100, usedUpUntil / 1000, now)] };
  for (const w of windows) {
    if (w.resetsAt !== null && Math.abs(w.resetsAt - usedUpUntil) < REFUSAL_MATCH_MS) Object.assign(w, { usedPercent: 100, leftPercent: 0 });
  }
  return { usage, windows };
}

/** What is left of Antigravity's limits, and the tokens used on this Mac. */
export function readAntigravityQuota(now = Date.now(), { maxAge } = {}) {
  const brainDir = path.join(agyHome(), 'brain');
  const fiveHourCutoff = now - FIVE_HOUR_MS;
  const d = new Date(now);
  const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const fiveHour = { messages: 0, totalTokens: 0, activeTokens: 0 };
  const today = { messages: 0, totalTokens: 0, activeTokens: 0 };
  let latestAt = 0;
  let latestModel = '';

  let dirs = [];
  try {
    dirs = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch { /* ignore */ }

  const files = [];
  for (const e of dirs) {
    if (!e.isDirectory()) continue;
    const f = path.join(brainDir, e.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = fs.statSync(f);
      if (now - st.mtimeMs <= DAY_MS) files.push({ file: f, mtime: st.mtimeMs, size: st.size });
    } catch { /* ignore */ }
  }
  files.sort((a, b) => b.mtime - a.mtime);

  const recent = files.slice(0, 20);
  forgetOthers(USAGE_LOG, recent);
  for (const { file, mtime, size } of recent) {
    const entries = follow(USAGE_LOG, file, mtime, size) || [];
    for (const item of entries) {
      if (item.at >= fiveHourCutoff) {
        fiveHour.messages += 1;
        fiveHour.totalTokens += item.total;
        fiveHour.activeTokens += item.active;
      }
      if (item.at >= midnight) {
        today.messages += 1;
        today.totalTokens += item.total;
        today.activeTokens += item.active;
      }
      if (item.at > latestAt) {
        latestAt = item.at;
        if (item.model) latestModel = item.model;
      }
    }
  }

  const localUsage = (fiveHour.messages || today.messages) ? { fiveHour, today, model: latestModel || null } : null;
  const { usage, windows } = windowsLeft(now, maxAge);
  const observedAt = usage.observedAt || latestAt || null;
  const hasAny = windows.length > 0 || Boolean(localUsage);

  return {
    id: 'antigravity',
    name: 'Antigravity',
    kind: windows.length ? 'windows' : 'usage',
    state: hasAny ? 'ok' : 'unknown',
    source: usage.groups.length ? 'cli' : windows.length ? 'log' : 'local',
    // The numbers shown are from an earlier query, and the latest one failed.
    stale: usage.groups.length && usage.failed && now - usage.observedAt > STALE_READING_MS ? usage.failed : undefined,
    missingTool: usage.missing,
    limitsFailed: !usage.groups.length && usage.failed ? usage.failed : undefined,
    observedAt,
    windows,
    extras: [],
    localUsage,
  };
}
