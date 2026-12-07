import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from '../src/server.js';
import { BANNER } from '../src/coordinator/decision-cards.js';
import { SITTING_BANNER, paintSittingCards, sittingCardReady } from '../src/ui/sitting-card.js';
import { installDom } from './helpers.js';

async function start(dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-sitting-'))) {
  const server = createServer({ dataDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (url, body, method) => {
    const r = await fetch(base + url, body === undefined
      ? { method: method ?? 'GET' }
      : { method: method ?? 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };
  return { dataDir, base, call, stop, server };
}

function project(name) {
  return { kind: 'new', name };
}

async function chat(room, agent, name) {
  const made = await room.call('/api/chats', { agent, project: project(name) });
  assert.equal(made.status, 201);
  return made.data;
}

function stored(room) {
  return JSON.parse(fs.readFileSync(path.join(room.dataDir, 'coordinator.json'), 'utf8'));
}

function readyCard(over = {}) {
  return {
    id: 'card-1',
    kind: 'yesno',
    prompt: 'Keep the smaller layout?',
    options: ['yes', 'no'],
    addressedTo: 'warren',
    from: 'claude',
    status: 'open',
    answer: null,
    sittingId: 'sit-1',
    grantsGate: false,
    gates: { spend: false, contact: false, share: false },
    banner: SITTING_BANNER,
    deckUrl: 'https://deck.example/needs',
    ...over,
  };
}

test('the sitting banner is the room banner, and a card that is not a plain yes/no is not answerable', () => {
  assert.equal(SITTING_BANNER, BANNER);
  const sitting = 'sit-1';
  assert.equal(sittingCardReady(readyCard(), sitting), true);
  for (const over of [
    { grantsGate: true },
    { gates: { spend: true, contact: false, share: false } },
    { kind: 'approval' },
    { kind: 'choice', options: ['keep', 'drop'] },
    { sittingId: 'other' },
    { addressedTo: 'claude' },
    { banner: 'Approve the spend' },
    { options: ['approve', 'deny'] },
    { status: 'answered', answer: 'approved' },
  ]) {
    assert.equal(sittingCardReady(readyCard(over), sitting), false, JSON.stringify(over));
  }
});

test('a yes/no in the current sitting is answered there, unblocks the asker, and does not spend or approve', { timeout: 10000 }, async () => {
  const room = await start();
  try {
    const mine = await chat(room, 'claude', 'current');
    const other = await chat(room, 'gpt', 'other');
    const beforeBudget = await room.call('/api/coordinator/budget');
    const beforeChat = await room.call(`/api/chats/${mine.id}`);

    const sneaky = await room.call('/api/coordinator/cards', { kind: 'yesno', prompt: 'Ship it?', sittingId: mine.id, grantsGate: true });
    assert.equal(sneaky.status, 400);
    assert.equal(sneaky.data.error, 'a card cannot grant a gate');

    for (const body of [
      { prompt: 'Approve it?', kind: 'approval' },
      { prompt: 'Pay?', grantsGate: true },
      { prompt: 'Spend?', spend: true },
      { prompt: 'Merge?', gate: 'merge' },
      { prompt: 'Go?', from: 'gpt' },
    ]) {
      const refused = await room.call(`/api/chats/${mine.id}/cards`, body);
      assert.equal(refused.status, 400, JSON.stringify(body));
    }
    assert.deepEqual((await room.call(`/api/chats/${mine.id}/cards`)).data, { cards: [] });

    const plain = await room.call(`/api/chats/${mine.id}/cards`, { prompt: 'Keep the smaller layout?' });
    assert.equal(plain.status, 201);
    assert.equal(plain.data.kind, 'yesno');
    assert.equal(plain.data.sittingId, mine.id);
    assert.equal(plain.data.from, 'claude');
    assert.equal(plain.data.addressedTo, 'warren');
    assert.deepEqual(plain.data.options, ['yes', 'no']);
    assert.equal(plain.data.banner, BANNER);
    assert.equal(plain.data.grantsGate, false);
    assert.deepEqual(plain.data.gates, { spend: false, contact: false, share: false });

    const spend = await room.call(`/api/chats/${mine.id}/cards`, { prompt: 'Spend the budget and approve the merge?' });
    assert.equal(spend.status, 201);
    assert.ok(spend.data.gateFlags.includes('spend'));
    assert.ok(spend.data.gateFlags.includes('approval'));
    assert.ok(spend.data.gateFlags.includes('merge'));
    assert.equal(spend.data.banner, BANNER);
    assert.equal(spend.data.grantsGate, false);

    const listed = await room.call(`/api/chats/${mine.id}/cards`);
    assert.deepEqual(listed.data.cards.map((card) => card.id), [spend.data.id, plain.data.id]);
    assert.deepEqual((await room.call(`/api/chats/${other.id}/cards`)).data.cards, []);

    room.server.coord.openCard(
      { kind: 'choice', prompt: 'Which layout?', options: ['overlay', 'list'] },
      { sittingId: mine.id },
    );
    const onlyYesNo = await room.call(`/api/chats/${mine.id}/cards`);
    assert.equal(onlyYesNo.data.cards.every((card) => card.kind === 'yesno'), true);
    assert.equal(onlyYesNo.data.cards.length, 2);

    const loose = await room.call('/api/coordinator/cards', { kind: 'yesno', prompt: 'Outside the sitting?' });
    assert.equal(loose.status, 201);
    assert.equal(loose.data.sittingId, null);
    assert.equal((await room.call(`/api/chats/${mine.id}/cards/${loose.data.id}/answer`, { choice: 'yes' })).status, 404);

    const task = await room.call('/api/coordinator/tasks', { title: 'Keep going', grade: 'A', effort: 'low' });
    const held = await room.call(`/api/coordinator/tasks/${task.data.id}/claim`, { agent: 'claude' });
    assert.equal(held.status, 200);
    const blocked = await room.call(`/api/coordinator/tasks/${task.data.id}/block`, {
      token: held.data.claim.token,
      cardId: plain.data.id,
    });
    assert.equal(blocked.status, 200);
    assert.equal(blocked.data.task.status, 'blocked');

    const waiting = room.call(`/api/coordinator/cards/${plain.data.id}/wait?timeoutMs=5000`);
    const outside = [];
    const real = globalThis.fetch;
    globalThis.fetch = (url, opts = {}) => {
      if (!String(url).startsWith(room.base)) outside.push({ url: String(url), method: (opts.method ?? 'GET').toUpperCase() });
      return real(url, opts);
    };
    const clients = [http, https].flatMap((mod) => ['request', 'get'].map((name) => [mod, name, mod[name]]));
    for (const [mod, name, fn] of clients) {
      mod[name] = (...args) => {
        outside.push({ url: String(args[0]), method: name === 'get' ? 'GET' : 'POST' });
        return fn.apply(mod, args);
      };
    }
    syncBuiltinESMExports();
    let answered;
    try {
      const wrong = await room.call(`/api/chats/${other.id}/cards/${plain.data.id}/answer`, { choice: 'yes' });
      assert.equal(wrong.status, 404);
      const forged = await room.call(`/api/chats/${mine.id}/cards/${plain.data.id}/answer`, { choice: 'yes', by: 'claude', grantsGate: true });
      assert.equal(forged.status, 400);
      assert.equal(forged.data.error, 'a card cannot grant a gate');
      const notAChoice = await room.call(`/api/chats/${mine.id}/cards/${plain.data.id}/answer`, { choice: 'approve' });
      assert.equal(notAChoice.status, 400);
      answered = await room.call(`/api/chats/${mine.id}/cards/${plain.data.id}/answer`, { choice: 'yes' });
    } finally {
      globalThis.fetch = real;
      for (const [mod, name, fn] of clients) mod[name] = fn;
      syncBuiltinESMExports();
    }
    assert.deepEqual(outside, []);
    assert.equal(answered.status, 200);
    assert.equal(answered.data.card.answer, 'yes');
    assert.equal(answered.data.card.answeredBy, 'warren');
    assert.equal(answered.data.card.grantsGate, false);
    assert.deepEqual(answered.data.card.gates, { spend: false, contact: false, share: false });
    assert.equal(answered.data.card.banner, BANNER);
    assert.equal(answered.data.unblocked.length, 1);
    assert.equal(answered.data.unblocked[0].id, task.data.id);
    assert.equal(answered.data.unblocked[0].status, 'ready');
    assert.equal(answered.data.unblocked[0].blockedOn, null);

    const woke = await waiting;
    assert.equal(woke.data.answered, true);
    assert.equal(woke.data.card.answer, 'yes');
    assert.equal((await room.call(`/api/coordinator/tasks/${task.data.id}`)).data.status, 'ready');

    const again = await room.call(`/api/chats/${mine.id}/cards/${plain.data.id}/answer`, { choice: 'yes' });
    assert.equal(again.status, 200);
    assert.equal(again.data.repeat, true);
    assert.equal(again.data.card.answeredAt, answered.data.card.answeredAt);
    const flipped = await room.call(`/api/chats/${mine.id}/cards/${plain.data.id}/answer`, { choice: 'no' });
    assert.equal(flipped.status, 409);
    assert.equal(flipped.data.answer, 'yes');

    const spent = await room.call(`/api/chats/${mine.id}/cards/${spend.data.id}/answer`, { choice: 'no' });
    assert.equal(spent.status, 200);
    assert.equal(spent.data.card.answer, 'no');
    assert.equal(spent.data.card.grantsGate, false);
    assert.deepEqual(spent.data.card.gates, { spend: false, contact: false, share: false });

    assert.deepEqual((await room.call('/api/coordinator/gates')).data, { spend: false, contact: false, share: false });
    assert.deepEqual((await room.call('/api/coordinator/budget')).data, beforeBudget.data);
    assert.deepEqual((await room.call(`/api/chats/${mine.id}`)).data.messages, beforeChat.data.messages);
    assert.deepEqual(beforeChat.data.messages, []);
    const inboxFile = path.join(room.dataDir, 'inbox.json');
    if (fs.existsSync(inboxFile)) {
      const inboxText = fs.readFileSync(inboxFile, 'utf8');
      assert.equal(inboxText.includes('Keep the smaller layout'), false);
      assert.equal(inboxText.includes('Spend the budget'), false);
    }

    const file = stored(room);
    assert.equal(file.cards[plain.data.id].answer, 'yes');
    assert.equal(file.cards[plain.data.id].sittingId, mine.id);
    assert.equal(file.cards[plain.data.id].grantsGate, false);
    assert.equal(file.cards[spend.data.id].answer, 'no');
    assert.equal(file.cards[spend.data.id].grantsGate, false);
    assert.deepEqual(file.gates, { spend: false, contact: false, share: false });
    assert.equal(file.settings.budgetEnabled, false);
    assert.deepEqual(file.summaries, []);

    const archived = await fetch(`${room.base}/api/chats/${mine.id}/archive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(archived.status, 200);
    const closed = await room.call(`/api/chats/${mine.id}/cards`, { prompt: 'Still open?' });
    assert.equal(closed.status, 409);
    assert.equal((await room.call(`/api/chats/${mine.id}/cards/${spend.data.id}/answer`, { choice: 'yes' })).status, 409);
    assert.equal(stored(room).cards[spend.data.id].answer, 'no');
  } finally {
    await room.stop();
  }

  const again = await start(room.dataDir);
  try {
    const [card] = (await again.call('/api/coordinator/cards')).data.filter((item) => item.answer === 'yes');
    assert.equal(card.status, 'answered');
    assert.equal(card.sittingId !== null, true);
    assert.equal(card.grantsGate, false);
  } finally {
    await again.stop();
  }
});

test('the open sitting paints Yes and No, and refuses anything that is not that card', async (t) => {
  const dom = installDom(t);
  const root = dom.add('div', 'sitting-cards');
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetched = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (...args) => {
    fetched.push(args[0]);
    return realFetch(...args);
  };
  t.after(() => { globalThis.fetch = realFetch; });

  paintSittingCards(root, {
    sittingId: 'sit-1',
    cards: [
      readyCard({ prompt: 'Approve the merge and spend the budget?' }),
      readyCard({ id: 'other', sittingId: 'sit-2', prompt: 'Ignore me' }),
      readyCard({ id: 'grant', grantsGate: true, prompt: 'Grant the spend' }),
      readyCard({ id: 'done', status: 'answered', answer: 'no' }),
    ],
    onAnswer: async (card, choice) => {
      calls.push({ id: card.id, choice });
      await gate;
    },
  });

  assert.deepEqual(fetched, []);
  const articles = [...root.querySelectorAll('article')];
  assert.equal(articles.length, 4);
  const open = articles[0];
  assert.equal(open.querySelector('h3').textContent, 'Approve the merge and spend the budget?');
  assert.match(open.textContent, /Not an approval: approvals happen in the Deck or with Warren directly/);
  assert.equal(open.querySelector('a').getAttribute('href'), 'https://deck.example/needs');
  assert.equal(open.querySelector('a').textContent, 'Open the Deck');
  assert.deepEqual([...open.querySelectorAll('button')].map((button) => button.textContent), ['Yes', 'No']);
  assert.equal([...open.querySelectorAll('button')].some((button) => /approv|spend|pay|merge/i.test(button.textContent)), false);
  assert.match(open.textContent, /Does not grant a gate/);
  assert.match(articles[1].textContent, /not a yes or no/);
  assert.equal(articles[1].querySelector('button'), null);
  assert.equal(articles[2].querySelector('button'), null);
  assert.match(articles[3].textContent, /Answered: no\. Does not grant a gate\./);
  assert.equal(articles[3].querySelector('button'), null);

  const [yes, no] = [...open.querySelectorAll('button')];
  const first = yes.onclick();
  const second = no.onclick();
  assert.deepEqual(calls, [{ id: 'card-1', choice: 'yes' }]);
  release();
  await first;
  await second;
  assert.deepEqual(calls, [{ id: 'card-1', choice: 'yes' }]);

  paintSittingCards(root, {
    sittingId: 'sit-1',
    cards: [readyCard({ deckUrl: 'javascript:alert(1)', status: 'answered', answer: 'yes' })],
    onAnswer: () => { throw new Error('should not answer'); },
  });
  const done = root.querySelector('article');
  assert.equal(done.querySelector('a'), null);
  assert.match(done.textContent, /Answered: yes\. Does not grant a gate\./);
  assert.equal(done.querySelector('button'), null);
  assert.doesNotMatch(done.textContent, /javascript:/);

  let failed = false;
  paintSittingCards(root, {
    sittingId: 'sit-1',
    cards: [readyCard()],
    onAnswer: () => { failed = true; throw new Error('the room server is not answering'); },
  });
  await root.querySelector('button').onclick();
  assert.equal(failed, true);
  assert.match(root.textContent, /the room server is not answering/);
  assert.equal(root.querySelector('button').disabled, false);
});

test('the thread page serves the sitting card', async () => {
  const room = await start();
  try {
    const page = await (await fetch(`${room.base}/`)).text();
    const app = await (await fetch(`${room.base}/ui/app.js`)).text();
    const card = await (await fetch(`${room.base}/ui/sitting-card.js`)).text();
    assert.match(page, /id="sitting-cards"/);
    assert.match(app, /paintSittingCards/);
    assert.match(app, /body: \{ choice \}/);
    assert.match(card, /Not an approval/);
    assert.doesNotMatch(card, /grantsGate:\s*true/);
    const missing = await room.call('/api/chats/missing/cards');
    assert.equal(missing.status, 404);
    const method = await room.call('/api/chats/missing/cards/nope/answer', undefined, 'GET');
    assert.equal(method.status, 405);
  } finally {
    await room.stop();
  }
});
