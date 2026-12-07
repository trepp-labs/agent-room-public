import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { closeInbox, openInbox } from '../src/inbox/inbox.js';
import { createInboxHub } from '../src/inbox/hub.js';

const now = new Date();
const status = (asks) => ({
  v: 2, live: true, updated_at: now.toISOString(), asks,
  now: { stale: [], stuck: [] }, health: { checked_at: now.toISOString(), status: 'ok' },
});
const ask = { id: 'ask-1', title: 'Pick the next **release** date', created_at: new Date(now - 60_000).toISOString() };

async function start(t, board = async () => status([ask])) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-inbox-'));
  const boardClient = { origin: 'http://board.test', getJson: board };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }), boardClient });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(async () => {
    await new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
    closeInbox(dataDir);
    fs.rmSync(dataDir, { recursive: true });
  });
  const port = server.address().port;
  async function call(url, body) {
    const res = await fetch(`http://${HOST}:${port}${url}`, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  }
  const act = (body) => call('/api/inbox/act', body);
  const card = async (prompt) => (await call('/api/coordinator/cards', { kind: 'yesno', prompt })).data;
  return { server, port, dataDir, call, act, card };
}

test('one list holds messages, deliveries, open Warren cards and Board asks, newest first', async (t) => {
  const room = await start(t);
  const message = room.server.inbox.enqueue('grok', { text: 'Review the layout', threadId: 'room-daily' });
  openInbox(room.dataDir).enqueue({ id: 'delivery-1', agentId: 'gpt', text: 'Pending wake', meta: { chatId: 'room-build' } });
  const plain = await room.card('Use the smaller layout?');
  await room.call('/api/coordinator/cards', { kind: 'yesno', prompt: 'For Dot only', addressedTo: 'gpt' });
  const { status: code, data } = await room.call('/api/inbox');
  assert.equal(code, 200);
  assert.deepEqual(data.sources, { message: 'ok', delivery: 'ok', decision: 'ok', 'board-ask': 'ok', blocked: 'ok', stuck: 'ok', mismatch: 'ok' });
  assert.deepEqual(data.items.map(({ kind }) => kind).sort(), ['board-ask', 'decision', 'delivery', 'message']);
  assert.deepEqual(data.items.map(({ at }) => at), data.items.map(({ at }) => at).sort().reverse());
  assert.deepEqual(data.queued, []);
  assert.equal(data.cap, 2);
  assert.equal(data.line, '1 seat is waiting on you.');
  assert.equal(data.waitingCount, 1);
  assert.equal(data.undoToken, null);
  const byKind = Object.fromEntries(data.items.map((item) => [item.kind, item]));
  assert.deepEqual(byKind.message, {
    id: `message:grok:${message.id}`, kind: 'message', agent: 'grok', text: 'Review the layout', at: byKind.message.at,
    waiting: false, actions: ['edit', 'open', 'skip'], threadId: 'room-daily', link: null, detail: null,
  });
  assert.deepEqual(byKind.delivery.actions, ['open', 'skip']);
  assert.equal(byKind.decision.id, `decision:${plain.id}`);
  assert.deepEqual(byKind.decision.actions, ['approve', 'skip']);
  assert.deepEqual(byKind.decision.detail.options, ['yes', 'no']);
  assert.match(byKind.decision.detail.banner, /Not an approval/);
  assert.equal(byKind['board-ask'].text, 'Pick the next release date');
  assert.match(byKind['board-ask'].link, /\/#asks$/);
  assert.deepEqual(byKind['board-ask'].actions, ['open', 'skip']);
  assert.equal(byKind['board-ask'].waiting, false);
  assert.equal(byKind['board-ask'].at, ask.created_at);
});

test('a throwing source and an invalid item mark only their kind as error', async () => {
  const roomInbox = {
    rows: () => [{ id: 'message:grok:m1', kind: 'message', agentId: 'grok', text: 'Still here', at: now.toISOString(), threadId: null }],
    list: (rows) => ({ items: rows, undoToken: null }),
  };
  const ok = { kind: 'stuck', collect: () => [{ id: 'stuck:t1', kind: 'stuck', text: 'Dot looks stuck', at: now.toISOString() }] };
  const sources = [
    { kind: 'blocked', collect: () => { throw new Error('boom'); } },
    { kind: 'mismatch', collect: () => [{ id: 'mismatch:x', kind: 'mismatch', text: '', at: now.toISOString() }] },
    { kind: 'board-ask', collect: () => [{ id: 'stuck:t9', kind: 'stuck', text: 'wrong kind', at: now.toISOString() }] },
    ok,
  ];
  const hub = createInboxHub({ roomInbox, sources, ctx: {}, dataDir: os.tmpdir(), reply: () => {} });
  const data = await hub.list();
  assert.deepEqual(data.sources, { message: 'ok', delivery: 'ok', decision: 'ok', blocked: 'error', mismatch: 'error', 'board-ask': 'error', stuck: 'ok' });
  assert.deepEqual(data.items.map(({ id }) => id).sort(), ['message:grok:m1', 'stuck:t1']);
});

test('approve answers a plain card as Warren, and a gated card offers only the Deck', async (t) => {
  const room = await start(t);
  const plain = await room.card('Use the smaller layout?');
  const gated = await room.card('Can I merge the release PR?');
  const before = (await room.call('/api/inbox')).data.items;
  const gatedItem = before.find(({ id }) => id === `decision:${gated.id}`);
  assert.deepEqual(gatedItem.actions, ['open', 'skip']);
  assert.match(gatedItem.link, /^https?:\/\//);
  assert.deepEqual(gatedItem.detail.gateFlags, ['merge']);
  assert.equal((await room.act({ id: gatedItem.id, action: 'approve', choice: 'yes' })).status, 409);
  assert.equal((await room.act({ id: gatedItem.id, action: 'edit', text: 'yes' })).status, 409);
  assert.equal((await room.act({ id: `decision:${plain.id}`, action: 'approve', choice: 'maybe' })).status, 400);
  const answered = await room.act({ id: `decision:${plain.id}`, action: 'approve', choice: 'no' });
  assert.equal(answered.status, 200);
  assert.equal(answered.data.items.some(({ id }) => id === `decision:${plain.id}`), false);
  const card = (await room.call(`/api/coordinator/cards/${plain.id}`)).data;
  assert.equal(card.answer, 'no');
  assert.equal(card.answeredBy, 'warren');
  assert.equal(card.grantsGate, false);
  assert.equal((await room.call(`/api/coordinator/cards/${gated.id}`)).data.status, 'open');
});

test('edit posts Warren’s words into the message’s thread', async (t) => {
  const room = await start(t);
  const message = room.server.inbox.enqueue('grok', { text: 'Which layout?', threadId: 'room-daily' });
  const id = `message:grok:${message.id}`;
  assert.equal((await room.act({ id, action: 'edit' })).status, 400);
  assert.equal((await room.act({ id, action: 'edit', text: '   ' })).status, 400);
  assert.equal((await room.act({ id, action: 'edit', text: 'The smaller one' })).status, 200);
  const thread = (await room.call('/api/chats/room-daily')).data;
  assert.equal(thread.messages.at(-1).text, 'The smaller one');
  assert.equal(thread.messages.at(-1).role, 'user');

  const gone = room.server.inbox.enqueue('grok', { text: 'Still there?', threadId: 'no-such-thread' });
  assert.equal((await room.act({ id: `message:grok:${gone.id}`, action: 'edit', text: 'Yes' })).status, 404);
  const { data: chat } = await room.call('/api/chats', { agent: 'grok', project: { kind: 'new', name: 'Old work' } });
  assert.equal((await room.call(`/api/chats/${chat.id}/archive`, {})).status, 200);
  const shelved = room.server.inbox.enqueue('grok', { text: 'About the old work', threadId: chat.id });
  assert.equal((await room.act({ id: `message:grok:${shelved.id}`, action: 'edit', text: 'Done' })).status, 409);
  assert.deepEqual((await room.call(`/api/chats/${chat.id}`)).data.messages, []);
});

test('skip and undo share the room inbox store, and a down Board keeps its skips', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let up = true;
  const room = await start(t, async () => {
    if (!up) throw new Error('Board down');
    return status([ask]);
  });
  const message = room.server.inbox.enqueue('grok', { text: 'Review the layout', threadId: 'room-daily' });
  const skipped = await room.act({ id: 'board-ask:ask-1', action: 'skip' });
  assert.equal(skipped.status, 200);
  assert.deepEqual(skipped.data.items.map(({ kind }) => kind), ['message']);
  assert.ok(skipped.data.undoToken);

  // Marking a room row done on the old route, and reading while the Board is down, keep the Board skip.
  t.mock.timers.tick(5_100); // past the Board source's read cache
  up = false;
  const down = (await room.call('/api/inbox')).data;
  assert.equal(down.sources['board-ask'], 'error');
  assert.deepEqual(down.items.map(({ kind }) => kind), ['message']);
  const done = await room.call('/api/room-inbox/done', { id: `message:grok:${message.id}` });
  assert.equal(done.status, 200);
  up = true;
  t.mock.timers.tick(5_100);
  assert.deepEqual((await room.call('/api/inbox')).data.items, []);

  const undone = await room.call('/api/room-inbox/undo', { token: done.data.undoToken });
  assert.equal(undone.status, 200);
  assert.deepEqual((await room.call('/api/inbox')).data.items.map(({ kind }) => kind), ['message']);
});

test('the act route refuses unknown ids, actions not offered, bad bodies and non-loopback callers', async (t) => {
  const room = await start(t);
  assert.equal((await room.act({ id: 'message:grok:nope', action: 'skip' })).status, 404);
  assert.equal((await room.act({ id: 'board-ask:ask-1', action: 'approve', choice: 'yes' })).status, 409);
  assert.equal((await room.act({ id: 'board-ask:ask-1', action: 'nudge' })).status, 409);
  assert.equal((await room.act({ id: 'board-ask:ask-1', action: 'open' })).status, 400);
  for (const body of [{}, { id: 'board-ask:ask-1' }, { id: 'board-ask:ask-1', action: 'wave' }, { id: 7, action: 'skip' },
    { id: 'board-ask:ask-1', action: 'skip', text: 3 }]) {
    assert.equal((await room.act(body)).status, 400, JSON.stringify(body));
  }
  const raw = (headers) => new Promise((resolve, reject) => {
    const req = http.request({
      host: HOST, port: room.port, method: 'POST', path: '/api/inbox/act', setHost: false,
      headers: { host: `127.0.0.1:${room.port}`, 'content-type': 'application/json', ...headers },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(JSON.stringify({ id: 'board-ask:ask-1', action: 'skip' }));
  });
  assert.equal(await raw({ host: `evil.example:${room.port}` }), 403);
  assert.equal(await raw({ origin: 'http://evil.example' }), 403);
  assert.equal((await room.call('/api/inbox')).data.items.length, 1, 'refused skips change nothing');
});

test('waiting cap settings read and write the cap, and reject a bad cap', async (t) => {
  const room = await start(t);
  assert.deepEqual(await room.call('/api/inbox/settings'), { status: 200, data: { waitingCap: 2 } });
  assert.deepEqual(await room.call('/api/inbox/settings', { waitingCap: 3 }), { status: 200, data: { waitingCap: 3 } });
  assert.deepEqual(await room.call('/api/inbox/settings'), { status: 200, data: { waitingCap: 3 } });
  const bad = await room.call('/api/inbox/settings', { waitingCap: 0 });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /whole number from 1 to 10/);
});

test('the list uses capLine once waiting items overflow the cap', async (t) => {
  const room = await start(t, async () => status([]));
  const first = await room.card('First ask?');
  const second = await room.card('Second ask?');
  const third = await room.card('Third ask?');
  const { status: code, data } = await room.call('/api/inbox');
  assert.equal(code, 200);
  assert.equal(data.cap, 2);
  assert.equal(data.waitingCount, 3);
  assert.deepEqual(data.items.map((item) => item.id), [`decision:${second.id}`, `decision:${first.id}`]);
  assert.deepEqual(data.queued.map((item) => item.id), [`decision:${third.id}`]);
  assert.equal(data.line, '2 seats are waiting on you. 1 more is queued behind your cap of 2.');
});
