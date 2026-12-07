import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createServer, HOST } from '../src/server.js';

const at = '2026-12-04T22:05:00.000Z';

async function room(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-steer-clarity-'));
  const file = path.join(dataDir, 'steer.json');
  const server = createServer({ dataDir, coordinatorNow: () => Date.parse(at) });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  async function call(route, body, headers = {}) {
    const res = await new Promise((resolve, reject) => {
      const req = http.request(base + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      }, resolve);
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    return { status: res.statusCode, data: JSON.parse(Buffer.concat(chunks)) };
  }
  async function add(text) {
    const reply = await call('/api/steer/claude', { text });
    assert.equal(reply.status, 201);
    return reply.data.note;
  }
  async function claim() {
    const { id } = server.coord.createTask({ title: 'Test pickup', agent: 'claude', grade: 'A', effort: 'high' });
    const reply = await call(`/api/coordinator/tasks/${id}/claim`, { agent: 'claude' });
    assert.equal(reply.status, 200);
    return reply.data;
  }
  const notes = async () => (await call('/api/steer/claude')).data.notes;
  return { call, add, claim, notes, file };
}

test('withdraw keeps the note as history and only a queued note rides the seat reply', async (t) => {
  const { call, add, claim, notes } = await room(t);
  const held = await add('Hold this draft');
  const sent = await add('Read this first');
  assert.equal(held.state, 'queued');
  const withdraw = `/api/steer/claude/${held.id}/withdraw`;
  assert.equal((await call(`/api/steer/gpt/${held.id}/withdraw`, {})).status, 404);
  const result = await call(withdraw, {});
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.note, { ...held, state: 'withdrawn', withdrawnAt: at });
  assert.equal((await call(withdraw, {})).status, 409);

  const { steer } = await claim();
  assert.deepEqual(steer.map(({ id }) => id), [sent.id]);
  const delivered = (await notes()).find((note) => note.id === sent.id);
  assert.equal(delivered.state, 'picked-up');
  assert.equal(delivered.pickedUpAt, at);
  assert.equal(delivered.stepId, steer[0].stepId);
  const tooLate = await call(`/api/steer/claude/${sent.id}/withdraw`, {});
  assert.equal(tooLate.status, 409);
  assert.match(tooLate.data.error, /already delivered/i);
  assert.deepEqual(await notes(), [result.data.note, delivered]);
});

test('failed pickup holds the same note until explicit retry and keeps FIFO order', async (t) => {
  const { call, add, claim, notes, file } = await room(t);
  const first = await add('Use the small version');
  const rename = fs.renameSync;
  let injectFailure = true;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file && injectFailure) {
      injectFailure = false;
      throw Object.assign(new Error('test write interruption'), { code: 'EIO' });
    }
    rename(from, to);
  });

  assert.equal((await claim()).steer, undefined);
  const [failed] = await notes();
  assert.deepEqual(failed, {
    ...first, state: 'failed', failedAt: at, failureReason: 'The room could not save the pickup.',
  });
  const next = await add('Check the layout');
  const retry = `/api/steer/claude/${first.id}/retry`;
  assert.equal((await call(retry, { text: 'Ignore replacement text' }, { origin: 'http://other.example' })).status, 403);
  assert.equal((await call(`/api/steer/claude/${first.id}/withdraw`, {})).status, 409);
  const later = await add('Use one column');
  const last = await add('Leave room for the footer');
  const view = (await call('/api/steer')).data.seats.find((seat) => seat.id === 'claude');
  assert.deepEqual(view.notes.map(({ id }) => id), [first.id, next.id, later.id, last.id]);
  assert.deepEqual((await claim()).steer.map(({ id }) => id), [next.id, later.id, last.id]);
  assert.equal((await notes())[0].state, 'failed');
  const pending = await add('Preserve the leading note');
  const result = await call(retry, { text: 'Ignore replacement text' });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data.note, first);
  assert.equal((await call(retry, {})).status, 409);
  assert.deepEqual((await claim()).steer.map(({ text }) => text), [pending.text, first.text]);
});

test('action POSTs use the loopback and JSON guards and GET never writes', async (t) => {
  const { call, add, file } = await room(t);
  assert.equal((await call('/api/steer')).status, 200);
  assert.equal((await call('/api/steer/claude')).status, 200);
  assert.equal(fs.existsSync(file), false);

  const note = await add('Keep this queued');
  const source = fs.readFileSync(file, 'utf8');
  const { ino, mtimeNs } = fs.statSync(file, { bigint: true });
  for (const action of ['withdraw', 'retry']) {
    const route = `/api/steer/claude/${note.id}/${action}`;
    assert.equal((await call(route, {}, { host: 'other.example' })).status, 403);
    assert.equal((await call(route, {}, { origin: 'http://other.example' })).status, 403);
    assert.equal((await call(route, {}, { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await call(route)).status, 405);
  }
  assert.equal((await call('/api/steer')).status, 200);
  assert.equal((await call('/api/steer/claude')).status, 200);
  assert.equal(fs.readFileSync(file, 'utf8'), source);
  assert.equal(fs.statSync(file, { bigint: true }).ino, ino);
  assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, mtimeNs);
});
