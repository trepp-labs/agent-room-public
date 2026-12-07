import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createLaneA } from '../src/api/routes.js';
import { createInbox } from '../src/agents/inbox.js';
import { loadRegistry } from '../src/agents/registry.js';
import { openInbox, closeInbox } from '../src/inbox/inbox.js';
import { grokQueueId } from '../src/transports/hub.js';

process.env.ROOM_PACE_MS = '0';

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

// A real loopback server around lane A, so the lane's own hooks (stream, abort, late reply) run unchanged.
async function room(t, { chats = [], setup } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-f2-'));
  const registry = loadRegistry({ dataDir: dir });
  setup?.(registry, dir);
  const store = { chats, save() {} };
  const lane = createLaneA({ dataDir: dir, store, registry, readJson: readBody, root: process.cwd() });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      const chat = url.pathname.match(/^\/api\/chats\/([\w-]+)\/messages$/);
      if (chat && req.method === 'POST') return await lane.postMessage(req, res, store.chats.find((c) => c.id === chat[1]));
      if (!(await lane.handle(req, res, url))) res.writeHead(404).end();
    } catch (error) {
      if (!res.headersSent) res.writeHead(error.statusCode ?? 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const newChat = (agent) => {
    const chat = { id: randomUUID(), agent, project: { kind: 'new', name: 'f2' }, createdAt: new Date().toISOString(), messages: [] };
    store.chats.push(chat);
    return chat;
  };
  const post = (chat, endpoint, text = 'hello', init = {}) => fetch(`${base}/api/chats/${chat.id}/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: endpoint === 'stream' ? 'text/event-stream' : 'application/json' },
    body: JSON.stringify({ text }),
    ...init,
  });
  const strip = async () => (await fetch(`${base}/api/now-strip/inbox`)).json();
  return { dir, lane, store, newChat, post, strip, registry };
}

test('F2: a stored reply clears the assigned row and the Now strip reads 0', async (t) => {
  const r = await room(t);
  const chat = r.newChat('grok');
  const response = await r.post(chat, 'messages');
  assert.equal(response.status, 200);
  assert.equal(r.lane.inbox.list('grok').items.length, 1);
  assert.equal(r.lane.inbox.list('grok').unread, 0);
  assert.equal((await r.strip()).unread, 0);

  const streamed = r.newChat('grok');
  const events = await (await r.post(streamed, 'stream')).text();
  assert.match(events, /event: done/);
  assert.equal((await r.strip()).unread, 0);
});

test('F2: a sync error stores a visible note and clears the row', async (t) => {
  const r = await room(t, { setup: (reg) => reg.setReply('grok', () => { throw new Error('boom'); }) });
  const chat = r.newChat('grok');
  const response = await r.post(chat, 'messages');
  assert.equal(response.status, 400);
  const note = chat.messages.at(-1);
  assert.equal(note.role, 'agent');
  assert.equal(note.meta.error, true);
  assert.match(note.text, /boom/);
  assert.equal((await r.strip()).unread, 0);
});

test('F2: a stream error stores a visible note and clears the row', async (t) => {
  const r = await room(t, {
    setup: (reg) => reg.setReply('grok', async function* () { yield 'half'; throw new Error('wire cut'); }),
  });
  const chat = r.newChat('grok');
  const events = await (await r.post(chat, 'stream')).text();
  assert.match(events, /event: error/);
  assert.match(chat.messages.at(-1).text, /wire cut/);
  assert.equal(chat.messages.at(-1).meta.error, true);
  assert.equal((await r.strip()).unread, 0);
});

test('F2: abort with a late reply pending stays unread until deliverHubReply lands', async (t) => {
  let started;
  let ask;
  const ready = new Promise((resolve) => { started = resolve; });
  const r = await room(t, {
    setup: (reg, dir) => reg.setReply('claude', async function* ({ chat, text, signal }) {
      // Stand-in for the Hub transport: queue the ask, then wait for a reply that has not come yet.
      ask = openInbox(dir).enqueue({ agentId: 'claude', text, meta: { chatId: chat.id } });
      yield 'thinking';
      started();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { aborted: true }))));
    }),
  });
  const chat = r.newChat('claude');
  const controller = new AbortController();
  const response = await r.post(chat, 'stream', 'hello', { signal: controller.signal });
  const reader = response.body.getReader();
  await reader.read();
  await ready;
  controller.abort();
  await reader.read().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(r.lane.inbox.list('claude').unread, 1, 'late reply still expected');

  const events = [];
  r.lane.bus.subscribe({ write: (payload) => events.push(payload), on() {} });
  r.lane.deliverHubReply({ chatId: chat.id, text: 'late answer', askId: `room:${ask.id}`, seq: 1 });
  assert.equal(r.lane.inbox.list('claude').unread, 0);
  assert.equal((await r.strip()).unread, 0);
  assert.ok(events.some((e) => e.startsWith('event: inbox') && e.includes('"unread":false')), 'inbox bus event published');
  // Idempotent: the same late reply again changes nothing and throws nothing.
  r.lane.deliverHubReply({ chatId: chat.id, text: 'late answer', askId: `room:${ask.id}`, seq: 1 });
  assert.equal(chat.messages.filter((m) => m.text === 'late answer').length, 1);
});

test('F2: placeholder turns stay unread; a late reply clears only its own turn', async (t) => {
  const asks = [];
  const r = await room(t, {
    setup: (reg, dir) => reg.setReply('claude', ({ chat, text }) => {
      asks.push(openInbox(dir).enqueue({ agentId: 'claude', text, meta: { chatId: chat.id } }));
      return 'Posted to hub-ask. No reply yet.';
    }),
  });
  const chat = r.newChat('claude');
  assert.equal((await r.post(chat, 'messages', 'one')).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await r.post(chat, 'messages', 'two')).status, 200);
  assert.equal(r.lane.inbox.list('claude').unread, 2);
  r.lane.deliverHubReply({ chatId: chat.id, text: 'answer one', askId: `room:${asks[0].id}`, seq: 1 });
  const rows = r.lane.inbox.list('claude').items;
  assert.equal(rows.find((row) => row.text === 'one').unread, false);
  assert.equal(rows.find((row) => row.text === 'two').unread, true, 'second ask still waiting');
});

test('F2: a Dot reply clears only the turn it answered', async (t) => {
  const r = await room(t, { setup: (reg) => reg.setReply('gpt', () => 'queued') });
  const chat = r.newChat('gpt');
  await r.post(chat, 'messages', 'first');
  await r.post(chat, 'messages', 'second');
  // Re-open both rows to model two Dot turns still queued, as codex-cli queues them (id = user message id).
  for (const row of r.lane.inbox.list('gpt').items) row.unread = true;
  const first = chat.messages.find((m) => m.role === 'user' && m.text === 'first');
  const second = chat.messages.find((m) => m.role === 'user' && m.text === 'second');
  openInbox(r.dir).enqueue({ agentId: 'gpt', id: second.id, text: 'second', meta: { chatId: chat.id } });
  r.lane.deliverDotReply({ chatId: chat.id, text: 'dot answer', askId: first.id });
  const rows = r.lane.inbox.list('gpt').items;
  assert.equal(rows.find((row) => row.text === 'first').unread, false);
  assert.equal(rows.find((row) => row.text === 'second').unread, true);
});

test('F2: an error while the ask is still queued is not final: no note, row stays unread', async (t) => {
  const r = await room(t, {
    setup: (reg, dir) => reg.setReply('gpt', ({ chat, messageId }) => {
      openInbox(dir).enqueue({ agentId: 'gpt', id: messageId, text: 'q', meta: { chatId: chat.id } });
      throw new Error('shutting down');
    }),
  });
  const chat = r.newChat('gpt');
  assert.equal((await r.post(chat, 'messages')).status, 400);
  assert.equal(chat.messages.some((m) => m.meta?.error), false);
  assert.equal(r.lane.inbox.list('gpt').unread, 1);
});

test('F2: mention rows stay unread until the mentioned agent replies in that thread', async (t) => {
  const r = await room(t);
  const chat = r.newChat('grok');
  assert.equal((await r.post(chat, 'messages', 'hey @claude look')).status, 200);
  const mention = r.lane.inbox.list('claude').items.find((row) => row.reason === 'mention');
  assert.ok(mention?.unread);
  assert.equal(r.lane.inbox.list('grok').unread, 0);
});

test('F2: startup self-heal marks answered rows read and keeps everything', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-f2-heal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const box = createInbox(dir);
  const answered = box.enqueue('grok', { threadId: 't1', text: 'q1', key: 'a' });
  const open = box.enqueue('grok', { threadId: 't2', text: 'q2', key: 'b' });
  const later = new Date(Date.now() + 1000).toISOString();
  const chats = [
    { id: 't1', agent: 'grok', project: { kind: 'new', name: 'h' }, messages: [{ id: 'm', role: 'agent', agent: 'grok', text: 'a', at: later }] },
    { id: 't2', agent: 'grok', project: { kind: 'new', name: 'h' }, messages: [] },
  ];
  createLaneA({ dataDir: dir, store: { chats, save() {} }, registry: loadRegistry({ dataDir: dir }), readJson: readBody, root: process.cwd() });
  const rows = createInbox(dir).list('grok').items;
  assert.equal(rows.length, 2, 'nothing deleted');
  assert.equal(rows.find((row) => row.id === answered.id).unread, false);
  assert.equal(rows.find((row) => row.id === open.id).unread, true);
});

test('F2: startup self-heal leaves a thread alone while its Hub ask is still pending', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-f2-heal-'));
  t.after(() => {
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const box = createInbox(dir);
  const row = box.enqueue('claude', { threadId: 't1', text: 'q', key: 'a' });
  openInbox(dir).enqueue({ agentId: 'claude', text: 'q', meta: { chatId: 't1' } });
  const later = new Date(Date.now() + 1000).toISOString();
  const chats = [{ id: 't1', agent: 'claude', project: { kind: 'new', name: 'h' },
    messages: [{ id: 'm', role: 'agent', agent: 'claude', text: 'No reply yet.', at: later }] }];
  createLaneA({ dataDir: dir, store: { chats, save() {} }, registry: loadRegistry({ dataDir: dir }), readJson: readBody, root: process.cwd() });
  assert.equal(createInbox(dir).list('claude').items.find((item) => item.id === row.id).unread, true);
});

test('F2: an inbox write failure never breaks the reply', async (t) => {
  const r = await room(t);
  const chat = r.newChat('grok');
  r.lane.inbox.ack = () => { throw new Error('disk full'); };
  const response = await r.post(chat, 'messages');
  assert.equal(response.status, 200);
  assert.equal(chat.messages.at(-1).role, 'agent');
});

test('F2: an out-of-order late Hub reply leaves the earlier pending turn unread', async (t) => {
  const asks = [];
  const r = await room(t, {
    setup: (reg, dir) => reg.setReply('claude', ({ chat, text }) => {
      asks.push(openInbox(dir).enqueue({ agentId: 'claude', text, meta: { chatId: chat.id } }));
      return 'Posted to hub-ask. No reply yet.';
    }),
  });
  const chat = r.newChat('claude');
  await r.post(chat, 'messages', 'one');
  await new Promise((resolve) => setTimeout(resolve, 5));
  await r.post(chat, 'messages', 'two');
  r.lane.deliverHubReply({ chatId: chat.id, text: 'answer two', askId: `room:${asks[1].id}`, seq: 1 });
  const rows = r.lane.inbox.list('claude').items;
  assert.equal(rows.find((row) => row.text === 'one').unread, true, 'ask one still pending');
  assert.equal(rows.find((row) => row.text === 'two').unread, false);
});

test('F2: late Hub replies settle only their own turns at the same timestamp', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const asks = [];
  const r = await room(t, {
    setup: (reg, dir) => reg.setReply('claude', ({ chat, text, messageId }) => {
      asks.push(openInbox(dir).enqueue({ agentId: 'claude', id: messageId, text, meta: { chatId: chat.id } }));
      return 'Posted to hub-ask. No reply yet.';
    }),
  });
  const chat = r.newChat('claude');
  assert.equal((await r.post(chat, 'messages', 'one')).status, 200);
  assert.equal((await r.post(chat, 'messages', 'two')).status, 200);
  assert.equal(r.lane.inbox.list('claude').unread, 2);

  r.lane.deliverHubReply({ chatId: chat.id, text: 'answer two', askId: `room:${asks[1].id}`, seq: 1 });
  const rows = r.lane.inbox.list('claude').items;
  assert.equal(rows.find((row) => row.text === 'one').unread, true, 'the earlier ask still owns its row');
  assert.equal(rows.find((row) => row.text === 'two').unread, false);

  r.lane.deliverHubReply({ chatId: chat.id, text: 'answer one', askId: `room:${asks[0].id}`, seq: 2 });
  assert.equal(r.lane.inbox.list('claude').unread, 0);
});

test('F2: a turn that fails before queueing gets its note even while an earlier ask is pending', async (t) => {
  let call = 0;
  const r = await room(t, {
    setup: (reg, dir) => reg.setReply('claude', ({ chat, text }) => {
      call += 1;
      if (call === 2) throw new Error('text is too long');
      openInbox(dir).enqueue({ agentId: 'claude', text, meta: { chatId: chat.id } });
      return 'Posted to hub-ask. No reply yet.';
    }),
  });
  const chat = r.newChat('claude');
  await r.post(chat, 'messages', 'one');
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await r.post(chat, 'messages', 'two')).status, 400);
  assert.match(chat.messages.at(-1).text, /too long/);
  const rows = r.lane.inbox.list('claude').items;
  assert.equal(rows.find((row) => row.text === 'one').unread, true, 'ask one still pending');
  assert.equal(rows.find((row) => row.text === 'two').unread, false);
});

test('F2: a Grok Bot ask does not mask another turn failure at the same timestamp', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const r = await room(t, {
    setup: (reg, dir) => reg.setReply('scout', ({ chat, text, messageId }) => {
      if (text === 'two') throw new Error('text is too long');
      openInbox(dir).enqueue({ agentId: grokQueueId(chat.agent), id: messageId, text, meta: { chatId: chat.id } });
      return 'Posted to TOP DAWG. No reply yet.';
    }),
  });
  const chat = r.newChat('scout');
  assert.equal((await r.post(chat, 'messages', 'one')).status, 200);
  assert.equal((await r.post(chat, 'messages', 'two')).status, 400);
  assert.match(chat.messages.at(-1).text, /too long/);
  const rows = r.lane.inbox.list('scout').items;
  assert.equal(rows.find((row) => row.text === 'one').unread, true);
  assert.equal(rows.find((row) => row.text === 'two').unread, false);
});

test('F2: startup self-heal counts a reply in the same millisecond as answered', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-f2-heal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const row = createInbox(dir).enqueue('grok', { threadId: 't1', text: 'q', key: 'a' });
  const chats = [{ id: 't1', agent: 'grok', project: { kind: 'new', name: 'h' },
    messages: [{ id: 'm', role: 'agent', agent: 'grok', text: 'a', at: row.at }] }];
  createLaneA({ dataDir: dir, store: { chats, save() {} }, registry: loadRegistry({ dataDir: dir }), readJson: readBody, root: process.cwd() });
  assert.equal(createInbox(dir).list('grok').items[0].unread, false);
});

test('F2: overlapping turns in one thread clear one at a time', async (t) => {
  const gates = [];
  const r = await room(t, {
    setup: (reg) => reg.setReply('grok', ({ text }) => new Promise((resolve) => gates.push(() => resolve(`re ${text}`)))),
  });
  const chat = r.newChat('grok');
  const one = r.post(chat, 'messages', 'one');
  while (gates.length < 1) await new Promise((resolve) => setTimeout(resolve, 2));
  const two = r.post(chat, 'messages', 'two');
  while (gates.length < 2) await new Promise((resolve) => setTimeout(resolve, 2));
  gates[0]();
  await one;
  let rows = r.lane.inbox.list('grok').items;
  assert.equal(rows.find((row) => row.text === 'one').unread, false);
  assert.equal(rows.find((row) => row.text === 'two').unread, true, 'turn two still running');
  gates[1]();
  await two;
  rows = r.lane.inbox.list('grok').items;
  assert.equal(rows.find((row) => row.text === 'two').unread, false);
});

test('F2: Grok Bot asks queued under grok-bot-<agent> keep the turn unread until the reply', async (t) => {
  const asks = [];
  const r = await room(t, {
    setup: (reg, dir) => reg.setReply('scout', ({ chat, text }) => {
      asks.push(openInbox(dir).enqueue({ agentId: grokQueueId(chat.agent), text, meta: { chatId: chat.id } }));
      return 'Posted to TOP DAWG. No reply yet.';
    }),
  });
  const chat = r.newChat('scout');
  assert.equal((await r.post(chat, 'messages', 'one')).status, 200);
  assert.equal(asks[0].agentId, 'grok-bot-scout', 'existing on-disk queue key');
  assert.equal(r.lane.inbox.list('scout').unread, 1, 'ask still pending');
  r.lane.deliverHubReply({ chatId: chat.id, text: 'Posted after a retry.', askId: `room:${asks[0].id}:posted` });
  assert.equal(r.lane.inbox.list('scout').unread, 1, 'a posted notice is not an answer');
  r.lane.deliverHubReply({ chatId: chat.id, text: 'No reply within the hour.', askId: `room:${asks[0].id}:expired` });
  assert.equal(r.lane.inbox.list('scout').unread, 0, 'an expired notice ends the turn');
});

test('F2: a failed Grok Bot notice ends only its own turn', async (t) => {
  const asks = [];
  const r = await room(t, {
    setup: (reg, dir) => reg.setReply('scout', ({ chat, text }) => {
      asks.push(openInbox(dir).enqueue({ agentId: grokQueueId(chat.agent), text, meta: { chatId: chat.id } }));
      return 'Posted. No reply yet.';
    }),
  });
  const chat = r.newChat('scout');
  await r.post(chat, 'messages', 'one');
  await new Promise((resolve) => setTimeout(resolve, 5));
  await r.post(chat, 'messages', 'two');
  r.lane.deliverHubReply({ chatId: chat.id, text: 'Could not post.', askId: `room:${asks[1].id}:failed` });
  const rows = r.lane.inbox.list('scout').items;
  assert.equal(rows.find((row) => row.text === 'one').unread, true);
  assert.equal(rows.find((row) => row.text === 'two').unread, false);
});

test("F2: another turn's queued ask does not stop this turn from settling", async (t) => {
  const gates = [];
  const r = await room(t, {
    setup: (reg, dir) => reg.setReply('gpt', async ({ chat, text }) => {
      const inbox = openInbox(dir);
      const item = inbox.enqueue({ agentId: 'gpt', text, meta: { chatId: chat.id } });
      await new Promise((resolve) => gates.push(resolve));
      await inbox.wake('gpt', (queued) => (queued.id === item.id ? undefined : { handled: false }));
      return `re ${text}`;
    }),
  });
  const chat = r.newChat('gpt');
  const one = r.post(chat, 'messages', 'one');
  while (gates.length < 1) await new Promise((resolve) => setTimeout(resolve, 2));
  const two = r.post(chat, 'messages', 'two');
  while (gates.length < 2) await new Promise((resolve) => setTimeout(resolve, 2));
  gates[0]();
  await one;
  const rows = r.lane.inbox.list('gpt').items;
  assert.equal(rows.find((row) => row.text === 'one').unread, false, 'turn one finished');
  assert.equal(rows.find((row) => row.text === 'two').unread, true, 'turn two still queued');
  gates[1]();
  await two;
  assert.equal(r.lane.inbox.list('gpt').unread, 0);
});
