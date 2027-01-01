// The one place that decides what "finished" means.
//
// A turn that ends while you watch it still counts as finished; the mark clears
// once you have left that conversation and come back to it (see openedSince).
//
// A turn counts as finished only when a session we saw running is still listed
// and is no longer running. A session that merely vanished from a read (a cache
// file caught mid-rewrite, a provider read that failed) is not finished: it gets
// a grace period, and if it never comes back it is dropped silently.

export const MISSING_GRACE_MS = 60_000;
// After a turn is seen to stop, the cached turn count can lag a moment behind;
// that late count is the same turn, not a new one.
const COUNT_LAG_MS = 15_000;
export const FINISHED_KEEP_MS = 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;

export function createTracker({
  finished = {},
  now = Date.now,
  onChange = () => {},
} = {}) {
  const finishedAt = new Map();
  const initialCutoff = now() - FINISHED_KEEP_MS;
  let prunedAtStartup = false;
  for (const [id, at] of Object.entries(finished)) {
    if (Number.isFinite(at) && at >= initialCutoff) finishedAt.set(id, at);
    else prunedAtStartup = true;
  }
  const running = new Map(); // id -> when it was last seen running
  const turns = new Map();   // id -> completed turns last seen (DeepSeek reports them)
  const endedAt = new Map(); // id -> when its latest turn ended
  const stoppedAt = new Map(); // id -> when it was last seen to stop running
  let lastPruneAt = now();

  const changed = () => onChange(Object.fromEntries(finishedAt));

  function pruneExpired(at, byId) {
    const cutoff = at - FINISHED_KEEP_MS;
    let removed = false;
    for (const [id, finAt] of finishedAt) {
      if (finAt < cutoff) {
        finishedAt.delete(id);
        removed = true;
      }
    }
    for (const [id, endAt] of endedAt) {
      if (endAt < cutoff && !byId.has(id)) endedAt.delete(id);
    }
    for (const [id, stopAt] of stoppedAt) {
      if (at - stopAt > COUNT_LAG_MS * 4 && !byId.has(id)) stoppedAt.delete(id);
    }
    // 轮数要留着：很久没动的 DeepSeek 对话再回来、一两秒就答完的那轮，靠它看出来。
    lastPruneAt = at;
    return removed;
  }

  return {
    update(sessions) {
      const at = now();
      // Should one id ever be listed twice, it is running if either is. Taking them
      // in turn would see it start and end on every read, and ring each time.
      const byId = new Map();
      for (const s of sessions) if (!byId.get(s.id)?.running) byId.set(s.id, s);
      let dirty = prunedAtStartup;
      prunedAtStartup = false;
      const ended = new Set();

      // A turn ended.
      const end = (session) => {
        ended.add(session.id);
        // quietEnd: interrupted by the user, or went silent. Not a completion.
        if (session.quietEnd) return;
        endedAt.set(session.id, at);
        finishedAt.set(session.id, at);
        dirty = true;
      };

      for (const [id, seenAt] of running) {
        const session = byId.get(id);
        if (!session) {
          if (at - seenAt > MISSING_GRACE_MS) running.delete(id);
          continue;
        }
        if (session.running || session.limitHidden) continue;
        running.delete(id);
        stoppedAt.set(id, at);
        end(session);
      }

      // A turn that started and ended between two reads: only the count moved.
      for (const session of sessions) {
        if (!Number.isFinite(session.completedTurns)) continue;
        const before = turns.get(session.id);
        turns.set(session.id, session.completedTurns);
        if (before === undefined || session.completedTurns <= before || ended.has(session.id)) continue;
        if (session.running && running.has(session.id)) continue;   // still in the turn we already saw start
        if (at - (stoppedAt.get(session.id) ?? -Infinity) < COUNT_LAG_MS) continue;   // the count catching up
        end(session);
      }

      for (const session of sessions) {
        if (!session.running && !session.limitHidden) continue;
        running.set(session.id, at);
        if (finishedAt.delete(session.id)) dirty = true;
      }

      if (at - lastPruneAt >= PRUNE_INTERVAL_MS || dirty) {
        if (pruneExpired(at, byId)) dirty = true;
      }

      if (dirty) changed();
    },
    dismiss(id) {
      if (finishedAt.delete(id)) changed();
    },
    /** 没列出来的对话先记下轮数：哪天你回去快问快答一句，才看得出又完成了一轮。记过的不改，免得把刚完成的那轮盖掉。 */
    baseline(id, completedTurns) {
      if (Number.isFinite(completedTurns) && !turns.has(id)) turns.set(id, completedTurns);
    },
    finishedIds: () => new Set(finishedAt.keys()),
    runningIds: () => new Set(running.keys()),
    finishedAt: (id) => finishedAt.get(id) ?? null,
    /** When this session's latest turn ended, including one you watched end. */
    endedAt: (id) => endedAt.get(id) ?? null,
  };
}

export const VIEW_GRACE_MS = 5_000;

/**
 * Whether a finished session has since been opened in its own app.
 * DeepSeek says which conversation is on screen; Claude and Codex record when
 * a conversation was opened (`viewedAt`). The grace period lets an app first
 * record the completion itself, so it is not mistaken for a visit.
 */
export function openedSince(session, finishedAt, { now = Date.now(), lookingAt = () => false, wasAway = () => true } = {}) {
  if (finishedAt === null || finishedAt === undefined) return false;
  // DeepSeek: you left that conversation after it finished and are looking at it again.
  if (session.provider === 'dsh') return now - finishedAt > VIEW_GRACE_MS && wasAway(session) && lookingAt(session);
  return Number.isFinite(session.viewedAt) && session.viewedAt > finishedAt + VIEW_GRACE_MS;
}

const STOP_KEEP_MS = 12 * 60 * 60_000;

// Other tasks leave the list after a day; one still waiting for the person's
// answer stays this long, or until they answer, archive or clear it.
export const WAIT_KEEP_MS = 8 * 24 * 60 * 60_000;

/**
 * Whether a turn an error cut short still shows as 待续: until it runs again,
 * is cleared, or 12 hours have passed since it stopped (or since the limit that
 * stopped it was reset, when there is something to do about it again).
 */
export function stopShows(session, clearedAt, now = Date.now()) {
  const { stop } = session;
  if (!stop || session.running || stop.at <= (clearedAt ?? -Infinity)) return false;
  return now - Math.max(stop.at, stop.resetsAt || 0) < STOP_KEEP_MS;
}

/**
 * For a Codex task its limit stopped: the link that opens the conversation with
 * 继续 already in the message box, for the user to send. Codex has no retry
 * button there. It would replace a message typed but not sent, so it is only
 * ever offered as 接着跑; clicking the task itself just opens the conversation.
 * Claude shows its own way to retry in the conversation.
 */
export function resumeUrl({ provider, open, stop }) {
  if (provider !== 'codex' || stop?.reason !== 'limit' || !open?.value?.startsWith('codex://threads/')) return null;
  return open.value + '?prompt=' + encodeURIComponent('继续');
}

/**
 * Tools that do not say which conversation their limit stopped: while it is
 * used up nothing is shown as running. The tracker still knows these were, so
 * one that finishes once the limit is back counts as finished; one that ends
 * while it is used up was cut short. `hidden`: the ids hidden so far.
 */
export function hideExhausted(sessions, exhausted, hidden) {
  for (const s of sessions) {
    if (s.running && exhausted.has(s.provider)) {
      hidden.add(s.id);
      Object.assign(s, { running: false, limitHidden: true });
    } else if (hidden.delete(s.id) && exhausted.has(s.provider)) {
      s.quietEnd = true;
    }
  }
}

/** The single status every UI shows. What needs you outranks what is done. */
export function statusOf({ waiting, stopped, finished, running }) {
  if (waiting) return 'waiting';
  if (stopped) return 'stopped';
  if (finished) return 'finished';
  if (running) return 'running';
  return 'idle';
}
