import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { startMcpFlow } from '../src/ui/mcp-flow.js';
import { installDom } from './helpers.js';

const agents = () => [{ id: 'scout', name: 'Scout' }, { id: 'steward', name: 'Steward' }];

function openFlow(t) {
  const dom = installDom(t);
  const root = dom.add('section', 'mcp-flow');
  const source = new EventSource('/api/events');
  const reads = [];
  const api = async (url) => {
    reads.push(url);
    return url === '/api/coordinator/cards' ? [] : { items: [] };
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  startMcpFlow(source, api, agents);
  return { root, source, reads };
}

test('flow: page load and the stream start read the panel once', async (t) => {
  const { root, source, reads } = openFlow(t);
  assert.equal(reads.length, 0, 'waits for the stream to say ready');
  source.dispatch('ready');
  await settle();
  assert.deepEqual(reads, ['/api/coordinator/cards', '/api/agents/scout/inbox', '/api/agents/steward/inbox']);
  assert.match(root.textContent, /Nothing waits on you/);
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(reads.length, 3, 'no second load for the same start');
});

test('flow: a reconnect reads again, and a stream that never opens still gets one read', async (t) => {
  const { source, reads } = openFlow(t);
  t.mock.timers.tick(2_000);
  await settle();
  assert.equal(reads.length, 3, 'fallback read');
  source.dispatch('ready');
  t.mock.timers.tick(150);
  await settle();
  assert.equal(reads.length, 6, 'a later ready is a reconnect and reads again');
});
