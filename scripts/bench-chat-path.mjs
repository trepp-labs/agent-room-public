// Chat-path bench for the room server. No browser, no network: a temp DATA_DIR seeded with
// realistic chats, a stub seat that answers at once, and a Board stub that answers in 20 ms.
//
//   node scripts/bench-chat-path.mjs [--repo .] [--chats 50] [--messages 200] [--runs 200] [--port 4411]
//
// It prints p50/p90/mean (ms) for:
//   GET /                         the stamped first paint
//   GET /api/chats/:id            one 200-message chat
//   GET /api/chats                the thread list
//   POST message (json)           Warren's line in, stub reply saved, response back
//   POST -> SSE user message      POST start until /api/events delivers Warren's own line
//   POST -> SSE reply message     POST start until /api/events delivers the saved reply
//   POST message (stream)         the streaming send until its `done` event
// --json prints the same numbers as JSON on the last line. --in-process runs the server in the bench's own loop.

import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const { values } = parseArgs({ options: {
  repo: { type: 'string', default: '.' },
  port: { type: 'string', default: '4411' },
  chats: { type: 'string', default: '50' },
  messages: { type: 'string', default: '200' },
  runs: { type: 'string', default: '200' },
  warmup: { type: 'string', default: '20' },
  gap: { type: 'string', default: '0' }, // idle ms between samples; a person types slower than 0
  json: { type: 'boolean', default: false },
  serve: { type: 'string' }, // internal: run the server in this process on that data dir
  'in-process': { type: 'boolean', default: false },
} });
const repo = path.resolve(values.repo);
const port = Number(values.port);
const base = `http://127.0.0.1:${port}`;
const chatCount = Number(values.chats);
const perChat = Number(values.messages);
const runs = Number(values.runs);
const warmup = Number(values.warmup);
const gap = Number(values.gap);
process.env.ROOM_PACE_MS = '0';

const board = 'http://bench-board.invalid';
const originalFetch = globalThis.fetch;
process.env.ROOM_BOARD_URL = board;
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith(board + '/')) return originalFetch(url, options);
  await pause(20);
  return Response.json({});
};

// The server runs in its own process by default, so the client's parsing and timing never share
// its event loop: an SSE line is seen when the server wrote it, not when its turn ended.
async function serve(dataDir) {
  const { createServer, HOST } = await import(pathToFileURL(path.join(repo, 'src/server.js')));
  const { loadRegistry } = await import(pathToFileURL(path.join(repo, 'src/agents/registry.js')));
  const registry = loadRegistry({ dataDir });
  // A real seat answers over a socket, so the stub gives the loop one turn before it speaks.
  registry.setReply('grok', async function* () {
    await new Promise((resolve) => setImmediate(resolve));
    yield 'Noted. The lease holds and the proof is beside the diff.';
  });
  const server = createServer({ dataDir, registry });
  await once(server.listen(port, HOST), 'listening');
  return async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
}

if (values.serve) {
  const stop = await serve(values.serve);
  process.send('ready');
  process.on('message', async () => {
    await stop();
    process.exit(0);
  });
} else {

const WORDS = ('the room keeps one thread per seat and every line lands on disk before the reply streams back '
  + 'a lease holds the claim until the step closes proof sits beside the diff and the board reads it later '
  + 'warren reads the morning paper then steers the lane that drifted overnight').split(' ');
function sentence(seed, length) {
  const out = [];
  for (let i = 0; i < length; i++) out.push(WORDS[(seed * 31 + i * 7) % WORDS.length]);
  return out.join(' ') + '.';
}

function seed(dataDir) {
  const chats = [];
  const start = Date.parse('2026-11-01T09:00:00Z');
  for (let c = 0; c < chatCount; c++) {
    const messages = [];
    for (let m = 0; m < perChat; m++) {
      const at = new Date(start + (c * perChat + m) * 60_000).toISOString();
      const id = randomUUID();
      if (m % 2 === 0) {
        messages.push({ id, role: 'user', text: sentence(c + m, 12 + (m % 25)), at, clientId: randomUUID() });
      } else {
        messages.push({ id, role: 'agent', agent: 'grok', text: sentence(c * m, 30 + (m % 60)), at,
          replyTo: messages[m - 1].id, ...(m % 10 === 1 && { meta: { hubReply: { askId: randomUUID(), seq: m } } }) });
      }
    }
    chats.push({
      id: randomUUID(),
      agent: 'grok',
      project: { kind: 'new', name: `Project ${c}` },
      createdAt: new Date(start + c * 1000).toISOString(),
      messages,
    });
  }
  writeFileSync(path.join(dataDir, 'chats.json'), JSON.stringify(chats, null, 2));
  return chats;
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });

function request(method, apiPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(base + apiPath, {
      method, agent,
      headers: { ...(payload && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.setTimeout(10_000, () => req.destroy(new Error(`${apiPath}: timeout`)));
    req.on('error', reject);
    req.end(payload);
  });
}

// One long-lived /api/events client. Waiters match on the event body.
function openEvents() {
  const waiters = new Set();
  let buffer = '';
  return new Promise((resolve, reject) => {
    const req = http.get(base + '/api/events', (res) => {
      assert.equal(res.statusCode, 200);
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block.split('\n').find((line) => line.startsWith('data: '));
          if (!data) continue;
          const at = performance.now();
          const event = JSON.parse(data.slice(6));
          for (const waiter of waiters) {
            if (waiter.match(event)) {
              waiters.delete(waiter);
              waiter.resolve(at);
            }
          }
        }
      });
      resolve({
        wait(match) {
          return new Promise((done) => waiters.add({ match, resolve: done }));
        },
        close() { req.destroy(); },
      });
    });
    req.on('error', reject);
  });
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  const mean = sorted.reduce((sum, v) => sum + v, 0) / sorted.length;
  return { p50: pick(0.5), p90: pick(0.9), mean };
}

async function timed(fn) {
  const started = performance.now();
  await fn();
  return performance.now() - started;
}

const dataDir = mkdtempSync(path.join(process.env.BENCH_TMPDIR || os.tmpdir(), 'room-chat-bench-'));
const chats = seed(dataDir);
let stop;
if (values['in-process']) {
  stop = await serve(dataDir);
} else {
  const child = fork(new URL(import.meta.url), [...process.argv.slice(2), '--serve', dataDir], { stdio: 'inherit' });
  await once(child, 'message');
  stop = async () => {
    child.send('stop');
    await once(child, 'exit');
  };
}
const results = {};
try {
  const events = await openEvents();
  const one = chats[Math.floor(chatCount / 2)].id;
  const sample = async (label, fn) => {
    for (let i = 0; i < warmup; i++) await fn(i);
    const samples = [];
    for (let i = 0; i < runs; i++) {
      if (gap) await pause(gap);
      samples.push(await fn(i));
    }
    results[label] = stats(samples);
  };

  await sample('GET /', () => timed(async () => assert.equal((await request('GET', '/')).status, 200)));
  await sample('GET /api/chats/:id', () => timed(async () => assert.equal((await request('GET', `/api/chats/${one}`)).status, 200)));
  await sample('GET /api/chats', () => timed(async () => assert.equal((await request('GET', '/api/chats')).status, 200)));

  // Each send goes to a different chat, so no one chat grows by more than a few lines.
  let n = 0;
  const target = () => chats[(n++) % chatCount].id;
  await sample('POST message (json)', () => timed(async () => {
    const res = await request('POST', `/api/chats/${target()}/messages`, { text: `json line ${n}` });
    assert.equal(res.status, 200, res.body);
  }));

  const userSse = [];
  const replySse = [];
  await sample('POST -> SSE reply message', async (i) => {
    const id = target();
    const text = `sse line ${i}-${n}`;
    const started = performance.now();
    let userId;
    const sawUser = events.wait((e) => e.type === 'message' && e.threadId === id && e.message.role === 'user' && e.message.text === text
      && (userId = e.message.id));
    const sawReply = events.wait((e) => e.type === 'message' && e.threadId === id && e.message.role === 'agent');
    const res = request('POST', `/api/chats/${id}/messages`, { text });
    const userAt = await sawUser;
    const replyAt = await sawReply;
    assert.equal((await res).status, 200);
    assert.ok(userId);
    userSse.push(userAt - started);
    replySse.push(replyAt - started);
    return replyAt - started;
  });
  results['POST -> SSE user message'] = stats(userSse.slice(warmup));

  await sample('POST message (stream)', (i) => timed(async () => {
    const res = await request('POST', `/api/chats/${target()}/messages`, { text: `stream line ${i}`, clientId: randomUUID() },
      { accept: 'text/event-stream' });
    assert.equal(res.status, 200, res.body);
    assert.ok(res.body.includes('event: done'), res.body.slice(0, 300));
  }));
  events.close();
} finally {
  agent.destroy();
  await stop();
  rmSync(dataDir, { recursive: true, force: true });
}

const order = ['GET /', 'GET /api/chats/:id', 'GET /api/chats', 'POST message (json)', 'POST -> SSE user message',
  'POST -> SSE reply message', 'POST message (stream)'];
console.log(`chat path: ${chatCount} chats x ${perChat} messages, ${runs} runs (+${warmup} warmup), node ${process.version}, `
  + `server ${values['in-process'] ? 'in this process' : 'in its own process'}, ${gap} ms between samples`);
console.log('route'.padEnd(28) + 'p50'.padStart(9) + 'p90'.padStart(9) + 'mean'.padStart(9));
for (const label of order) {
  const r = results[label];
  console.log(label.padEnd(28) + r.p50.toFixed(2).padStart(9) + r.p90.toFixed(2).padStart(9) + r.mean.toFixed(2).padStart(9));
}
if (values.json) console.log(JSON.stringify(results));
process.exit(0);
}
