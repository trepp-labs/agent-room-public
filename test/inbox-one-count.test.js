import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadRegistry } from '../src/agents/registry.js';
import { closeInbox, openInbox } from '../src/inbox/inbox.js';
import { createServer, HOST } from '../src/server.js';
import { paintFlowInbox, readInbox, renderRoomInbox } from '../src/ui/inbox-count.js';
import { nowStripText } from '../src/ui/now-strip.js';
import { installDom } from './helpers.js';

async function room(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-one-count-'));
  const boardClient = { origin: null, getJson: async () => { throw new Error('offline fixture'); } };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }), boardClient });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    closeInbox(dataDir);
    fs.rmSync(dataDir, { recursive: true });
  });
  const base = `http://${HOST}:${server.address().port}`;
  const get = (pathname) => fetch(base + pathname);
  const api = async (pathname) => {
    assert.equal(pathname, '/api/inbox');
    const response = await get(pathname);
    assert.equal(response.status, 200);
    return response.json();
  };
  const addCard = (prompt) => server.coord.openCard({ kind: 'yesno', prompt, from: 'claude' });
  function seed() {
    server.inbox.enqueue('claude', { text: 'Check the layout', threadId: 'room-daily' });
    server.inbox.enqueue('gpt', { text: 'Review the copy', threadId: 'room-build' });
    addCard('Keep the quiet header?');
    const deliveries = openInbox(dataDir);
    deliveries.enqueue({ agentId: 'claude', text: 'Layout draft is ready', autoWake: false });
    deliveries.enqueue({ agentId: 'gpt', text: 'Copy draft is ready', autoWake: false });
  }
  return { api, get, seed, addCard };
}

function assertSurfaces(t, inbox, count, line) {
  const { add } = installDom(t);
  const view = add('section', 'view-room-inbox');
  const flow = add('section', 'mcp-flow');
  const waiting = add('div', null, flow);
  const heading = add('h3', null, waiting);
  heading.textContent = 'Waiting on Warren · 1';
  const requests = add('h3', null, flow);
  requests.textContent = 'Requests · 2';

  assert.equal(inbox.items.length, count, 'the dialog lists the active items');
  assert.equal(nowStripText(undefined, inbox.items.length).inbox, `${count} in inbox`);
  renderRoomInbox(view, inbox);
  assert.equal(view.querySelector('h2').textContent, `Room inbox · ${count}`);
  assert.equal(view.querySelector('.hint').textContent, line);
  assert.deepEqual(view.querySelectorAll('article').map((row) => row.querySelector('p').textContent),
    inbox.items.map((item) => item.text));
  paintFlowInbox(flow, inbox.items.length);
  assert.equal(heading.textContent, `Waiting on Warren · ${count}`);
  assert.equal(requests.textContent, 'Requests · 2');
}

test('header, inbox page, dialog and Flow count the same mixed inbox', async (t) => {
  const { api, get, seed } = await room(t);
  seed();
  const inbox = await readInbox(api);
  assert.deepEqual(inbox.items.map(({ kind }) => kind).sort(), ['decision', 'delivery', 'delivery', 'message', 'message']);
  assertSurfaces(t, inbox, 5, '1 seat is waiting on you.');
  const module = await get('/ui/inbox-count.js');
  assert.equal(module.status, 200);
  assert.match(module.headers.get('content-type'), /javascript/);
  await module.arrayBuffer();
});

test('the capped inbox counts only active rows and uses the hub cap line', async (t) => {
  const { api, seed, addCard } = await room(t);
  seed();
  addCard('Use the shorter copy?');
  addCard('Keep the draft?');
  const inbox = await readInbox(api);
  assert.equal(inbox.waitingCount, 3);
  assert.equal(inbox.queued.length, 1);
  assertSurfaces(t, inbox, 6, '2 seats are waiting on you. 1 more is queued behind your cap of 2.');
});

test('an empty inbox counts zero across all four surfaces', async (t) => {
  const { api } = await room(t);
  assertSurfaces(t, await readInbox(api), 0, 'Nobody is waiting on you.');
});
