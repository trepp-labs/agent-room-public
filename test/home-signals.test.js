import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { homeSignals } from '../src/house/home-signals.js';
import { HOST, createServer } from '../src/server.js';

const earlier = '2026-12-05T17:00:00.000Z';
const later = '2026-12-05T18:00:00.000Z';
const clear = { is: false, why: null };

test('Home signals read handoffs and open slips by seat without listing tasks', (t) => {
  const slip = { by: 'gpt', at: later, reason: 'Waiting for the folder name' };
  const coord = {
    listTasks: t.mock.fn(),
    state: { tasks: {
      review: { status: 'review', agent: 'gpt', updatedAt: later },
      done: { status: 'done', agent: 'gpt', updatedAt: earlier },
      doneOnly: { status: 'done', agent: 'grok', updatedAt: earlier },
      queued: { status: 'ready', agent: 'claude', updatedAt: later },
      open: { status: 'blocked', agent: null, slip },
      old: { status: 'blocked', slip: { ...slip, at: earlier, reason: 'Old blocker' } },
      resolved: { status: 'blocked', slip: { ...slip, by: 'claude', resolvedAt: later } },
      card: { status: 'blocked', blockedOn: 'open-card', slip: { ...slip, by: 'claude' } },
    } },
  };

  const signalsFor = homeSignals(coord);
  assert.deepEqual(signalsFor('gpt'), { lastHandoffAt: later, blocked: { is: true, why: slip.reason } });
  assert.deepEqual(signalsFor('grok'), { lastHandoffAt: earlier, blocked: clear });
  assert.deepEqual(signalsFor('claude'), { lastHandoffAt: null, blocked: clear });
  assert.deepEqual(homeSignals()('gpt'), { lastHandoffAt: null, blocked: clear });
  assert.equal(coord.listTasks.mock.callCount(), 0);
});

function mtimes(dir) {
  return Object.fromEntries(['.', ...fs.readdirSync(dir, { recursive: true })].map((name) => [
    name, fs.statSync(path.join(dir, name), { bigint: true }).mtimeNs,
  ]));
}

test('GET /api/home adds seat signals without changing existing fields, mtimes or leases', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-home-signals-'));
  let now = Date.parse(earlier);
  const server = createServer({
    dataDir,
    coordinatorNow: () => now,
    leaseTimers: { setInterval: () => ({ unref() {} }), clearInterval() {} },
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true });
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const coord = server.coord;
  const createTask = (title) => coord.createTask({ title, agent: 'gpt', grade: 'A', effort: 'high' });
  const reviewed = createTask('Hand back the work');
  now = Date.parse(later) - 1;
  const review = coord.claim(reviewed.id, { agent: 'gpt' });
  now += 1;
  coord.review(reviewed.id, { token: review.token });
  const slipped = createTask('Start the next step');
  const held = coord.claim(slipped.id, { agent: 'gpt' });
  const reason = 'Waiting for the folder name';
  coord.slip(slipped.id, { token: held.token, reason });
  const expired = createTask('Hold a short lease');
  coord.claim(expired.id, { agent: 'gpt', ttlMs: 10 });
  now += 10;

  const listTasks = t.mock.method(coord, 'listTasks');
  const before = mtimes(dataDir);
  assert.ok(Object.hasOwn(before, 'coordinator.json'));
  const response = await fetch(`http://${HOST}:${server.address().port}/api/home`);
  assert.equal(response.status, 200);
  const body = await response.text();
  const home = JSON.parse(body);
  assert.deepEqual(Object.keys(home).sort(), ['agents', 'grades', 'panels', 'presence', 'projects', 'threads', 'title']);
  assert.deepEqual(home.agents, server.registry.list().map((agent) => ({
    ...agent,
    lastHandoffAt: agent.id === 'gpt' ? later : null,
    blocked: agent.id === 'gpt' ? { is: true, why: reason } : clear,
  })));
  assert.deepEqual(home.presence, home.agents.map(({ id, presence, whereabouts }) => ({
    id, presence, whereabouts, unread: 0,
  })));
  assert.deepEqual(mtimes(dataDir), before);
  assert.equal(coord.state.tasks[expired.id].status, 'claimed');
  assert.equal(listTasks.mock.callCount(), 0);
  assert.ok(Buffer.byteLength(body) < 10_000);
});
