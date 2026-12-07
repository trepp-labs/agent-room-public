// The task statechart around review, docs/statecharts/review-working.md, held as tests.
// A task in review has no lease. Its seat must not read as `working`, and only accept moves it to done.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

async function start(dataDir) {
  const boardClient = { origin: null, getJson: async () => { throw new Error('no Board in tests'); } };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }), boardClient });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  return {
    async call(url, body) {
      const res = await fetch(base + url, body === undefined ? {} : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    },
    stop: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

async function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-working-'));
  const box = { room: await start(dir) };
  t.after(async () => { await box.room.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  box.restart = async () => { await box.room.stop(); box.room = await start(dir); };
  box.call = (...args) => box.room.call(...args);
  box.task = async (title = 'Ship the layout') => {
    const made = await box.call('/api/coordinator/tasks', { title, agent: 'claude', grade: 'S', effort: 'low' });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    return made.data.id;
  };
  box.claim = async (id) => {
    const claimed = await box.call(`/api/coordinator/tasks/${id}/claim`, { agent: 'claude' });
    assert.equal(claimed.status, 200, JSON.stringify(claimed.data));
    return claimed.data.token;
  };
  // Every place that says what a seat is doing.
  box.seat = async () => {
    const glance = (await box.call('/api/seat-glance')).data.seats.find((s) => s.agent === 'claude');
    const scene = (await box.call('/api/room-scene')).data.seats.find((s) => s.id === 'claude');
    return { glance: glance.state, scene: scene.activity };
  };
  return box;
}

const status = async (box, id) => (await box.call(`/api/coordinator/tasks/${id}`)).data.status;

test('claimed reads working; review drops the lease and reads waiting, never working', async (t) => {
  const box = await rig(t);
  const id = await box.task();
  assert.equal(await status(box, id), 'ready');
  const token = await box.claim(id);
  assert.deepEqual(await box.seat(), { glance: 'working', scene: 'working' });
  const review = await box.call(`/api/coordinator/tasks/${id}/review`, { token });
  assert.equal(review.data.task.status, 'review');
  assert.equal(review.data.task.claim ?? null, null, 'review holds no lease');
  const seat = await box.seat();
  assert.notEqual(seat.glance, 'working', 'seat glance must not say working while the task waits on review');
  assert.equal(seat.scene, 'waiting', 'the room scene shows the seat waiting on review');
  // Nothing the room does on its own brings back `working`.
  await box.call('/api/coordinator/kill', { on: true });
  await box.call('/api/coordinator/kill', { on: false });
  await box.restart();
  assert.equal(await status(box, id), 'review', 'review survives a restart and the kill switch');
  assert.notEqual((await box.seat()).glance, 'working');
});

test('the old lease token can do nothing once the task is in review', async (t) => {
  const box = await rig(t);
  const id = await box.task();
  const token = await box.claim(id);
  await box.call(`/api/coordinator/tasks/${id}/review`, { token });
  for (const [action, body] of [
    ['complete', { token }], ['renew', { token }], ['heartbeat', { token }], ['progress', { token, progress: 50 }],
    ['fail', { token }], ['block', { token }], ['release', { token }], ['review', { token }],
  ]) {
    const response = await box.call(`/api/coordinator/tasks/${id}/${action}`, body);
    assert.equal(response.status, 409, `${action} from review: ${JSON.stringify(response.data)}`);
    assert.equal(await status(box, id), 'review', `${action} from review moved the task`);
  }
  const stranger = await box.call(`/api/coordinator/tasks/${id}/claim`, { agent: 'gpt' });
  assert.equal(stranger.status, 403, 'another seat cannot take work waiting on review');
  assert.equal(await status(box, id), 'review');
});

test('accept is the step from review to done, once, and never from claimed or ready', async (t) => {
  const box = await rig(t);
  const id = await box.task();
  assert.equal((await box.call(`/api/coordinator/tasks/${id}/accept`, {})).status, 409, 'accept from ready');
  const token = await box.claim(id);
  assert.equal((await box.call(`/api/coordinator/tasks/${id}/accept`, {})).status, 409, 'accept from claimed');
  assert.equal(await status(box, id), 'claimed');
  await box.call(`/api/coordinator/tasks/${id}/review`, { token });
  const accepted = await box.call(`/api/coordinator/tasks/${id}/accept`, { result: 'Looks right' });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(await status(box, id), 'done');
  assert.equal((await box.call(`/api/coordinator/tasks/${id}/accept`, {})).status, 409, 'accept twice');
  assert.notEqual((await box.seat()).glance, 'working');
});

test('a task waiting on review cannot reach done without an accept', {
  todo: 'waits on Warren: is review -> claimed -> complete an intended rework path, or should claim refuse a task in review? (docs/statecharts/review-working.md)',
}, async (t) => {
  const box = await rig(t);
  const id = await box.task();
  const token = await box.claim(id);
  await box.call(`/api/coordinator/tasks/${id}/review`, { token });
  const again = await box.call(`/api/coordinator/tasks/${id}/claim`, { agent: 'claude' });
  if (again.status === 200) await box.call(`/api/coordinator/tasks/${id}/complete`, { token: again.data.token });
  assert.notEqual(await status(box, id), 'done', 'review was bypassed: claim, then complete, with no accept');
});
