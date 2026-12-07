import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMentionQueue, MAX_ROWS } from '../src/agents/mention-wake.js';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

process.env.ROOM_PACE_MS = '0';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-mentions-'));
const mention = (key, text = `@Scribe ${key}`) => ({ key, threadId: 't1', from: 'warren', text, inboxId: null });

test('mention -> queued -> wake -> ack', async () => {
  const events = [];
  const queue = createMentionQueue({ dataDir: dataDir(), onChange: (event) => events.push(event.item.status) });
  const row = queue.enqueue('scribe', mention('a'));
  assert.equal(row.status, 'queued');
  assert.throws(() => queue.ack('scribe', row.id), /not been delivered/);

  const [woken] = await queue.wait('scribe', { timeoutMs: 0 });
  assert.equal(woken.id, row.id);
  assert.equal(woken.status, 'delivered');
  assert.equal(woken.attempts, 1);
  assert.deepEqual(await queue.wait('scribe', { timeoutMs: 0 }), [], 'a live lease is not handed out twice');

  assert.equal(queue.ack('scribe', row.id).status, 'acked');
  assert.equal(queue.ack('scribe', row.id).status, 'acked', 'second ack is a no-op');
  assert.equal(queue.list('scribe').open, 0);
  assert.deepEqual(events, ['queued', 'delivered', 'acked']);
});

test('a waiting agent wakes when a mention lands, without polling', async () => {
  const queue = createMentionQueue({ dataDir: dataDir() });
  const started = Date.now();
  const pending = queue.wait('scribe', { timeoutMs: 5000 });
  setTimeout(() => queue.enqueue('scribe', mention('b')), 30);
  const items = await pending;
  assert.equal(items.length, 1);
  assert.ok(Date.now() - started < 2000);
});

test('no ack -> redelivered after the lease', async () => {
  const queue = createMentionQueue({ dataDir: dataDir(), leaseMs: 50 });
  const row = queue.enqueue('scribe', mention('c'));
  await queue.wait('scribe', { timeoutMs: 0 });
  const started = Date.now();
  const [again] = await queue.wait('scribe', { timeoutMs: 2000 });
  assert.equal(again.id, row.id);
  assert.equal(again.attempts, 2);
  assert.ok(Date.now() - started >= 40, 'not handed out before the lease ran out');
  queue.ack('scribe', row.id);
  assert.deepEqual(await queue.wait('scribe', { timeoutMs: 80 }), [], 'acked rows never come back');
});

test('duplicates collapse and two waiters never share a row', async () => {
  const queue = createMentionQueue({ dataDir: dataDir() });
  const first = queue.enqueue('scribe', mention('d'));
  const second = queue.enqueue('scribe', mention('d', 'same key, other text'));
  assert.equal(second.id, first.id);
  assert.equal(queue.list('scribe').items.length, 1);

  const [a, b] = await Promise.all([
    queue.wait('scribe', { timeoutMs: 100 }),
    queue.wait('scribe', { timeoutMs: 100 }),
  ]);
  assert.equal(a.length + b.length, 1);
});

test('restart keeps the queue and redelivers a lease that was cut off', async () => {
  const dir = dataDir();
  const before = createMentionQueue({ dataDir: dir, leaseMs: 30 });
  const row = before.enqueue('scribe', mention('e'));
  before.enqueue('scribe', mention('f'));
  await before.wait('scribe', { timeoutMs: 0 });

  const after = createMentionQueue({ dataDir: dir, leaseMs: 30 });
  assert.equal(after.list('scribe').open, 2);
  assert.equal(after.enqueue('scribe', mention('e')).id, row.id, 'dedupe survives restart');
  const items = await after.wait('scribe', { timeoutMs: 1000 });
  assert.equal(items.length, 2);
  assert.ok(items.every((item) => item.attempts === 2));
  after.ack('scribe', row.id);

  const third = createMentionQueue({ dataDir: dir });
  assert.equal(third.list('scribe').items.find((item) => item.id === row.id).status, 'acked');
});

test('HTTP: @mention in a chat wakes a long-poll, ack clears the unread inbox item, and the queue adds no fetch calls', async () => {
  const outbound = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname !== HOST) outbound.push({ url: url.href, method: init.method ?? 'GET' });
    return realFetch(input, init);
  };
  const dir = dataDir();
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const call = async (url, body) => {
    const response = await fetch(base + url, body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {});
    return { status: response.status, data: await response.json() };
  };
  try {
    await call('/api/agents', {
      id: 'scribe', name: 'Scribe', role: 'Notes', grades: ['C'], defaultGrade: 'C', defaultEffort: 'low', presence: 'online',
    });
    const waiting = call('/api/agents/scribe/mentions/wait', { timeoutMs: 5000 });
    const chat = await call('/api/chats', { agent: 'grok', project: { kind: 'new', name: 'notes' } });
    await call(`/api/chats/${chat.data.id}/messages`, { text: '@Scribe write this down' });

    const woken = await waiting;
    assert.equal(woken.status, 200);
    assert.equal(woken.data.items.length, 1);
    const item = woken.data.items[0];
    assert.equal(item.text, '@Scribe write this down');
    assert.equal(item.threadId, chat.data.id);
    assert.equal((await call('/api/agents/scribe/inbox')).data.unread, 1);

    assert.equal((await call('/api/agents/scribe/mentions/nope/ack', {})).status, 404);
    const acked = await call(`/api/agents/scribe/mentions/${item.id}/ack`, {});
    assert.equal(acked.data.status, 'acked');
    assert.equal((await call('/api/agents/scribe/inbox')).data.unread, 0);
    assert.equal((await call('/api/agents/scribe/mentions')).data.open, 0);
    assert.equal((await call('/api/agents/nobody/mentions')).status, 404);

    // This lane has no outbound code: the queue path makes no fetch at all, so it never reaches a seat, the Board or the Deck.
    assert.deepEqual(outbound, []);
  } finally {
    globalThis.fetch = realFetch;
    server.close();
  }
});

test('CLI: room wait --mentions wakes on a mention and room mentions ack acks it', async () => {
  const bin = path.join(root, 'bin', 'room');
  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args]);
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => resolve({ code, out, err }));
  });
  const dir = dataDir();
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const url = ['--url', `http://${HOST}:${server.address().port}`];
  try {
    assert.equal((await run([...url, 'wait', 'grok'])).code, 1, 'wait needs --mentions');
    const waiting = run([...url, 'wait', '--mentions', 'grok', '--timeout', '5000']);
    server.mentions.enqueue('grok', mention('cli', '@TOP DAWG ping'));
    const woken = await waiting;
    assert.equal(woken.code, 0, woken.err);
    const [item] = JSON.parse(woken.out).items;
    assert.equal(item.text, '@TOP DAWG ping');
    const acked = await run([...url, 'mentions', 'ack', 'grok', item.id]);
    assert.equal(JSON.parse(acked.out).status, 'acked', acked.err);
    assert.equal(JSON.parse((await run([...url, 'mentions', 'grok'])).out).open, 0);
  } finally {
    server.close();
  }
});

test('a seat that never pulls keeps at most MAX_ROWS mentions, newest first', () => {
  const queue = createMentionQueue({ dataDir: dataDir() });
  for (let i = 0; i <= MAX_ROWS; i += 1) queue.enqueue('claude', mention(`k${i}`));
  const { items, open } = queue.list('claude');
  assert.equal(items.length, MAX_ROWS);
  assert.equal(open, MAX_ROWS);
  assert.equal(items[0].key, `k${MAX_ROWS}`, 'newest kept');
  assert.equal(items.at(-1).key, 'k1', 'oldest unacked dropped');
});

test('an aborted wait leases nothing', async () => {
  const queue = createMentionQueue({ dataDir: dataDir() });
  queue.enqueue('scribe', mention('g'));
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await queue.wait('scribe', { timeoutMs: 1000, signal: controller.signal }), []);
  assert.equal(queue.list('scribe').items[0].status, 'queued');
});
