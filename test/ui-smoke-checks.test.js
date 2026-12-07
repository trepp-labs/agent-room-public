import assert from 'node:assert/strict';
import test from 'node:test';
import { bugFor } from '../scripts/ui-smoke.mjs';

test('layout failures identify the follow-up regression', () => {
  assert.match(bugFor({ viewport: '568x320', check: 'direct-thread' }), /^bug 2\b/);
  assert.match(bugFor({ viewport: '720x844', check: 'home-width' }), /^bug 2\b/);
  assert.match(bugFor({ viewport: '390x844', check: 'held-send' }), /^bug 3\b/);
  assert.match(bugFor({ viewport: '390x844', check: 'shelf-strip' }), /^bug 8\b/);
  assert.match(bugFor({ viewport: '1280x900', step: 'profile', check: 'walk' }), /^bug 4\b/);
});
