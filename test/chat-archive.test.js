import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { createLaneA } from '../src/api/routes.js';
import { loadRegistry } from '../src/agents/registry.js';
import { closeInbox, openInbox } from '../src/inbox/inbox.js';

process.env.ROOM_PACE_MS = '0';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function dataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-archive-'));
}

async function start(dir = dataDir()) {
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const call = async (url, method = 'GET', body) => {
    const opts = { method };
    if (body !== undefined || method === 'POST') {
      opts.headers = { 'content-type': 'application/json' };
      opts.body = JSON.stringify(body ?? {});
    }
    const response = await fetch(base + url, opts);
    const raw = await response.text();
    let data = raw;
    try { data = raw ? JSON.parse(raw) : {}; } catch { /* not json */ }
    return { status: response.status, data };
  };
  const newChat = async (name, agent = 'claude') =>
    (await call('/api/chats', 'POST', { agent, project: { kind: 'new', name } })).data;
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    closeInbox(dir);
  };
  return { server, base, call, newChat, stop, dir };
}

const ids = (list) => list.map((item) => item.id);
const openIds = (list) => ids(list.filter((chat) => !chat.room));
const readFile = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

test('archive hides a chat everywhere live, ?archived=1 lists it, restore brings it back, and it persists', async () => {
  const room = await start();
  let again;
  try {
    const { call } = room;
    const shelved = await room.newChat('shelf-zebra');
    const kept = await room.newChat('kept-okapi');

    const archived = await call(`/api/chats/${shelved.id}/archive`, 'POST');
    assert.equal(archived.status, 200);
    assert.equal(archived.data.id, shelved.id);
    assert.ok(archived.data.archivedAt);

    const home = (await call('/api/home')).data;
    assert.deepEqual(ids(home.threads.filter((thread) => !thread.room)), [kept.id]);
    assert.deepEqual(home.threads.filter((thread) => thread.room).map((thread) => thread.id), ['room-daily', 'room-build', 'room-debate', 'room-dot-architect']);
    assert.ok(!home.projects.some((project) => project.name === 'shelf-zebra'));
    assert.ok(!(await call('/api/projects')).data.some((project) => project.name === 'shelf-zebra'));
    const found = (await call('/api/search?q=shelf-zebra')).data;
    assert.deepEqual(found.threads, []);
    assert.deepEqual(found.projects, []);
    assert.ok(Array.isArray(found.results), 'palette results present');
    assert.ok(!JSON.stringify(found.results).includes(shelved.id), 'palette hides archived chats');
    assert.deepEqual(ids((await call('/api/agents/claude/threads')).data), [kept.id]);
    assert.deepEqual(openIds((await call('/api/chats')).data), [kept.id]);
    assert.deepEqual(ids((await call('/api/chats?agent=claude')).data), [kept.id]);
    assert.deepEqual((await call('/api/chats?project=shelf-zebra')).data, []);

    const shelf = (await call('/api/chats?archived=1')).data;
    assert.deepEqual(ids(shelf), [shelved.id]);
    assert.equal(shelf[0].archivedAt, archived.data.archivedAt);
    const direct = await call(`/api/chats/${shelved.id}`);
    assert.equal(direct.status, 200);
    assert.equal(direct.data.archivedAt, archived.data.archivedAt);

    // archivedAt survives a restart.
    assert.equal(readFile(room.dir, 'chats.json').find((chat) => chat.id === shelved.id).archivedAt, archived.data.archivedAt);
    await room.stop();
    again = await start(room.dir);
    assert.deepEqual(ids((await again.call('/api/chats?archived=1')).data), [shelved.id]);
    assert.deepEqual(openIds((await again.call('/api/chats')).data), [kept.id]);

    const restored = await again.call(`/api/chats/${shelved.id}/restore`, 'POST');
    assert.equal(restored.status, 200);
    assert.equal(restored.data.archivedAt, undefined);
    assert.deepEqual(openIds((await again.call('/api/chats')).data).sort(), [kept.id, shelved.id].sort());
    assert.deepEqual((await again.call('/api/chats?archived=1')).data, []);
    assert.equal((await again.call('/api/search?q=shelf-zebra')).data.threads.length, 1);
    assert.equal(readFile(room.dir, 'chats.json').find((chat) => chat.id === shelved.id).archivedAt, undefined);
  } finally {
    await room.stop();
    await again?.stop();
  }
});

test('bad ids are 400, unknown ids 404, and deleting a live chat is 409', async () => {
  const room = await start();
  try {
    const { call } = room;
    for (const id of ['bad.id', 'x'.repeat(81)]) {
      assert.equal((await call(`/api/chats/${id}/archive`, 'POST')).status, 400);
      assert.equal((await call(`/api/chats/${id}/restore`, 'POST')).status, 400);
      assert.equal((await call(`/api/chats/${id}`, 'DELETE')).status, 400);
    }
    assert.equal((await call('/api/chats/nope/archive', 'POST')).status, 404);
    assert.equal((await call('/api/chats/nope/restore', 'POST')).status, 404);
    assert.equal((await call('/api/chats/nope', 'DELETE')).status, 404);

    const live = await room.newChat('live-one');
    assert.equal((await call(`/api/chats/${live.id}`, 'DELETE')).status, 409);
    assert.deepEqual(openIds((await call('/api/chats')).data), [live.id]);
    assert.equal((await call(`/api/chats/${live.id}`)).status, 200);
  } finally {
    await room.stop();
  }
});

test('delete removes only this chat and its inbox rows, pending mentions and pending deliveries', async () => {
  const room = await start();
  try {
    const { call, dir } = room;
    const gone = await room.newChat('gone-chat');
    const stay = await room.newChat('stay-chat');
    // The mention puts a row in grok's inbox too.
    await call(`/api/chats/${gone.id}/messages`, 'POST', { text: '@TOP DAWG look at this' });
    await call(`/api/chats/${stay.id}/messages`, 'POST', { text: '@TOP DAWG and this' });
    const before = readFile(dir, 'inbox.json');
    assert.ok(before.claude.some((row) => row.threadId === gone.id));
    assert.ok(before.grok.some((row) => row.threadId === gone.id));
    const mentions = '/api/agents/grok/mentions';
    assert.deepEqual((await call(mentions)).data.items.map((row) => row.threadId), [stay.id, gone.id]);

    const queue = openInbox(dir);
    queue.enqueue({ agentId: 'claude', id: 'done-gone', text: 'old', meta: { chatId: gone.id } });
    await queue.wake('claude', async () => {});
    queue.sleep('claude');
    queue.enqueue({ agentId: 'claude', id: 'pending-gone', text: 'drop me', meta: { chatId: gone.id } });
    queue.enqueue({ agentId: 'gpt', id: 'pending-gone-gpt', text: 'drop me too', meta: { chatId: gone.id } });
    queue.enqueue({ agentId: 'claude', id: 'pending-stay', text: 'keep me', meta: { chatId: stay.id } });

    assert.equal((await call(`/api/chats/${gone.id}/archive`, 'POST')).status, 200);
    const tmp = path.join(dir, `mention-queue.json.${process.pid}.tmp`);
    fs.mkdirSync(tmp);
    assert.notEqual((await call(`/api/chats/${gone.id}`, 'DELETE')).status, 200);
    assert.equal((await call(`/api/chats/${gone.id}`)).status, 200);
    assert.deepEqual((await call(mentions)).data.items.map((row) => row.threadId), [stay.id, gone.id]);
    fs.rmdirSync(tmp);
    const deleted = await call(`/api/chats/${gone.id}`, 'DELETE');
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.data, { id: gone.id, deleted: true });

    assert.ok(!readFile(dir, 'chats.json').some((chat) => chat.id === gone.id));
    assert.deepEqual((await call('/api/chats?archived=1')).data, []);
    assert.equal((await call(`/api/chats/${gone.id}`)).status, 404);
    assert.deepEqual(openIds((await call('/api/chats')).data), [stay.id]);

    const after = readFile(dir, 'inbox.json');
    for (const rows of Object.values(after)) assert.ok(!rows.some((row) => row.threadId === gone.id));
    assert.ok(after.claude.some((row) => row.threadId === stay.id));
    assert.ok(after.grok.some((row) => row.threadId === stay.id));
    assert.ok(!(await call('/api/agents/grok/inbox')).data.items.some((row) => row.threadId === gone.id));
    assert.deepEqual(readFile(dir, 'mention-queue.json').agents.grok.map((row) => row.threadId), [stay.id]);
    const leased = await call(mentions + '/wait', 'POST', { timeoutMs: 0 });
    assert.equal(leased.status, 200);
    assert.deepEqual(leased.data.items.map((row) => row.threadId), [stay.id]);

    assert.deepEqual(ids(queue.pending('claude')), ['pending-stay']);
    assert.deepEqual(queue.pending('gpt'), []);
    assert.equal(queue.get('done-gone').status, 'done');
    const file = readFile(dir, 'delivery-queue.json').messages;
    assert.deepEqual(file.map((message) => message.id).sort(), ['done-gone', 'pending-stay']);
  } finally {
    await room.stop();
  }
});

test('delete does not create a delivery queue when none exists', async () => {
  const room = await start();
  try {
    const chat = await room.newChat('no-queue');
    await room.call(`/api/chats/${chat.id}/archive`, 'POST');
    assert.equal((await room.call(`/api/chats/${chat.id}`, 'DELETE')).status, 200);
    assert.ok(!fs.existsSync(path.join(room.dir, 'delivery-queue.json')));
  } finally {
    await room.stop();
  }
});

test('late Hub and Dot replies into a deleted chat are dropped', () => {
  const dir = dataDir();
  const store = { chats: [], save() {} };
  const lane = createLaneA({ dataDir: dir, store, registry: loadRegistry({ dataDir: dir }), readJson: async () => ({}), root });
  assert.equal(lane.deliverHubReply({ chatId: 'gone', text: 'x', askId: 'a' }), undefined);
  assert.equal(lane.deliverDotReply({ chatId: 'gone', text: 'x', askId: 'a' }), undefined);
  assert.deepEqual(store.chats, []);
});

test('a chat dropped mid-flush is never handed to the handler', async () => {
  const dir = dataDir();
  const queue = openInbox(dir);
  try {
    queue.enqueue({ agentId: 'claude', id: 'm1', text: 'first', meta: { chatId: 'a' } });
    queue.enqueue({ agentId: 'claude', id: 'm2', text: 'second', meta: { chatId: 'b' } });
    const seen = [];
    await queue.wake('claude', async (message) => {
      seen.push(message.id);
      if (message.id === 'm1') assert.equal(queue.dropChat('b'), 1);
    });
    assert.deepEqual(seen, ['m1']);
    assert.equal(queue.get('m2'), undefined);
    assert.equal(queue.get('m1').status, 'done');
  } finally {
    closeInbox(dir);
  }
});

async function readUntil(reader, pattern, ms = 5000) {
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + ms;
  while (!pattern.test(text)) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`SSE timed out waiting for ${pattern}`);
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`SSE timed out waiting for ${pattern}`)), left); });
    try {
      const { value, done } = await Promise.race([reader.read(), timeout]);
      if (done) throw new Error('SSE closed');
      text += decoder.decode(value, { stream: true });
    } finally {
      clearTimeout(timer);
    }
  }
  return text;
}

test('archive publishes a chat event and delete also refreshes mentions on /api/events', { timeout: 10000 }, async () => {
  const room = await start();
  const controller = new AbortController();
  try {
    const chat = await room.newChat('evented');
    const response = await fetch(`${room.base}/api/events`, { signal: controller.signal });
    const reader = response.body.getReader();
    await readUntil(reader, /event: ready/);
    await room.call(`/api/chats/${chat.id}/archive`, 'POST');
    const text = await readUntil(reader, /event: chat\ndata: .*\n\n/);
    const event = JSON.parse(text.match(/event: chat\ndata: (.*)\n\n/)[1]);
    assert.deepEqual(event, { type: 'chat', action: 'archived', chatId: chat.id });
    assert.equal((await room.call(`/api/chats/${chat.id}`, 'DELETE')).status, 200);
    const removed = await readUntil(reader, /event: chat\ndata: .*\n\n/);
    assert.deepEqual([...removed.matchAll(/event: (\w+)/g)].map((match) => match[1]), ['mention', 'chat']);
    assert.match(removed, /"action":"deleted"/);
  } finally {
    controller.abort();
    await room.stop();
  }
});

test('a send whose body finishes after chat deletion cannot enqueue a mention', async () => {
  const dir = dataDir();
  const chat = { id: 'chat', agent: 'claude', messages: [] };
  const store = { chats: [chat], save() {} };
  let finishBody;
  const body = new Promise((resolve) => { finishBody = resolve; });
  const lane = createLaneA({ dataDir: dir, store, readJson: () => body, root });
  const req = { method: 'POST', headers: {} };
  const pathname = '/api/chats/chat';
  const sends = [
    lane.postMessage(req, {}, chat),
    lane.handle(req, {}, { pathname: pathname + '/stream' }),
  ];
  // Let the streaming dispatch reach its body read.
  await Promise.resolve();
  chat.archivedAt = new Date().toISOString();
  await lane.handle({ method: 'DELETE', headers: {} }, { writeHead() {}, end() {} }, { pathname });
  finishBody({ text: '@TOP DAWG too late' });
  for (const send of sends) await assert.rejects(send, { statusCode: 404 });
  assert.deepEqual(chat.messages, []);
  assert.deepEqual(lane.inbox.list('grok').items, []);
});

test('chats.json is written to a temp file and swapped in', async () => {
  const room = await start();
  const realWrite = fs.writeFileSync;
  const realRename = fs.renameSync;
  const writes = [];
  const renames = [];
  try {
    const chat = await room.newChat('atomic');
    fs.writeFileSync = (file, ...rest) => { writes.push(path.basename(String(file))); return realWrite(file, ...rest); };
    fs.renameSync = (from, to) => { renames.push([path.basename(String(from)), path.basename(String(to))]); return realRename(from, to); };
    await room.call(`/api/chats/${chat.id}/archive`, 'POST');
    assert.ok(writes.includes('chats.json.tmp'));
    assert.ok(!writes.includes('chats.json'));
    assert.deepEqual(renames.find(([, to]) => to === 'chats.json'), ['chats.json.tmp', 'chats.json']);
    assert.ok(readFile(room.dir, 'chats.json').find((item) => item.id === chat.id).archivedAt);
    assert.ok(!fs.existsSync(path.join(room.dir, 'chats.json.tmp')));
  } finally {
    fs.writeFileSync = realWrite;
    fs.renameSync = realRename;
    await room.stop();
  }
});

test('a failed chats.json save rolls back archive and delete', async () => {
  const room = await start();
  const realRename = fs.renameSync;
  const failNextSave = () => {
    fs.renameSync = (from, to) => {
      if (String(to).endsWith('chats.json')) {
        fs.renameSync = realRename;
        throw new Error('disk full');
      }
      return realRename(from, to);
    };
  };
  try {
    const chat = await room.newChat('rollback');
    const before = fs.readFileSync(path.join(room.dir, 'chats.json'), 'utf8');
    failNextSave();
    assert.notEqual((await room.call(`/api/chats/${chat.id}/archive`, 'POST')).status, 200);
    assert.equal(fs.readFileSync(path.join(room.dir, 'chats.json'), 'utf8'), before);
    assert.equal((await room.call(`/api/chats/${chat.id}`)).data.archivedAt, undefined);
    assert.ok(ids((await room.call('/api/chats')).data).includes(chat.id));

    assert.equal((await room.call(`/api/chats/${chat.id}/archive`, 'POST')).status, 200);
    failNextSave();
    assert.notEqual((await room.call(`/api/chats/${chat.id}`, 'DELETE')).status, 200);
    assert.ok(ids((await room.call('/api/chats?archived=1')).data).includes(chat.id));
    assert.equal((await room.call(`/api/chats/${chat.id}`)).status, 200);
  } finally {
    fs.renameSync = realRename;
    await room.stop();
  }
});

test('archive, restore and delete make no outbound request', { timeout: 10000 }, async () => {
  const real = globalThis.fetch;
  const outside = [];
  let base;
  // Spies go in before the server exists, so anything it captures at build time is watched too.
  globalThis.fetch = (url, opts = {}) => {
    if (!base || !String(url).startsWith(base)) outside.push({ url: String(url), method: (opts.method ?? 'GET').toUpperCase() });
    return real(url, opts);
  };
  // The test client uses fetch, so any node:http/https client call here leaves the room.
  const clients = [http, https].flatMap((mod) => ['request', 'get'].map((name) => [mod, name, mod[name]]));
  for (const [mod, name, fn] of clients) {
    mod[name] = (...args) => {
      const opts = args.find((arg) => arg && typeof arg === 'object' && !(arg instanceof URL)) ?? {};
      outside.push({ url: String(args[0]?.href ?? args[0]?.host ?? args[0]), method: name === 'get' ? 'GET' : (opts.method ?? 'GET').toUpperCase() });
      return fn.apply(mod, args);
    };
  }
  syncBuiltinESMExports();
  let room;
  try {
    room = await start();
    base = room.base;
    const chat = await room.newChat('local-only');
    assert.equal((await room.call(`/api/chats/${chat.id}/archive`, 'POST')).status, 200);
    assert.equal((await room.call(`/api/chats/${chat.id}/restore`, 'POST')).status, 200);
    assert.equal((await room.call(`/api/chats/${chat.id}/archive`, 'POST')).status, 200);
    assert.equal((await room.call(`/api/chats/${chat.id}`, 'DELETE')).status, 200);
  } finally {
    globalThis.fetch = real;
    for (const [mod, name, fn] of clients) mod[name] = fn;
    syncBuiltinESMExports();
    await room?.stop();
  }
  assert.ok(outside.every((req) => req.method === 'GET'), 'only GET may leave the room');
  assert.deepEqual(outside, []);
});

test('archive, restore and delete refuse other origins and need JSON on POST', async () => {
  const room = await start();
  try {
    const chat = await room.newChat('origin-guard');
    const port = new URL(room.base).port;
    const hit = (url, method, headers = {}, base = room.base) =>
      fetch(base + url, { method, headers, body: method === 'POST' ? '{}' : undefined }).then((r) => r.status);
    const json = { 'content-type': 'application/json' };
    for (const origin of ['http://evil.example', `http://evil.example:${port}`, 'null']) {
      assert.equal(await hit(`/api/chats/${chat.id}/archive`, 'POST', { ...json, origin }), 403, origin);
      assert.equal(await hit(`/api/chats/${chat.id}/restore`, 'POST', { ...json, origin }), 403, origin);
      assert.equal(await hit(`/api/chats/${chat.id}`, 'DELETE', { origin }), 403, origin);
    }
    assert.equal((await room.call(`/api/chats/${chat.id}`)).data.archivedAt, undefined, 'cross-origin archive changed nothing');

    // A form post (text/plain, no preflight) is refused even from the room's own origin.
    const own = `http://127.0.0.1:${port}`;
    assert.equal(await hit(`/api/chats/${chat.id}/archive`, 'POST', { 'content-type': 'text/plain', origin: own }), 415);
    assert.equal(await hit(`/api/chats/${chat.id}/archive`, 'POST', { origin: own }), 415);

    assert.equal(await hit(`/api/chats/${chat.id}/archive`, 'POST', { ...json, origin: own }), 200);
    const localhost = `http://localhost:${port}`;
    assert.equal(await hit(`/api/chats/${chat.id}/restore`, 'POST', { ...json, origin: localhost }), 403);
    assert.equal(await hit(`/api/chats/${chat.id}/restore`, 'POST', { ...json, origin: localhost }, localhost), 200);
    assert.equal(await hit(`/api/chats/${chat.id}/archive`, 'POST', json), 200, 'no Origin (curl, bots) still works');
    assert.equal(await hit(`/api/chats/${chat.id}`, 'DELETE', { origin: own }), 200);
    assert.equal((await room.call(`/api/chats/${chat.id}`)).status, 404);
  } finally {
    await room.stop();
  }
});
