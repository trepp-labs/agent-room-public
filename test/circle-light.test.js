import test from 'node:test';
import assert from 'node:assert/strict';
import { readCircleLight } from '../src/ui/circle-light.js';

// Pacific wall time, daylight and standard. Same edges as the house clock.
const MORNING = new Date('2026-07-02T14:00:00Z'); // 7:00 AM PDT
const AFTERNOON = new Date('2026-07-02T19:00:00Z'); // 12:00 PM PDT
const LAST_LIGHT = new Date('2026-07-03T00:30:00Z'); // 5:30 PM PDT
const NIGHT = new Date('2026-12-02T10:37:00Z'); // 2:37 AM PST

const CIRCLE = '#/threads/room-1';

test('the lamp level follows the house hour', () => {
  assert.equal(readCircleLight({ now: MORNING, hash: CIRCLE, circle: { seats: ['gpt'] } }).lampLevel, 'bright');
  assert.equal(readCircleLight({ now: AFTERNOON }).lampLevel, 'warm');
  assert.equal(readCircleLight({ now: LAST_LIGHT }).lampLevel, 'dim');
  assert.equal(readCircleLight({ now: NIGHT }).lampLevel, 'dark');
});

test('the window level follows the house hour', () => {
  assert.equal(readCircleLight({ now: MORNING }).windowLevel, 'bright');
  assert.equal(readCircleLight({ now: AFTERNOON }).windowLevel, 'warm');
  assert.equal(readCircleLight({ now: LAST_LIGHT }).windowLevel, 'dim');
  assert.equal(readCircleLight({ now: NIGHT }).windowLevel, 'dark');
});

test('the strip is empty unless the current circle has a seat', () => {
  assert.equal(readCircleLight({ now: MORNING, hash: '#/' }).stripEmpty, true);
  assert.equal(readCircleLight({ now: MORNING, hash: '#/inbox', circle: { seats: ['gpt'] } }).stripEmpty, true);
  assert.equal(readCircleLight({ now: MORNING, hash: CIRCLE }).stripEmpty, true);
  assert.equal(readCircleLight({ now: MORNING, hash: CIRCLE, circle: { seats: [] } }).stripEmpty, true);
  assert.equal(readCircleLight({ now: MORNING, hash: CIRCLE, circle: { seats: ['  '] } }).stripEmpty, true);
  assert.equal(readCircleLight({ now: MORNING, hash: CIRCLE, circle: { id: 'other', seats: ['gpt'] } }).stripEmpty, true);
  assert.equal(readCircleLight({ now: MORNING, hash: CIRCLE, circle: { id: 'room-1', seats: ['gpt', 'architect'] } }).stripEmpty, false);
  assert.equal(readCircleLight({ now: NIGHT, hash: '#/threads/room-dot-architect', circle: { seats: ['gpt'] } }).stripEmpty, false);
});
