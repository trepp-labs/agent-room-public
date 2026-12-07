import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { JOINED_LINE, paintCircleJoin, startCircleJoin } from '../src/ui/circle-join.js';
import { recordJoin } from '../src/circle/join.js';
import { installDom } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function dataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-circle-'));
}

async function start(dir = dataDir()) {
  const registry = loadRegistry({ dataDir: dir });
  for (const agent of registry.list()) registry.setReply(agent.id, async () => { throw new Error(`woken ${agent.id}`); });
  const server = createServer({ dataDir: dir, registry });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const call = async (url, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(base + url, body === undefined
      ? { method }
      : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const raw = await response.text();
    let data = raw;
    try { data = raw ? JSON.parse(raw) : {}; } catch { /* html */ }
    return { status: response.status, data, allow: response.headers.get('allow') };
  };
  const stop = () => new Promise((resolve) => server.close(resolve));
  return { call, dir, stop, base };
}

test('a second join of the same circle keeps the first time', () => {
  const first = recordJoin(null, 'circle-1', '2026-12-03T04:00:00.000Z');
  const again = recordJoin(first, 'circle-1', '2026-12-03T05:00:00.000Z');
  assert.equal(again.at, first.at);
  assert.equal(again.joined, true);
  assert.throws(() => recordJoin(first, '#/threads/room-daily', '2026-12-03T05:00:00.000Z'), /no circle to join/);
});

test('joining the current circle is an action and stays joined', async () => {
  const room = await start();
  const before = await room.call('/api/circle');
  assert.deepEqual(before.data, { joined: false, circleId: null, at: null, line: '' });

  const refused = await room.call('/api/circle/join', { id: 'room-daily' });
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /no address/);
  assert.equal(fs.existsSync(path.join(room.dir, 'circle.json')), false);
  assert.equal((await room.call('/api/circle')).data.joined, false);

  const shared = await room.call('/api/chats', { shared: true });
  assert.equal(shared.status, 201);
  const waiting = await room.call('/api/circle');
  assert.equal(waiting.data.joined, false);
  assert.equal(waiting.data.circleId, shared.data.id);
  assert.equal(waiting.data.line, '');

  const joined = await room.call('/api/circle/join', {});
  assert.equal(joined.status, 200);
  assert.equal(joined.data.joined, true);
  assert.equal(joined.data.circleId, shared.data.id);
  assert.equal(joined.data.line, JOINED_LINE);
  assert.equal(joined.data.hash, undefined);
  assert.equal(joined.data.href, undefined);
  assert.equal((await room.call(`/api/chats/${shared.data.id}`)).data.messages.length, 0);
  assert.equal(fs.existsSync(path.join(room.dir, 'mention-queue.json')), false);

  const again = await room.call('/api/circle/join', {});
  assert.equal(again.data.circleId, shared.data.id);
  assert.equal(again.data.at, joined.data.at);
  assert.equal((await room.call('/api/chats')).data.filter((chat) => chat.shared).length, 1);

  const page = await fetch(`${room.base}/`);
  assert.match(await page.text(), /id="join-circle"/);
  const script = await fetch(`${room.base}/ui/circle-join.js`);
  assert.equal(script.status, 200);
  assert.match(await script.text(), /Joined the circle\./);

  const wrong = await room.call('/api/circle', undefined, 'POST');
  assert.equal(wrong.status, 405);
  assert.equal(wrong.allow, 'GET');
  await room.stop();

  const kept = await start(room.dir);
  const still = await kept.call('/api/circle');
  assert.equal(still.data.joined, true);
  assert.equal(still.data.circleId, shared.data.id);
  assert.equal(still.data.line, JOINED_LINE);
  const daily = (await kept.call('/api/home')).data.threads.find((thread) => thread.room === 'daily');
  assert.notEqual(still.data.circleId, daily.id);
  await kept.stop();
});

test('an archived circle is not current, so the join opens the live one', async () => {
  const room = await start();
  const first = await room.call('/api/chats', { shared: true });
  const archived = await room.call(`/api/chats/${first.data.id}/archive`, {});
  assert.equal(archived.status, 200);
  const joined = await room.call('/api/circle/join', {});
  assert.equal(joined.data.joined, true);
  assert.equal(joined.data.line, JOINED_LINE);
  assert.notEqual(joined.data.circleId, first.data.id);
  assert.equal((await room.call(`/api/chats/${joined.data.circleId}`)).data.shared, true);
  assert.equal((await room.call(`/api/chats/${joined.data.circleId}`)).data.messages.length, 0);
  await room.stop();
});

test('the house control joins the current circle and shows that it joined', async (t) => {
  const html = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  const house = html.slice(html.indexOf('id="house"'), html.indexOf('id="panel-room"'));
  const hearth = house.slice(house.indexOf('data-room="hearth"'), house.indexOf('data-room="night-desk"'));
  assert.match(hearth, /id="join-circle"/);
  assert.match(hearth, /id="circle-status"/);
  assert.doesNotMatch(hearth.slice(hearth.indexOf('id="join-circle"'), hearth.indexOf('id="join-circle"') + 180), /data-door|href=/);
  const source = fs.readFileSync(path.join(root, 'src/ui/circle-join.js'), 'utf8');
  assert.equal(source.includes('location.hash'), false);
  assert.equal(source.includes('#/threads'), false);

  const dom = installDom(t);
  const page = dom.add('div');
  const box = dom.add('div', 'house-circle', page);
  const button = dom.add('button', 'join-circle', box);
  button.textContent = 'Join the circle';
  const status = dom.add('p', 'circle-status', box);
  const calls = [];
  location.hash = '#/';
  const api = async (url, options = {}) => {
    calls.push({ url, method: options.method ?? 'GET', body: options.body });
    if (url === '/api/circle/join') {
      return { joined: true, circleId: 'circle-1', at: '2026-12-03T04:00:00.000Z', line: JOINED_LINE };
    }
    return { joined: false, circleId: 'circle-1', at: null, line: '' };
  };
  await startCircleJoin({ api, root: page });
  assert.deepEqual(calls, [{ url: '/api/circle', method: 'GET', body: undefined }]);
  assert.equal(status.textContent, '');
  assert.equal(box.getAttribute('data-joined'), 'false');
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  await button.onclick();
  assert.deepEqual(calls[1], { url: '/api/circle/join', method: 'POST', body: {} });
  assert.equal(status.textContent, JOINED_LINE);
  assert.equal(box.getAttribute('data-joined'), 'true');
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.equal(location.hash, '#/');
  paintCircleJoin(page, { joined: false });
  assert.equal(status.textContent, '');
  assert.equal(box.getAttribute('data-joined'), 'false');
});
