import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadRegistry } from '../src/agents/registry.js';
import { findSavedReply } from '../src/api/lane11-delivery.js';
import { createServer, HOST } from '../src/server.js';
import { createInstantChat, createReplyAssembly, createViewCache, readChatEvents } from '../src/ui/lane11-instant.js';

test('send-to-visible budget: optimistic row is rendered before the first network call or microtask', async () => {
  const calls = [];
  const delivery = createInstantChat({
    clientId: () => 'local',
    onRow: (_thread, row) => calls.push(row.delivery),
    onError() {},
    onSending() {},
    async post() { calls.push('post'); },
  });
  const sent = delivery.send('room', 'hello');
  assert.deepEqual(calls, ['pending', 'post']);
  await sent;
  assert.deepEqual(calls, ['pending', 'post', 'failed']);
});

test('failed sends retry the same client ID and reconcile a bus echo and POST acknowledgment once', async () => {
  const rows = [];
  let attempts = 0;
  const delivery = createInstantChat({
    clientId: () => 'local',
    onRow: (_thread, row) => rows.push(row),
    onError() {},
    onSending() {},
    async post(thread, body, receive) {
      assert.deepEqual(body, { clientId: 'local', text: 'hello' });
      if (++attempts === 1) throw new Error('connection lost');
      const message = { role: 'user', id: 'server-id', clientId: body.clientId, text: body.text };
      delivery.consume(thread, { type: 'message', message });
      receive({ type: 'accepted', message });
      // Losing the POST connection after the event echo cannot make a confirmed send retryable.
      throw new Error('connection lost');
    },
  });
  await delivery.send('room', 'hello');
  assert.equal(delivery.rows('room')[0].delivery, 'failed');
  await delivery.retry('local');
  assert.deepEqual(rows.map((row) => [row.id, row.delivery]), [
    ['local', 'pending'], ['local', 'failed'], ['local', 'pending'], ['server-id', undefined],
  ]);
  assert.deepEqual(delivery.rows('room'), []);
  await delivery.retry('local');
  assert.equal(attempts, 2);
});

test('view prefetch shares pending work, evicts least recently used, expires and invalidates', async () => {
  let now = 0;
  let loads = 0;
  const load = async () => ++loads;
  const cache = createViewCache({ limit: 2, ttl: 10, now: () => now });
  cache.prefetch('a', load);
  assert.equal(await cache.read('a', load), 1);
  assert.equal(await cache.read('b', load), 2);
  assert.equal(await cache.read('a', load), 1);
  assert.equal(await cache.read('c', load), 3);
  assert.equal(await cache.read('b', load), 4);
  now = 10;
  assert.equal(await cache.read('b', load), 5);
  cache.invalidate('b');
  assert.equal(await cache.read('b', load), 6);
  await assert.rejects(cache.read('b:failed', async () => { throw new Error('offline'); }), /offline/);
  assert.equal(await cache.read('b:failed', load), 7);

  let finish;
  const pending = cache.read('inflight', () => new Promise((resolve) => { finish = resolve; }));
  await Promise.resolve();
  cache.invalidate('inflight');
  const fresh = cache.read('inflight', load);
  finish('stale');
  assert.equal(await pending, await fresh);
});

test('stream assembly emits contiguous text once and drops late tokens after the final event', () => {
  const assembly = createReplyAssembly();
  const chunk = (seq, text) => assembly.chunk({ threadId: 'room', replyId: 'reply', agent: 'grok', seq, text });
  assert.equal(chunk(1, ' there'), undefined);
  assert.equal(chunk(0, 'Hello').text, 'Hello there');
  assert.equal(chunk(0, 'Hello'), undefined);
  assert.equal(chunk(2, '!').text, 'Hello there!');
  assert.equal(assembly.rows('room').length, 1);
  assert.deepEqual(assembly.rows('other-room'), []);
  assembly.finish('reply');
  assert.equal(chunk(3, ' duplicate'), undefined);
  assert.deepEqual(assembly.rows('room'), []);
});

test('loopback streams ordered reply chunks to both clients and retries keep their server ID across restart', { timeout: 8000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lane11-'));
  let runs = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const registry = loadRegistry({ dataDir: dir });
  registry.setReply('grok', async function* () {
    runs++;
    yield 'First chunk';
    await gate;
    yield ' arrives early.';
  });
  const server = createServer({ dataDir: dir, registry });
  const second = createServer.bind(null, { dataDir: dir, registry });
  const servers = [server];
  const signal = AbortSignal.timeout(6500);
  const post = (base, endpoint, body) => fetch(base + endpoint, {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const baseFor = async (server) => {
    await once(server.listen(0, HOST), 'listening');
    return `http://${HOST}:${server.address().port}`;
  };
  try {
    const base = await baseFor(server);
    const chat = await (await post(base, '/api/chats', { agent: 'grok', project: { kind: 'new', name: 'lane11' } })).json();
    const endpoint = `/api/chats/${chat.id}/stream`;
    const bus = await fetch(base + '/api/events', { signal });
    const body = { text: 'hello', clientId: randomUUID() };
    const response = await post(base, endpoint, body);
    const posted = [];
    const broadcast = [];
    const busDone = new Promise((resolve, reject) => {
      readChatEvents(bus, (event) => {
        broadcast.push(event);
        if (event.type === 'token' && event.seq === 0) {
          assert.equal(event.text, 'First chunk');
          assert.equal(event.threadId, chat.id);
          release();
        }
        if (event.type === 'message' && event.message.role === 'agent') resolve();
      }).catch(() => reject(new Error('Event bus closed before the final message')));
    });
    await Promise.all([busDone, readChatEvents(response, (event) => posted.push(event))]);
    const accepted = posted.find((event) => event.type === 'accepted').message;
    const reply = posted.find((event) => event.type === 'done').message;
    const tokens = posted.filter((event) => event.type === 'token');
    assert.deepEqual(tokens.map(({ seq, text }) => [seq, text]), [[0, 'First chunk'], [1, ' arrives early.']]);
    assert.deepEqual(broadcast.filter((event) => event.type === 'token'), tokens);
    assert.equal(reply.id, tokens[0].replyId);
    assert.equal(reply.text, 'First chunk arrives early.');
    assert.deepEqual(broadcast.filter((event) => event.type === 'message').map((event) => event.message), [accepted, reply]);

    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    const restarted = second();
    servers.push(restarted);
    const restartedBase = await baseFor(restarted);
    const retried = await post(restartedBase, endpoint, body);
    const replay = [];
    await readChatEvents(retried, (event) => replay.push(event));
    assert.deepEqual(replay.map((event) => event.type), ['open', 'accepted', 'done']);
    assert.deepEqual(replay.slice(1).map((event) => event.message.id), [accepted.id, reply.id]);
    assert.equal(runs, 1);
    assert.equal((await post(restartedBase, endpoint, { ...body, text: 'different' })).status, 409);
    assert.equal((await post(restartedBase, endpoint, { ...body, clientId: [] })).status, 400);
    const seen = await (await fetch(`${restartedBase}/api/chats/${chat.id}`, { signal })).json();
    assert.deepEqual(seen.messages, [accepted, reply]);
  } finally {
    release();
    for (const server of servers) {
      server.closeAllConnections();
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reconnect drops open reply rows absent from restored history', () => {
  const changes = [];
  const delivery = createInstantChat({ onRow: (thread, row) => changes.push([thread, row]) });
  const token = { type: 'token', replyId: 'lost', agent: 'grok', seq: 0, text: 'unfinished' };
  delivery.consume('room', token);
  delivery.consume('hidden', { ...token, replyId: 'also-lost' });
  assert.equal(delivery.rows('room')[0].text, 'unfinished');

  delivery.resetReplies();
  delivery.restore([]);
  assert.deepEqual(delivery.rows('room'), []);
  assert.deepEqual(delivery.rows('hidden'), []);
  assert.deepEqual(changes.slice(-2), [
    ['room', { id: 'lost', discard: true }],
    ['hidden', { id: 'also-lost', discard: true }],
  ]);
  delivery.consume('room', { ...token, seq: 1, text: 'late' });
  assert.deepEqual(delivery.rows('room'), []);
  delivery.consume('room', { ...token, replyId: 'new' });
  assert.equal(delivery.rows('room')[0].id, 'new');
});

test('retry replays the saved Dot transport reply without entering the adapter again', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lane11-dot-replay-'));
  const registry = loadRegistry({ dataDir: dir });
  const server = createServer({ dataDir: dir, registry });
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  let runs = 0;
  registry.setReply('gpt', async function* ({ chat, messageId, deliverDotReply, onDotReply }) {
    runs++;
    const reply = deliverDotReply({ chatId: chat.id, askId: messageId, text: 'Saved by Dot' });
    onDotReply(reply);
    yield reply.text;
  });
  await once(server.listen(0, HOST), 'listening');
  const base = `http://${HOST}:${server.address().port}`;
  const post = (url, body) => fetch(base + url, {
    method: 'POST',
    signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const chat = await (await post('/api/chats', { agent: 'gpt', project: { kind: 'new', name: 'Dot retry' } })).json();
  const send = async (body) => {
    const response = await post(`/api/chats/${chat.id}/stream`, body);
    assert.equal(response.status, 200);
    const events = [];
    await readChatEvents(response, (event) => events.push(event));
    return events;
  };
  const body = { text: 'hello', clientId: randomUUID() };
  const first = await send(body);
  const reply = first.at(-1).message;
  assert.equal(reply.text, 'Saved by Dot');
  assert.equal(reply.meta.dotReply.askId, first[1].message.id);
  const retry = await send(body);
  assert.equal(runs, 1);
  assert.deepEqual(retry.map((event) => event.type), ['open', 'accepted', 'done']);
  assert.deepEqual(retry.at(-1).message, reply);
});

test('retry recognizes a saved Hub answer and skips suffix-bearing delivery notices', () => {
  const reply = (id, askId) => ({ id, role: 'agent', meta: { hubReply: { askId } } });
  const chat = { messages: [
    reply('posted', 'room:ask:posted'),
    reply('expired', 'room:ask:expired'),
    reply('failed', 'room:ask:failed'),
    reply('other', 'room:ask-other'),
  ] };
  assert.equal(findSavedReply(chat, 'ask'), undefined);
  const answer = reply('final', 'room:ask');
  chat.messages.push({ role: 'agent', replyTo: 'ask', text: 'No reply yet' }, answer);
  assert.equal(findSavedReply(chat, 'ask'), answer);
});

test('an accepted send without a reply resumes once on retry after restart', { timeout: 8000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lane11-retry-'));
  const registry = loadRegistry({ dataDir: dir });
  const servers = [];
  const signal = AbortSignal.timeout(6500);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(async () => {
    release();
    for (const server of servers) {
      server.closeAllConnections();
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const start = async () => {
    const server = createServer({ dataDir: dir, registry });
    servers.push(server);
    await once(server.listen(0, HOST), 'listening');
    return `http://${HOST}:${server.address().port}`;
  };
  const post = (base, url, body) => fetch(base + url, {
    method: 'POST', signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const read = async (response) => {
    assert.equal(response.status, 200);
    const events = [];
    await readChatEvents(response, (event) => events.push(event));
    return events;
  };

  registry.setReply('grok', async () => { throw new Error('transport stopped before first chunk'); });
  const base = await start();
  const chat = await (await post(base, '/api/chats', { agent: 'grok', project: { kind: 'new', name: 'resume' } })).json();
  const url = `/api/chats/${chat.id}`;
  const body = { text: 'recover this reply', clientId: randomUUID() };
  const initial = await read(await post(base, url + '/stream', body));
  assert.deepEqual(initial.map(({ type }) => type), ['open', 'accepted', 'error']);
  const user = initial[1].message;
  await new Promise((resolve) => servers[0].close(resolve));

  const ids = [];
  registry.setReply('grok', async function* ({ messageId }) {
    ids.push(messageId);
    yield 'Recovered';
    await gate;
  });
  const restarted = await start();
  const retry = await post(restarted, url + '/stream', body);
  const concurrent = await read(await post(restarted, url + '/stream', body));
  assert.deepEqual(concurrent.map(({ type }) => type), ['open', 'accepted']);
  assert.deepEqual(ids, [user.id]);
  release();
  const resumed = await read(retry);
  const reply = resumed.at(-1).message;
  assert.equal(reply.replyTo, user.id);
  assert.equal(reply.text, 'Recovered');
  assert.equal((await read(await post(restarted, url + '/stream', body))).at(-1).message.id, reply.id);
  const chatAfter = await (await fetch(restarted + url, { signal })).json();
  // The failed first turn leaves its visible error note (main's noteFailure) before the recovered reply.
  const note = chatAfter.messages[1];
  assert.equal(note.meta?.error, true);
  assert.deepEqual(chatAfter.messages, [user, note, reply]);
  assert.equal((await (await fetch(restarted + '/api/agents/grok/inbox', { signal })).json()).items.length, 1);
  assert.deepEqual(ids, [user.id]);
});
