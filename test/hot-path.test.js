import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWeather, HOUSE_TZ, pacificClock, writeAtomic } from '../src/hot/path.js';
import { writeAtomic as durableWrite } from '../src/durable.js';
import { HOUSE_TZ as houseTz, pacificClock as houseClock } from '../src/ui/house-hours.js';
import { createWeather as weatherRead } from '../src/weather/read.js';
import { weatherFrom } from '../src/weather/sky.js';

test('the hot path reads the house Pacific clock', () => {
  assert.equal(HOUSE_TZ, 'America/Los_Angeles');
  assert.equal(pacificClock, houseClock);
  assert.equal(HOUSE_TZ, houseTz);

  const winter = new Date('2026-12-02T10:37:00Z'); // 2:37 AM PST
  assert.deepEqual(pacificClock(winter), { hour: 2, minute: 37, tz: HOUSE_TZ });

  const summerMorning = new Date('2026-07-02T18:30:00Z'); // 11:30 AM PDT
  assert.deepEqual(pacificClock(summerMorning), { hour: 11, minute: 30, tz: HOUSE_TZ });
  assert.deepEqual(pacificClock(new Date('2026-07-02T14:00:00Z')), { hour: 7, minute: 0, tz: HOUSE_TZ });
  assert.deepEqual(pacificClock(new Date('2026-07-02T13:59:00Z')), { hour: 6, minute: 59, tz: HOUSE_TZ });
  assert.deepEqual(pacificClock(new Date('2026-07-03T00:30:00Z')), { hour: 17, minute: 30, tz: HOUSE_TZ });
  assert.deepEqual(pacificClock(new Date('2026-07-03T01:00:00Z')), { hour: 18, minute: 0, tz: HOUSE_TZ });
});

test('the weather read matches the house sky, and a down board stays empty', async () => {
  assert.equal(createWeather, weatherRead);
  const status = { updated_at: '2026-12-02T16:00:00Z', now: { stuck: [{ title: 'waiting on review' }] } };
  const events = [{ kind: 'github.pr', time: '2026-12-02T17:00:00Z', data: { merged: true } }];
  const corrections = [
    { id: 'c1', strikes: 'mem-1' },
    { id: 'c2', strikes: 'mem-2' },
    { id: 'c3', strikes: 'c1' },
  ];
  const calls = [];
  const weather = createWeather({
    slate: { shelves: () => ({ corrections }) },
    async getJson(pathname) {
      calls.push(pathname);
      if (pathname === '/api/status') return status;
      if (pathname === '/api/handoff') return { seq: 800 };
      if (pathname === '/api/ledger?since=300') return { events };
      throw new Error(pathname);
    },
  });
  assert.deepEqual(await weather.build(), weatherFrom({ status, events, corrections }));
  assert.equal(calls.length, 3);
  assert.ok(calls.includes('/api/status'));
  assert.ok(calls.includes('/api/handoff'));
  assert.ok(calls.includes('/api/ledger?since=300'));

  const quiet = [];
  const down = createWeather({
    slate: { shelves() { throw new Error('slate down'); } },
    async getJson(pathname) {
      quiet.push(pathname);
      if (pathname === '/api/handoff') return { seq: -1 };
      throw new Error('board down');
    },
  });
  assert.deepEqual(await down.build(), { sky: null, word: null, flood: null });
  assert.equal(quiet.includes('/api/ledger?since=0'), false);
});

test('the atomic write replaces the whole file and keeps the previous file when the replace cannot finish', (t) => {
  assert.equal(writeAtomic, durableWrite);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'nested', 'note.json');

  writeAtomic(file, '{"line":"one"}\n');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"line":"one"}\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(`${file}.${process.pid}.tmp`), false);

  writeAtomic(file, '{"line":"two"}\n');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"line":"two"}\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const kept = fs.readFileSync(file, 'utf8');
  fs.mkdirSync(`${file}.${process.pid}.tmp`);
  assert.throws(() => writeAtomic(file, '{"line":"lost"}\n'));
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
});
