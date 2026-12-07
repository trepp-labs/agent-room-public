import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ROOM_RULES_BLOCK } from '../src/agents/room-rules.js';
import { DECK_URL } from '../src/coordinator/decision-cards.js';
import { act, collect } from '../src/inbox/sources/blocked.js';
import { createServer, HOST } from '../src/server.js';

const tasks = '/api/coordinator/tasks';
const agent = 'claude';
const fakeSecret = 'ghp_' + 'x'.repeat(24);

async function room(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-blocked-'));
  const server = createServer({ dataDir, ...options });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true });
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  return {
    coord: server.coord,
    registry: server.coord.registry,
    async call(url, body, headers) {
      // Use http.request so the test can send a Host different from the destination.
      const res = await new Promise((resolve, reject) => {
        const req = http.request(base + url, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { 'content-type': 'application/json', ...headers },
        }, resolve);
        req.on('error', reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
      });
      let text = '';
      res.setEncoding('utf8');
      for await (const chunk of res) text += chunk;
      return { status: res.statusCode, data: JSON.parse(text) };
    },
  };
}

function claim(coord, fields) {
  const { id } = coord.createTask({ title: 'Build the layout', agent, grade: 'A', effort: 'high', ...fields });
  const { token } = coord.claim(id, { agent });
  return { id, token };
}

test('slip requires the held token and a short reason, and frees the seat', async (t) => {
  const { coord, call } = await room(t);
  const { id, token } = claim(coord);
  const slip = (body) => call(`${tasks}/${id}/slip`, body);
  assert.equal((await slip({ reason: 'Sign in first' })).status, 409);
  assert.equal((await slip({ token: 'wrong', reason: 'Sign in first' })).status, 409);
  for (const reason of [undefined, '   ', 'x'.repeat(281)]) {
    assert.equal((await slip({ token, reason })).status, 400);
  }
  assert.equal((await slip({ token, reason: 'Sign in first', by: 'warren' })).status, 400);
  const blocked = await slip({ token, reason: `  Sign in\nwith ${fakeSecret}  ` });
  assert.equal(blocked.status, 200);
  assert.equal(blocked.data.task.status, 'blocked');
  assert.equal(blocked.data.task.blockedOn, null);
  assert.equal(blocked.data.task.claim, null);
  assert.equal(blocked.data.task.slip.by, agent);
  assert.equal(blocked.data.task.slip.reason, 'Sign in with [redacted: possible secret]');
  assert.equal(coord.events.at(-1).type, 'task.slipped');
  assert.equal((await slip({ token, reason: 'Try again' })).status, 409);
  assert.deepEqual(coord.listClaims(), { claims: [] });
  const second = claim(coord);
  assert.equal(coord.getTask(second.id).claim.agent, agent);
  assert.equal((await call(`${tasks}/${second.id}/slip`, { token: second.token, reason: 'x'.repeat(280) })).status, 200);
});

test('collect shows an open slip as waiting, and approve and edit return it to the queue', async (t) => {
  let now = Date.parse('2026-12-04T20:00:00Z');
  const ctx = await room(t, { coordinatorNow: () => now });
  const { coord, registry, call } = ctx;
  const first = claim(coord);
  const second = claim(coord);
  coord.state.tasks[first.id].threadId = 'thread-1';
  const { task } = coord.slip(first.id, { token: first.token, reason: 'The login page needs you.' });
  assert.deepEqual(collect(ctx), [{
    id: `blocked:${first.id}`, kind: 'blocked', agent,
    text: `${registry.get(agent).name} needs you: The login page needs you.`, at: task.slip.at,
    waiting: true, actions: ['approve', 'edit', 'skip'], threadId: 'thread-1', link: null, detail: null,
  }]);
  assert.deepEqual(act(ctx, first.id, 'skip'), { ok: true });
  assert.equal(coord.getTask(first.id).status, 'blocked');
  now += 1000;
  act(ctx, first.id, 'approve');
  const approved = coord.getTask(first.id);
  assert.equal(approved.status, 'ready');
  assert.deepEqual(approved.slip, {
    ...task.slip, resolvedBy: 'warren', resolvedAt: new Date(now).toISOString(),
  });
  assert.deepEqual(coord.events.slice(-2).map(({ type }) => type), ['task.unblocked', 'task.ready']);

  coord.slip(second.id, { token: second.token, reason: 'I need the folder name' });
  for (const text of [undefined, '', 'x'.repeat(2001)]) {
    assert.throws(() => act(ctx, second.id, 'edit', { text }), { statusCode: 400 });
  }
  act(ctx, second.id, 'edit', { text: `  Use the local folder. ${fakeSecret}  ` });
  assert.deepEqual(collect(ctx), []);
  const claimed = await call(`${tasks}/${second.id}/claim`, { agent });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.data.task.slip.note, 'Use the local folder. [redacted: possible secret]');
});

test('the old claim token can neither renew nor complete a slipped task', async (t) => {
  const ctx = await room(t);
  const { coord, call } = ctx;
  const { id, token } = claim(coord);
  assert.equal((await call(`${tasks}/${id}/slip`, { token, reason: 'Sign in first' })).status, 200);
  for (const action of ['renew', 'complete']) {
    assert.deepEqual(await call(`${tasks}/${id}/${action}`, { token }), {
      status: 409, data: { error: 'claim lost' },
    });
  }
  assert.equal(coord.getTask(id).status, 'blocked');
});

test('external seats can fetch the exact room rules before joining', async (t) => {
  const { call } = await room(t);
  const current = await call('/api/coordinator/room');
  assert.equal(current.status, 200);
  assert.equal(current.data.rules, ROOM_RULES_BLOCK);
  const join = (systemPrompt) => call('/api/coordinator/room/join', { agent, systemPrompt });
  assert.equal((await join(current.data.rules.split('\n').slice(0, -1).join('\n'))).status, 400);
  assert.equal((await join(current.data.rules)).status, 200);
  const prompt = await call(`/api/agents/${agent}/prompt`);
  assert.equal(prompt.status, 200);
  assert.ok(prompt.data.systemPrompt.includes(current.data.rules));
  assert.equal((await join(prompt.data.systemPrompt)).status, 200);
});

test('a gate slip links to the Deck and release only requeues the task', async (t) => {
  const ctx = await room(t);
  const { coord } = ctx;
  const { id, token } = claim(coord);
  coord.slip(id, { token, reason: 'Please pay the invoice' });
  const [item] = collect(ctx);
  assert.deepEqual(item.actions, ['open', 'release', 'skip']);
  assert.equal(item.link, DECK_URL);
  assert.throws(() => act(ctx, id, 'approve'), { statusCode: 409 });
  assert.throws(() => act(ctx, id, 'edit', { text: 'Go ahead' }), { statusCode: 409 });
  assert.deepEqual(act(ctx, id, 'open'), { ok: true });
  assert.equal(coord.getTask(id).status, 'blocked');
  act(ctx, id, 'release', { text: 'Go ahead' });
  assert.equal(coord.getTask(id).status, 'ready');
  assert.equal(coord.getTask(id).slip.note, undefined);
  assert.deepEqual(collect(ctx), []);
  assert.deepEqual(coord.gates(), { spend: false, contact: false, share: false });
});

test('collecting a slip does not sweep an unrelated expired claim', async (t) => {
  let now = Date.parse('2026-12-04T20:00:00Z');
  const ctx = await room(t, { coordinatorNow: () => now });
  const { coord } = ctx;
  const slipped = claim(coord);
  const held = claim(coord);
  coord.slip(slipped.id, { token: slipped.token, reason: 'The login page needs you' });
  now += 5 * 60 * 1000;
  const eventCount = coord.events.length;
  assert.equal(collect(ctx).length, 1);
  assert.equal(coord.state.tasks[held.id].status, 'claimed');
  assert.equal(coord.events.length, eventCount);
});

test('clearSlip refuses non-slip and card-blocked tasks and checks needs before requeueing', async (t) => {
  const ctx = await room(t);
  const { coord } = ctx;
  const first = claim(coord);
  const second = claim(coord);
  const clear = (id) => coord.clearSlip(id, { by: 'warren' });
  assert.throws(() => clear(first.id), { status: 409 });
  coord.slip(first.id, { token: first.token, reason: 'I need the folder name' });
  clear(first.id);
  assert.throws(() => clear(first.id), { status: 409 });
  const { token } = coord.claim(first.id, { agent });
  const card = coord.openCard({ kind: 'yesno', prompt: 'Use the smaller layout?' });
  coord.block(first.id, { token, cardId: card.id });
  assert.throws(() => clear(first.id), { status: 409 });
  assert.deepEqual(collect(ctx), []);
  assert.equal(coord.getCard(card.id).status, 'open');
  assert.equal(coord.getTask(first.id).blockedOn, card.id);

  // A persisted task may still carry an unmet dependency when the blocker clears.
  coord.slip(second.id, { token: second.token, reason: 'I need the folder name' });
  coord.state.tasks[second.id].needs.push(first.id);
  assert.equal(clear(second.id).task.status, 'waiting');
  assert.equal(coord.events.at(-1).type, 'task.unblocked');
});

test('POST slip requires the room Host and Origin; clearSlip stays room-side', async (t) => {
  const { coord, call } = await room(t);
  const { id, token } = claim(coord);
  const endpoint = `${tasks}/${id}/slip`;
  const body = { token, reason: 'Sign in first' };
  assert.equal((await call(endpoint, body, { origin: 'https://other.example' })).status, 403);
  assert.equal((await call(endpoint, body, { host: 'other.example' })).status, 403);
  assert.equal((await call(endpoint)).status, 404);
  assert.equal(coord.getTask(id).status, 'claimed');
  assert.equal((await call(endpoint, body)).status, 200);
  assert.equal((await call(`${tasks}/${id}/clearSlip`, { by: 'warren' })).status, 404);
  assert.equal(coord.getTask(id).status, 'blocked');
});
