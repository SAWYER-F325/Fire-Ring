#!/usr/bin/env node
// Lightweight fail-open hook relay for Cursor and Grok.
// Reads the hook JSON payload from stdin, forwards it to the local Fire Ring
// bridge on 127.0.0.1 (once it has proven to be ours), prints "{}" on stdout and always exits 0 so the host
// editor/CLI is never blocked even when Fire Ring is not running.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { proofOf } from './hello.mjs';
import { dataDir } from './platform.mjs';

const providerIdx = process.argv.indexOf('--provider');
const provider = providerIdx >= 0 ? String(process.argv[providerIdx + 1] || '').trim() : '';
const port = Number(process.env.FIRE_RING_PORT ?? 47821);

// A pasted log can make a prompt very long; the bridge needs only its beginning.
const MAX_TEXT = 2000;

function readStdin(maxBytes = 4 * 1024 * 1024, timeoutMs = 400) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.on('data', (chunk) => {
      timer.refresh();
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
    process.stdin.resume();
  });
}

function readToken() {
  try {
    return fs.readFileSync(path.join(dataDir(), 'token'), 'utf8').trim();
  } catch {
    return '';
  }
}

// The event goes out only on the connection that answered the question: after a
// new one it could be somebody else listening.
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
let proven = null;

// The bridge can be busy for a moment (it asks the system a few things and waits).
// An event already sent still reaches it then; the question before it has to be
// waited for, or the event is lost. With Fire Ring closed the port refuses at once.
const ANSWER_MS = 3000;

/** Resolves the answer's text, or null when nobody answers properly in time. */
function request(options, body) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, agent, timeout: 500, ...options }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (text.length < 1000) text += chunk; });
      res.on('end', () => resolve(res.statusCode === 200 ? text : null));
      res.on('error', () => resolve(null));
    });
    req.on('socket', (socket) => {
      if (body === undefined) proven = socket;
      else if (socket !== proven) req.destroy();
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end(body);
  });
}

async function post(body) {
  const token = readToken();
  if (!token) return;
  const question = crypto.randomUUID();
  if (await request({ path: '/hello?q=' + question, timeout: ANSWER_MS }) !== proofOf(token, question)) return;   // not Fire Ring: say nothing
  await request({
    path: '/hook?provider=' + encodeURIComponent(provider),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'X-Bridge-Token': token,
    },
  }, body);
}

if (provider) {
  const raw = (await readStdin()).trim();
  if (raw) {
    try {
      // Ensure valid JSON before relaying.
      const payload = JSON.parse(raw);
      await post(JSON.stringify(payload, (key, value) => (typeof value === 'string' ? value.slice(0, MAX_TEXT) : value)));
    } catch {
      /* ignore malformed input */
    }
  }
}

process.stdout.write('{}\n');
agent.destroy();
