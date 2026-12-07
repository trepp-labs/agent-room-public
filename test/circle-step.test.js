import test from 'node:test';
import assert from 'node:assert/strict';
import { circleKey, circleStep, houseHash, neighborId } from '../src/ui/circle-step.js';
import { adeOf, atMenu, entryFrom } from '../src/ui/doorway.js';

const SEATS = ['claude', 'gpt', 'grok', 'architect', 'scout', 'steward', 'eggbot'];
const THREADS = ['room-daily', 'room-build', 'room-debate', 'room-dot-architect'];

test('next and previous walk the neighboring seat and wrap the circle', () => {
  assert.equal(neighborId(SEATS, 'claude', 'previous'), 'eggbot');
  assert.equal(neighborId(SEATS, 'claude', 'next'), 'gpt');
  assert.equal(neighborId(SEATS, 'eggbot', 'next'), 'claude');
  assert.equal(neighborId(SEATS, 'architect', 'previous'), 'grok');
  assert.deepEqual(circleStep('seat', SEATS, 'steward', 'next'), {
    kind: 'seat',
    id: 'eggbot',
    hash: '#/agents/eggbot',
  });
});

test('next and previous walk the neighboring thread and wrap the circle', () => {
  assert.equal(neighborId(THREADS, 'room-daily', 'previous'), 'room-dot-architect');
  assert.equal(neighborId(THREADS, 'room-dot-architect', 'next'), 'room-daily');
  assert.deepEqual(circleStep('thread', THREADS, 'room-build', 'previous'), {
    kind: 'thread',
    id: 'room-daily',
    hash: '#/threads/room-daily',
  });
});

test('a circle of one, a missing seat, and a bad step stay put', () => {
  assert.equal(circleStep('seat', ['grok'], 'grok', 'next'), null);
  assert.equal(circleStep('seat', SEATS, 'missing', 'previous'), null);
  assert.equal(circleStep('seat', SEATS, 'grok', 'leave'), null);
  assert.equal(circleStep('home', SEATS, 'grok', 'next'), null);
  assert.equal(houseHash('seat', '../inbox'), null);
  assert.equal(houseHash('thread', ''), null);
  assert.equal(neighborId(['gpt', 'gpt', 'claude'], 'gpt', 'next'), 'claude');
});

test('a step stays in the house and does not open the door', () => {
  const seat = circleStep('seat', SEATS, 'grok', 'next');
  const thread = circleStep('thread', THREADS, 'room-daily', 'previous');
  assert.equal(seat.hash, '#/agents/architect');
  assert.equal(thread.hash, '#/threads/room-dot-architect');
  assert.equal(atMenu(seat.hash), false);
  assert.equal(atMenu(thread.hash), false);
  assert.equal(adeOf(seat.hash), 'artifact');
  assert.equal(adeOf(thread.hash), 'circle');
  assert.equal(entryFrom('#/agents/grok', seat.hash), null);
  assert.equal(entryFrom('#/threads/room-daily', thread.hash), null);
  assert.equal(entryFrom(seat.hash, thread.hash), null);
  assert.equal(circleKey('ArrowRight'), 'next');
  assert.equal(circleKey('ArrowLeft'), 'previous');
  assert.equal(circleKey('ArrowUp'), null);
  assert.equal(circleKey('j'), null);
});
