import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindCirclePresence, paintCirclePresence, seatsForCircle } from '../src/ui/circle-presence.js';
import { installDom } from './helpers.js';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ARCHITECT = {
  id: 'architect',
  name: 'Architect',
  initials: 'AR',
  color: '#111111',
  presence: { status: 'online' },
};
const DOT = {
  id: 'gpt',
  name: 'ChatGPT Dot',
  initials: 'CD',
  color: '#222222',
  presence: { status: 'idle' },
};

test('the circle keeps each seat once, in the order the circle names them', () => {
  const seats = seatsForCircle(
    { id: 'circle-1', shared: true, seats: ['architect', 'gpt', 'architect', 'missing', '../leave'] },
    [DOT, ARCHITECT, { id: 'guest', name: 'Guest', kind: 'guest' }],
  );
  assert.deepEqual(seats.map((seat) => seat.id), ['architect', 'gpt', 'missing']);
  assert.equal(seats[0].name, 'Architect');
  assert.equal(seats[1].name, 'ChatGPT Dot');
  assert.equal(seats[2].name, 'missing');
  assert.equal(seatsForCircle({ seats: [] }, [ARCHITECT]).length, 0);
  assert.equal(seatsForCircle(null, [ARCHITECT]).length, 0);
});

test('a join shows the seats in the house and leaves the address alone', async (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const hearth = dom.add('section', '', home);
  hearth.setAttribute('data-room', 'hearth');
  const paper = dom.add('article', 'hearth-paper', hearth);
  location.hash = '#/';
  const calls = [];
  const api = async (url) => {
    calls.push(url);
    if (url === '/api/circle') {
      return { joined: true, circleId: 'circle-1', at: '2026-12-03T04:00:00.000Z', line: 'Joined the circle.' };
    }
    if (url === '/api/chats/circle-1') {
      return { id: 'circle-1', shared: true, seats: ['architect', 'gpt', 'architect'] };
    }
    if (url === '/api/agents') return [ARCHITECT, DOT];
    throw new Error(`unexpected ${url}`);
  };
  const strip = await bindCirclePresence(document, { api });
  assert.deepEqual(calls, ['/api/circle', '/api/chats/circle-1', '/api/agents']);
  assert.equal(location.hash, '#/');
  assert.equal(home.hidden, false);
  assert.equal(strip.hidden, false);
  assert.equal(strip.getAttribute('data-circle'), 'circle-1');
  assert.equal(strip.parentNode, hearth);
  assert.equal(strip.nextElementSibling, paper);
  assert.equal(strip.getAttribute('aria-label'), 'In the circle');
  assert.equal(strip.querySelector('a'), null);
  assert.equal(strip.querySelector('[href]'), null);
  assert.equal(strip.querySelector('[data-door]'), null);
  const chips = [...strip.querySelectorAll('.circle-seat')];
  assert.deepEqual(chips.map((chip) => chip.getAttribute('data-id')), ['architect', 'gpt']);
  assert.equal(chips[0].querySelector('.circle-seat-name').textContent, 'Architect');
  assert.equal(chips[0].getAttribute('data-voice'), 'Rishi');
  assert.equal(chips[0].getAttribute('data-active'), 'true');
  assert.equal(chips[1].getAttribute('data-voice'), 'Dot');
  assert.equal(chips[1].getAttribute('data-active'), null);
  assert.equal(chips[1].getAttribute('data-size'), 'small');

  calls.length = 0;
  const cleared = await bindCirclePresence(document, {
    api: async (url) => {
      calls.push(url);
      if (url === '/api/circle') return { joined: false, circleId: 'circle-1', at: null, line: '' };
      throw new Error(`should not read ${url}`);
    },
  });
  assert.deepEqual(calls, ['/api/circle']);
  assert.equal(cleared.hidden, true);
  assert.equal(cleared.querySelector('.circle-seat'), null);
  assert.equal(cleared.getAttribute('data-circle'), null);
  assert.equal(location.hash, '#/');
  assert.equal(home.hidden, false);
});

test('a circle that is not the joined thread stays off the strip', async (t) => {
  const dom = installDom(t);
  dom.add('section', 'view-home');
  location.hash = '#/inbox';
  const api = async (url) => {
    if (url === '/api/circle') return { joined: true, circleId: 'circle-1' };
    if (url === '/api/chats/circle-1') return { id: 'room-daily', shared: false, room: 'daily', seats: ['grok'] };
    if (url === '/api/agents') return [{ id: 'grok', name: 'TOP DAWG', initials: 'TD' }];
    throw new Error(url);
  };
  const strip = await bindCirclePresence(document, { api });
  assert.equal(strip.hidden, true);
  assert.equal(strip.querySelector('.circle-seat'), null);
  assert.equal(location.hash, '#/inbox');

  paintCirclePresence(document.body, {
    joined: true,
    circleId: 'circle-1',
    seats: seatsForCircle({ seats: ['scout'] }, [{ id: 'scout', name: 'Scout', initials: 'SC', presence: { status: 'asleep' } }]),
  });
  const scout = strip.querySelector('.circle-seat');
  assert.equal(scout.querySelector('.circle-seat-name').textContent, 'Scout');
  assert.equal(scout.getAttribute('data-active'), null);
  assert.equal(location.hash, '#/inbox');
});

test('a missing join leaves the house as it was', async (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const box = dom.add('div', 'house-circle', home);
  location.hash = '#/';
  const strip = await bindCirclePresence(document, {
    api: async () => { throw new Error('no circle'); },
  });
  assert.equal(strip.hidden, true);
  assert.equal(strip.parentNode, box);
  assert.equal(home.hidden, false);
  assert.equal(location.hash, '#/');
  assert.equal(document.body.querySelectorAll('#circle-presence').length, 1);
});

test('the strip is a bind, and the house page can serve it', async () => {
  const source = fs.readFileSync(path.join(root, 'src/ui/circle-presence.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/ui/circle-presence.css'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/ui/app.js'), 'utf8');
  const page = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  const routes = fs.readFileSync(path.join(root, 'src/api/routes.js'), 'utf8');
  assert.match(source, /bindCirclePresence\(document, \{ api \}\)/);
  assert.match(app, /import \{ bindCirclePresence \} from '\.\/circle-presence\.js';/);
  const boot = app.slice(app.indexOf('function boot'));
  const call = boot.indexOf('bindCirclePresence(document, { api })');
  const after = boot.includes('startCircleJoin')
    ? boot.lastIndexOf('startCircleJoin')
    : boot.indexOf('bindDoorway(');
  assert.ok(after >= 0 && call > after, 'boot wires the strip after the join, or after the doorway until that control is in');
  assert.equal(source.includes('location.hash'), false);
  assert.equal(source.includes('location.href'), false);
  assert.equal(source.includes('#/threads'), false);
  assert.match(page, /href="\/ui\/circle-presence\.css"/);
  assert.match(routes, /\/ui\/circle-presence\.js/);
  assert.match(routes, /\/ui\/circle-presence\.css/);
  assert.match(css, /\.circle-presence/);
  assert.doesNotMatch(css, /infinite/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'circle-presence-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const html = await fetch(`${base}/`);
    assert.equal(html.status, 200);
    assert.match(await html.text(), /href="\/ui\/circle-presence\.css"/);
    const style = await fetch(`${base}/ui/circle-presence.css`);
    assert.equal(style.status, 200);
    assert.match(await style.text(), /\.circle-presence/);
    const script = await fetch(`${base}/ui/circle-presence.js`);
    assert.equal(script.status, 200);
    assert.match(await script.text(), /export function bindCirclePresence/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
