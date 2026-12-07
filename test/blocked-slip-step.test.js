import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DECK_URL } from '../src/coordinator/decision-cards.js';
import { slipHold, STEP_MAX, UNBLOCK_MAX } from '../src/coordinator/slip-hold.js';
import { act, collect } from '../src/inbox/sources/blocked.js';
import { createServer, HOST } from '../src/server.js';

const tasks = '/api/coordinator/tasks';
const agent = 'claude';
const fakeSecret = 'ghp_' + 'x'.repeat(24);

async function room(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-slip-step-'));
  const server = createServer({ dataDir });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true });
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  return {
    coord: server.coord,
    registry: server.coord.registry,
    async call(url, body) {
      const res = await fetch(base + url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    },
  };
}

function claim(coord) {
  const { id } = coord.createTask({ title: 'Ship the deploy', agent, grade: 'A', effort: 'high' });
  const { token } = coord.claim(id, { agent });
  return { id, token };
}

test('a slip carries who, step, reason and unblock as clean single lines', async (t) => {
  const { coord, call } = await room(t);
  const { id, token } = claim(coord);
  const res = await call(`${tasks}/${id}/slip`, {
    token, step: '  sign in\nto Vercel ', reason: 'The login wants a passkey', unblock: `Approve it\n${fakeSecret}`,
  });
  assert.equal(res.status, 200);
  const { slip } = res.data.task;
  assert.equal(slip.by, agent);
  assert.equal(slip.step, 'sign in to Vercel');
  assert.equal(slip.reason, 'The login wants a passkey');
  assert.equal(slip.unblock, 'Approve it [redacted: possible secret]');
  assert.deepEqual(coord.getTask(id).slip, slip);
});

test('step and unblock have length limits and must not be blank', async (t) => {
  const { coord, call } = await room(t);
  const { id, token } = claim(coord);
  const slip = (fields) => call(`${tasks}/${id}/slip`, { token, reason: 'Sign in first', ...fields });
  for (const fields of [
    { step: 'x'.repeat(STEP_MAX + 1) }, { step: '   ' }, { step: 7 },
    { unblock: 'x'.repeat(UNBLOCK_MAX + 1) }, { unblock: '' },
  ]) {
    const res = await slip(fields);
    assert.equal(res.status, 400, JSON.stringify(fields));
  }
  assert.equal(coord.getTask(id).status, 'claimed');
  const ok = await slip({ step: 'x'.repeat(STEP_MAX), unblock: 'y'.repeat(UNBLOCK_MAX) });
  assert.equal(ok.status, 200);
});

test('a slip without step or unblock keeps the old shape and the old inbox line', async (t) => {
  const ctx = await room(t);
  const { coord, registry } = ctx;
  const { id, token } = claim(coord);
  const { task } = coord.slip(id, { token, reason: 'I need the folder name' });
  assert.deepEqual(Object.keys(task.slip).sort(), ['at', 'by', 'reason']);
  // A slip persisted before this change, with no step or unblock, still renders.
  const [item] = collect(ctx);
  assert.equal(item.text, `${registry.get(agent).name} needs you: I need the folder name.`);
  assert.equal(item.detail, null);
  assert.deepEqual(item.actions, ['approve', 'edit', 'skip']);
});

test('the inbox line shows who, step, reason and unblock', async (t) => {
  const ctx = await room(t);
  const { coord, registry } = ctx;
  const { id, token } = claim(coord);
  coord.slip(id, { token, step: 'sign in to Vercel', reason: 'The login wants a passkey.', unblock: 'Approve the passkey' });
  const [item] = collect(ctx);
  const name = registry.get(agent).name;
  assert.equal(item.text, `${name} needs you (sign in to Vercel): The login wants a passkey. To unblock: Approve the passkey.`);
  assert.equal(item.waiting, true);
  assert.deepEqual(item.detail, {
    step: 'sign in to Vercel', reason: 'The login wants a passkey.', unblock: 'Approve the passkey',
  });

  // A long slip is cut at the item limit; the detail keeps the full lines.
  const second = claim(coord);
  const long = { step: 's'.repeat(STEP_MAX), reason: 'r'.repeat(280), unblock: 'u'.repeat(UNBLOCK_MAX) };
  coord.slip(second.id, { token: second.token, ...long });
  const cut = collect(ctx).find((row) => row.id === `blocked:${second.id}`);
  assert.equal(cut.text.length, 280);
  assert.ok(cut.text.endsWith('…'));
  assert.deepEqual(cut.detail, long);
});

test('a gate named only in the unblock line sends Warren to the Deck', async (t) => {
  const ctx = await room(t);
  const { coord } = ctx;
  const { id, token } = claim(coord);
  coord.slip(id, { token, step: 'renew the domain', reason: 'The domain lapses tomorrow', unblock: 'Pay the invoice' });
  const [item] = collect(ctx);
  assert.deepEqual(item.actions, ['open', 'release', 'skip']);
  assert.equal(item.link, DECK_URL);
  assert.throws(() => act(ctx, id, 'approve'), { statusCode: 409 });
});

test('a held step is refused with a clear 409 until the slip is cleared', async (t) => {
  const ctx = await room(t);
  const { coord, call } = ctx;
  const slipped = claim(coord);
  const other = claim(coord);
  coord.slip(slipped.id, { token: slipped.token, step: 'Sign in to Vercel', reason: 'Needs a passkey', unblock: 'Tap the passkey prompt' });

  // Re-claiming the slipped task is refused, with the slip in the body.
  const again = await call(`${tasks}/${slipped.id}/claim`, { agent });
  assert.equal(again.status, 409);
  assert.equal(again.data.error, 'held by an open slip until Warren clears it: Sign in to Vercel');
  assert.deepEqual(again.data.slip, {
    taskId: slipped.id, by: agent, step: 'Sign in to Vercel', reason: 'Needs a passkey', unblock: 'Tap the passkey prompt',
  });

  // The same seat cannot progress the same step on another task (case-insensitive) ...
  const held = await call(`${tasks}/${other.id}/progress`, { token: other.token, progress: 40, step: 'sign in to  vercel' });
  assert.equal(held.status, 409);
  assert.equal(held.data.slip.taskId, slipped.id);
  assert.equal(coord.getTask(other.id).progress, 0);
  // ... but other steps and plain progress still go through.
  assert.equal((await call(`${tasks}/${other.id}/progress`, { token: other.token, progress: 40, step: 'build' })).status, 200);
  assert.equal((await call(`${tasks}/${other.id}/progress`, { token: other.token, progress: 50 })).status, 200);

  // A claim naming the held step is refused too.
  const third = coord.createTask({ title: 'Retry deploy', agent, grade: 'A', effort: 'high' });
  assert.equal((await call(`${tasks}/${third.id}/claim`, { agent, step: 'Sign in to Vercel' })).status, 409);
  assert.equal(coord.getTask(third.id).status, 'ready');

  // Clearing the slip (the existing resolve path) releases every hold.
  act(ctx, slipped.id, 'approve');
  assert.equal(slipHold(coord.state.tasks, { agent, taskId: slipped.id, step: 'Sign in to Vercel' }), null);
  assert.equal((await call(`${tasks}/${third.id}/claim`, { agent, step: 'Sign in to Vercel' })).status, 200);
  assert.equal((await call(`${tasks}/${other.id}/progress`, { token: other.token, progress: 60, step: 'Sign in to Vercel' })).status, 200);
  assert.equal((await call(`${tasks}/${slipped.id}/claim`, { agent })).status, 200);
});

test('slipHold is pure: a step held for one seat is free for another', () => {
  const at = '2026-12-04T20:00:00.000Z';
  const open = { id: 't1', status: 'blocked', blockedOn: null, slip: { by: agent, at, reason: 'r', step: 'Sign in' } };
  const card = { id: 't2', status: 'blocked', blockedOn: 'card-1', slip: { by: agent, at, reason: 'r', step: 'Deploy' } };
  const cleared = { id: 't3', status: 'ready', slip: { by: agent, at, reason: 'r', step: 'Push', resolvedAt: at } };
  const all = { t1: open, t2: card, t3: cleared };
  const before = JSON.stringify(all);
  assert.equal(slipHold(all, { agent, taskId: 't1' }).taskId, 't1');
  assert.equal(slipHold(all, { agent, taskId: 't9', step: 'sign in' }).taskId, 't1');
  assert.equal(slipHold(all, { agent: 'codex', taskId: 't9', step: 'Sign in' }), null);
  assert.equal(slipHold(all, { agent, taskId: 't9', step: 'Deploy' }), null);
  assert.equal(slipHold(all, { agent, taskId: 't3', step: 'Push' }), null);
  assert.equal(slipHold(all, { agent, taskId: 't9' }), null);
  assert.equal(slipHold(all, { agent, taskId: '__proto__', step: 'x' }), null);
  assert.equal(JSON.stringify(all), before);
});
