import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createPollLoop } from '../src/ui/poll-loop.js';

function fakePollLoop() {
  let at = 0;
  let timer;
  let isHidden = false;
  let visibility = () => {};
  const register = createPollLoop({
    now: () => at,
    hidden: () => isHidden,
    onVisibility: (change) => { visibility = change; },
    setTimer: (callback, delay) => {
      assert.equal(timer, undefined, 'at most one timer');
      timer = { callback, due: at + delay };
      return timer;
    },
    clearTimer: (id) => { if (id === timer) timer = undefined; },
  });
  return {
    register,
    next: () => timer?.due,
    async setHidden(value) {
      isHidden = value;
      visibility();
      await setImmediate();
    },
    async goTo(time) {
      at = time;
      if (timer && timer.due <= at) {
        const { callback } = timer;
        timer = undefined;
        callback();
      }
      await setImmediate();
    },
  };
}

test('poll registrations run immediately, share one timer and unregister', async () => {
  const loop = fakePollLoop();
  const ran = [];
  const first = loop.register(() => ran.push('first'), 10);
  const second = loop.register(() => ran.push('second'), 15);
  await loop.goTo(0);
  assert.deepEqual(ran, ['first', 'second']);
  assert.equal(loop.next(), 10);
  await loop.goTo(10);
  await loop.goTo(15);
  await loop.goTo(20);
  await loop.goTo(30);
  assert.deepEqual(ran, ['first', 'second', 'first', 'second', 'first', 'first', 'second']);
  first();
  assert.equal(loop.next(), 45);
  second();
  assert.equal(loop.next(), undefined);
  await loop.goTo(50);
  assert.equal(ran.length, 7);
});

test('a slow widget does not overlap its refresh or delay other widgets', async () => {
  const loop = fakePollLoop();
  let release;
  let slowRuns = 0;
  let fastRuns = 0;
  const unregister = loop.register(() => {
    slowRuns++;
    return new Promise((resolve) => { release = resolve; });
  }, 10);
  const stopFast = loop.register(() => { fastRuns++; }, 5);
  await loop.goTo(0);
  await loop.goTo(5);
  await loop.goTo(10);
  await loop.goTo(15);
  assert.equal(slowRuns, 1);
  assert.equal(fastRuns, 4);
  unregister();
  stopFast();
  release();
  await loop.goTo(20);
  assert.equal(loop.next(), undefined);
});

test('a hidden tab polls nothing and catches up once when shown', async () => {
  const loop = fakePollLoop();
  let runs = 0;
  loop.register(() => { runs++; }, 10);
  await loop.goTo(0);
  assert.equal(runs, 1);
  await loop.setHidden(true);
  assert.equal(loop.next(), undefined, 'no timer while hidden');
  await loop.goTo(45);
  assert.equal(runs, 1);
  await loop.setHidden(false);
  assert.equal(loop.next(), 45, 'the overdue refresh is due now');
  await loop.goTo(45);
  assert.equal(runs, 2, 'one catch-up refresh, not one per missed interval');
  assert.equal(loop.next(), 50);
});
