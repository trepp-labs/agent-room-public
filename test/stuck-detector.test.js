import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { closeInbox, openInbox } from '../src/inbox/inbox.js';
import { inboxItem } from '../src/inbox/item.js';
import * as stuck from '../src/inbox/sources/stuck.js';
import {
  DEAD_MS, NEVER_STARTED_MS, SLOW_MS, STUCK_MS, claimStale, classifySeats,
} from '../src/house/stuck.js';

const MINUTE = 60_000;
const NOW = Date.parse('2026-12-04T18:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const builder = { id: 'builder', name: 'Builder', presence: { status: 'online' } };
const away = { ...builder, presence: { status: 'away' } };

function claimed(quietMs, { id = 't1', title = 'wire inbox', leaseMs = 60 * MINUTE } = {}) {
  return {
    id, title, status: 'claimed', updatedAt: iso(NOW - quietMs),
    claim: { agent: 'builder', leasedUntil: iso(NOW - quietMs + leaseMs) },
  };
}

function one(input) {
  const seats = classifySeats({ agents: [builder], now: NOW, ...input });
  assert.equal(seats.length, 1);
  return seats[0];
}

test('a claim turns slow, then stuck, on its heartbeat', () => {
  assert.equal(one({ tasks: [claimed(SLOW_MS - 1)] }).state, 'ok');
  assert.deepEqual(one({ tasks: [claimed(SLOW_MS)] }), {
    agent: 'builder', state: 'slow', since: iso(NOW - SLOW_MS), taskId: 't1',
    reason: "Builder has been quiet on 'wire inbox' for 10 minutes.",
  });
  assert.equal(one({ tasks: [claimed(STUCK_MS - 1)] }).state, 'slow');
  assert.equal(one({ tasks: [claimed(STUCK_MS)] }).state, 'stuck');
  assert.equal(one({ tasks: [claimed(25 * MINUTE)] }).reason, "Builder has held 'wire inbox' for 25 minutes without a heartbeat.");
});

test('a lease that ran out while the task is still claimed is stuck', () => {
  assert.equal(one({ tasks: [claimed(MINUTE, { leaseMs: MINUTE + 1 })] }).state, 'ok');
  assert.deepEqual(one({ tasks: [claimed(MINUTE, { leaseMs: MINUTE })] }), {
    agent: 'builder', state: 'stuck', since: iso(NOW), taskId: 't1', reason: "Builder's lease on 'wire inbox' has run out.",
  });
});

test('a seat is dead only when every sign of life is old and presence is gone', () => {
  assert.equal(one({ agents: [away], tasks: [claimed(DEAD_MS - 1)] }).state, 'stuck');
  assert.deepEqual(one({ agents: [away], tasks: [claimed(DEAD_MS)] }), {
    agent: 'builder', state: 'dead', since: iso(NOW - DEAD_MS), taskId: 't1',
    reason: "Builder has shown no sign of life for 45 minutes and still holds 'wire inbox'.",
  });
  assert.equal(one({ tasks: [claimed(DEAD_MS)] }).state, 'stuck', 'an online seat is not dead');
  const answered = [{ agent: 'builder', at: iso(NOW - DEAD_MS), ackedAt: iso(NOW - DEAD_MS + 1) }];
  assert.equal(one({ agents: [away], tasks: [claimed(DEAD_MS)], mentions: answered }).state, 'stuck');
  const fresh = claimed(MINUTE, { id: 't2' });
  assert.equal(one({ agents: [away], tasks: [claimed(DEAD_MS), fresh] }).state, 'stuck', 'a fresh heartbeat on another claim');
});

test('a woken seat that never claimed or answered never started', () => {
  const wake = (ms) => [{ agent: 'builder', at: iso(NOW - ms) }];
  assert.equal(one({ deliveries: wake(NEVER_STARTED_MS - 1) }).state, 'ok');
  assert.deepEqual(one({ deliveries: wake(NEVER_STARTED_MS) }), {
    agent: 'builder', state: 'never-started', since: iso(NOW - NEVER_STARTED_MS), taskId: null,
    reason: 'Builder was woken 10 minutes ago and has not started.',
  });
  assert.equal(one({ mentions: wake(NEVER_STARTED_MS - 1) }).state, 'ok');
  assert.equal(one({ mentions: wake(NEVER_STARTED_MS) }).state, 'never-started');
  assert.equal(one({ mentions: [{ ...wake(NEVER_STARTED_MS)[0], ackedAt: iso(NOW) }] }).state, 'ok', 'an answered mention');
  assert.equal(one({ deliveries: wake(NEVER_STARTED_MS), tasks: [claimed(MINUTE)] }).state, 'ok', 'a seat on a claim started');
  assert.equal(one({ deliveries: [{ agent: 'other', at: iso(0) }] }).state, 'ok', 'another seat\'s wake');
});

test('one row per seat, and the worst claim wins', () => {
  const tasks = [claimed(SLOW_MS, { id: 'slow' }), claimed(STUCK_MS + MINUTE, { id: 'stuck' }), claimed(STUCK_MS, { id: 'newer' })];
  const seat = one({ tasks, deliveries: [{ agent: 'builder', at: iso(0) }] });
  assert.equal(seat.state, 'stuck');
  assert.equal(seat.taskId, 'stuck');
  const other = { id: 'scout', name: 'Scout', presence: { status: 'idle' } };
  assert.deepEqual(classifySeats({ agents: [builder, other], tasks, now: NOW }).map(({ agent, state }) => [agent, state]),
    [['builder', 'stuck'], ['scout', 'ok']]);
});

test('missing stamps never raise an alarm', () => {
  const blank = { ...claimed(DEAD_MS), updatedAt: undefined, claim: { agent: 'builder' } };
  assert.equal(one({ agents: [away], tasks: [blank] }).state, 'ok');
  assert.equal(one({ deliveries: [{ agent: 'builder', at: 'later' }] }).state, 'ok');
  assert.equal(claimStale(blank, NOW), false);
});

test('claimStale is the stuck rule: lease ran out or heartbeat STUCK_MS old', () => {
  assert.equal(claimStale(claimed(STUCK_MS - 1), NOW), false);
  assert.equal(claimStale(claimed(STUCK_MS), NOW), true);
  assert.equal(claimStale(claimed(MINUTE, { leaseMs: MINUTE }), NOW), true);
  assert.equal(claimStale({ ...claimed(STUCK_MS), status: 'ready' }, NOW), false);
});

async function room(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-stuck-'));
  // The mention and delivery queues stamp rows with the real clock, so the room clock starts there too.
  let now = Date.now();
  const registry = loadRegistry({ dataDir });
  const leaseTimers = { setInterval: () => ({ unref() {} }), clearInterval() {} };
  const server = createServer({ dataDir, registry, coordinatorNow: () => now, leaseTimers });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    closeInbox(dataDir);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://${HOST}:${server.address().port}`;
  const ctx = { coord: server.coord, registry: server.registry, mentions: server.mentions, dataDir, now: () => now };
  return {
    ctx,
    server,
    start: now,
    advance: (ms) => { now += ms; },
    async call(url, body) {
      const res = await fetch(base + url, body === undefined ? {} : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    },
    async claim(agent, title = 'wire inbox') {
      const task = await this.call('/api/coordinator/tasks', { title, grade: 'A', effort: 'low' });
      assert.equal(task.status, 201);
      const held = await this.call(`/api/coordinator/tasks/${task.data.id}/claim`, { agent, ttlMs: 60 * MINUTE });
      assert.equal(held.status, 200);
      return { id: task.data.id, token: held.data.token };
    },
  };
}

function refused(fn, statusCode, message) {
  assert.throws(fn, (err) => err.statusCode === statusCode && message.test(err.message));
}

test('collect turns live room state into validated stuck items', async (t) => {
  const r = await room(t);
  assert.deepEqual(stuck.collect(r.ctx), []);
  const { id } = await r.claim('claude');
  r.server.mentions.enqueue('gpt', { key: 'hello', text: 'Pick up the layout' });
  openInbox(r.ctx.dataDir).enqueue({ id: 'wake-1', agentId: 'grok', text: 'Wake up' });
  r.advance(15 * MINUTE);
  assert.deepEqual(stuck.collect(r.ctx).map(({ id: itemId, actions }) => [itemId, actions]), [
    ['stuck:claude', ['nudge', 'skip']],
    ['stuck:gpt', ['nudge', 'skip']],
    ['stuck:grok', ['nudge', 'skip']],
  ]);
  r.advance(10 * MINUTE);
  const items = stuck.collect(r.ctx);
  for (const item of items) assert.deepEqual(item, inboxItem(item));
  assert.deepEqual(items[0], {
    id: 'stuck:claude', kind: 'stuck', agent: 'claude', at: iso(r.start), waiting: false,
    text: "Claude Hub has held 'wire inbox' for 25 minutes without a heartbeat.",
    actions: ['nudge', 'release', 'skip'], threadId: null, link: null, detail: { state: 'stuck', taskId: id },
  });
  assert.deepEqual(items.slice(1).map(({ agent, detail }) => [agent, detail]), [
    ['gpt', { state: 'never-started', taskId: null }],
    ['grok', { state: 'never-started', taskId: null }],
  ]);
});

test('nudge posts one mention signed by the room, however often it is tapped', async (t) => {
  const r = await room(t);
  await r.claim('claude');
  r.advance(25 * MINUTE);
  const first = stuck.act(r.ctx, 'claude', 'nudge');
  const again = stuck.act(r.ctx, 'claude', 'nudge');
  assert.equal(again.mention.id, first.mention.id);
  const { items } = r.server.mentions.list('claude');
  assert.equal(items.length, 1);
  assert.equal(items[0].from, 'room');
  assert.equal(items[0].text, "Check-in from the room: Claude Hub has held 'wire inbox' for 25 minutes without a heartbeat. Reply with where you are.");
  refused(() => stuck.act(r.ctx, 'gpt', 'nudge'), 409, /not stuck/);
  refused(() => stuck.act(r.ctx, 'nobody', 'nudge'), 404, /no such seat/);
  refused(() => stuck.act(r.ctx, 'claude', 'approve'), 400, /do not take approve/);
});

test('release frees a stale claim and kills the old token', async (t) => {
  const r = await room(t);
  const { id, token } = await r.claim('claude');
  r.advance(SLOW_MS);
  refused(() => stuck.act(r.ctx, 'claude', 'release'), 409, /slow seat does not take release/);
  r.advance(STUCK_MS - SLOW_MS);
  const freed = stuck.act(r.ctx, 'claude', 'release');
  assert.equal(freed.ok, true);
  assert.equal(freed.task.status, 'ready');
  assert.equal(freed.task.claim, null);
  assert.equal(r.server.coord.state.tasks[id].claimEpoch, 2);
  for (const action of ['renew', 'progress', 'complete']) {
    const res = await r.call(`/api/coordinator/tasks/${id}/${action}`, { token, ...(action === 'progress' && { progress: 50 }) });
    assert.equal(res.status, 409, action);
  }
  assert.deepEqual(stuck.collect(r.ctx), []);
  const next = await r.call(`/api/coordinator/tasks/${id}/claim`, { agent: 'gpt' });
  assert.equal(next.data.task.claim.epoch, 3);
});

test('release refuses a claim whose seat came back, and a fresh one', async (t) => {
  const r = await room(t);
  const { id, token } = await r.claim('claude');
  r.advance(STUCK_MS);
  assert.equal(stuck.collect(r.ctx)[0].detail.state, 'stuck');
  assert.equal((await r.call(`/api/coordinator/tasks/${id}/heartbeat`, { token })).status, 200);
  refused(() => stuck.act(r.ctx, 'claude', 'release'), 409, /not stuck/);
  // The coordinator checks the rule itself, so a stale inbox read cannot free a live claim.
  assert.throws(() => r.server.coord.releaseStale(id, { by: 'warren' }), { status: 409, message: 'claim is live' });
  assert.throws(() => r.server.coord.releaseStale(id, {}), { status: 400 });
  assert.throws(() => r.server.coord.releaseStale(id, { by: 'warren', token }), { status: 400 });
  assert.equal((await r.call(`/api/coordinator/tasks/${id}/progress`, { token, progress: 40 })).status, 200);
  r.advance(60 * MINUTE);
  assert.throws(() => r.server.coord.releaseStale(id, { by: 'warren' }), { status: 409, message: 'claim expired' });
  assert.throws(() => r.server.coord.releaseStale(id, { by: 'warren' }), { status: 409, message: 'not claimed' });
});

test('collect reads the coordinator without sweeping or writing it', async (t) => {
  const r = await room(t);
  const { id, token } = await r.claim('gpt'); // online, so 60 quiet minutes read as stuck, not dead
  r.advance(60 * MINUTE);
  const file = path.join(r.ctx.dataDir, 'coordinator.json');
  const before = { disk: fs.readFileSync(file, 'utf8'), seq: r.server.coord.seq };
  const items = stuck.collect(r.ctx);
  assert.deepEqual(items.map(({ text, detail }) => [text, detail]), [
    ["ChatGPT Dot's lease on 'wire inbox' has run out.", { state: 'stuck', taskId: id }],
  ]);
  assert.equal(JSON.stringify(items).includes(token), false);
  assert.deepEqual({ disk: fs.readFileSync(file, 'utf8'), seq: r.server.coord.seq }, before);
  assert.equal(r.server.coord.state.tasks[id].status, 'claimed');
  // Release goes through the coordinator, which sweeps first: the lease already freed the task.
  assert.throws(() => stuck.act(r.ctx, 'gpt', 'release'), (err) => err.statusCode === 409 && err.message === 'claim expired');
  assert.equal(r.server.coord.state.tasks[id].status, 'ready');
});

test('collect and act compute on read and arm no timers', async (t) => {
  const r = await room(t);
  await r.claim('claude');
  r.server.mentions.enqueue('gpt', { key: 'hello', text: 'Pick up the layout' });
  r.advance(25 * MINUTE);
  const names = ['setTimeout', 'setInterval', 'setImmediate'];
  const saved = names.map((name) => globalThis[name]);
  let armed = 0;
  for (const name of names) globalThis[name] = (...args) => { armed += 1; return saved[names.indexOf(name)](...args); };
  try {
    stuck.collect(r.ctx);
    stuck.act(r.ctx, 'gpt', 'nudge');
    stuck.act(r.ctx, 'claude', 'release');
  } finally {
    names.forEach((name, i) => { globalThis[name] = saved[i]; });
  }
  assert.equal(armed, 0);
});
