import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindCircleClose, CLOSING_LINE, circleSeats, depart, leaveCircle } from '../src/ui/circle-close.js';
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

test('a person who is not last leaves one seat, and the last person closes the circle', () => {
  assert.deepEqual(circleSeats(['architect', 'gpt', 'architect', '../leave', '']), ['architect', 'gpt']);
  assert.deepEqual(depart(['architect', 'gpt'], 'architect'), {
    seats: ['gpt'],
    closed: false,
    line: '',
    left: true,
  });
  assert.deepEqual(depart(['architect'], 'architect'), {
    seats: [],
    closed: true,
    line: CLOSING_LINE,
    left: true,
  });
  assert.equal(depart(['architect'], 'gpt').left, false);
  assert.equal(depart(['architect'], 'gpt').closed, false);
  assert.equal(depart([], 'architect').closed, false);
  assert.equal(CLOSING_LINE.includes('\n'), false);
});

test('the last person leaves one closing line, clears the strip, and keeps the address', (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const hearth = dom.add('section', '', home);
  hearth.setAttribute('data-room', 'hearth');
  const paper = dom.add('article', 'hearth-paper', hearth);
  const status = dom.add('p', 'circle-status', hearth);
  status.textContent = 'Joined the circle.';
  location.hash = '#/threads/circle-1';
  location.href = 'http://127.0.0.1:4310/#/threads/circle-1';
  const held = address();

  const strip = dom.add('ul', 'circle-presence', hearth);
  strip.className = 'circle-presence';
  strip.hidden = false;
  strip.setAttribute('data-circle', 'circle-1');
  seat(dom, strip, 'architect');
  const staying = leaveCircle(document.body, ['architect', 'gpt'], 'gpt');
  assert.equal(staying.closed, false);
  assert.equal(staying.line, '');
  assert.deepEqual([...strip.querySelectorAll('.circle-seat')].map((node) => node.getAttribute('data-id')), ['architect']);
  assert.equal(document.getElementById('circle-closing'), null);
  assert.equal(status.textContent, 'Joined the circle.');
  assert.deepEqual(address(), held);
  assert.equal(home.hidden, false);

  const closed = leaveCircle(document.body, staying.seats, 'architect');
  const line = document.getElementById('circle-closing');
  assert.equal(closed.closed, true);
  assert.equal(closed.line, CLOSING_LINE);
  assert.equal(line.textContent, CLOSING_LINE);
  assert.equal(line.hidden, false);
  assert.equal(line.parentNode, hearth);
  assert.equal(strip.parentNode, hearth);
  assert.notEqual(line.parentNode, strip);
  assert.equal(document.body.querySelectorAll('#circle-closing').length, 1);
  assert.equal(strip.querySelector('.circle-seat'), null);
  assert.equal(strip.childNodes.length, 0);
  assert.equal(strip.hidden, true);
  assert.equal(strip.getAttribute('data-circle'), null);
  assert.equal(status.textContent, '');
  assert.equal(strip.querySelector('a'), null);
  assert.equal(line.querySelector?.('a') ?? null, null);
  assert.deepEqual(address(), held);
  assert.equal(home.hidden, false);
  assert.equal(line.nextElementSibling ?? paper, paper);

  leaveCircle(document.body, [], 'architect');
  assert.equal(document.body.querySelectorAll('#circle-closing').length, 1);
  assert.equal(line.textContent, CLOSING_LINE);
  assert.deepEqual(address(), held);
});

test('a strip that falls empty closes once, and a strip that was already empty does not', (t) => {
  const dom = installDom(t);
  dom.add('section', 'view-home');
  location.hash = '#/inbox';
  location.href = 'http://127.0.0.1:4310/#/inbox';
  const held = address();
  const bound = bindCircleClose(document);
  assert.equal(bound.line.hidden, true);
  assert.equal(bound.line.textContent, '');
  assert.equal(bound.note().closed, false);
  assert.deepEqual(address(), held);

  seat(dom, bound.strip, 'architect');
  seat(dom, bound.strip, 'gpt');
  bound.strip.hidden = false;
  assert.equal(bound.note().closed, false);
  assert.equal(bound.line.hidden, true);
  assert.equal(bound.strip.querySelectorAll('.circle-seat').length, 2);

  bound.strip.querySelector('.circle-seat').parentNode.remove();
  assert.equal(bound.note().closed, false);
  assert.equal(bound.line.textContent, '');
  assert.equal(bound.strip.querySelector('.circle-seat').getAttribute('data-id'), 'gpt');

  bound.strip.querySelector('.circle-seat').parentNode.remove();
  const view = bound.note();
  assert.equal(view.closed, true);
  assert.equal(view.line, CLOSING_LINE);
  assert.equal(bound.line.textContent, CLOSING_LINE);
  assert.equal(bound.strip.querySelector('.circle-seat'), null);
  assert.equal(bound.strip.hidden, true);
  assert.equal(document.body.querySelectorAll('#circle-closing').length, 1);
  assert.deepEqual(address(), held);

  assert.equal(bound.note().closed, false);
  assert.equal(bound.line.textContent, CLOSING_LINE);
  assert.deepEqual(address(), held);
});

test('the close is a bind, and the house page can serve it', async () => {
  const source = fs.readFileSync(path.join(root, 'src/ui/circle-close.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/ui/circle-close.css'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/ui/app.js'), 'utf8');
  const page = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  const routes = fs.readFileSync(path.join(root, 'src/api/routes.js'), 'utf8');
  assert.equal(source.includes('location.hash'), false);
  assert.equal(source.includes('location.href'), false);
  assert.equal(source.includes('doorway.js'), false);
  assert.equal(source.includes('tableau.js'), false);
  assert.match(app, /import \{ bindCircleClose \} from '\.\/circle-close\.js';/);
  const boot = app.slice(app.indexOf('function boot'));
  const call = boot.indexOf('bindCircleClose(document)');
  const after = boot.indexOf('bindDoorway(');
  assert.ok(after >= 0 && call > after);
  assert.match(page, /href="\/ui\/circle-close\.css"/);
  assert.match(routes, /\/ui\/circle-close\.js/);
  assert.match(routes, /\/ui\/circle-close\.css/);
  assert.match(css, /\.circle-closing/);
  assert.match(css, /\.circle-presence\[hidden\]/);
  assert.doesNotMatch(css, /@keyframes|animation/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'circle-close-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const html = await fetch(`${base}/`);
    assert.equal(html.status, 200);
    assert.match(await html.text(), /href="\/ui\/circle-close\.css"/);
    const style = await fetch(`${base}/ui/circle-close.css`);
    assert.equal(style.status, 200);
    assert.match(await style.text(), /\.circle-closing/);
    const script = await fetch(`${base}/ui/circle-close.js`);
    assert.equal(script.status, 200);
    assert.match(await script.text(), /export function leaveCircle/);
    const appScript = await fetch(`${base}/ui/app.js`);
    assert.equal(appScript.status, 200);
    assert.match(await appScript.text(), /bindCircleClose\(document\)/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
