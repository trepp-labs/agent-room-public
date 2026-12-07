import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HOST, createServer } from '../src/server.js';
import { closeInbox, openInbox } from '../src/inbox/inbox.js';
import { createCodexCliAgent } from '../src/transports/codex-cli.js';
import { createDotPool, dotConcurrency } from '../src/transports/dot-pool.js';
import { alive } from './helpers.js';

process.env.ROOM_PACE_MS = '0';
const fixture = fileURLToPath(new URL('./fixtures/fake-codex.cjs', import.meta.url));

async function room(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-f1-test-'));
  const env = {
    HOME: dir, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', LANG: 'C',
    AGENT_ROOM_DOT_CODEX_BIN: fixture, ...overrides,
  };
  let server;
  let base;
  async function start() {
    server = createServer({ dataDir: dir, dot: { env }, hub: { env: {} } });
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    base = `http://${HOST}:${server.address().port}`;
  }
  const close = () => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  await start();
  t.after(async () => {
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = (url, body) => fetch(base + url, {
    signal: AbortSignal.timeout(8000),
    ...(body && {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),
  });
  async function chat() {
    const response = await request('/api/chats', { agent: 'gpt', project: { kind: 'new', name: 'demo' } });
    return '/api/chats/' + (await response.json()).id;
  }
  const send = async (url, text) => (await request(url + '/messages', { text })).json();
  const lines = (name) => {
    const file = path.join(dir, name);
    // The fixture may still be writing the last record. Parse only newline-terminated records.
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').slice(0, -1).map(JSON.parse) : [];
  };
  const spans = () => Object.fromEntries(lines('spans.jsonl').map((span) => [span.name, span]));
  return { dir, request, chat, send, calls: () => lines('calls.jsonl'), spans, close, start };
}

async function waitFor(check) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await delay(15);
  }
  assert.fail('timed out waiting for fixture state');
}

function controlInboxRetry(dir) {
  let retry;
  const delays = [];
  // Dot reuses this inbox. Hold its retry callback until the test releases it.
  const inbox = openInbox(dir, {
    schedule(fn, ms) {
      delays.push(ms);
      retry = fn;
      return () => { retry = undefined; };
    },
  });
  return {
    inbox,
    delays,
    get pending() { return retry !== undefined; },
    run() {
      retry();
    },
  };
}

function maxConcurrent(spans) {
  const edges = spans.flatMap((s) => [[s.start, 1], [s.end, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let now = 0;
  let max = 0;
  for (const [, step] of edges) max = Math.max(max, now += step);
  return max;
}

const overlap = (a, b) => a.start < b.end && b.start < a.end;

test('AGENT_ROOM_DOT_CONCURRENCY defaults to 4 and clamps to 1-4', () => {
  assert.equal(dotConcurrency({}), 4);
  assert.equal(dotConcurrency({ AGENT_ROOM_DOT_CONCURRENCY: '' }), 4);
  assert.equal(dotConcurrency({ AGENT_ROOM_DOT_CONCURRENCY: '  ' }), 4);
  assert.equal(dotConcurrency({ AGENT_ROOM_DOT_CONCURRENCY: 'many' }), 4);
  assert.equal(dotConcurrency({ AGENT_ROOM_DOT_CONCURRENCY: '1.5' }), 4);
  assert.equal(dotConcurrency({ AGENT_ROOM_DOT_CONCURRENCY: '2' }), 2);
  assert.equal(dotConcurrency({ AGENT_ROOM_DOT_CONCURRENCY: '0' }), 1);
  assert.equal(dotConcurrency({ AGENT_ROOM_DOT_CONCURRENCY: '3' }), 3);
  assert.equal(dotConcurrency({ AGENT_ROOM_DOT_CONCURRENCY: '99' }), 4);
});

test('pool keeps each lane in order and never runs more than the limit', async () => {
  const pool = createDotPool(2);
  let running = 0;
  let peak = 0;
  const order = [];
  const work = (key, name) => pool.lane(key, () => pool.slot(async () => {
    running += 1;
    peak = Math.max(peak, running);
    await delay(20);
    order.push(name);
    running -= 1;
  }));
  const failure = pool.lane('d', () => Promise.reject(new Error('disk')));
  const blocked = pool.lane('d', () => order.push('never'));
  await Promise.all([work('a', 'a1'), work('a', 'a2'), work('b', 'b1'), work('c', 'c1'), work('a', 'a3')]);
  await assert.rejects(failure, /disk/);
  await assert.rejects(blocked, /disk/);
  assert.equal(peak, 2);
  assert.deepEqual(order.filter((name) => name.startsWith('a')), ['a1', 'a2', 'a3']);
  assert.equal(order.includes('never'), false);
  await pool.lane('d', () => order.push('after')); // a failed lane does not stay poisoned
});

test('Dot answers two chats in parallel and keeps one chat in order', async (t) => {
  const r = await room(t);
  const [a, b] = [await r.chat(), await r.chat()];
  const first = r.send(a, 'a1 slow');
  await waitFor(() => r.calls().length === 1);
  const [one, two, other] = await Promise.all([first, r.send(a, 'a2 slow'), r.send(b, 'b1 slow')]);
  assert.equal(one.messages.at(-1).text, 'Dot answer: a1 slow');
  assert.equal(two.messages.at(-1).text, 'Dot answer: a2 slow');
  assert.equal(other.messages.at(-1).text, 'Dot answer: b1 slow');

  const spans = r.spans();
  assert.ok(overlap(spans['a1 slow'], spans['b1 slow']), 'different chats overlap');
  assert.ok(spans['a2 slow'].start >= spans['a1 slow'].end, 'same chat waits for the earlier reply');
  const saved = await (await r.request(a)).json();
  assert.deepEqual(saved.messages.map((m) => m.text),
    ['a1 slow', 'a2 slow', 'Dot answer: a1 slow', 'Dot answer: a2 slow']);
  assert.equal(openInbox(r.dir).pending('gpt').length, 0);
});

test('five chats with the default limit run at most four codex processes at once', async (t) => {
  const r = await room(t);
  const chats = [];
  for (let i = 0; i < 5; i++) chats.push(await r.chat());
  await Promise.all(chats.map((url, i) => r.send(url, `c${i} slow`)));
  const spans = Object.values(r.spans());
  assert.equal(spans.length, 5);
  assert.equal(maxConcurrent(spans), 4);
});

test('AGENT_ROOM_DOT_CONCURRENCY=1 restores one turn at a time', async (t) => {
  const r = await room(t, { AGENT_ROOM_DOT_CONCURRENCY: '1' });
  // Run one at a time, the first turn waits the whole barrier for a second that cannot start. 1 s is ample for a
  // pool that wrongly ran both to start the second turn inside it; the default 3 s only cost time.
  fs.writeFileSync(path.join(r.dir, 'barrier-ms'), '1000');
  const chats = [await r.chat(), await r.chat()];
  await Promise.all(chats.map((url, i) => r.send(url, `s${i} slow`)));
  assert.equal(maxConcurrent(Object.values(r.spans())), 1);
});

test('a failed turn in one chat fails only its own reply and retries once with backoff', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-f1-unit-'));
  t.after(() => {
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const chats = { a: { id: 'a', messages: [] }, b: { id: 'b', messages: [] } };
  const getTurn = (chatId, askId) => {
    const chat = chats[chatId];
    return { chat, reply: chat?.messages.find((m) => m.askId === askId) };
  };
  let failA = true;
  const deliverReply = ({ chatId, askId, text }) => {
    if (chatId === 'a' && failA) {
      failA = false;
      throw new Error('disk full');
    }
    const message = { id: askId + '-reply', role: 'agent', text, askId };
    chats[chatId].messages.push(message);
    return message;
  };
  const dot = createCodexCliAgent({
    dataDir: dir, getTurn, deliverReply,
    env: { HOME: dir, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', AGENT_ROOM_DOT_CODEX_BIN: fixture },
  });
  const ask = (chatId, id, text) => {
    chats[chatId].messages.push({ id, role: 'user', text });
    return dot.reply({ chat: chats[chatId], text, messageId: id });
  };
  const [a, b] = await Promise.allSettled([ask('a', 'a1', 'a1 slow'), ask('b', 'b1', 'b1 slow')]);
  assert.match(a.reason.message, /disk full/);
  assert.equal(b.value, 'Dot answer: b1 slow');
  await waitFor(() => openInbox(dir).pending('gpt').length === 0);
  assert.deepEqual(chats.a.messages.map((m) => m.text), ['a1 slow', 'Dot answer: a1 slow']);
  assert.equal(fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').length, 3);
});

test('cascaded and concurrent failures wait for the backoff and never restart early', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-f1-unit-'));
  t.after(() => {
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const retry = controlInboxRetry(dir);
  const chats = { a: { id: 'a', messages: [] }, b: { id: 'b', messages: [] } };
  const getTurn = (chatId, askId) => ({ chat: chats[chatId], reply: chats[chatId].messages.find((m) => m.askId === askId) });
  const failOnce = new Set(['a1', 'b1']);
  const deliverReply = ({ chatId, askId, text }) => {
    if (failOnce.delete(askId)) {
      throw new Error('disk full');
    }
    const message = { id: askId + '-reply', role: 'agent', text, askId };
    chats[chatId].messages.push(message);
    return message;
  };
  const dot = createCodexCliAgent({
    dataDir: dir, getTurn, deliverReply,
    env: { HOME: dir, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', AGENT_ROOM_DOT_CODEX_BIN: fixture },
  });
  const ask = (chatId, id) => {
    chats[chatId].messages.push({ id, role: 'user', text: `${id} slow` });
    return dot.reply({ chat: chats[chatId], text: `${id} slow`, messageId: id });
  };
  // a2 queues behind a1 in the same chat; a1 and b1 fail at about the same time.
  const first = ask('a', 'a1');
  const queued = ask('a', 'a2');
  const other = ask('b', 'b1');
  const replies = Promise.allSettled([first, queued, other]);
  const [a1, b1] = await Promise.allSettled([first, other]);
  assert.match(a1.reason.message, /disk full/);
  assert.match(b1.reason.message, /disk full/);
  await waitFor(() => retry.pending);
  assert.equal(retry.delays[0], 1000);
  const started = () => fs.readFileSync(path.join(dir, 'starts.log'), 'utf8').trim().split('\n').sort();
  assert.deepEqual(started(), ['a1 slow', 'b1 slow']);
  retry.run();
  await waitFor(() => retry.inbox.pending('gpt').length === 0);
  const [, a2] = await replies;
  assert.equal(a2.value, 'Dot answer: a2 slow', 'the cascaded turn waits for the retry instead of failing');
  assert.deepEqual(chats.a.messages.map((m) => m.text), ['a1 slow', 'a2 slow', 'Dot answer: a1 slow', 'Dot answer: a2 slow']);
  assert.deepEqual(started(), ['a1 slow', 'a1 slow', 'a2 slow', 'b1 slow', 'b1 slow']);
});

test('a failed chat with a queued turn never holds another chat behind the backoff', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-f1-unit-'));
  t.after(() => {
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const retry = controlInboxRetry(dir);
  const chats = { a: { id: 'a', messages: [] }, b: { id: 'b', messages: [] } };
  const getTurn = (chatId, askId) => ({ chat: chats[chatId], reply: chats[chatId].messages.find((m) => m.askId === askId) });
  let failA = true;
  const deliverReply = ({ chatId, askId, text }) => {
    if (askId === 'a1' && failA) {
      failA = false;
      throw new Error('disk full');
    }
    const message = { id: askId + '-reply', role: 'agent', text, askId };
    chats[chatId].messages.push(message);
    return message;
  };
  const dot = createCodexCliAgent({
    dataDir: dir, getTurn, deliverReply,
    env: { HOME: dir, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', AGENT_ROOM_DOT_CODEX_BIN: fixture },
  });
  const ask = (chatId, id) => {
    chats[chatId].messages.push({ id, role: 'user', text: id });
    return dot.reply({ chat: chats[chatId], text: id, messageId: id });
  };
  const a1 = ask('a', 'a1');
  const replies = Promise.allSettled([a1, ask('a', 'a2')]);
  await assert.rejects(a1, /disk full/);
  await waitFor(() => retry.pending);
  const other = Promise.allSettled([ask('b', 'b1')]);
  // The other chat must complete with the failed chat's retry callback withheld.
  await waitFor(() => chats.b.messages.some((message) => message.askId === 'b1'));
  const [b] = await other;
  assert.equal(b.value, 'Dot answer');
  if (retry.pending) retry.run();
  await waitFor(() => retry.inbox.pending('gpt').length === 0);
  const [, a2] = await replies;
  assert.equal(a2.value, 'Dot answer');
});

test('restart recovery delivers each pending turn exactly once, chats in parallel', async (t) => {
  const r = await room(t);
  const [a, b] = [await r.chat(), await r.chat()];
  await r.close();
  const queue = openInbox(r.dir);
  for (const [id, url, text] of [['r1', a, 'r1 slow'], ['r2', a, 'r2 slow'], ['r3', b, 'r3 slow']]) {
    queue.enqueue({ agentId: 'gpt', id, text, meta: { chatId: url.split('/').at(-1), transport: 'codex-cli' } });
  }
  queue.close();
  await r.start();
  await waitFor(() => openInbox(r.dir).pending('gpt').length === 0);
  await r.close();
  await r.start();
  await delay(100);

  const asks = async (url) => (await (await r.request(url)).json()).messages.map((m) => m.meta.dotReply.askId);
  assert.deepEqual(await asks(a), ['r1', 'r2']);
  assert.deepEqual(await asks(b), ['r3']);
  assert.equal(r.calls().length, 3);
  const spans = r.spans();
  assert.ok(spans['r2 slow'].start >= spans['r1 slow'].end);
  assert.ok(overlap(spans['r1 slow'], spans['r3 slow']));
});

test('closing the room stops running turns, starts no queued ones and keeps them pending', async (t) => {
  // A limit of 2 leaves the third turn queued.
  const r = await room(t, { AGENT_ROOM_DOT_CONCURRENCY: '2' });
  const chats = [await r.chat(), await r.chat(), await r.chat()];
  const requests = chats.map((url, i) => r.request(url + '/messages', { text: `h${i} hang` }).catch(() => {}));
  await waitFor(() => Object.keys(r.spans()).length === 2);
  await delay(150);
  assert.equal(r.calls().length, 2, 'the third turn waits for a slot');
  const scratch = r.calls().map((call) => call.cwd);
  await r.close();
  await Promise.all(requests);
  for (const { pid } of Object.values(r.spans())) {
    await waitFor(() => !alive(pid));
  }
  await waitFor(() => scratch.every((dir) => !fs.existsSync(dir)));
  await delay(100);
  assert.equal(r.calls().length, 2, 'no codex starts after close');
  assert.equal(openInbox(r.dir).pending('gpt').length, 3);
  openInbox(r.dir).close();
  // Restart the server so t.after can close it; the recovered turns are killed again on close.
  await r.start();
});
