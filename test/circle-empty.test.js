import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CIRCLE_EMPTY, bindCircleEmpty, circleEmptyLine, currentCircle, paintCircleEmpty, seatIds,
} from '../src/ui/circle-empty.js';
import { installDom } from './helpers.js';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function room(dom) {
  const home = dom.add('section', 'view-home');
  const panel = dom.add('section', 'panel-room', home);
  const entry = dom.add('div', '', panel);
  entry.className = 'shared-entry';
  const line = dom.add('p', 'circle-empty', entry);
  line.className = 'hint circle-empty';
  line.setAttribute('role', 'status');
  line.hidden = true;
  line.setAttribute('hidden', '');
  return { home, panel, entry, line };
}

test('an empty shared circle is one quiet line, and a seated one is not', () => {
  const empty = { id: 'circle-1', shared: true, seats: [] };
  const seated = { id: 'circle-1', shared: true, seats: ['architect', 'gpt', 'architect', '../leave'] };
  assert.deepEqual(seatIds(seated), ['architect', 'gpt']);
  assert.deepEqual(seatIds(empty), []);
  assert.deepEqual(seatIds({ shared: true }), []);
  assert.equal(circleEmptyLine(empty), CIRCLE_EMPTY);
  assert.equal(circleEmptyLine(seated), '');
  assert.equal(circleEmptyLine({ id: 'room-daily', room: 'daily', seats: [] }), '');
  assert.equal(circleEmptyLine(null), '');
  assert.equal(currentCircle({ threads: [seated, { shared: true, id: 'later', seats: [] }] }).id, 'circle-1');
  assert.equal(currentCircle({ threads: [{ id: 'room-daily', room: 'daily', seats: [] }] }), null);
  assert.equal(currentCircle(null), null);
});

test('no seats shows the line in the room and leaves the address alone', async (t) => {
  const dom = installDom(t);
  const page = room(dom);
  location.hash = '#/';
  const calls = [];
  let home = {
    threads: [
      { id: 'room-daily', room: 'daily', seats: [] },
      { id: 'circle-1', shared: true, seats: ['../leave', '', 'nope seat'] },
    ],
  };
  const pending = bindCircleEmpty(document, {
    api: async (url) => {
      calls.push(url);
      if (url === '/api/home') return home;
      throw new Error(`unexpected ${url}`);
    },
  });
  const line = await pending;
  assert.deepEqual(calls, ['/api/home']);
  assert.equal(line, page.line);
  assert.equal(line.hidden, false);
  assert.equal(line.textContent, CIRCLE_EMPTY);
  assert.equal(line.getAttribute('role'), 'status');
  assert.equal(line.parentNode, page.entry);
  assert.equal(line.parentNode.parentNode, page.panel);
  assert.equal(page.home.hidden, false);
  assert.equal(location.hash, '#/');
  assert.equal(line.querySelector('a'), null);
  assert.equal(line.querySelector('[href]'), null);
  assert.equal(line.querySelector('[data-door]'), null);
  assert.equal(document.body.querySelectorAll('#circle-empty').length, 1);

  home = { threads: [{ id: 'circle-1', shared: true, seats: ['architect'] }] };
  const seated = await pending.refresh();
  assert.equal(seated, page.line);
  assert.equal(seated.hidden, true);
  assert.equal(seated.textContent, '');
  assert.equal(location.hash, '#/');
  assert.equal(page.home.hidden, false);
  assert.equal(document.body.querySelectorAll('#circle-empty').length, 1);
});

test('a home event can clear the line without another read or a new address', async (t) => {
  const dom = installDom(t);
  const page = room(dom);
  location.hash = '#/inbox';
  const heard = [];
  document.addEventListener = (type, handler) => { heard.push({ type, handler }); };
  const pending = bindCircleEmpty(document, {
    api: async () => ({ threads: [{ id: 'circle-1', shared: true, seats: [] }] }),
  });
  const line = await pending;
  assert.equal(line.textContent, CIRCLE_EMPTY);
  assert.equal(heard.length, 1);
  assert.equal(heard[0].type, 'agent-room:home');
  heard[0].handler({ detail: { agents: [], threads: [{ id: 'circle-1', shared: true, seats: ['gpt'] }] } });
  assert.equal(line.hidden, true);
  assert.equal(line.textContent, '');
  assert.equal(location.hash, '#/inbox');
  assert.equal(page.home.hidden, false);
  heard[0].handler({ detail: { agents: [] } });
  assert.equal(line.hidden, true);
  assert.equal(location.hash, '#/inbox');
});

test('a missing circle or a failed read leaves the house as it was', async (t) => {
  const dom = installDom(t);
  const page = room(dom);
  location.hash = '#/';
  const line = await bindCircleEmpty(document, {
    api: async () => { throw new Error('no home'); },
  });
  assert.equal(line.hidden, true);
  assert.equal(line.textContent, '');
  assert.equal(line.parentNode, page.entry);
  assert.equal(page.home.hidden, false);
  assert.equal(location.hash, '#/');

  paintCircleEmpty(document.body, { id: 'room-build', room: 'build', shared: false, seats: [] });
  assert.equal(line.hidden, true);
  assert.equal(line.textContent, '');
  paintCircleEmpty(document.body, null);
  assert.equal(line.hidden, true);
  assert.equal(location.hash, '#/');
});

test('the line is a bind, and the house page can serve it', async () => {
  const source = fs.readFileSync(path.join(root, 'src/ui/circle-empty.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src/ui/circle-empty.css'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src/ui/app.js'), 'utf8');
  const page = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  const routes = fs.readFileSync(path.join(root, 'src/api/routes.js'), 'utf8');
  assert.match(source, /bindCircleEmpty\(document, \{ api \}\)/);
  assert.match(app, /import \{ bindCircleEmpty \} from '\.\/circle-empty\.js';/);
  const boot = app.slice(app.indexOf('function boot'));
  const call = boot.indexOf('bindCircleEmpty(document, { api })');
  const after = boot.indexOf('bindDoorway(');
  assert.ok(after >= 0 && call > after, 'boot wires the line after the doorway');
  assert.match(app, /threads: state\.threads/);
  assert.equal(source.includes('location.hash'), false);
  assert.equal(source.includes('location.href'), false);
  assert.equal(source.includes('#/threads'), false);
  assert.match(page, /href="\/ui\/circle-empty\.css"/);
  assert.match(page, /id="circle-empty"/);
  const roomPanel = page.slice(page.indexOf('id="panel-room"'), page.indexOf('id="view-thread"'));
  assert.match(roomPanel, /id="circle-empty"/);
  assert.doesNotMatch(roomPanel.slice(roomPanel.indexOf('id="circle-empty"'), roomPanel.indexOf('id="circle-empty"') + 160), /href=|data-door/);
  assert.match(routes, /\/ui\/circle-empty\.js/);
  assert.match(routes, /\/ui\/circle-empty\.css/);
  assert.match(css, /\.circle-empty/);
  assert.doesNotMatch(css, /infinite/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'circle-empty-'));
  const registry = loadRegistry({ dataDir: dir });
  for (const agent of registry.list()) registry.setReply(agent.id, async () => { throw new Error(`woken ${agent.id}`); });
  const server = createServer({ dataDir: dir, registry });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const html = await fetch(`${base}/`);
    assert.equal(html.status, 200);
    const body = await html.text();
    assert.match(body, /id="circle-empty"/);
    assert.match(body, /href="\/ui\/circle-empty\.css"/);
    const style = await fetch(`${base}/ui/circle-empty.css`);
    assert.equal(style.status, 200);
    assert.match(await style.text(), /\.circle-empty/);
    const script = await fetch(`${base}/ui/circle-empty.js`);
    assert.equal(script.status, 200);
    assert.match(await script.text(), /export function bindCircleEmpty/);

    const before = await fetch(`${base}/api/home`);
    const quiet = await before.json();
    assert.equal(currentCircle(quiet), null);

    const opened = await fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shared: true }),
    });
    assert.equal(opened.status, 201);
    const chat = await opened.json();
    assert.ok(Array.isArray(chat.seats) && chat.seats.length > 0);
    assert.equal(chat.hash, undefined);
    assert.equal(chat.href, undefined);
    const after = await fetch(`${base}/api/home`);
    const house = await after.json();
    const circle = currentCircle(house);
    assert.equal(circle.id, chat.id);
    assert.equal(circleEmptyLine(circle), '');
    assert.equal(circleEmptyLine({ ...circle, seats: [] }), CIRCLE_EMPTY);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
