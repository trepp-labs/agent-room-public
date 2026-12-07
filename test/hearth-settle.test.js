import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { installDom } from './helpers.js';
import { HEARTH_SETTLE_MS, bindHearthSettle, clickLandsOnHearth, playHearthSettle } from '../src/ui/hearth-settle.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function read(name) {
  return fs.readFileSync(path.join(root, name), 'utf8');
}

test('the hearth settles about a pixel and eases back, with no flash', () => {
  const css = read('src/ui/hearth-settle.css');
  const html = read('src/ui/index.html');
  const app = read('src/ui/app.js');
  const routes = read('src/api/routes.js');

  assert.match(css, /\.tableau-hearth\.is-settling \{[\s\S]*animation: hearth-settle 560ms ease-in-out both;/);
  assert.match(css, /@keyframes hearth-settle \{[\s\S]*translateY\(0\)[\s\S]*translateY\(1px\)[\s\S]*translateY\(0\)/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*\.tableau-hearth\.is-settling \{[\s\S]*animation: none;/);
  assert.equal(css.includes('opacity'), false);
  assert.equal(css.includes('filter'), false);
  assert.equal(css.includes('brightness'), false);
  assert.equal(css.includes('flash'), false);
  assert.equal(css.includes('box-shadow'), false);
  const pixels = [...css.matchAll(/(-?\d+(?:\.\d+)?)px/g)].map((match) => Math.abs(Number(match[1])));
  assert.deepEqual(pixels, [1]);
  assert.equal(HEARTH_SETTLE_MS, 560);

  assert.match(html, /href="\/ui\/hearth-settle\.css"/);
  assert.match(app, /bindHearthSettle\(\$\('tableau'\)\)/);
  assert.match(routes, /\['\/ui\/hearth-settle\.js', 'hearth-settle\.js'\]/);
  assert.match(routes, /\['\/ui\/hearth-settle\.css', 'hearth-settle\.css'\]/);
  assert.equal(read('src/ui/tableau.js').includes('hearth-settle'), false);
  assert.equal(read('src/ui/tableau.js').includes('is-settling'), false);
  assert.equal(read('src/ui/doorway.js').includes('hearth-settle'), false);
  assert.equal(read('src/ui/doorway.js').includes('is-settling'), false);
});

test('a click settles the hearth, and a second click eases from the top again', (t) => {
  const dom = installDom(t);
  const scene = dom.add('div', 'tableau');
  const hearth = dom.add('div', '', scene);
  hearth.className = 'tableau-hearth';
  const ember = dom.add('div', '', hearth);
  ember.className = 'tableau-ember';
  const lamp = dom.add('div', '', scene);
  lamp.className = 'tableau-lamp';
  const listeners = [];
  scene.addEventListener = (type, fn, capture) => listeners.push({ type, fn, capture });
  let reads = 0;
  Object.defineProperty(hearth, 'offsetWidth', { get() { reads += 1; return 148; } });
  const queued = [];
  const timers = {
    setTimer(fn, ms) {
      const handle = { fn, ms, cleared: false };
      queued.push(handle);
      return handle;
    },
    clearTimer(handle) {
      if (handle) handle.cleared = true;
    },
  };

  assert.equal(playHearthSettle(null, timers), false);
  assert.equal(bindHearthSettle(scene, timers)?.hearth, hearth);
  assert.equal(bindHearthSettle(scene, timers)?.onClick, undefined);
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].type, 'click');
  assert.equal(listeners[0].capture, true);

  let stopped = 0;
  let prevented = 0;
  listeners[0].fn({
    target: ember,
    preventDefault() { prevented += 1; },
    stopPropagation() { stopped += 1; },
  });
  assert.equal(stopped, 1);
  assert.equal(prevented, 1);
  assert.equal(hearth.classList.contains('is-settling'), true);
  assert.equal(hearth.classList.contains('is-settled'), false);
  assert.equal(reads, 1);
  assert.equal(queued[0].ms, HEARTH_SETTLE_MS);
  assert.equal(hearth.style.getPropertyValue('opacity'), '');
  assert.equal(hearth.style.getPropertyValue('filter'), '');

  listeners[0].fn({
    target: lamp,
    stopPropagation() { stopped += 1; },
  });
  assert.equal(stopped, 1);
  assert.equal(queued.length, 1);

  listeners[0].fn({
    target: hearth,
    stopPropagation() { stopped += 1; },
  });
  assert.equal(queued[0].cleared, true);
  assert.equal(queued[1].cleared, false);
  assert.equal(reads, 2);
  assert.equal(hearth.classList.contains('is-settling'), true);
  queued[0].fn();
  assert.equal(hearth.classList.contains('is-settling'), true);
  queued[1].fn();
  assert.equal(hearth.classList.contains('is-settling'), false);

  const enter = dom.add('button', 'tableau-enter', scene);
  const seat = dom.add('li', '', scene);
  seat.className = 'tableau-seat';
  hearth.getBoundingClientRect = () => ({ left: 10, top: 20, right: 110, bottom: 80, width: 100, height: 60 });
  seat.getBoundingClientRect = () => ({ left: 70, top: 20, right: 130, bottom: 90, width: 60, height: 70 });
  const at = (x, y) => ({
    target: enter,
    clientX: x,
    clientY: y,
    preventDefault() { prevented += 1; },
    stopPropagation() { stopped += 1; },
  });
  const before = queued.length;
  listeners[0].fn(at(40, 40));
  assert.equal(queued.length, before + 1);
  assert.equal(clickLandsOnHearth(scene, hearth, at(40, 40)), true);
  listeners[0].fn(at(90, 40));
  assert.equal(queued.length, before + 1);
  assert.equal(clickLandsOnHearth(scene, hearth, at(90, 40)), false);
  listeners[0].fn(at(200, 40));
  assert.equal(queued.length, before + 1);
  assert.equal(clickLandsOnHearth(scene, hearth, at(200, 40)), false);

  assert.equal(bindHearthSettle(dom.add('div'), timers), null);
});

test('the room serves the hearth settle files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-settle-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const css = await fetch(`${base}/ui/hearth-settle.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /css/);
    assert.match(await css.text(), /hearth-settle 560ms ease-in-out/);
    const js = await fetch(`${base}/ui/hearth-settle.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /bindHearthSettle/);
    const page = await fetch(base);
    assert.match(await page.text(), /href="\/ui\/hearth-settle\.css"/);
  } finally {
    server.close();
  }
});
