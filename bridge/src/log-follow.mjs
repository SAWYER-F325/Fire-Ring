// Agents' logs only grow while they run, and a long one passes several hundred
// MB. Each file keeps its parser state and how far it was read, so a refresh
// reads only what was appended since; a file that shrank, was replaced or was
// rewritten in place is read again from the start.
//
// A parser ("kind") is { name, start(), line(state, text), result(state, file, context) }:
// `line` gets each line in order, `result` turns the state into what callers use.
import fs from 'node:fs';

const CHUNK_BYTES = 8 * 1024 * 1024;
const MARK_BYTES = 64;
const followed = new Map();

// The bytes just before where the last read stopped; if they differ, the file
// was rewritten in place rather than appended to.
function markAt(fd, offset) {
  const length = Math.min(MARK_BYTES, offset);
  const mark = Buffer.alloc(length);
  if (length) fs.readSync(fd, mark, 0, length, offset - length);
  return mark;
}

function unchangedBefore(entry, file) {
  if (!entry.mark) return entry.offset === 0;
  const fd = fs.openSync(file, 'r');
  try {
    return markAt(fd, entry.offset).equals(entry.mark);
  } finally {
    fs.closeSync(fd);
  }
}

function readAppended(entry, file, size, onLine) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    while (entry.offset < size) {
      const read = fs.readSync(fd, buffer, 0, Math.min(CHUNK_BYTES, size - entry.offset), entry.offset);
      if (read <= 0) break;
      entry.offset += read;
      let chunk = buffer.subarray(0, read);
      if (entry.rest) {
        chunk = Buffer.concat([entry.rest, chunk]);
        entry.rest = null;
      }
      let start = 0;
      let newline;
      while ((newline = chunk.indexOf(10, start)) !== -1) {
        if (newline > start) onLine(chunk.toString('utf8', start, newline));
        start = newline + 1;
      }
      if (start < chunk.length) entry.rest = Buffer.from(chunk.subarray(start));
    }
    entry.mark = markAt(fd, entry.offset);
  } finally {
    fs.closeSync(fd);
  }
  // A last line written without its newline counts once it is whole JSON;
  // otherwise it is still being written and waits for the next read.
  if (entry.rest) {
    const text = entry.rest.toString('utf8');
    try {
      JSON.parse(text);
      entry.rest = null;
      onLine(text);
    } catch {
      /* incomplete */
    }
  }
}

/** The kind's result for `file`, reading only what was added since last time. */
export function follow(kind, file, mtime, size, context) {
  const key = kind.name + ':' + file;
  let entry = followed.get(key);
  let ino;
  try {
    ({ ino } = fs.statSync(file, { bigint: true }));   // Windows' do not fit a number: two files would look like one
  } catch {
    return entry ? entry.result : null;
  }
  // The same file (not one put in its place), unchanged since the last read.
  if (entry && entry.ino === ino && entry.mtime === mtime && entry.size === size) return entry.result;
  const before = entry;
  try {
    // These logs are only appended to: a change that did not make the file
    // longer, a new file, or different bytes where the last read stopped all
    // mean it was rewritten, so it is read again from the start.
    const appended = entry && entry.state && entry.ino === ino && size > entry.size
      && size >= entry.offset && unchangedBefore(entry, file);
    if (!appended) entry = { ino, offset: 0, rest: null, mark: null, state: kind.start() };
    readAppended(entry, file, size, (line) => kind.line(entry.state, line));
    entry.result = kind.result(entry.state, file, context);
    entry.mtime = mtime;
    entry.size = size;
  } catch {
    // Keep showing what was last read and try again from the start next round.
    entry = { state: null, result: before ? before.result : null, mtime: -1, size: -1 };
  }
  followed.set(key, entry);
  return entry.result;
}

/** Drop the kind's files that are no longer among `files` ([{ file }]). */
export function forgetOthers(kind, files) {
  const prefix = kind.name + ':';
  const keep = new Set(files.map(({ file }) => prefix + file));
  for (const key of followed.keys()) if (key.startsWith(prefix) && !keep.has(key)) followed.delete(key);
}

/** Read the whole file once, without keeping anything. */
export function parseWhole(kind, file, context) {
  const entry = { offset: 0, rest: null, state: kind.start() };
  readAppended(entry, file, fs.statSync(file).size, (line) => kind.line(entry.state, line));
  return kind.result(entry.state, file, context);
}
