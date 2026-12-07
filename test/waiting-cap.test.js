import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inboxItem } from '../src/inbox/item.js';
import { DEFAULT_CAP, applyCap, readCap, writeCap, capLine } from '../src/inbox/waiting-cap.js';

const badCaps = [0, 11, 2.5, '3', null];

function item(id, second, waiting = true) {
  return Object.freeze(inboxItem({
    id: `decision:${id}`, kind: 'decision', text: 'A seat needs your input.',
    at: new Date(second * 1000).toISOString(), waiting,
  }));
}

function settingsDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-waiting-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  return dir;
}

test('the default cap ranks waiting items by time and ID, preserving active input order', () => {
  const oldest = item('oldest', 1);
  const earlierId = item('a', 2);
  const laterId = item('b', 2);
  const newest = item('newest', 3);
  const notice = item('notice', 0, false);
  const items = Object.freeze([newest, laterId, earlierId, notice, oldest]);

  assert.equal(DEFAULT_CAP, 2);
  const { active, queued } = applyCap(items);
  assert.deepEqual(active, [earlierId, notice, oldest]);
  assert.equal(active[1], notice);
  assert.deepEqual(queued, [laterId, newest]);
  assert.deepEqual(applyCap([oldest, notice, earlierId, laterId, newest]), {
    active: [oldest, notice, earlierId], queued,
  });
  assert.deepEqual(applyCap(items, 1), { active: [notice, oldest], queued: [earlierId, laterId, newest] });
  for (const cap of badCaps) assert.deepEqual(applyCap(items, cap), { active, queued });
});

test('cap 1 promotes the next waiting item on read and cap 10 allows ten', () => {
  const arrivals = Array.from({ length: 11 }, (_, index) => item(`ask-${index}`, index));
  const [first, second, ...rest] = arrivals;
  const newestFirst = arrivals.toReversed();

  assert.deepEqual(applyCap(newestFirst, 1), { active: [first], queued: [second, ...rest] });
  assert.deepEqual(applyCap(newestFirst.filter((row) => row !== first), 1), {
    active: [second], queued: rest,
  });
  assert.deepEqual(applyCap(newestFirst, 10), {
    active: newestFirst.slice(1), queued: [arrivals.at(-1)],
  });
});

test('readCap defaults for missing, malformed and invalid settings', (t) => {
  const dir = settingsDir(t);
  const file = path.join(dir, 'inbox-settings.json');
  assert.equal(readCap(dir), DEFAULT_CAP);
  for (const contents of ['{', 'null', '{}', ...badCaps.map((waitingCap) => JSON.stringify({ waitingCap }))]) {
    fs.writeFileSync(file, contents);
    assert.equal(readCap(dir), DEFAULT_CAP, contents);
  }
});

test('writeCap rejects invalid values and round trips while keeping other settings', (t) => {
  const dir = settingsDir(t);
  const file = path.join(dir, 'inbox-settings.json');
  assert.equal(writeCap(dir, 1), 1);
  assert.equal(readCap(dir), 1);

  const original = JSON.stringify({ waitingCap: 1, other: { keep: true } });
  fs.writeFileSync(file, original);
  for (const cap of badCaps) {
    assert.throws(() => writeCap(dir, cap), {
      statusCode: 400, message: 'Waiting cap must be a whole number from 1 to 10.',
    });
  }
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(writeCap(dir, 10), 10);
  assert.equal(readCap(dir), 10);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { waitingCap: 10, other: { keep: true } });

  fs.writeFileSync(file, '{');
  assert.throws(() => writeCap(dir, 2), /store is unreadable/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
});

test('capLine reads waiting and queued counts aloud with zero, singular and plural forms', () => {
  const notice = item('notice', 0, false);
  const asks = Array.from({ length: 5 }, (_, index) => item(`ask-${index}`, index));
  const line = (items, cap) => capLine({ ...applyCap(items, cap), cap });

  assert.equal(line([notice], 2), 'Nobody is waiting on you.');
  assert.equal(line([notice, asks[0]], 2), '1 seat is waiting on you.');
  assert.equal(line(asks.slice(0, 2), 2), '2 seats are waiting on you.');
  assert.equal(line(asks.slice(0, 2), 1), '1 seat is waiting on you. 1 more is queued behind your cap of 1.');
  assert.equal(line([...asks, notice], 2), '2 seats are waiting on you. 3 more are queued behind your cap of 2.');
});
