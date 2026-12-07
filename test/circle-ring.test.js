import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { arrivedIds, bindCircleRing, RING_MS, ringJoinedSeat } from '../src/ui/circle-ring.js';
import { installDom } from './helpers.js';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function seat(parent, id, name) {
  const item = document.createElement('li');
  const chip = document.createElement('span');
  chip.className = 'circle-seat';
  chip.setAttribute('data-id', id);
  chip.textContent = name;
  item.append(chip);
  parent.append(item);
  return chip;
}

function house(dom) {
  const home = dom.add('section', 'view-home');
  const box = dom.add('div', 'house-circle', home);
  box.setAttribute('data-joined', 'false');
  const strip = dom.add('ul', 'circle-presence', box);
  strip.className = 'circle-presence';
  strip.hidden = true;
  return { home, box, strip };
}

test('only a seat that was not already in the circle has just arrived', () => {
  assert.deepEqual(arrivedIds(['architect'], ['architect', 'gpt', 'gpt', '../leave']), ['gpt']);
  assert.deepEqual(arrivedIds([], ['architect']), ['architect']);
  assert.deepEqual(arrivedIds(['gpt'], ['gpt']), []);
  assert.deepEqual(arrivedIds(null, null), []);
  assert.equal(RING_MS, 1000);
});

test('a join gives the new seat a thin ring and leaves the address alone', (t) => {
  const dom = installDom(t);
  const { box, strip } = house(dom);
  location.hash = '#/threads/room-daily';
  const ring = bindCircleRing(document);
  assert.equal(location.hash, '#/threads/room-daily');

  const architect = seat(strip, 'architect', 'Architect');
  box.setAttribute('data-joined', 'true');
  const joined = ring.note();
  assert.deepEqual(joined.ring, ['architect']);
  assert.equal(architect.getAttribute('data-ring'), 'in');
  assert.equal(architect.style.getPropertyValue('--ring-ms'), '1000ms');
  assert.equal(architect.getAttribute('href'), null);
  assert.equal(location.hash, '#/threads/room-daily');

  const again = ring.note();
  assert.deepEqual(again.ring, []);
  assert.equal(architect.getAttribute('data-ring'), 'in');

  strip.replaceChildren();
  const rebuilt = seat(strip, 'architect', 'Architect');
  assert.deepEqual(ring.note().ring, []);
  assert.equal(rebuilt.getAttribute('data-ring'), 'held');
  assert.equal(rebuilt.style.getPropertyValue('--ring-ms'), '');

  const dot = seat(strip, 'gpt', 'ChatGPT Dot');
  const added = ring.note();
  assert.deepEqual(added.ring, ['gpt']);
  assert.equal(dot.getAttribute('data-ring'), 'in');
  assert.equal(rebuilt.getAttribute('data-ring'), 'held');
  assert.equal(location.hash, '#/threads/room-daily');

  box.setAttribute('data-joined', 'false');
  assert.deepEqual(ring.note().ring, []);
  assert.equal(rebuilt.getAttribute('data-ring'), null);
  assert.equal(dot.getAttribute('data-ring'), null);

  box.setAttribute('data-joined', 'true');
  const back = ring.note();
  assert.deepEqual(back.ring, ['architect', 'gpt']);
  assert.equal(rebuilt.getAttribute('data-ring'), 'in');
  assert.equal(dot.getAttribute('data-ring'), 'in');
  assert.equal(location.hash, '#/threads/room-daily');
});

test('a circle that is already joined does not ring the seats it already shows', (t) => {
  const dom = installDom(t);
  const { box, strip } = house(dom);
  box.setAttribute('data-joined', 'true');
  location.hash = '#/';
  const architect = seat(strip, 'architect', 'Architect');
  const ring = bindCircleRing(document);
  assert.equal(architect.getAttribute('data-ring'), null);
  assert.deepEqual(ring.note().ring, []);
  assert.equal(location.hash, '#/');

  const dot = seat(strip, 'gpt', 'ChatGPT Dot');
  assert.deepEqual(ring.note().ring, ['gpt']);
  assert.equal(dot.getAttribute('data-ring'), 'in');
  assert.equal(architect.getAttribute('data-ring'), null);
});

test('the first paint after a reload does not ring, and a later arrival does', (t) => {
  const dom = installDom(t);
  const { box, strip } = house(dom);
  box.setAttribute('data-joined', 'true');
  location.hash = '#/';
  const ring = bindCircleRing(document);
  const architect = seat(strip, 'architect', 'Architect');
  const dot = seat(strip, 'gpt', 'ChatGPT Dot');
  assert.deepEqual(ring.note().ring, []);
  assert.equal(architect.getAttribute('data-ring'), null);
  assert.equal(dot.getAttribute('data-ring'), null);

  const scout = seat(strip, 'scout', 'Scout');
  assert.deepEqual(ring.note().ring, ['scout']);
  assert.equal(scout.getAttribute('data-ring'), 'in');
  assert.equal(architect.getAttribute('data-ring'), null);
  assert.equal(location.hash, '#/');
  assert.equal(ringJoinedSeat(scout, 'nope'), false);
});

test('the ring fades in over a second, stays thin, and is served with the house', async () => {
  const source = fs.readFileSync(path.join(root, 'src/ui/circle-ring.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/ui/circle-ring.css'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/ui/app.js'), 'utf8');
  const page = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  const routes = fs.readFileSync(path.join(root, 'src/api/routes.js'), 'utf8');
  const doorway = fs.readFileSync(path.join(root, 'src/ui/doorway.js'), 'utf8');
  const tableau = fs.readFileSync(path.join(root, 'src/ui/tableau.js'), 'utf8');

  assert.equal(source.includes('location.hash'), false);
  assert.equal(source.includes('location.href'), false);
  assert.equal(source.includes('flash'), false);
  assert.equal(source.includes('setTimeout'), false);
  assert.equal(source.includes('doorway.js'), false);
  assert.equal(source.includes('tableau.js'), false);
  assert.equal(doorway.includes('circle-ring'), false);
  assert.equal(doorway.includes('data-ring'), false);
  assert.equal(tableau.includes('circle-ring'), false);
  assert.equal(tableau.includes('data-ring'), false);

  assert.match(css, /border:\s*1px solid/);
  assert.match(css, /animation-duration:\s*var\(--ring-ms, 1s\)/);
  assert.match(css, /animation-iteration-count:\s*1/);
  assert.match(css, /@keyframes circle-ring-in \{[^}]*from \{ opacity: 0; \}[^}]*to \{ opacity: 1; \}/);
  assert.equal(css.includes('flash'), false);
  assert.equal(css.includes('infinite'), false);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*animation:\s*none/);

  assert.match(app, /import \{ bindCircleRing \} from '\.\/circle-ring\.js';/);
  const boot = app.slice(app.indexOf('function boot'));
  const call = boot.indexOf('bindCircleRing(document)');
  const join = boot.indexOf('startCircleJoin');
  const presence = boot.indexOf('bindCirclePresence');
  assert.ok(join >= 0 && presence > join && call > presence);
  assert.match(page, /href="\/ui\/circle-ring\.css"/);
  assert.match(routes, /\/ui\/circle-ring\.js/);
  assert.match(routes, /\/ui\/circle-ring\.css/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'circle-ring-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const html = await fetch(`${base}/`);
    assert.equal(html.status, 200);
    assert.match(await html.text(), /href="\/ui\/circle-ring\.css"/);
    const style = await fetch(`${base}/ui/circle-ring.css`);
    assert.equal(style.status, 200);
    assert.match(style.headers.get('content-type'), /css/);
    assert.match(await style.text(), /circle-ring-in/);
    const script = await fetch(`${base}/ui/circle-ring.js`);
    assert.equal(script.status, 200);
    assert.match(await script.text(), /export function bindCircleRing/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
