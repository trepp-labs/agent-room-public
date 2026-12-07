import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createServer } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { Coordinator } from '../src/coordinator/coordinator.js';

const TASKS = '/api/coordinator/tasks';
const CLAIMS = '/api/coordinator/claims';
const START = Date.parse('2026-12-01T09:00:00Z');

async function fixture(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-room-claims-'));
  let now = START;
  let server;
  let base;
  let sweep;
  let timer;
  let unrefed = false;
  const leaseTimers = {
    setInterval(callback, period) {
      assert.equal(sweep, undefined);
      assert.ok(period > 0);
      unrefed = false;
      sweep = callback;
      timer = { unref() { unrefed = true; } };
      return timer;
    },
    clearInterval(handle) {
      assert.equal(handle, timer);
      sweep = undefined;
    },
  };
  async function start() {
    const registry = loadRegistry({ dataDir });
    server = createServer({ dataDir, registry, coordinatorNow: () => now, leaseTimers });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  }
  async function stop() {
    if (server) await new Promise((resolve) => server.close(resolve));
    server = undefined;
  }
  async function call(url, body) {
    const response = await fetch(base + url, body === undefined ? {} : {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }
  t.after(async () => {
    await stop();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await start();
  return {
    dataDir, start, stop, call,
    advance: (ms) => { now += ms; },
    tick: () => sweep(),
    timerState: () => ({ active: Boolean(sweep), unrefed }),
    events: () => fetch(base + '/api/coordinator/events'),
    async task(title = 'Shared task') {
      const created = await call(TASKS, { title, grade: 'A', effort: 'low' });
      assert.equal(created.status, 201);
      return created.data;
    },
  };
}

test('parallel claims elect one holder, including at the exact takeover deadline', async (t) => {
  const room = await fixture(t);
  const { id } = await room.task();
  const url = `${TASKS}/${id}`;
  const race = async (agents) => {
    const results = await Promise.all(agents.map((agent) => room.call(`${url}/claim`, { agent, ttlMs: 20 })));
    assert.equal(results.filter(({ status }) => status === 200).length, 1);
    const { claim, ok, token } = results.find(({ status }) => status === 200).data;
    assert.equal(ok, true);
    assert.ok(token && claim.token === token);
    for (const { status, data } of results.filter(({ status }) => status !== 200)) {
      assert.equal(status, 409);
      assert.deepEqual(data, { error: 'claimed', claim: { agent: claim.agent, expiresAt: claim.expiresAt } });
    }
    return claim;
  };
  const first = await race(Array.from({ length: 18 }, (_, i) => i % 2 ? 'claude' : 'gpt'));
  assert.equal(Date.parse(first.expiresAt), START + 20);
  room.advance(19);
  const other = first.agent === 'claude' ? 'gpt' : 'claude';
  assert.equal((await room.call(`${url}/claim`, { agent: other })).status, 409);
  room.advance(1);
  const second = await race(Array(12).fill(other));
  assert.ok(second.token !== first.token);
  assert.equal(second.agent, other);
  assert.equal(Date.parse(second.expiresAt), START + 40);
  for (const action of ['renew', 'release']) {
    assert.equal((await room.call(`${url}/${action}`, { token: first.token })).status, 409);
  }
  assert.deepEqual((await room.call(CLAIMS)).data, { claims: [{ taskId: id, agent: other, expiresAt: second.expiresAt }] });
});

test('claim ownership gates heartbeat and release, and heartbeat extends the deadline', async (t) => {
  const room = await fixture(t);
  const one = `${TASKS}/${(await room.task('One')).id}`;
  const two = `${TASKS}/${(await room.task('Two')).id}`;
  assert.equal((await room.call(`${one}/claim`, { agent: 'missing' })).status, 400);
  assert.equal((await room.call(`${one}/claim`, { agent: 'grok' })).status, 403);
  for (const ttlMs of [0, 9, 10.5, 3_600_001]) {
    assert.equal((await room.call(`${one}/claim`, { agent: 'claude', ttlMs })).status, 400);
  }
  const first = await room.call(`${one}/claim`, { agent: 'claude', ttlMs: 10 });
  const second = await room.call(`${two}/claim`, { agent: 'gpt', ttlMs: 3_600_000 });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.data.claim.expiresAt, first.data.task.claim.leasedUntil);
  assert.equal(Date.parse(second.data.claim.expiresAt), START + 3_600_000);
  const { token } = first.data.claim;
  for (const action of ['renew', 'release']) {
    for (const wrong of [undefined, 'x'.repeat(64), second.data.claim.token]) {
      const rejected = await room.call(`${one}/${action}`, { token: wrong });
      assert.equal(rejected.status, 409);
    }
  }
  room.advance(8);
  const renewed = await room.call(`${one}/heartbeat`, { token });
  assert.equal(renewed.status, 200);
  assert.ok(renewed.data.claim.token === token);
  assert.equal(Date.parse(renewed.data.claim.expiresAt), START + 18);
  room.advance(2);
  assert.equal((await room.call(one)).data.status, 'claimed');
  const released = await room.call(`${one}/release`, { token });
  assert.equal(released.status, 200);
  assert.equal(released.data.ok, true);
  assert.equal(released.data.task.claimExpiredAt, null);
  assert.equal((await room.call(`${one}/renew`, { token })).status, 409);
});

test('restart preserves a live claim and reads expire it at the deadline with the injected clock', async (t) => {
  const room = await fixture(t);
  const { id } = await room.task();
  const url = `${TASKS}/${id}`;
  const held = await room.call(`${url}/claim`, { agent: 'claude', ttlMs: 20 });
  assert.equal(held.status, 200);
  const { expiresAt, token } = held.data.claim;

  await room.stop();
  room.advance(19);
  await room.start();
  assert.equal((await room.call(url)).data.claim.expiresAt, expiresAt);
  assert.equal((await room.call(CLAIMS)).data.claims.length, 1);
  room.advance(1);
  assert.deepEqual((await room.call(CLAIMS)).data, { claims: [] });
  assert.equal((await room.call(url)).data.claimExpiredAt, expiresAt);
  assert.equal((await room.call(`${url}/release`, { token })).status, 409);

  const next = await room.call(`${url}/claim`, { agent: 'gpt', ttlMs: 10 });
  assert.equal(next.status, 200);
  await room.stop();
  room.advance(10);
  await room.start();
  const after = (await room.call(url)).data;
  assert.equal(after.status, 'ready');
  assert.equal(after.claimExpiredAt, next.data.claim.expiresAt);
  assert.equal((await room.call(`${url}/renew`, { token: next.data.claim.token })).status, 409);
});

test('sweep sends one token-free expiry event and server shutdown clears the unrefed timer', { timeout: 5000 }, async (t) => {
  const room = await fixture(t);
  const task = await room.task();
  const held = await room.call(`${TASKS}/${task.id}/claim`, { agent: 'claude', ttlMs: 10 });
  assert.equal(held.status, 200);
  const events = await room.events();
  assert.equal(events.status, 200);
  assert.deepEqual(room.timerState(), { active: true, unrefed: true });
  room.advance(10);
  room.tick();
  room.tick();
  await room.stop();
  assert.deepEqual(room.timerState(), { active: false, unrefed: true });
  const wire = await events.text();
  assert.ok(!wire.includes(held.data.claim.token));
  const expired = wire.split('\n').filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6))).filter((event) => event.type === 'task.expired');
  assert.equal(expired.length, 1);
  assert.equal(expired[0].agent, 'claude');
  assert.equal(expired[0].task.id, task.id);
  assert.equal(expired[0].task.status, 'ready');
  assert.equal(expired[0].task.claimExpiredAt, held.data.claim.expiresAt);
});

test('sweep skips task history and has no work after the last claim is cleared', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-room-sweep-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  let tick;
  let clockReads = 0;
  const coord = new Coordinator({
    dataDir,
    registry: loadRegistry({ dataDir }),
    now() { clockReads += 1; return START; },
    leaseTimers: {
      setInterval(callback) { tick = callback; return { unref() {} }; },
      clearInterval() {},
    },
  });
  t.after(() => coord.close());
  const createTask = () => coord.createTask({ title: 'Task', grade: 'A', effort: 'low' });
  createTask();
  const { id } = createTask();
  const card = coord.openCard({ kind: 'yesno', prompt: 'Ready?' });
  let enumerations = 0;
  coord.state.tasks = new Proxy(coord.state.tasks, {
    ownKeys(tasks) { enumerations += 1; return Reflect.ownKeys(tasks); },
  });
  const tickWork = () => {
    clockReads = 0;
    enumerations = 0;
    tick();
    return { clockReads, enumerations };
  };
  assert.deepEqual(tickWork(), { clockReads: 0, enumerations: 0 });
  const { token } = coord.claim(id, { agent: 'claude' });
  assert.deepEqual(tickWork(), { clockReads: 1, enumerations: 0 });
  coord.release(id, { token });
  assert.deepEqual(tickWork(), { clockReads: 0, enumerations: 0 });
  for (const [action, body] of [['complete', {}], ['fail', { reason: 'failed' }], ['cancel', {}], ['block', { cardId: card.id }], ['kill', {}]]) {
    const task = createTask();
    const held = coord.claim(task.id, { agent: 'claude' });
    if (action === 'kill') coord.setKilled({ on: true });
    else if (action === 'cancel') coord.cancel(task.id, body);
    else coord[action](task.id, { ...body, token: held.token });
    assert.deepEqual(tickWork(), { clockReads: 0, enumerations: 0 }, action);
  }
});

test('the sweep commits later expiries in the same tick after an individual write fails', async (t) => {
  const room = await fixture(t);
  const first = await room.task('First expiry');
  const second = await room.task('Second expiry');
  for (const task of [first, second]) {
    assert.equal((await room.call(`${TASKS}/${task.id}/claim`, { agent: 'claude', ttlMs: 10 })).status, 200);
  }
  const store = path.join(room.dataDir, 'coordinator.json');
  const rename = fsSync.renameSync;
  let fail = true;
  t.mock.method(fsSync, 'renameSync', (source, target) => {
    if (fail && target === store) {
      fail = false;
      throw new Error('injected expiry write failure');
    }
    return rename(source, target);
  });
  t.mock.method(console, 'error', () => {});
  room.advance(10);
  room.tick();
  const statuses = async () => {
    const { tasks } = JSON.parse(await fs.readFile(store, 'utf8'));
    return [tasks[first.id].status, tasks[second.id].status];
  };
  assert.deepEqual(await statuses(), ['claimed', 'ready']);
  room.tick();
  assert.deepEqual(await statuses(), ['ready', 'ready']);
});

test('the sweep logs just once per failure streak and logs again after a clean tick', async (t) => {
  const room = await fixture(t);
  const obstruction = path.join(room.dataDir, `coordinator.json.${process.pid}.tmp`);
  const log = t.mock.method(console, 'error', () => {});
  const prepareExpiredClaim = async () => {
    const task = await room.task();
    assert.equal((await room.call(`${TASKS}/${task.id}/claim`, { agent: 'gpt', ttlMs: 10 })).status, 200);
    room.advance(10);
  };
  for (const expected of [1, 2]) {
    await prepareExpiredClaim();
    await fs.mkdir(obstruction);
    try {
      room.tick();
      room.tick();
      room.tick();
      assert.equal(log.mock.callCount(), expected);
    } finally {
      await fs.rmdir(obstruction);
    }
    room.tick();
    assert.equal(log.mock.callCount(), expected);
    assert.deepEqual((await room.call(CLAIMS)).data, { claims: [] });
  }
});

test('a failed claim write leaves the task available and publishes only the committed retry', { timeout: 5000 }, async (t) => {
  const room = await fixture(t);
  const task = await room.task();
  const claim = `${TASKS}/${task.id}/claim`;
  const obstruction = path.join(room.dataDir, `coordinator.json.${process.pid}.tmp`);
  await fs.mkdir(obstruction);
  try {
    assert.equal((await room.call(claim, { agent: 'claude' })).status, 500);
    assert.deepEqual((await room.call(CLAIMS)).data, { claims: [] });
  } finally {
    await fs.rmdir(obstruction);
  }
  assert.equal((await room.call(claim, { agent: 'gpt' })).status, 200);
  const events = await room.events();
  await room.stop();
  const wire = await events.text();
  assert.equal(wire.match(/"type":"task.claimed"/g)?.length, 1);
});
