import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectSeatGlance } from '../src/house/seat-glance.js';
import { DEAD_MS, NEVER_STARTED_MS, SLOW_MS, STUCK_MS } from '../src/house/stuck.js';

const NOW = Date.parse('2026-12-04T18:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const builder = { id: 'builder', name: 'Room Builder', presence: { status: 'away' } };
const wake = { agent: builder.id, at: iso(NOW) };

function claim(title = 'merge #191') {
  return {
    id: 't1',
    title,
    status: 'claimed',
    updatedAt: iso(NOW),
    claim: { agent: builder.id, leasedUntil: iso(NOW + 60 * 60_000) },
  };
}

function one(input = {}) {
  const seats = projectSeatGlance({ agents: [builder], now: NOW, ...input });
  assert.equal(seats.length, 1);
  assert.equal(seats[0].agent, builder.id);
  return seats[0];
}

test('seat glance keeps the detector thresholds and shows a short line for each claim state', () => {
  const tasks = [claim()];
  for (const [elapsed, state, suffix] of [
    [SLOW_MS - 1, 'working', 'working'],
    [SLOW_MS, 'slow', 'slow 10 min'],
    [STUCK_MS - 1, 'slow', 'slow 19 min'],
    [STUCK_MS, 'stuck', 'stuck 20 min'],
    [23 * 60_000, 'stuck', 'stuck 23 min'],
    [DEAD_MS - 1, 'stuck', 'stuck 44 min'],
    [DEAD_MS, 'dead', 'dead 45 min'],
  ]) {
    assert.deepEqual(one({ tasks, now: NOW + elapsed }), {
      agent: builder.id, state, line: `Room Builder · ${suffix} on 'merge #191'`,
    });
  }
});

test('pending deliveries and mentions distinguish working, never-started and idle', () => {
  assert.equal(one().line, 'Room Builder · idle');
  assert.equal(one({ mentions: [{ ...wake, ackedAt: iso(NOW) }] }).state, 'idle');
  for (const key of ['deliveries', 'mentions']) {
    const input = { [key]: [wake] };
    assert.equal(one({ ...input, now: NOW + NEVER_STARTED_MS - 1 }).line, 'Room Builder · working');
    assert.deepEqual(one({ ...input, now: NOW + NEVER_STARTED_MS }), {
      agent: builder.id, state: 'never-started', line: 'Room Builder · never-started 10 min',
    });
  }
});

test('the selected claim supplies the title and the output is deterministic', () => {
  const tasks = [
    { ...claim('first heartbeat'), id: 'fresh', updatedAt: iso(NOW + 22 * 60_000) },
    claim('merge #191'),
  ];
  const input = { tasks, now: NOW + 23 * 60_000 };
  assert.equal(one(input).line, "Room Builder · stuck 23 min on 'merge #191'");
  assert.deepEqual(one(input), one(input));
});

test('claim tokens and secret-shaped text are removed before a line is shortened', () => {
  const token = '0123456789abcdef'.repeat(4);
  const secret = `ghp_${'x'.repeat(25)}`;
  const task = claim(`${token}\n${secret} ${'📝'.repeat(80)}`);
  task.claim.token = token;
  const seat = one({ tasks: [task] });
  assert.match(seat.line, /\[redacted\] \[redacted: possible secret\]/);
  assert.equal(JSON.stringify(seat).includes(token), false);
  assert.equal(seat.line.includes(secret), false);
  assert.equal(seat.line.includes('\n'), false);
  assert.equal(seat.line.isWellFormed(), true);
  assert.ok(seat.line.length <= 80);
  assert.ok(seat.line.endsWith("…'"));

  const agents = [{ ...builder, name: 'Z'.repeat(200) }];
  const line = one({ agents, deliveries: [wake], now: NOW + NEVER_STARTED_MS }).line;
  assert.equal(line.length, 80);
  assert.ok(line.endsWith(' · never-started 10 min'));
});
