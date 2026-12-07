// The approval (yes/no) card statechart, docs/statecharts/approval-card.md, held as tests.
// The rule from Warren: a room post must never kill a pending card. Nothing but Warren's own
// answer may move a card out of `open`, and once answered it never changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { closeInbox, openInbox } from '../src/inbox/inbox.js';
import { SITTING_BANNER, paintSittingCards } from '../src/ui/sitting-card.js';
import { installDom } from './helpers.js';

// --- UI: the painted card -------------------------------------------------

function sittingCard(id, over = {}) {
  return {
    id, kind: 'yesno', prompt: `Keep ${id}?`, options: ['yes', 'no'], addressedTo: 'warren', status: 'open',
    answer: null, sittingId: 'sit', grantsGate: false, gates: { spend: false, contact: false, share: false },
    banner: SITTING_BANNER, ...over,
  };
}

// helpers.js says every node is connected; here a node is connected only while it hangs off <body>.
function dom(t) {
  const { add, body } = installDom(t);
  const proto = Object.getPrototypeOf(body);
  const original = Object.getOwnPropertyDescriptor(proto, 'isConnected');
  Object.defineProperty(proto, 'isConnected', {
    configurable: true,
    get() { for (let n = this; n; n = n.parentNode) if (n === body) return true; return false; },
  });
  t.after(() => Object.defineProperty(proto, 'isConnected', original));
  return add('div');
}

const article = (root, id) => root.children.find((node) => node.dataset.card === id);
const yes = (root, id) => article(root, id).querySelector('button').onclick();

test('answering a card repaints the sitting, and the next card is still answerable', async (t) => {
  const root = dom(t);
  const answered = [];
  let cards = [sittingCard('a'), sittingCard('b')];
  // What app.js does: record the pick, then repaint from the server.
  const onAnswer = async (card, choice) => {
    answered.push([card.id, choice]);
    cards = cards.map((c) => (c.id === card.id ? { ...c, status: 'answered', answer: choice } : c));
    paintSittingCards(root, { sittingId: 'sit', cards, onAnswer });
  };
  paintSittingCards(root, { sittingId: 'sit', cards, onAnswer });
  await yes(root, 'a');
  await yes(root, 'b');
  assert.deepEqual(answered, [['a', 'yes'], ['b', 'yes']], 'the second card was silently dead');
  assert.equal(root.dataset.busy, '');
});

test('a room event that repaints mid-answer neither kills the pending card nor lets a second answer race it', async (t) => {
  const root = dom(t);
  const answered = [];
  let release;
  const onAnswer = (card, choice) => {
    answered.push([card.id, choice]);
    // Only the first answer is held in flight; later ones settle at once.
    return answered.length === 1 ? new Promise((resolve) => { release = resolve; }) : Promise.resolve();
  };
  paintSittingCards(root, { sittingId: 'sit', cards: [sittingCard('a')], onAnswer });
  const pending = yes(root, 'a');
  // A room post lands: the card event repaints the sitting with a new card on top.
  paintSittingCards(root, { sittingId: 'sit', cards: [sittingCard('b'), sittingCard('a')], onAnswer });
  assert.ok(article(root, 'a'), 'the pending card is still painted');
  await yes(root, 'b'); // while a is in flight: refused, not queued
  assert.deepEqual(answered, [['a', 'yes']]);
  release();
  await pending;
  await yes(root, 'b');
  assert.deepEqual(answered, [['a', 'yes'], ['b', 'yes']]);
});

test('a failed answer after a repaint also releases the sitting', async (t) => {
  const root = dom(t);
  let calls = 0;
  const onAnswer = async () => {
    calls += 1;
    paintSittingCards(root, { sittingId: 'sit', cards: [sittingCard('a')], onAnswer });
    if (calls === 1) throw new Error('offline');
  };
  paintSittingCards(root, { sittingId: 'sit', cards: [sittingCard('a')], onAnswer });
  await yes(root, 'a');
  await yes(root, 'a');
  assert.equal(calls, 2, 'a retry after a failure must reach the server');
});

// --- Server: the stored card ----------------------------------------------

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

async function start(dataDir) {
  const boardClient = { origin: null, getJson: async () => { throw new Error('no Board in tests'); } };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }), boardClient });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  return {
    server,
    async call(url, body) {
      const res = await fetch(base + url, body === undefined ? {} : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    },
    stop: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

test('no room activity moves an open card; only Warren\'s answer does, once', { timeout: 60_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-card-'));
  let room = await start(dir);
  t.after(async () => {
    await room.stop();
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const made = await room.call('/api/chats', { agent: 'claude', project: { kind: 'new', name: 'Sitting' } });
  assert.equal(made.status, 201);
  const sit = made.data.id;
  const other = (await room.call('/api/chats', { agent: 'grok', project: { kind: 'new', name: 'Elsewhere' } })).data.id;
  const opened = await room.call(`/api/chats/${sit}/cards`, { prompt: 'Keep the smaller layout?' });
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  const card = opened.data.id;

  const stillOpen = async (where) => {
    const stored = await room.call(`/api/coordinator/cards/${card}`);
    assert.equal(stored.data.status, 'open', `${where}: coordinator`);
    const listed = await room.call(`/api/chats/${sit}/cards`);
    assert.equal(listed.status, 200, `${where}: sitting list`);
    assert.equal(listed.data.cards.find((c) => c.id === card)?.status, 'open', `${where}: sitting list`);
    const inbox = (await room.call('/api/inbox')).data;
    const rows = [...inbox.items, ...inbox.queued];
    assert.ok(rows.some((row) => row.id === `decision:${card}`), `${where}: the inbox still waits on the card`);
  };

  // Everything a room does around a pending card, in a seeded random order.
  let skipToken = null;
  const activity = {
    'agent posts to the room': () => room.server.inbox.enqueue(pick(['grok', 'gpt', 'claude']), { text: 'Done with the layout', threadId: sit }),
    'a wake is queued': () => openInbox(dir).enqueue({ id: `d-${Math.floor(rand() * 1e9)}`, agentId: 'gpt', text: 'Wake', meta: { chatId: sit } }),
    'another card in the sitting': () => room.call(`/api/chats/${sit}/cards`, { prompt: 'And the colours?' }),
    'a room card for someone else': () => room.call('/api/coordinator/cards', { kind: 'yesno', prompt: 'For Dot', addressedTo: 'gpt' }),
    'Warren answers a different card': async () => {
      const others = (await room.call(`/api/chats/${sit}/cards`)).data.cards.filter((c) => c.id !== card && c.status === 'open');
      if (others.length) await room.call(`/api/chats/${sit}/cards/${others[0].id}/answer`, { choice: 'no' });
    },
    'Warren skips a room message': async () => {
      const row = (await room.call('/api/room-inbox')).data.items.find((item) => item.kind === 'message');
      if (row) skipToken = (await room.call('/api/room-inbox/done', { id: row.id })).data.undoToken;
    },
    'Warren undoes the skip': async () => { if (skipToken) await room.call('/api/room-inbox/undo', { token: skipToken }); skipToken = null; },
    'kill switch on and off': async () => {
      await room.call('/api/coordinator/kill', { on: true });
      await room.call('/api/coordinator/kill', { on: false });
    },
    'another thread archived and restored': async () => {
      await room.call(`/api/chats/${other}/archive`, {});
      await room.call(`/api/chats/${other}/restore`, {});
    },
    'the room restarts': async () => { await room.stop(); room = await start(dir); },
  };
  const rand = rng(263);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const names = Object.keys(activity);
  for (let step = 0; step < 40; step += 1) {
    const name = step < names.length ? names[step] : pick(names);
    await activity[name]();
    await stillOpen(`step ${step}: ${name}`);
  }

  // Illegal: an agent cannot answer for Warren, and an archived sitting takes no answer.
  assert.equal((await room.call(`/api/coordinator/cards/${card}/answer`, { by: 'claude', choice: 'yes' })).status, 403);
  assert.equal((await room.call(`/api/chats/${sit}/archive`, {})).status, 200);
  assert.equal((await room.call(`/api/chats/${sit}/cards/${card}/answer`, { choice: 'yes' })).status, 409);
  assert.equal((await room.call(`/api/coordinator/cards/${card}`)).data.status, 'open', 'archiving the sitting does not close the card');
  assert.equal((await room.call(`/api/chats/${sit}/restore`, {})).status, 200);
  await stillOpen('after restore');

  // The one legal exit: Warren answers. Then the card is terminal.
  const answer = await room.call(`/api/chats/${sit}/cards/${card}/answer`, { choice: 'yes' });
  assert.equal(answer.status, 200);
  assert.equal(answer.data.card.status, 'answered');
  const again = await room.call(`/api/chats/${sit}/cards/${card}/answer`, { choice: 'yes' });
  assert.equal(again.data.repeat, true, 'the same pick again is a harmless repeat');
  assert.equal((await room.call(`/api/chats/${sit}/cards/${card}/answer`, { choice: 'no' })).status, 409, 'a different pick never overwrites');
  for (const name of names) {
    await activity[name]();
    const stored = (await room.call(`/api/coordinator/cards/${card}`)).data;
    assert.deepEqual([stored.status, stored.answer], ['answered', 'yes'], `after answer: ${name}`);
  }
  const inbox = (await room.call('/api/inbox')).data;
  assert.ok(![...inbox.items, ...inbox.queued].some((row) => row.id === `decision:${card}`), 'an answered card no longer waits');
});
