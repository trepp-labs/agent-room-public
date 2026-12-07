import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { installDom } from './helpers.js';
import {
  SHIFT, bindTableau, ensureShift, opensAt, presenceStatus, readSeed, roomShift,
  seatNudge, seatedLine, settleTableau,
} from '../src/ui/tableau.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the opening is the entrance, and a chair only shifts a little', () => {
  assert.equal(opensAt(''), true);
  assert.equal(opensAt('#/'), true);
  assert.equal(opensAt('#'), true);
  assert.equal(opensAt(null), true);
  assert.equal(opensAt('#/threads/a'), false);
  assert.equal(opensAt('#/agents/grok'), false);
  assert.equal(opensAt('#/inbox'), false);

  assert.equal(presenceStatus({ presence: { status: 'asleep' } }), 'asleep');
  assert.equal(presenceStatus({ presence: { status: 'online' } }), 'online');
  assert.equal(presenceStatus({ presence: 'away' }), 'away');
  assert.equal(presenceStatus({ presence: { status: 'elsewhere' } }), 'idle');
  assert.equal(presenceStatus({}), 'idle');

  assert.equal(seatedLine([]), 'The seats are in their chairs.');
  assert.equal(seatedLine([{ name: 'Scout' }]), 'Scout is in a chair.');
  assert.equal(seatedLine([{ name: 'Scout' }, { name: 'Dot' }]), 'Scout, and Dot are in their chairs.');

  const still = roomShift(0.5);
  assert.equal(still.lean, 0);
  assert.equal(still.lamp, SHIFT.lampBase);
  for (let step = 0; step <= 10; step += 1) {
    const seed = step / 10;
    const room = roomShift(seed);
    assert.ok(Math.abs(room.lean) <= SHIFT.lean / 2 + 0.001);
    assert.ok(room.lamp >= SHIFT.lampBase - SHIFT.lampSpread / 2 - 0.001);
    assert.ok(room.lamp <= SHIFT.lampBase + SHIFT.lampSpread / 2 + 0.001);
    for (let index = 0; index < 8; index += 1) {
      const nudge = seatNudge(seed, index);
      assert.ok(Math.abs(nudge.x) <= SHIFT.x / 2 + 0.001);
      assert.ok(Math.abs(nudge.y) <= SHIFT.y / 2 + 0.001);
      assert.ok(Math.abs(nudge.r) <= SHIFT.r / 2 + 0.001);
      assert.deepEqual(nudge, seatNudge(seed, index));
    }
  }
  assert.notEqual(seatNudge(0, 0).x, seatNudge(1, 0).x);
});

test('a load keeps a shift the page already painted', () => {
  const dom = installDom(test);
  const page = dom.add('html');
  page.style.setProperty('--tableau-lean', '0.250deg');
  page.style.setProperty('--n0-x', '1.00px');
  ensureShift(page, 0.9, 2);
  assert.equal(page.style.getPropertyValue('--tableau-lean'), '0.250deg');
  assert.equal(page.style.getPropertyValue('--n0-x'), '1.00px');
  assert.match(page.style.getPropertyValue('--tableau-lamp'), /%$/);
  assert.match(page.style.getPropertyValue('--n1-x'), /px$/);
  assert.equal(readSeed(page), 0.5);
  page.dataset.tableauSeed = '0.25';
  assert.equal(readSeed(page), 0.25);
});

test('settling keeps the chairs and updates who is asleep', () => {
  const dom = installDom(test);
  const page = dom.add('html');
  globalThis.document.documentElement = page;
  const root = dom.add('div', 'tableau');
  const list = dom.add('ol', '', root);
  list.setAttribute('data-tableau-seats', '');
  const seat = dom.add('li', '', list);
  seat.className = 'tableau-seat';
  seat.dataset.seat = 'claude';
  seat.setAttribute('data-seat', 'claude');
  const name = dom.add('p', '', seat);
  name.className = 'tableau-name';
  name.textContent = 'Claude Hub';
  const described = dom.add('p', 'tableau-described', root);
  settleTableau(root, [{ id: 'claude', name: 'Claude Hub', color: '#d08a4c', presence: { status: 'asleep' } }], 0.2, 'night');
  assert.equal(seat.dataset.presence, 'asleep');
  assert.equal(name.textContent, 'Claude Hub');
  assert.equal(described.textContent, 'Claude Hub is in a chair.');
  assert.equal(page.dataset.tableauPhase, 'night');
  assert.equal(list.children.length, 1);

  settleTableau(root, [
    { id: 'claude', name: 'Claude Hub', color: '#d08a4c', presence: { status: 'online' } },
    { id: 'scribe', name: 'Scribe', color: '#7aa2f7', presence: { status: 'idle' } },
  ], 0.2, 'morning');
  assert.equal(list.children.length, 2);
  assert.equal(list.children[0], seat);
  assert.equal(seat.dataset.presence, 'online');
  assert.equal(list.children[1].dataset.seat, 'scribe');
  assert.equal(list.children[1].querySelector('.tableau-name').textContent, 'Scribe');
  assert.equal(described.textContent, 'Claude Hub, and Scribe are in their chairs.');

  settleTableau(root, [
    { id: 'scribe', name: 'Scribe', color: '#7aa2f7', presence: { status: 'away' } },
    { id: 'claude', name: 'Claude Hub', color: '#d08a4c', presence: { status: 'asleep' } },
  ], 0.2, 'night');
  assert.equal(list.children[0].dataset.seat, 'claude');
  assert.equal(list.children[1].dataset.seat, 'scribe');
  assert.equal(list.children[1].dataset.presence, 'away');
  assert.equal(described.textContent, 'Claude Hub, and Scribe are in their chairs.');
});

test('a click enters the chat once', () => {
  const names = new Set(['tableau-open']);
  const page = {
    classList: {
      contains: (name) => names.has(name),
      add: (name) => names.add(name),
      remove: (name) => names.delete(name),
    },
  };
  const handlers = new Map();
  const listen = (node) => {
    node.addEventListener = (type, fn) => {
      handlers.set(`${node.id}:${type}`, fn);
    };
  };
  const button = { id: 'tableau-enter', focus() { button.focused = true; } };
  const root = {
    id: 'tableau',
    dataset: {},
    hidden: false,
    className: '',
    classList: {
      add(name) { root.className = `${root.className} ${name}`.trim(); },
      remove(name) { root.className = root.className.replace(name, '').trim(); },
      contains(name) { return root.className.split(/\s+/).includes(name); },
    },
    querySelector(sel) { return sel === '#tableau-enter' ? button : null; },
  };
  listen(button);
  listen(root);
  const keys = new Map();
  const prev = globalThis.document;
  globalThis.document = {
    documentElement: page,
    addEventListener(type, fn) { keys.set(type, fn); },
  };
  let entered = 0;
  try {
    bindTableau(root, { onEnter() { entered += 1; } });
    assert.equal(button.focused, true);
    assert.equal(root.dataset.bound, 'true');
    bindTableau(root, { onEnter() { entered += 1; } });
    handlers.get('tableau-enter:click')();
    handlers.get('tableau-enter:click')();
    assert.equal(names.has('tableau-open'), false);
    assert.equal(root.classList.contains('is-leaving'), true);
    assert.equal(entered, 0);
    handlers.get('tableau:animationend')();
    assert.equal(entered, 1);
    assert.equal(root.hidden, true);
    handlers.get('tableau:animationend')();
    assert.equal(entered, 1);

    const quiet = { ...page, classList: { contains: () => false, add() {}, remove() {} } };
    const again = {
      id: 'tableau',
      dataset: {},
      hidden: false,
      className: '',
      classList: {
        add() {},
        remove() {},
        contains: () => false,
      },
      querySelector() { return null; },
      addEventListener() {},
    };
    globalThis.document = {
      documentElement: quiet,
      addEventListener(type, fn) { keys.set(type, fn); },
    };
    bindTableau(again, { onEnter() { entered += 1; } });
    keys.get('keydown')({ key: 'Escape', preventDefault() {} });
    assert.equal(entered, 1);
  } finally {
    globalThis.document = prev;
  }
});

test('the entrance paints the seven chairs and serves the scene', async () => {
  const html = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  assert.match(html, /id="tableau"/);
  assert.match(html, /id="tableau-enter"/);
  assert.match(html, /The room is sitting\./);
  assert.equal(html.includes('setInterval'), false);
  for (const salt of [SHIFT.saltA, SHIFT.saltB, SHIFT.saltC, SHIFT.lean, SHIFT.x, SHIFT.y, SHIFT.r]) {
    assert.equal(html.includes(String(salt)), true, String(salt));
  }
  const tableau = html.slice(html.indexOf('id="tableau"'), html.indexOf('id="main"'));
  const seats = [...tableau.matchAll(/data-seat="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(seats, ['claude', 'architect', 'scout', 'grok', 'gpt', 'steward', 'eggbot']);
  assert.equal((tableau.match(/class="cushion pillow"/g) || []).length, 7);
  assert.match(fs.readFileSync(path.join(root, 'src/ui/tableau.css'), 'utf8'), /content: "WT"/);
  for (const name of ['Claude Hub', 'Architect', 'Scout', 'TOP DAWG', 'ChatGPT Dot', 'Floor Steward', 'dr eggbot']) {
    assert.equal(html.includes(name), true, name);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tableau-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /id="tableau-enter"/);
    const css = await fetch(`${base}/ui/tableau.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /css/);
    assert.match(await css.text(), /tableau-breath/);
    const js = await fetch(`${base}/ui/tableau.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /export function seatNudge/);
  } finally {
    server.close();
  }
});
