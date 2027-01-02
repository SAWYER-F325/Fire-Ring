// Whether the commands Claude left running in the background are still going.
//
// Their log cannot tell: a render says nothing for hours. Claude writes down the
// end of those it still knows, but one that outlived a restart of Claude ends
// without a word. So the system is asked. On macOS a command is going while some
// process has its output file open to write. Windows has no such list, and
// `exec render > log` lets go of that file; those count until Claude writes down
// their end, for as long as the Claude that started them is open.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WINDOWS } from './platform.mjs';

const LOOK_MS = 15_000;
const CONFIRM_MS = 5_000;    // gone at first sight: look once more before believing it
const REPORT_MS = 60_000;    // gone, but its Claude is open and is about to say so itself
const FORGET_MS = 10 * 60_000;
const SESSIONS = path.join(os.homedir(), '.claude', 'sessions');

// Becomes another program that writes elsewhere: nobody holds the output file any more.
const LETS_GO = /(?:^|[;&|\n])\s*exec\s[^]*>/;

// command's id -> { session, at: started, unseen: it cannot be seen itself, asked, added, goneAt,
//   running: true | false | undefined (not known yet), alone: last seen going without the Claude that started it,
//   endedAt: ended on its own like that, lostAt: gone in any other way, which Claude reports or the person did }
const known = new Map();
let conversations = null;   // null until a look could tell
let nextLook = 0;
let looking = false;

/** What is known about a command; asks the system now and then. */
export function commandState({ id, session, at, command: text }) {
  const now = Date.now();
  let command = known.get(id);
  if (!command) {
    known.set(id, command = { session, at, unseen: WINDOWS || LETS_GO.test(text), added: now });
    nextLook = 0;
  }
  command.asked = now;
  if (command.running !== false && now >= nextLook && !looking) look();
  return command;
}

/** The conversations that had a command going, or a Claude open, when last looked at. */
export function openConversations() {
  if (!conversations && Date.now() >= nextLook && !looking) look();
  return conversations ?? new Set();
}

async function look() {
  const started = Date.now();
  looking = true;
  const [written, claudes] = await Promise.all([source.written(), source.claudes()]);   // null: could not tell this time
  looking = false;
  const now = Date.now();
  if (WINDOWS ? claudes : written) conversations = new Set([...(written?.values() ?? []), ...(claudes?.keys() ?? [])]);
  let confirm = false;
  for (const [id, command] of known) {
    if (now - command.asked > FORGET_MS) { known.delete(id); continue; }
    if (!(command.unseen ? claudes : written) || command.running === false || command.added > started) continue;
    const claudeOpen = claudes?.get(command.session) <= command.at;
    if (command.unseen ? claudeOpen : written.has(id)) Object.assign(command, { running: true, goneAt: null, alone: Boolean(claudes) && !claudeOpen });
    else if (!command.goneAt) { command.goneAt = now; confirm = true; }
    else if (claudeOpen && now - command.goneAt < REPORT_MS) continue;
    else Object.assign(command, { running: false, [command.alone ? 'endedAt' : 'lostAt']: now });
  }
  nextLook = now + (confirm ? CONFIRM_MS : LOOK_MS);
}

/** The commands whose output file some process is writing to -> their conversation. */
async function beingWritten(run = execFile) {
  if (WINDOWS) return null;
  // `for … done > log` puts the shell's own output aside under a number past 10.
  // -b: a network disk that went away must not hold it up.
  const text = await new Promise((resolve, reject) => {
    run('/usr/sbin/lsof', ['-nP', '-w', '-b', '-a', '-u', String(process.getuid()), '-d', '0-30', '-Fan'], { timeout: 5000, maxBuffer: 64 * 1024 * 1024 },
      (error, out) => (error?.killed ? reject(error) : resolve(String(out || ''))));
  }).catch(() => '');   // too slow, or not allowed on this Mac
  const going = new Map();
  let itself = false;   // it lists this very process too, unless it could not look
  let writes = false;
  for (const line of text.split('\n')) {
    if (line === 'p' + process.pid) itself = true;
    else if (line[0] === 'f') writes = false;
    else if (line[0] === 'a') writes = /[wu]/.test(line);
    const [, session, id] = (writes && line.match(/^n.*\/([^/]+)\/tasks\/([^/]+)\.output$/)) || [];
    if (id) going.set(id, session);
  }
  return itself ? going : null;
}

/** The conversations some Claude has open -> when that Claude started. */
async function openClaudes(dir = SESSIONS) {
  const since = new Map();
  let names;
  try { names = await fs.readdir(dir); } catch { return null; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const { pid, sessionId, startedAt } = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
      if (isOpen(pid)) since.set(sessionId, Math.min(startedAt, since.get(sessionId) ?? Infinity));
    } catch {
      /* being written, or gone */
    }
  }
  return since;
}

function isOpen(pid) {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error.code === 'EPERM';
  }
}

const source = { written: () => beingWritten(), claudes: () => openClaudes() };
export const _test = { look, source, beingWritten, openClaudes };
