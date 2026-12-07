import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadRegistry } from '../src/agents/registry.js';
import { DEAD_MS, STUCK_MS } from '../src/house/stuck.js';
import { closeInbox, openInbox } from '../src/inbox/inbox.js';
import { collect } from '../src/inbox/sources/stuck.js';
import { createServer, HOST } from '../src/server.js';
import { grokQueueId } from '../src/transports/hub.js';

test('seat glance is a loopback GET and leaves claims and pending wakes intact', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-seat-glance-'));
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
  const port = server.address().port;
  const base = `http://${HOST}:${port}`;
  const route = '/api/seat-glance';
  const post = (url, body) => fetch(base + url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await fetch(base + route)).status, 200);
  for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const response = await fetch(base + route, { method });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'GET', method);
    await response.arrayBuffer();
  }
  for (const headers of [{ host: `room.example:${port}` }, { origin: 'https://room.example' }]) {
    const status = await new Promise((resolve, reject) => {
      http.get(base + route, { headers }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      }).on('error', reject);
    });
    assert.equal(status, 403);
  }

  registry.setPresence('claude', { status: 'away' });
  const task = await post('/api/coordinator/tasks', { title: 'merge #191', grade: 'A', effort: 'low' });
  assert.equal(task.status, 201);
  const { id } = await task.json();
  const claim = await post(`/api/coordinator/tasks/${id}/claim`, { agent: 'claude', ttlMs: 60 * 60_000 });
  assert.equal(claim.status, 200);
  const { token } = await claim.json();
  const delivery = openInbox(dataDir);
  delivery.enqueue({ id: 'w1', agentId: grokQueueId('grok'), text: 'Private wake text', autoWake: false });
  server.mentions.enqueue('gpt', { key: 'm1', text: 'Private mention text' });

  const files = ['coordinator.json', 'delivery-queue.json', 'mention-queue.json'];
  const snapshot = () => files.map((file) => fs.readFileSync(path.join(dataDir, file), 'utf8'));
  const before = snapshot();
  const ctx = { registry, dataDir, mentions: server.mentions, coord: server.coord, now: () => now };
  for (const [elapsed, expected] of [[STUCK_MS, 'stuck'], [DEAD_MS, 'dead']]) {
    const start = Date.parse(server.coord.state.tasks[id].updatedAt);
    now = start + elapsed;
    const response = await fetch(base + route);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const raw = await response.text();
    assert.equal(raw.includes(token), false);
    assert.equal(raw.includes('Private'), false);
    const { seats } = JSON.parse(raw);
    const states = Object.fromEntries(seats.map(({ agent, state }) => [agent, state]));
    assert.equal(states.claude, expected);
    assert.equal(states.grok, 'never-started');
    assert.equal(states.gpt, 'never-started');
    assert.equal(collect(ctx).find(({ agent }) => agent === 'claude')?.detail.state, expected);
  }

  now += 20 * 60_000;
  await (await fetch(base + route)).arrayBuffer();
  assert.equal(server.coord.state.tasks[id].status, 'claimed');
  assert.deepEqual(snapshot(), before);
});
