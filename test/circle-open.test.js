import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindCircleOpen, OPEN_LINE, circleSeats, leaveOpen, personLeft } from '../src/ui/circle-open.js';
import { installDom } from './helpers.js';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function seat(dom, strip, id) {
  const item = dom.add('li', '', strip);
  const chip = dom.add('span', '', item);
  chip.className = 'circle-seat';
  chip.setAttribute('data-id', id);
  chip.textContent = id;
  return chip;
}

function address() {
  return { hash: location.hash, href: location.href };
}

test('a person who leaves an occupied circle opens one seat, and the last person does not', () => {
  assert.deepEqual(circleSeats(['architect', 'gpt', 'architect', '../leave', '']), ['architect', 'gpt']);
  assert.deepEqual(personLeft(['architect', 'gpt'], 'architect'), {
    seats: ['gpt'],
    closed: false,
    line: OPEN_LINE,
    left: true,
  });
  assert.deepEqual(personLeft(['architect', 'gpt', 'scout'], 'gpt'), {
    seats: ['architect', 'scout'],
    closed: false,
    line: OPEN_LINE,
    left: true,
  });
  assert.deepEqual(personLeft(['architect'], 'architect'), {
    seats: [],
    closed: true,
    line: '',
    left: true,
  });
  assert.equal(personLeft(['architect'], 'gpt').left, false);
  assert.equal(personLeft(['architect'], '#/threads/room-daily').left, false);
  assert.equal(personLeft([], 'architect').closed, false);
  assert.equal(personLeft([], 'architect').line, '');
  assert.equal(OPEN_LINE.includes('\n'), false);
  assert.equal(OPEN_LINE, 'One seat is open.');
});

test('a person leaving a seated circle shows one line and keeps the address', (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const hearth = dom.add('section', '', home);
  hearth.setAttribute('data-room', 'hearth');
  const circle = dom.add('div', 'house-circle', hearth);
  const status = dom.add('p', 'circle-status', circle);
  status.textContent = 'Joined the circle.';
  const strip = dom.add('ul', 'circle-presence', circle);
  strip.className = 'circle-presence';
  strip.hidden = false;
  strip.setAttribute('data-circle', 'circle-1');
  seat(dom, strip, 'architect');
  seat(dom, strip, 'gpt');
  location.hash = '#/threads/circle-1';
  location.href = 'http://127.0.0.1:4310/#/threads/circle-1';
  const held = address();

  const stayed = leaveOpen(document.body, ['architect', 'gpt'], 'gpt');
  const line = document.getElementById('circle-open');
  assert.equal(stayed.closed, false);
  assert.equal(stayed.line, OPEN_LINE);
  assert.deepEqual(stayed.seats, ['architect']);
  assert.equal(line.textContent, OPEN_LINE);
  assert.equal(line.hidden, false);
  assert.equal(line.parentNode, circle);
  assert.equal(line.getAttribute('role'), 'status');
  assert.equal(document.body.querySelectorAll('#circle-open').length, 1);
  assert.equal(line.querySelector?.('a') ?? null, null);
  assert.equal(strip.querySelector('a'), null);
  assert.deepEqual([...strip.querySelectorAll('.circle-seat')].map((node) => node.getAttribute('data-id')), ['architect']);
  assert.equal(status.textContent, 'Joined the circle.');
  assert.equal(circle.getAttribute('data-joined'), null);
  assert.deepEqual(address(), held);
  assert.equal(home.hidden, false);

  const stranger = leaveOpen(document.body, stayed.seats, '#/threads/room-daily');
  assert.equal(stranger.left, false);
  assert.equal(line.textContent, OPEN_LINE);
  assert.deepEqual(address(), held);

  const closed = leaveOpen(document.body, stayed.seats, 'architect');
  assert.equal(closed.closed, true);
  assert.equal(closed.line, '');
  assert.equal(line.textContent, '');
  assert.equal(line.hidden, true);
  assert.equal(line.parentNode, circle);
  assert.notEqual(line.textContent, OPEN_LINE);
  assert.deepEqual([...strip.querySelectorAll('.circle-seat')].map((node) => node.getAttribute('data-id')), ['architect']);
  assert.deepEqual(address(), held);
  assert.equal(home.hidden, false);
});

test('a strip that loses a person shows the line, and an empty strip does not', (t) => {
  const dom = installDom(t);
  const room = dom.add('section', 'panel-room');
  const entry = dom.add('div', '', room);
  entry.className = 'shared-entry';
  location.hash = '#/';
  location.href = 'http://127.0.0.1:4310/#/';
  const held = address();
  const strip = dom.add('ul', 'circle-presence', room);
  seat(dom, strip, 'architect');
  seat(dom, strip, 'gpt');
  const bound = bindCircleOpen(document);
  assert.equal(bound.line.hidden, true);
  assert.equal(bound.line.textContent, '');
  assert.equal(bound.line.parentNode, entry);
  assert.equal(bound.note().left, false);
  assert.deepEqual(address(), held);

  strip.querySelector('.circle-seat').parentNode.remove();
  const open = bound.note();
  assert.equal(open.closed, false);
  assert.equal(open.line, OPEN_LINE);
  assert.equal(bound.line.textContent, OPEN_LINE);
  assert.equal(bound.line.hidden, false);
  assert.equal(bound.line.parentNode, entry);
  assert.deepEqual(address(), held);

  strip.querySelector('.circle-seat').parentNode.remove();
  const closed = bound.note();
  assert.equal(closed.closed, true);
  assert.equal(closed.line, '');
  assert.equal(bound.line.textContent, '');
  assert.equal(bound.line.hidden, true);
  assert.deepEqual(address(), held);

  seat(dom, strip, 'scout');
  assert.equal(bound.note().left, false);
  assert.equal(bound.line.textContent, '');
  assert.deepEqual(address(), held);
});

test('the open seat is a bind, and the house page can serve it', async () => {
  const source = fs.readFileSync(path.join(root, 'src/ui/circle-open.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/ui/circle-open.css'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/ui/app.js'), 'utf8');
  const page = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  const routes = fs.readFileSync(path.join(root, 'src/api/routes.js'), 'utf8');
  assert.equal(source.includes('location.hash'), false);
  assert.equal(source.includes('location.href'), false);
  assert.equal(source.includes('doorway.js'), false);
  assert.equal(source.includes('tableau.js'), false);
  assert.match(app, /import \{ bindCircleOpen \} from '\.\/circle-open\.js';/);
  const boot = app.slice(app.indexOf('function boot'));
  const call = boot.indexOf('bindCircleOpen(document)');
  const after = boot.indexOf('bindDoorway(');
  assert.ok(after >= 0 && call > after);
  assert.equal(app.split("import { bindCirclePresence } from './circle-presence.js';").length, 2);
  const house = page.slice(page.indexOf('id="house-circle"'), page.indexOf('id="hearth-paper"'));
  assert.match(house, /id="circle-open"/);
  assert.doesNotMatch(house.slice(house.indexOf('id="circle-open"'), house.indexOf('id="circle-open"') + 160), /href=|data-door/);
  assert.match(page, /href="\/ui\/circle-open\.css"/);
  assert.match(routes, /\/ui\/circle-open\.js/);
  assert.match(routes, /\/ui\/circle-open\.css/);
  assert.match(css, /\.circle-open/);
  assert.doesNotMatch(css, /@keyframes|animation/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'circle-open-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const html = await fetch(`${base}/`);
    assert.equal(html.status, 200);
    const text = await html.text();
    assert.match(text, /href="\/ui\/circle-open\.css"/);
    assert.match(text, /id="circle-open"/);
    const style = await fetch(`${base}/ui/circle-open.css`);
    assert.equal(style.status, 200);
    assert.match(await style.text(), /\.circle-open/);
    const script = await fetch(`${base}/ui/circle-open.js`);
    assert.equal(script.status, 200);
    assert.match(await script.text(), /One seat is open\./);
    const appScript = await fetch(`${base}/ui/app.js`);
    assert.equal(appScript.status, 200);
    const bootScript = await appScript.text();
    assert.match(bootScript, /bindCircleOpen\(document\)/);
    assert.equal(bootScript.includes("import { bindCirclePresence } from './circle-presence.js';\nimport { bindCirclePresence }"), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
