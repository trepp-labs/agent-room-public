import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { WORK_SELECTOR } from '../src/ui/wave/core/mode.js';

test('the room inbox counts as a work area', () => {
  const parts = WORK_SELECTOR.split(',').map((s) => s.trim());
  for (const id of ['#view-thread', '#view-acp', '#view-room-inbox']) assert.ok(parts.includes(id), id);
});

test('the wave doc lists every allowlisted lane, including layout', async () => {
  const doc = readFileSync(new URL('../docs/wave-ui.md', import.meta.url), 'utf8');
  const src = readFileSync(new URL('../src/api/extra/wave-ui.js', import.meta.url), 'utf8');
  const block = src.match(/\[([^\]]*'theme'[^\]]*)\]/s)[1];
  const lanes = [...block.matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
  assert.ok(lanes.includes('layout'));
  for (const lane of lanes) assert.match(doc, new RegExp('`' + lane + '`'), lane);
});
