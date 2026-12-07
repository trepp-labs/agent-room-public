import assert from 'node:assert/strict';
import test from 'node:test';
import { NO_CIRCLE, seatedList } from '../src/ui/shared-thread.js';
import { installDom } from './helpers.js';

test('an empty circle says one quiet line', (t) => {
  installDom(t);
  for (const seats of [[], undefined]) {
    const line = seatedList(seats, () => null);
    assert.equal(line.className, 'hint');
    assert.equal(line.textContent, NO_CIRCLE);
  }
});
