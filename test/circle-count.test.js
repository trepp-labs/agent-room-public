import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { circleCountLine, circleSeatIds, seatsInCircle } from '../src/ui/circle-seats.js';
import { paintCircleCount } from '../src/ui/circle-count.js';
import { installDom } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function dataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-circle-count-'));
}

async function start(dir = dataDir()) {
  const registry = loadRegistry({ dataDir: dir });
  for (const agent of registry.list()) registry.setReply(agent.id, async () => { throw new Error(`woken ${agent.id}`); });
  const server = createServer({ dataDir: dir, registry });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const call = async (url, body) => {
    const response = await fetch(base + url, body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const raw = await response.text();
    let data = raw;
    try { data = raw ? JSON.parse(raw) : {}; } catch { /* html */ }
    return { status: response.status, data };
  };
  const stop = () => new Promise((resolve) => server.close(resolve));
  return { call, stop, base };
}

test('the count names one seat or many, and drops a repeated name', () => {
  assert.equal(circleCountLine(0), '0 seats');
  assert.equal(circleCountLine(1), '1 seat');
  assert.equal(circleCountLine(7), '7 seats');
  assert.deepEqual(circleSeatIds(['gpt', ' gpt ', 'architect', 'gpt', '', 4]), ['gpt', 'architect']);
});

test('the current circle is the shared thread, and a guest is not a seat', () => {
  const agents = [
    { id: 'gpt', kind: 'agent' },
    { id: 'ada', kind: 'guest' },
    { id: 'architect', kind: 'agent' },
  ];
  const rooms = [
    { room: 'daily', seats: ['gpt', 'architect', 'ada'] },
    { room: 'dot-architect', seats: ['gpt', 'architect'] },
  ];
  assert.deepEqual(seatsInCircle(rooms, agents), ['gpt', 'architect']);
  assert.deepEqual(seatsInCircle([
    { shared: true, seats: ['gpt', 'architect', 'grok'] },
    { room: 'dot-architect', seats: ['gpt', 'architect'] },
  ], agents), ['gpt', 'architect', 'grok']);
});

test('the room shows the count and keeps its address', (t) => {
  const dom = installDom(t);
  const page = dom.add('div', 'house-circle');
  const count = dom.add('p', 'circle-count', page);
  location.hash = '#/';
  const node = paintCircleCount(page, [
    { shared: true, seats: ['gpt', 'architect'] },
  ], []);
  assert.equal(node, count);
  assert.equal(count.textContent, '2 seats');
  assert.equal(count.getAttribute('data-circle-count'), '2');
  assert.equal(count.getAttribute('href'), null);
  assert.equal(location.hash, '#/');

  const ui = fs.readFileSync(path.join(root, 'src/ui/circle-count.js'), 'utf8');
  const counter = fs.readFileSync(path.join(root, 'src/ui/circle-seats.js'), 'utf8');
  assert.equal(ui.includes('location.hash'), false);
  assert.equal(ui.includes('#/threads'), false);
  assert.equal(counter.includes('#/threads'), false);
  const pageHtml = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  const hearth = pageHtml.slice(pageHtml.indexOf('data-room="hearth"'), pageHtml.indexOf('data-room="night-desk"'));
  assert.match(hearth, /id="house-circle"[\s\S]*id="circle-count"/);
  assert.doesNotMatch(hearth.slice(hearth.indexOf('id="circle-count"'), hearth.indexOf('id="circle-count"') + 160), /href=|data-door/);
  const app = fs.readFileSync(path.join(root, 'src/ui/app.js'), 'utf8');
  assert.match(app, /paintCircleCount\(document, state\.threads, state\.agents\)/);
  assert.equal(app.includes('#\\/threads\\/'), true);
  assert.equal(app.includes('([\\w-]+)'), true);
});

test('the open circle and the room agree on the seat count', async () => {
  const room = await start();
  const before = await room.call('/api/home');
  const seated = before.data.agents.filter((agent) => agent.kind !== 'guest');
  assert.equal(seatsInCircle(before.data.threads, before.data.agents).length, seated.length);
  assert.equal(circleCountLine(seated.length), `${seated.length} seats`);

  const shared = await room.call('/api/chats', { shared: true });
  assert.equal(shared.status, 201);
  const guest = await room.call('/api/agents', { kind: 'guest', id: 'ada', name: 'Ada' });
  assert.equal(guest.status, 201);
  const home = await room.call('/api/home');
  const chat = await room.call(`/api/chats/${shared.data.id}`);
  const circle = home.data.threads.find((thread) => thread.shared === true);
  assert.equal(chat.data.id, shared.data.id);
  assert.equal(chat.data.shared, true);
  assert.equal(chat.data.messages.length, 0);
  assert.deepEqual(seatsInCircle(home.data.threads, home.data.agents), circle.seats);
  assert.equal(circle.seats.includes('ada'), false);
  assert.equal(circleCountLine(circle.seats.length), `${circle.seats.length} seats`);

  const join = await room.call('/api/circle');
  assert.equal(join.data.hash, undefined);
  assert.equal(join.data.href, undefined);
  assert.equal(join.data.circleId, shared.data.id);

  const html = await (await fetch(`${room.base}/`)).text();
  assert.match(html, /id="circle-count"/);
  const script = await fetch(`${room.base}/ui/circle-count.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /javascript/);
  assert.match(await script.text(), /paintCircleCount/);
  const seats = await fetch(`${room.base}/ui/circle-seats.js`);
  assert.equal(seats.status, 200);
  assert.match(await seats.text(), /seatsInCircle/);
  await room.stop();
});
