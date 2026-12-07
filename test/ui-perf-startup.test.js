import test from 'node:test';
import assert from 'node:assert/strict';
import { startCircleJoin } from '../src/ui/circle-join.js';
import { bindCirclePresence } from '../src/ui/circle-presence.js';
import { installDom } from './helpers.js';

test('circle presence reuses the join read once, then refreshes from the server', async (t) => {
  const { add } = installDom(t);
  const box = add('div', 'house-circle');
  add('button', 'join-circle', box);
  const hits = [];
  let circle = { joined: true, circleId: 'first-circle' };
  const api = async (url) => {
    hits.push(url);
    if (url === '/api/circle') return circle;
    if (url === '/api/agents') return [{ id: 'gpt', name: 'GPT' }];
    if (url === `/api/chats/${circle.circleId}`) return { shared: true, id: circle.circleId, seats: ['gpt'] };
    throw new Error(`unexpected ${url}`);
  };
  await startCircleJoin({ api, root: document.body });
  const presence = bindCirclePresence(document, { api });
  const strip = await presence;
  assert.equal(strip.getAttribute('data-circle'), 'first-circle');
  assert.deepEqual(hits, ['/api/circle', '/api/chats/first-circle', '/api/agents']);

  circle = { joined: true, circleId: 'second-circle' };
  await presence.refresh();
  assert.equal(strip.getAttribute('data-circle'), 'second-circle');
  assert.deepEqual(hits.slice(3), ['/api/circle', '/api/chats/second-circle', '/api/agents']);
});

test('House Hours and the hearth paper use one house read and paint the paper', async (t) => {
  const { add } = installDom(t);
  add('form', 'house-note-form');
  add('button', 'open-the-house');
  add('button', 'last-light');
  const form = add('form', 'hearth-paper-form');
  const idea = add('p', 'hearth-idea');
  const hits = [];
  const house = { paper: { idea: 'A settled idea' } };
  t.mock.method(globalThis, 'fetch', async (url) => {
    hits.push(url);
    return Response.json(house);
  });

  // App imports House Hours, which evaluates the hearth paper module before boot.
  const { startHouseHours } = await import('../src/ui/house-hours.js');
  const { api } = await import('../src/ui/app-core.js');
  assert.equal(typeof form.onsubmit, 'function');
  await startHouseHours({ api });
  assert.equal(idea.textContent, house.paper.idea);
  assert.deepEqual(hits, ['/api/house']);
});
