import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { createMentionQueue } from '../src/agents/mention-wake.js';
import { installDom } from './helpers.js';

// Queue bodies come from the real queue, so the panel sees the same shape the route serves.
function queueBodies() {
  const queue = createMentionQueue({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-mention-ui-')) });
  queue.enqueue('scout', { key: 'm-scout', threadId: 't1', text: '@Scout check the old lane' });
  queue.enqueue('dot', { key: 'm-dot', threadId: 't2', text: '@Dot ship the new lane' });
  queue.take('dot'); // woken, waiting for its ack
  return { scout: queue.list('scout'), dot: queue.list('dot') };
}

// Every fetch stays pending until the test settles it, so it can pick the order replies land in.
async function openPanel(t, name) {
  const dom = installDom(t);
  const panel = dom.add('section', 'rail-mentions');
  const pending = new Map();
  t.mock.method(globalThis, 'fetch', (url) => new Promise((resolve, reject) => {
    pending.set(new URL(url, 'http://room.test').pathname, { resolve, reject });
  }));
  globalThis.location.hash = '#/agents/scout';
  await import(`../src/ui/mention-wake.js?${name}`); // a fresh module per test; it refreshes on load
  globalThis.location.hash = '#/agents/dot';
  dom.window.dispatch('hashchange');
  const reply = (agent, body) => pending.get(`/api/agents/${agent}/mentions`).resolve(Response.json(body));
  const fail = (agent) => pending.get(`/api/agents/${agent}/mentions`).resolve(new Response('', { status: 503 }));
  return { panel, reply, fail };
}

test('mention panel: a late reply for the previous profile does not paint over the current one', async (t) => {
  const bodies = queueBodies();
  const { panel, reply } = await openPanel(t, 'late-reply');
  reply('dot', bodies.dot);
  await settle();
  assert.match(panel.textContent, /@Dot ship the new lane/);

  reply('scout', bodies.scout);
  await settle();
  assert.equal(panel.dataset.agent, 'dot');
  assert.equal(panel.dataset.state, 'ok');
  assert.match(panel.textContent, /@Dot ship the new lane/);
  assert.match(panel.textContent, /room wait --mentions dot/);
  assert.doesNotMatch(panel.textContent, /Scout/);
});

test('mention panel: a late error for the previous profile does not clear the current one', async (t) => {
  const bodies = queueBodies();
  const { panel, reply, fail } = await openPanel(t, 'late-error');
  reply('dot', bodies.dot);
  await settle();
  fail('scout');
  await settle();
  assert.equal(panel.dataset.state, 'ok');
  assert.match(panel.textContent, /@Dot ship the new lane/);
  assert.equal(panel.querySelectorAll('article').length, 1);
});

test('mention panel: the current profile still shows its own error', async (t) => {
  const bodies = queueBodies();
  const { panel, reply, fail } = await openPanel(t, 'own-error');
  fail('dot');
  await settle();
  reply('scout', bodies.scout);
  await settle();
  assert.equal(panel.dataset.state, 'error');
  assert.match(panel.textContent, /Mention queue unavailable/);
  assert.equal(panel.querySelectorAll('article').length, 0);
});

test('mention panel: the room stream is open only on an agent page', async (t) => {
  const dom = installDom(t);
  dom.add('section', 'rail-mentions');
  t.mock.method(globalThis, 'fetch', () => new Promise(() => {}));
  globalThis.location.hash = '#/';
  await import('../src/ui/mention-wake.js?stream-scope');
  assert.equal(dom.sources.length, 0, 'home holds no mention stream');
  globalThis.location.hash = '#/agents/scout';
  dom.window.dispatch('hashchange');
  assert.equal(dom.sources.length, 1);
  globalThis.location.hash = '#/agents/dot';
  dom.window.dispatch('hashchange');
  assert.equal(dom.sources.length, 1, 'one stream across agent pages');
  let closed = 0;
  dom.sources[0].close = () => { closed++; };
  globalThis.location.hash = '#/threads/abc';
  dom.window.dispatch('hashchange');
  assert.equal(closed, 1, 'leaving the agent pages closes it');
  globalThis.location.hash = '#/agents/scout';
  dom.window.dispatch('hashchange');
  assert.equal(dom.sources.length, 2, 'coming back opens a fresh one');
});
