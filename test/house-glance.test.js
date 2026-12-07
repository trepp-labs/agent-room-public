import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { chatDebating, countDebates, projectHouseGlance } from '../src/house/glance.js';
import { houseLight, houseLightName, housePhase } from '../src/ui/house-light.js';
import { markLabel } from '../src/ui/house-glance.js';

// December is PST (UTC-8). These instants are wall-clock Pacific on 2026-12-02.
const at = (hh, mm) => Date.parse(`2026-12-02T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`) + 8 * 60 * 60 * 1000;

test('house light follows the Pacific hour', () => {
  assert.equal(housePhase(at(5, 59)), 'night');
  assert.equal(housePhase(at(6, 0)), 'morning');
  assert.equal(housePhase(at(11, 59)), 'morning');
  assert.equal(housePhase(at(12, 0)), 'afternoon');
  assert.equal(housePhase(at(16, 59)), 'afternoon');
  assert.equal(housePhase(at(17, 0)), 'evening');
  assert.equal(housePhase(at(20, 59)), 'evening');
  assert.equal(housePhase(at(21, 0)), 'night');
  assert.equal(houseLight('morning'), 'bright');
  assert.equal(houseLight('afternoon'), 'warm');
  assert.equal(houseLight('evening'), 'dim');
  assert.equal(houseLight('night'), 'dark');
  assert.equal(houseLightName('morning'), 'Morning · bright');
  assert.throws(() => houseLight('dusk'), /unknown house phase/);
});

test('a debate stays open until a closing note, and an archived chat does not count', () => {
  const open = { messages: [{ text: '[TOP DAWG] intent: debate — ship the porch first' }] };
  const closed = {
    messages: [
      { text: '[TOP DAWG] intent: debate — ship the porch first' },
      { text: '[Claude Hub] intent: note — decided, porch first' },
    ],
  };
  const reopened = {
    messages: [
      ...closed.messages,
      { meta: { intent: 'debate' }, text: 'taking it up again' },
    ],
  };
  const notDone = {
    messages: [
      { text: '[TOP DAWG] intent: debate — ship it' },
      { text: '[Claude Hub] intent: note — not done' },
    ],
  };
  assert.equal(chatDebating(open), true);
  assert.equal(chatDebating(closed), false);
  assert.equal(chatDebating(reopened), true);
  assert.equal(chatDebating(notDone), true);
  assert.equal(countDebates([
    open,
    closed,
    notDone,
    { ...open, archivedAt: '2026-12-02T00:00:00Z' },
  ]), 2);
});

test('the glance keeps seat color, counts live seats, and refuses an unknown board count', () => {
  const glance = projectHouseGlance({
    now: at(8, 7),
    debates: 1,
    blockers: 2,
    merges: null,
    agents: [
      { id: 'grok', name: 'TOP DAWG', initials: 'TD', color: '#e2b34d', appearance: { ink: '#1a140e' }, presence: { status: 'online' } },
      { id: 'claude', name: 'Claude Hub', initials: 'CH', color: '#d08a4c', appearance: { ink: '#1a140e' }, presence: { status: 'asleep' } },
    ],
  });
  assert.equal(glance.phase, 'morning');
  assert.equal(glance.light, 'bright');
  assert.deepEqual(glance.seats.map((seat) => [seat.id, seat.color, seat.live]), [
    ['grok', '#e2b34d', true],
    ['claude', '#d08a4c', false],
  ]);
  assert.deepEqual(glance.marks.live, { count: 1, known: true });
  assert.deepEqual(glance.marks.debate, { count: 1, known: true });
  assert.deepEqual(glance.marks.blocker, { count: 2, known: true });
  assert.deepEqual(glance.marks.merged, { count: null, known: false });
  assert.equal(markLabel(glance.marks.merged), 'unknown');
  assert.equal(markLabel(glance.marks.blocker), '2');
  assert.equal(markLabel({ count: 0, known: true }), '0');
});

test('GET /api/house-glance reports seats and an honest unknown when the Board is down', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-glance-'));
  const atIso = '2026-12-02T16:00:00.000Z';
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{
    id: 'debate-1',
    agent: 'grok',
    project: { kind: 'new', name: 'porch' },
    createdAt: atIso,
    messages: [{ id: 'm1', role: 'user', text: '[TOP DAWG] intent: debate — ship the porch first', at: atIso }],
  }]));
  const original = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const href = String(url);
    if (href.startsWith('http://127.0.0.1:') || href.startsWith('http://localhost:')) return original(url, init);
    return Promise.resolve(new Response('down', { status: 503 }));
  };
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const response = await fetch(`http://${HOST}:${server.address().port}/api/house-glance`);
    assert.equal(response.status, 200);
    const glance = await response.json();
    assert.equal(glance.tz, 'America/Los_Angeles');
    assert.equal(glance.seats.find((seat) => seat.id === 'grok').live, true);
    assert.equal(glance.seats.find((seat) => seat.id === 'claude').live, false);
    assert.equal(glance.marks.live.count, 2);
    assert.deepEqual(glance.marks.debate, { count: 1, known: true });
    assert.equal(glance.marks.blocker.known, false);
    assert.equal(glance.marks.merged.known, false);
    assert.equal(new Set(glance.seats.map((seat) => seat.color)).size, glance.seats.length);
  } finally {
    globalThis.fetch = original;
    await new Promise((resolve) => server.close(resolve));
  }
});
