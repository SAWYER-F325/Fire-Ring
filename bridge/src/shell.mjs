// The Windows shell starts the bridge with a channel between the two, and does
// for it what only a program with windows can: keep the DeepSeek key encrypted
// for this Windows account, and say which program is in front. macOS has command
// line tools for both, so there is no channel there.
import { WINDOWS } from './platform.mjs';

const ANSWER_MS = 10_000;
const linked = WINDOWS && typeof process.send === 'function';
const asked = new Map();
let last = 0;
let front = '';

if (linked) {
  process.on('message', (message) => {
    if (typeof message?.front === 'string') front = message.front;
    asked.get(message?.id)?.(message.answer);
  });
}

/** Asks the shell for `what`; null when there is no shell or no answer. */
export function askShell(what, value) {
  if (!linked || !process.connected) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = ++last;
    const settle = (answer) => { clearTimeout(timer); asked.delete(id); resolve(answer ?? null); };
    const timer = setTimeout(settle, ANSWER_MS);
    asked.set(id, settle);
    process.send({ id, what, value }, (error) => { if (error) settle(); });
  });
}

/** Tells the shell the port is ours: until then it lets nothing through to it. */
export const tellServing = () => { if (linked) process.send({ serving: true }, () => {}); };

/** The program in front on Windows, by its file name without .exe. */
export const frontProgram = () => front;
