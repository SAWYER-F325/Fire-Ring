// Reads DeepSeek Harness session state from its own projection cache.
//
// DSH keeps one JSON per session in ~/.dsh/storages/session_projcache/sessions/.
// Each file is a projection of the live session record (title, cwd, turn
// boundary, pending questions, last user prompt). It is rewritten while a turn
// runs, so polling it is enough to know every session's state without touching
// the transcripts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = os.homedir();
export const CACHE_DIR = process.env.DSH_BRIDGE_CACHE_DIR
  || path.join(HOME, '.dsh', 'storages', 'session_projcache', 'sessions');

function shortProject(cwd) {
  if (!cwd) return '';
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return cwd;
  return '…/' + parts.slice(-2).join('/');
}

function completedTurns(boundary) {
  const last = Number(boundary.lastTurn);
  if (!Number.isFinite(last)) return undefined;
  const open = boundary.openTurnStartSeq !== null && boundary.openTurnStartSeq !== undefined;
  return open ? last - 1 : last;
}

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_IDLE = 24;
const fileCache = new Map(); // fullPath -> { key, session }

function parseSessionFile(full, file, stat) {
  const key = `${stat.mtimeMs}:${stat.size}`;
  const hit = fileCache.get(full);
  if (hit && hit.key === key) return hit.session;

  const json = JSON.parse(fs.readFileSync(full, 'utf8'));
  const record = json?.record ?? {};
  const rows = record.rows ?? {};
  const value = (k) => rows[k]?.val;

  const id = file.slice('session-'.length, -'.json'.length);
  const boundary = value('turnBoundary') ?? {};
  const stats = value('sessionStats') ?? {};
  const questions = value('userQuestions')?.questions ?? {};
  const metadata = value('sessionListMetadata') ?? {};
  const title = typeof value('title') === 'string' ? value('title').trim() : '';
  const cwd = record.identity?.cwd ?? '';

  const session = {
    id,
    cwd,
    project: shortProject(cwd),
    title,
    // An open turn is the one signal that means "the agent is working now".
    running: boundary.openTurnStartSeq !== null && boundary.openTurnStartSeq !== undefined,
    // 已经结束的轮数。回答很快时（一两秒），可能来不及读到「在跑」，
    // 轮数增加就说明又完成了一轮。
    completedTurns: completedTurns(boundary),
    lastPromptAt: Number(metadata.lastPromptAt ?? 0),
    pendingQuestions: Array.isArray(questions.active) ? questions.active.length : 0,
    turns: Number(stats.turns ?? 0),
    cacheMtime: stat.mtimeMs,
  };
  fileCache.set(full, { key, session });
  return session;
}

export function readSessions({
  cacheDir = CACHE_DIR,
  now = Date.now(),
  maxAgeMs = MAX_AGE_MS,
  maxIdle = MAX_IDLE,
  keepIds = null,
  onSkipped = () => {},   // told of each one left out
} = {}) {
  const resolvedDir = path.resolve(cacheDir);
  const prefix = resolvedDir.endsWith(path.sep) ? resolvedDir : resolvedDir + path.sep;
  let files;
  try {
    files = fs.readdirSync(resolvedDir).filter((f) => f.startsWith('session-') && f.endsWith('.json'));
  } catch {
    return [];
  }

  const present = new Set();
  const active = [];
  const idle = [];
  const cutoff = now - maxAgeMs;

  for (const file of files) {
    const full = path.join(resolvedDir, file);
    present.add(full);
    let session;
    try {
      const stat = fs.statSync(full);
      session = parseSessionFile(full, file, stat);
    } catch {
      continue; // a cache file can be mid-rewrite; the next tick reads it again
    }
    const isActive = session.running || session.pendingQuestions > 0 || Boolean(keepIds && keepIds.has(session.id));
    if (isActive) {
      active.push(session);
      continue;
    }
    // Use lastPromptAt when present so a bulk cache rewrite by DSH does not resurrect weeks-old sessions.
    const activityAt = session.lastPromptAt > 0 ? session.lastPromptAt : session.cacheMtime;
    if (activityAt >= cutoff) idle.push({ session, activityAt });
    else onSkipped(session);
  }

  for (const key of fileCache.keys()) {
    if (key.startsWith(prefix) && !present.has(key)) fileCache.delete(key);
  }

  idle.sort((a, b) => b.activityAt - a.activityAt);
  for (const entry of idle.slice(maxIdle)) onSkipped(entry.session);
  return [...active, ...idle.slice(0, maxIdle).map((entry) => entry.session)];
}

/** The session whose conversation the user most recently typed into. */
export function mostRecentPromptId(sessions) {
  let best = null;
  for (const s of sessions) {
    if (!best || s.lastPromptAt > best.lastPromptAt) best = s;
  }
  return best?.lastPromptAt ? best.id : null;
}

export function describe(session) {
  return `${session.project || 'DSH'} · ${session.title || session.id.slice(0, 8)}`;
}
