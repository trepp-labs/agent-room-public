import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createSteerQueue } from '../src/steer/queue.js';
import { steerStatus } from '../src/ui/steer.js';

const pickedUpAt = '2026-12-04T22:05:30.000Z';

function makeQueue(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-steer-trim-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return createSteerQueue({ dataDir, now: () => Date.parse(pickedUpAt) });
}

test('50 picked-up notes fit per seat and the 51st evicts the oldest in a timestamp tie', (t) => {
  const queue = makeQueue(t);
  const claude = Array.from({ length: 50 }, (_, i) => queue.add('claude', `Claude note ${i + 1}`));
  const gpt = Array.from({ length: 50 }, (_, i) => queue.add('gpt', `GPT note ${i + 1}`));
  queue.onStepBoundary('claude', 'task-1@claim:1');
  queue.onStepBoundary('gpt', 'task-2@claim:2');
  assert.deepEqual(queue.list().map(({ id }) => id), [...claude, ...gpt].map(({ id }) => id));

  const newNote = queue.add('claude', 'One more');
  assert.deepEqual(queue.list('claude').map(({ id }) => id), [...claude, newNote].map(({ id }) => id));
  queue.onStepBoundary('claude', 'task-1@progress:3');
  assert.deepEqual(queue.list().map(({ id }) => id), [...claude.slice(1), ...gpt, newNote].map(({ id }) => id));
  assert.equal(fs.statSync(queue.file).mode & 0o777, 0o600);
});

test('an add trims existing history by pickup time and keeps every queued note in storage order', (t) => {
  const queue = makeQueue(t);
  const notes = Array.from({ length: 103 }, (_, i) => {
    const note = { id: `steer-${i + 1}`, agent: 'claude', text: `Note ${i + 1}`, queuedAt: pickedUpAt };
    if (i % 2 === 1 || i === 102) return { ...note, state: 'queued' };
    return { ...note, state: 'picked-up', pickedUpAt: i === 50 ? '2026-12-03T22:05:30.000Z' : pickedUpAt };
  });
  fs.writeFileSync(queue.file, JSON.stringify({ seq: notes.length, notes }), { mode: 0o600 });

  const added = queue.add('gpt', 'New note');
  assert.deepEqual(queue.list(), [...notes.filter((note) => note.id !== 'steer-51'), added]);
  const queued = notes.filter((note) => note.state === 'queued');
  const delivered = queue.onStepBoundary('claude', 'task-1@claim:1');
  assert.deepEqual(delivered.map(({ id }) => id), queued.map(({ id }) => id));
  assert.equal(queue.list('claude').length, 50);
  assert.deepEqual(queue.list('gpt'), [added]);
});

test('a failed atomic write leaves the queue intact and the pickup can retry', (t) => {
  const queue = makeQueue(t);
  const note = queue.add('claude', 'Keep it queued');
  const temporaryFile = `${queue.file}.${process.pid}.tmp`;
  fs.mkdirSync(temporaryFile);
  assert.throws(() => queue.onStepBoundary('claude', 'task-1@claim:1'), { code: 'EISDIR' });
  assert.deepEqual(queue.list(), [note]);
  fs.rmdirSync(temporaryFile);
  assert.deepEqual(queue.onStepBoundary('claude', 'task-1@claim:2').map(({ id }) => id), [note.id]);
});

test('a picked-up status identifies the step and supports older notes without a step ID', () => {
  const note = { state: 'picked-up', pickedUpAt };
  assert.equal(steerStatus({ ...note, stepId: 'task-1@claim:7' }, 'UTC'), 'picked up 22:05 at task-1@claim:7');
  assert.equal(steerStatus({ ...note, stepId: null }, 'UTC'), 'picked up 22:05');
  assert.equal(steerStatus({ state: 'queued' }, 'UTC'), 'queued');
});
