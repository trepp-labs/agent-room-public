import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MOMENT_KEY } from '../src/ui/banner-layers.js';
import {
  VISIT_MS,
  VISIT_SEEN,
  eveningVisitDue,
  pacificDateKey,
  paintEveningVisit,
  startEveningVisit,
  visitLine,
} from '../src/ui/evening-visit.js';
import { housePhase } from '../src/ui/house-light.js';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { installDom } from './helpers.js';

// December is PST (UTC-8). These instants are wall-clock Pacific on 2026-12-03.
const at = (hh, mm) => new Date(Date.parse(`2026-12-03T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`) + 8 * 60 * 60 * 1000);

const MOMENT = { text: 'Shelf landed.', kind: 'shelf', left: true, scenePlayed: true };

function memory(seed = {}) {
  const bag = new Map(Object.entries(seed));
  return {
    getItem: (key) => (bag.has(key) ? bag.get(key) : null),
    setItem: (key, value) => { bag.set(key, String(value)); },
  };
}

test('the visit is due only in the evening, for a moment that already happened', () => {
  const today = pacificDateKey(at(17, 30));
  assert.equal(eveningVisitDue(housePhase(at(17, 0)), MOMENT, null, today), true);
  assert.equal(eveningVisitDue(housePhase(at(20, 59)), MOMENT, null, today), true);
  assert.equal(eveningVisitDue(housePhase(at(16, 59)), MOMENT, null, today), false);
  assert.equal(eveningVisitDue(housePhase(at(21, 0)), MOMENT, null, today), false);
  assert.equal(eveningVisitDue(housePhase(at(8, 0)), MOMENT, null, today), false);
  assert.equal(eveningVisitDue('evening', { text: '  ' }, null, today), false);
  assert.equal(eveningVisitDue('evening', { text: 'Should we start?' }, null, today), false);
  assert.equal(eveningVisitDue('evening', MOMENT, today, today), false);
  assert.equal(visitLine(MOMENT), 'Shelf landed.');
  assert.equal(visitLine({ text: 'Open a pull?' }), '');
  assert.equal(VISIT_MS, 60_000);
  assert.throws(() => eveningVisitDue('dusk', MOMENT, null, today), /unknown house phase dusk/);
});

test('the house shows that moment for a minute and does not ask anything', (t) => {
  const dom = installDom(t);
  dom.add('section', 'house');
  dom.add('ol', 'house-timeline', document.getElementById('house'));
  let waited = 0;
  let hide = null;
  const node = paintEveningVisit(document, MOMENT.text, {
    reduced: false,
    ms: VISIT_MS,
    setTimer: (fn, ms) => { hide = fn; waited = ms; return 1; },
  });
  assert.equal(node.parentNode, document.getElementById('house'));
  assert.equal(node.nextElementSibling?.id, 'house-timeline');
  assert.equal(node.textContent, 'Shelf landed.');
  assert.equal(node.textContent.includes('?'), false);
  assert.equal(node.querySelector('button'), null);
  assert.equal(node.querySelector('a'), null);
  assert.equal(node.querySelector('input'), null);
  assert.equal(node.getAttribute('data-visit'), 'evening');
  assert.equal(node.getAttribute('data-duration'), '60000');
  assert.equal(node.getAttribute('data-motion'), 'scene');
  assert.equal(node.getAttribute('role'), 'status');
  assert.equal(waited, 60_000);
  assert.equal(paintEveningVisit(document, 'Dot stopped.'), node);
  assert.equal(node.textContent, 'Shelf landed.');
  hide();
  assert.equal(node.hidden, true);
  assert.equal(node.hasAttribute('hidden'), true);
});

test('reduced motion keeps the visit still', (t) => {
  const dom = installDom(t);
  dom.add('section', 'house');
  const node = paintEveningVisit(document, 'Fight stopped.', {
    reduced: true,
    setTimer: () => 1,
  });
  assert.equal(node.getAttribute('data-motion'), 'still');
  assert.equal(node.textContent, 'Fight stopped.');
  const css = fs.readFileSync(new URL('../src/ui/evening-visit.css', import.meta.url), 'utf8');
  assert.match(css, /animation:\s*evening-visit 60s linear forwards/);
  assert.match(css, /\.evening-visit\[data-motion="still"\]\s*\{[^}]*animation:\s*none;/);
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.evening-visit\s*\{[^}]*animation:\s*none;/);
  assert.equal(css.includes('display: none'), false);
});

test('a question and a morning hour leave the house alone', (t) => {
  const dom = installDom(t);
  dom.add('section', 'house');
  const storage = memory({
    [MOMENT_KEY]: JSON.stringify({ text: 'Are we starting new work?' }),
  });
  let painted = false;
  const stop = startEveningVisit(document, {
    now: () => at(18, 5),
    storage,
    reduced: true,
    setTimer: () => { painted = true; return 1; },
    repeat: () => 7,
    stopRepeat: () => {},
  });
  assert.equal(document.getElementById('evening-visit'), null);
  assert.equal(painted, false);
  stop();

  storage.setItem(MOMENT_KEY, JSON.stringify(MOMENT));
  const morning = startEveningVisit(document, {
    now: () => at(9, 0),
    storage,
    setTimer: () => 1,
    repeat: () => 8,
    stopRepeat: () => {},
  });
  assert.equal(document.getElementById('evening-visit'), null);
  morning();
});

test('evening shows the saved moment once and does not start work', (t) => {
  const dom = installDom(t);
  dom.add('section', 'house');
  const storage = memory({ [MOMENT_KEY]: JSON.stringify(MOMENT) });
  const source = fs.readFileSync(new URL('../src/ui/evening-visit.js', import.meta.url), 'utf8');
  assert.equal(source.includes('fetch('), false);
  assert.equal(source.includes('/api/'), false);
  let hide = null;
  const stop = startEveningVisit(document, {
    now: () => at(19, 10),
    storage,
    reduced: false,
    setTimer: (fn) => { hide = fn; return 1; },
    repeat: () => 4,
    stopRepeat: () => {},
  });
  const node = document.getElementById('evening-visit');
  assert.equal(node.textContent, 'Shelf landed.');
  assert.equal(node.getAttribute('data-motion'), 'scene');
  assert.equal(storage.getItem(VISIT_SEEN), pacificDateKey(at(19, 10)));
  hide();
  const again = startEveningVisit(document, {
    now: () => at(19, 40),
    storage,
    setTimer: () => { throw new Error('second visit'); },
    repeat: () => 5,
    stopRepeat: () => {},
  });
  assert.equal(node.hidden, true);
  again();
  stop();
});

test('the room serves the visit and the house starts it', async () => {
  const page = fs.readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  assert.match(page, /href="\/ui\/evening-visit\.css"/);
  assert.match(app, /startEveningVisit\(document\)/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evening-visit-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const css = await fetch(`${base}/ui/evening-visit.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /css/);
    assert.match(await css.text(), /evening-visit 60s/);
    const js = await fetch(`${base}/ui/evening-visit.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /export function startEveningVisit/);
  } finally {
    server.close();
  }
});
