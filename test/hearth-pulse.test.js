import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { installDom } from './helpers.js';
import { HEARTH_QUIET_LINE, hearthMotion, paintHearthPulse, startHearthPulse } from '../src/ui/hearth-pulse.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = (iso) => Date.parse(iso);

function read(name) {
  return fs.readFileSync(path.join(root, name), 'utf8');
}

function room(dom, house, name, className) {
  const node = dom.add('section', '', house);
  node.className = className;
  node.setAttribute('data-room', name);
  node.setAttribute('data-lit', 'false');
  return node;
}

test('night pulses and shows one quiet line; the other hours stay still', (t) => {
  assert.equal(HEARTH_QUIET_LINE, 'The fire is low.');
  assert.equal(HEARTH_QUIET_LINE.includes('\n'), false);
  assert.equal(HEARTH_QUIET_LINE.includes('?'), false);
  assert.equal(hearthMotion('night'), 'slow');
  assert.equal(hearthMotion('morning'), 'still');
  assert.equal(hearthMotion('afternoon'), 'still');
  assert.equal(hearthMotion('last-light'), 'still');
  assert.throws(() => hearthMotion('evening'), /unknown house phase evening/);
  assert.throws(() => hearthMotion('porch'), /unknown house phase porch/);

  const cases = [
    ['2026-12-02T14:59:00Z', 'night', 'slow'], // 6:59am PST
    ['2026-12-02T15:00:00Z', 'morning', 'still'], // 7:00am PST
    ['2026-12-02T19:59:00Z', 'morning', 'still'], // 11:59am PST
    ['2026-12-02T20:00:00Z', 'afternoon', 'still'], // noon PST
    ['2026-12-03T00:59:00Z', 'afternoon', 'still'], // 4:59pm PST
    ['2026-12-03T01:00:00Z', 'last-light', 'still'], // 5:00pm PST
    ['2026-12-03T01:59:00Z', 'last-light', 'still'], // 5:59pm PST
    ['2026-12-03T02:00:00Z', 'night', 'slow'], // 6:00pm PST
    ['2026-12-03T08:00:00Z', 'night', 'slow'], // midnight PST
    ['2026-03-08T14:00:00Z', 'morning', 'still'], // 7:00am PDT
    ['2026-03-09T01:00:00Z', 'night', 'slow'], // 6:00pm PDT
    ['2026-07-15T14:00:00Z', 'morning', 'still'], // 7:00am PDT
    ['2026-07-15T19:00:00Z', 'afternoon', 'still'], // noon PDT
    ['2026-07-16T00:00:00Z', 'last-light', 'still'], // 5:00pm PDT
    ['2026-07-16T01:00:00Z', 'night', 'slow'], // 6:00pm PDT
  ];

  const dom = installDom(t);
  const house = dom.add('section', 'house');
  const porch = room(dom, house, 'porch', 'house-room house-porch');
  const table = room(dom, house, 'table', 'house-room house-table');
  const hearth = room(dom, house, 'hearth', 'house-room house-hearth');
  const purpose = dom.add('p', '', hearth);
  purpose.className = 'house-purpose';
  purpose.textContent = 'Where people sit to talk or decide.';
  const paper = dom.add('article', 'hearth-paper', hearth);
  const idea = dom.add('span', 'hearth-idea', paper);
  idea.textContent = 'Leave the kettle.';
  const desk = room(dom, house, 'night-desk', 'house-room house-night-desk');
  desk.setAttribute('data-lit', 'true');
  const deskText = desk.textContent;

  for (const [iso, phase, motion] of cases) {
    const painted = paintHearthPulse(house, at(iso));
    assert.equal(painted.phase, phase, iso);
    assert.equal(painted.motion, motion, iso);
    assert.equal(hearth.getAttribute('data-pulse'), motion, iso);
    const lines = hearth.querySelectorAll('#hearth-quiet');
    assert.equal(lines.length, 1, iso);
    const line = lines[0];
    assert.equal(line.textContent, HEARTH_QUIET_LINE, iso);
    assert.equal(line.hidden, motion !== 'slow', iso);
    assert.equal(painted.line, motion === 'slow' ? HEARTH_QUIET_LINE : '', iso);
    assert.equal(line.nextElementSibling, paper, iso);
    assert.equal(purpose.textContent, 'Where people sit to talk or decide.', iso);
    assert.equal(idea.textContent, 'Leave the kettle.', iso);
    assert.equal(porch.className, 'house-room house-porch', iso);
    assert.equal(table.getAttribute('data-lit'), 'false', iso);
    assert.equal(desk.getAttribute('data-lit'), 'true', iso);
    assert.equal(desk.textContent, deskText, iso);
    assert.equal(hearth.className, 'house-room house-hearth', iso);
  }
});

test('starting from the clock phase paints once and does not add a timer', (t) => {
  const source = read('src/ui/hearth-pulse.js');
  assert.equal(source.includes('setInterval'), false);
  assert.equal(source.includes('setTimeout'), false);
  assert.equal(source.includes('doorway'), false);
  assert.equal(source.includes('tableau'), false);

  const dom = installDom(t);
  const house = dom.add('section', 'house');
  house.setAttribute('data-phase', 'night');
  const hearth = room(dom, house, 'hearth', 'house-room house-hearth');
  const stop = startHearthPulse(document);
  assert.equal(typeof stop, 'function');
  assert.equal(hearth.getAttribute('data-pulse'), 'slow');
  assert.equal(hearth.querySelector('#hearth-quiet').hidden, false);
  assert.equal(hearth.querySelectorAll('#hearth-quiet').length, 1);
  startHearthPulse(document);
  assert.equal(hearth.querySelectorAll('#hearth-quiet').length, 1);
  stop();

  house.setAttribute('data-phase', 'afternoon');
  paintHearthPulse(house, 'afternoon');
  assert.equal(hearth.getAttribute('data-pulse'), 'still');
  assert.equal(hearth.querySelector('#hearth-quiet').hidden, true);
  assert.equal(paintHearthPulse(house, 'night').line, HEARTH_QUIET_LINE);
});

test('the night pulse is slow, and the page serves it', async () => {
  const css = read('src/ui/hearth-pulse.css');
  const page = read('src/ui/index.html');
  assert.match(css, /\.house\[data-phase="night"\] \.house-hearth,\s*\.house-hearth\[data-pulse="slow"\] \{\s*animation: hearth-pulse 16s ease-in-out infinite;/);
  assert.match(css, /@keyframes hearth-pulse \{/);
  for (const phase of ['morning', 'afternoon', 'last-light']) {
    assert.match(css, new RegExp(`data-phase="${phase}"\\] \\.house-hearth`));
  }
  assert.match(css, /data-phase="morning"\] \.house-hearth,[\s\S]*animation: none;/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*animation: none;/);
  assert.match(css, /\.house:not\(\[data-phase="night"\]\) \.hearth-quiet/);
  assert.equal(css.includes('tableau'), false);
  assert.equal(css.includes('doorway'), false);
  assert.equal(css.includes('inset 3px'), false);
  assert.match(page, /href="\/ui\/hearth-pulse\.css"/);
  assert.match(page, /src="\/ui\/hearth-pulse\.js"/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-pulse-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const sheet = await fetch(`${base}/ui/hearth-pulse.css`);
    assert.equal(sheet.status, 200);
    assert.match(sheet.headers.get('content-type'), /css/);
    assert.match(await sheet.text(), /hearth-pulse 16s/);
    const script = await fetch(`${base}/ui/hearth-pulse.js`);
    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type'), /javascript/);
    assert.match(await script.text(), /The fire is low\./);
    const home = await fetch(`${base}/`);
    const html = await home.text();
    assert.match(html, /href="\/ui\/hearth-pulse\.css"/);
    assert.match(html, /src="\/ui\/hearth-pulse\.js"/);
  } finally {
    server.close();
  }
});
