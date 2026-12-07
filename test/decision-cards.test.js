import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { Coordinator } from '../src/coordinator/coordinator.js';
import { BANNER, DECK_URL, gateFlags, waitForAnswer } from '../src/coordinator/decision-cards.js';

async function start(dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-cards-'))) {
  const server = createServer({ dataDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (url, body) => {
    const r = await fetch(base + url, body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };
  return { dataDir, base, call, stop };
}

function durableRoom(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-card-write-'));
  const file = path.join(dataDir, 'coordinator.json');
  const coord = new Coordinator({ dataDir, registry: loadRegistry({ dataDir }) });
  t.after(() => { coord.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return {
    coord,
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    reopen() {
      const reopened = new Coordinator({ dataDir, registry: loadRegistry({ dataDir }) });
      t.after(() => reopened.close());
      return reopened;
    },
    failWrite(action) {
      const temporary = `${file}.${process.pid}.tmp`;
      fs.mkdirSync(temporary);
      try { assert.throws(action, { code: 'EISDIR' }); }
      finally { fs.rmdirSync(temporary); }
    },
    task: (options = {}) => coord.createTask({ title: 'Build the lane', grade: 'A', effort: 'low', ...options }),
  };
}

test('a failed card answer stays open and the same choice saves before publishing events', (t) => {
  const { coord, read, reopen, failWrite, task } = durableRoom(t);
  const card = coord.openCard({ kind: 'choice', prompt: 'Which layout first?', options: ['overlay', 'coordinator'] });
  const work = task();
  const other = task();
  for (const item of [work, other]) {
    const { token } = coord.claim(item.id, { agent: 'claude' });
    coord.block(item.id, { token, cardId: card.id });
  }
  const blocked = coord.listTasks();
  const deliveries = [];
  coord.subs.add((event) => deliveries.push({ event, saved: read() }));
  const answer = () => coord.answerCard(card.id, { by: 'warren', choice: 'overlay' });

  failWrite(answer);
  const afterFailure = { card: coord.getCard(card.id), tasks: coord.listTasks() };
  assert.deepEqual(deliveries, []);
  const retry = answer();
  const reopened = reopen();
  assert.equal(reopened.getCard(card.id).answer, 'overlay');
  assert.deepEqual(afterFailure, { card, tasks: blocked });
  assert.equal(retry.repeat, undefined);
  assert.deepEqual(reopened.listTasks().map(({ status, blockedOn }) => [status, blockedOn]), [['ready', null], ['ready', null]]);
  assert.deepEqual(deliveries.map(({ event }) => event.type), [
    'card.answered', 'task.unblocked', 'task.ready', 'task.unblocked', 'task.ready',
  ]);
  for (const { saved } of deliveries) {
    assert.equal(saved.cards[card.id].answer, 'overlay');
    assert.equal(saved.tasks[work.id].status, 'ready');
    assert.equal(saved.tasks[other.id].status, 'ready');
  }
  assert.equal(answer().repeat, true);
  assert.equal(deliveries.length, 5);
});

test('a failed completion retains the claim and commits dependent tasks only on retry', (t) => {
  const { coord, read, reopen, failWrite, task } = durableRoom(t);
  const work = task();
  const dependent = task({ needs: [work.id] });
  const { token } = coord.claim(work.id, { agent: 'claude' });
  const events = [];
  coord.subs.add(({ type }) => events.push(type));
  const complete = () => coord.complete(work.id, { token, result: 'Built' });

  failWrite(complete);
  assert.deepEqual(events, []);
  assert.equal(coord.getTask(work.id).status, 'claimed');
  assert.equal(coord.getTask(dependent.id).status, 'waiting');
  assert.deepEqual(complete().ready, [dependent.id]);
  assert.equal(read().tasks[work.id].result, 'Built');
  assert.equal(reopen().getTask(dependent.id).status, 'ready');
  assert.deepEqual(events, ['task.done', 'task.ready']);
});

test('failed kill-switch writes leave claims and notes intact and can be retried in either direction', (t) => {
  const { coord, reopen, failWrite, task } = durableRoom(t);
  const work = task();
  coord.claim(work.id, { agent: 'claude' });
  const events = [];
  coord.subs.add(({ type }) => events.push(type));
  const kill = () => coord.setKilled({ on: true });
  const resume = () => coord.setKilled({ on: false });

  failWrite(kill);
  assert.equal(coord.room().killed, false);
  assert.equal(coord.room().notes.length, 0);
  assert.equal(coord.listClaims().claims[0].taskId, work.id);
  assert.deepEqual(events, []);
  assert.deepEqual(kill().stopped, [work.id]);
  assert.equal(reopen().getTask(work.id).status, 'stopped');
  assert.deepEqual(events, ['room.note', 'task.stopped', 'room.killed']);

  failWrite(resume);
  assert.equal(coord.room().killed, true);
  assert.equal(coord.room().notes.length, 1);
  assert.equal(coord.getTask(work.id).status, 'stopped');
  assert.equal(events.length, 3);
  resume();
  const reopened = reopen();
  assert.equal(reopened.room().killed, false);
  assert.equal(reopened.room().notes.length, 2);
  assert.equal(reopened.getTask(work.id).status, 'ready');
  assert.deepEqual(events.slice(3), ['room.note', 'task.unblocked', 'task.ready', 'room.killed']);
});

test('failed budget writes leave the previous cap and do not consume tokens or publish events', (t) => {
  const { coord, reopen, failWrite } = durableRoom(t);
  coord.setBudget({ enabled: true, caps: { claude: { tokens: 20 } } });
  const events = [];
  coord.subs.add(({ type }) => events.push(type));
  const change = () => coord.setBudget({ enabled: true, caps: { claude: { tokens: 10 } } });
  const record = () => coord.addSummary({ worker: 'claude', tool: 'room', tokens: 10 });

  failWrite(change);
  assert.equal(coord.budget().caps.claude.tokens, 20);
  assert.deepEqual(events, []);
  change();
  failWrite(record);
  assert.deepEqual(coord.budget().summaries, []);
  assert.deepEqual(events, ['budget.updated']);
  const summary = record();
  assert.deepEqual(reopen().budget(), { enabled: true, caps: { claude: { tokens: 10 } }, summaries: [summary] });
  assert.deepEqual(events, ['budget.updated', 'budget.summary']);
});

test('an agent posts a card, waits, and Warren\'s pick unblocks it and is stored in the room data dir', { timeout: 10000 }, async () => {
  const room = await start();
  try {
    const card = await room.call('/api/coordinator/cards', {
      kind: 'choice', prompt: 'Which layout first?', options: ['overlay', 'coordinator'], from: 'claude',
    });
    assert.equal(card.status, 201);
    assert.equal(card.data.from, 'claude');
    assert.equal(card.data.banner, null);

    const work = (await room.call('/api/coordinator/tasks', { title: 'build it', agent: 'claude', grade: 'S', effort: 'medium' })).data;
    const held = await room.call(`/api/coordinator/tasks/${work.id}/claim`, { agent: 'claude' });
    await room.call(`/api/coordinator/tasks/${work.id}/block`, { token: held.data.token, cardId: card.data.id });

    let settled = false;
    const waiting = room.call(`/api/coordinator/cards/${card.data.id}/wait?timeoutMs=5000`).then((res) => { settled = true; return res; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(settled, false, 'the wait holds until Warren answers');

    const answered = await room.call(`/api/coordinator/cards/${card.data.id}/answer`, { by: 'warren', choice: 'overlay' });
    assert.equal(answered.status, 200);
    const woke = await waiting;
    assert.equal(woke.status, 200);
    assert.equal(woke.data.answered, true);
    assert.equal(woke.data.card.answer, 'overlay');
    assert.equal(woke.data.card.answeredBy, 'warren');
    assert.equal((await room.call(`/api/coordinator/tasks/${work.id}`)).data.status, 'ready');

    const stored = JSON.parse(fs.readFileSync(path.join(room.dataDir, 'coordinator.json'), 'utf8'));
    assert.equal(stored.cards[card.data.id].answer, 'overlay');

    // A wait after the answer returns at once.
    const late = await room.call(`/api/coordinator/cards/${card.data.id}/wait`);
    assert.equal(late.data.card.answer, 'overlay');
  } finally {
    await room.stop();
  }
  const again = await start(room.dataDir);
  try {
    const [card] = (await again.call('/api/coordinator/cards')).data;
    assert.equal(card.status, 'answered');
    assert.equal(card.answer, 'overlay');
  } finally {
    await again.stop();
  }
});

test('a wait times out with the card still open', { timeout: 5000 }, async () => {
  const room = await start();
  try {
    const card = await room.call('/api/coordinator/cards', { kind: 'yesno', prompt: 'Rename the lane?' });
    const res = await room.call(`/api/coordinator/cards/${card.data.id}/wait?timeoutMs=50`);
    assert.equal(res.data.timedOut, true);
    assert.equal(res.data.card.status, 'open');
    assert.equal((await room.call(`/api/coordinator/cards/${card.data.id}/wait?timeoutMs=999999`)).status, 400);
    assert.equal((await room.call('/api/coordinator/cards/nope/wait')).status, 404);
  } finally {
    await room.stop();
  }
});

test('a card that tries to grant a gate is refused or flagged, and never grants one', async () => {
  const room = await start();
  try {
    for (const body of [
      { kind: 'yesno', prompt: 'Merge it?', gate: 'merge' },
      { kind: 'approval', prompt: 'Merge it?' },
      { kind: 'spend', prompt: 'Buy the seat?' },
    ]) {
      const res = await room.call('/api/coordinator/cards', body);
      assert.equal(res.status, 400);
      assert.equal(res.data.error, 'a card cannot grant a gate');
    }
    assert.equal((await room.call('/api/coordinator/cards')).data.length, 0);

    const card = await room.call('/api/coordinator/cards', { kind: 'yesno', prompt: 'Merge PR #12 and pay for the plan?' });
    assert.equal(card.status, 201);
    assert.deepEqual(card.data.gateFlags, ['spend', 'merge']);
    assert.equal(card.data.banner, BANNER);
    assert.equal(card.data.banner, 'Not an approval: approvals happen in the Deck or with Warren directly');
    assert.equal(card.data.deckUrl, DECK_URL);

    const yes = await room.call(`/api/coordinator/cards/${card.data.id}/answer`, { by: 'warren', choice: 'yes' });
    assert.equal(yes.data.card.answer, 'yes');
    assert.equal(yes.data.card.grantsGate, false);
    assert.deepEqual(yes.data.card.gates, { spend: false, contact: false, share: false });
    assert.deepEqual((await room.call('/api/coordinator/gates')).data, { spend: false, contact: false, share: false });

    assert.deepEqual(gateFlags('Email the vendor and share the token?'), ['contact', 'share']);
    assert.deepEqual(gateFlags('Edit AGENTS.md?'), ['rules']);
    assert.deepEqual(gateFlags('Which layout first?', ['overlay', 'coordinator']), []);
  } finally {
    await room.stop();
  }
});

test('answering twice is idempotent and only the addressee answers', async () => {
  const room = await start();
  try {
    const card = await room.call('/api/coordinator/cards', { kind: 'choice', prompt: 'Pick a name', options: ['a', 'b'], from: 'claude' });
    const id = card.data.id;
    assert.equal((await room.call(`/api/coordinator/cards/${id}/answer`, { by: 'claude', choice: 'a' })).status, 403);

    const first = await room.call(`/api/coordinator/cards/${id}/answer`, { by: 'warren', choice: 'a' });
    const second = await room.call(`/api/coordinator/cards/${id}/answer`, { by: 'warren', choice: 'a' });
    assert.equal(second.status, 200);
    assert.equal(second.data.repeat, true);
    assert.equal(second.data.card.answeredAt, first.data.card.answeredAt);

    const other = await room.call(`/api/coordinator/cards/${id}/answer`, { by: 'warren', choice: 'b' });
    assert.equal(other.status, 409);
    assert.equal(other.data.answer, 'a');
    assert.equal((await room.call(`/api/coordinator/cards/${id}`)).data.answer, 'a');
  } finally {
    await room.stop();
  }
});

test('the card, claim and inbox flows never call the Board or the Deck, and never with anything but GET', { timeout: 10000 }, async () => {
  const real = globalThis.fetch;
  const outside = [];
  const room = await start();
  globalThis.fetch = (url, opts = {}) => {
    if (!String(url).startsWith(room.base)) outside.push({ url: String(url), method: (opts.method ?? 'GET').toUpperCase() });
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
  try {
    const card = await room.call('/api/coordinator/cards', { kind: 'yesno', prompt: 'Approve the merge?', from: 'claude' });
    const wait = room.call(`/api/coordinator/cards/${card.data.id}/wait?timeoutMs=3000`);
    await room.call(`/api/coordinator/cards/${card.data.id}/answer`, { by: 'warren', choice: 'yes' });
    await wait;
    await room.call('/api/coordinator/state');
    const task = await room.call('/api/coordinator/tasks', { title: 'Local claim', grade: 'A', effort: 'low' });
    assert.equal(task.status, 201);
    const url = `/api/coordinator/tasks/${task.data.id}`;
    const held = await room.call(`${url}/claim`, { agent: 'claude' });
    assert.equal(held.status, 200);
    const { token } = held.data.claim;
    assert.equal((await room.call(`${url}/renew`, { token })).status, 200);
    assert.equal((await room.call('/api/coordinator/claims')).status, 200);
    assert.equal((await room.call(`${url}/release`, { token })).status, 200);
    const { data: inbox } = await room.call('/api/room-inbox');
    const { data: done } = await room.call('/api/room-inbox/done', { id: inbox.items[0].id });
    assert.equal((await room.call('/api/room-inbox/undo', { token: done.undoToken })).status, 200);
  } finally {
    globalThis.fetch = real;
    for (const [mod, name, fn] of clients) mod[name] = fn;
    syncBuiltinESMExports();
    await room.stop();
  }
  assert.ok(outside.every((req) => req.method === 'GET'), 'only GET may leave the room');
  assert.deepEqual(outside, [], 'card, claim and inbox actions stay on the room server');
});

test('closing the coordinator ends a pending wait at once and clears its timer', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-cards-close-'));
  const coord = new Coordinator({ dataDir, registry: loadRegistry({ dataDir }) });
  const card = coord.openCard({ kind: 'yesno', prompt: 'Rename the lane?' });
  const res = Object.assign(new EventEmitter(), {
    headersSent: false,
    writableEnded: false,
    writeHead(code) { this.code = code; this.headersSent = true; },
    end(body) { this.body = body; this.writableEnded = true; },
  });
  const waiting = waitForAnswer(coord, card.id, 120000, res);
  assert.equal(coord.waiters.size, 1);
  coord.close();
  assert.equal(await waiting, null);
  assert.equal(res.code, 503);
  assert.deepEqual(JSON.parse(res.body), { error: 'room closing' });
  assert.equal(coord.waiters.size, 0);
  assert.equal(coord.subs.size, 0);
});
