import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { capFlow, flowAge, flowTimestamp, groupFlow, startMcpFlow } from '../src/ui/mcp-flow.js';
import { paintOffices } from '../src/ui/office-strip.js';
import { installDom } from './helpers.js';

const NOW = Date.parse('2026-12-05T21:04:00.000Z');
const at = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const card = (id, from = 'scout') => ({
  id, from, prompt: 'Keep the quiet header?', status: 'open', addressedTo: 'warren', createdAt: at(8),
});
const item = (id, agent, unread = true) => ({
  id, agent, unread, from: 'warren', text: '<img src=x> review this', at: at(3), threadId: 'room-build',
});
const roster = [
  { id: 'scout', name: 'Same name', avatar: 'S', color: '#e06ca0' },
  { id: 'steward', name: 'Same name', avatar: 'F', color: '#c084fc' },
];

test('groups by seat ID and caps across seats before acknowledged requests', () => {
  const cards = [card('c1'), { ...card('c2'), status: 'answered' }, { ...card('c3'), addressedTo: 'steward' }];
  const rows = [item('i1', 'scout', false), item('i2', 'steward'), item('i3', 'steward')];
  const grouped = groupFlow(cards, rows, NOW);
  assert.deepEqual(grouped.map(({ seat, rows }) => [seat, rows.map(({ state }) => state)]), [
    ['scout', ['Waiting', 'Acknowledged']], ['steward', ['Queued', 'Queued']],
  ]);
  const capped = capFlow(grouped, 2);
  assert.deepEqual(capped.visible.map(({ seat, rows }) => [seat, rows.map(({ id }) => id)]), [
    ['scout', ['card:c1']], ['steward', ['inbox:steward:i2']],
  ]);
  assert.equal(capped.hidden, 2);
  assert.equal(capFlow(grouped, 4).hidden, 0);
  assert.deepEqual(capFlow(grouped, 0), { visible: [], hidden: 4 });
});

test('only valid elapsed timestamps get relative ages', () => {
  for (const [minutes, label] of [[0, 'Just now'], [59, '59m ago'], [60, '1h ago'], [1440, '1d ago']]) {
    assert.equal(flowAge(flowTimestamp(at(minutes), NOW), NOW), label);
  }
  assert.equal(flowTimestamp('2026-12-05T13:04:00-08:00', NOW), NOW);
  for (const bad of [null, undefined, NOW, '', '2', 'yesterday', '2026-02-30T13:04:00Z', at(-1)]) {
    assert.equal(flowTimestamp(bad, NOW), null);
    assert.equal(flowAge(flowTimestamp(bad, NOW), NOW), 'Time unknown');
  }
  assert.equal(flowAge(NOW + 1, NOW), 'Time unknown');
  const rows = groupFlow([], [{ ...item('bad', 'scout'), unread: null, at: at(-1) }], NOW)[0].rows;
  assert.equal(rows[0].state, 'Unknown');
  assert.equal(rows[0].stamp, null);
});

function openFlow(t, api, agents = roster) {
  const { add } = installDom(t);
  const flow = add('section', 'mcp-flow');
  flow.setAttribute('aria-live', 'polite');
  const offices = add('section', 'office-strip');
  const list = add('ol', null, offices);
  list.className = 'offices';
  for (const { id } of agents) {
    const office = add('a', null, add('li', null, list));
    office.className = 'office';
    office.setAttribute('data-office', id);
    add('span', null, office).className = 'office-name';
    add('span', null, office).className = 'office-word';
  }
  paintOffices(document, agents);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const source = new EventSource('/api/events');
  startMcpFlow(source, api, () => agents);
  return { flow, offices, source };
}

test('first paint reserves the same body and announces loading and empty once', async (t) => {
  const { flow, offices, source } = openFlow(t, async (url) => url.endsWith('/cards') ? [] : { items: [] });
  const body = flow.querySelector('.flow-body');
  const live = flow.querySelector('.sr');
  assert.equal(flow.dataset.state, 'loading');
  assert.equal(body.querySelector('.flow-skeleton').getAttribute('aria-hidden'), 'true');
  assert.equal(body.getAttribute('aria-busy'), 'true');
  assert.equal(live.getAttribute('aria-live'), 'polite');
  assert.equal(flow.getAttribute('aria-live'), null);
  assert.match(offices.textContent, /Checking Flow/);
  source.dispatch('ready');
  await settle();
  assert.equal(flow.dataset.state, 'empty');
  assert.equal(flow.querySelector('.flow-body'), body);
  assert.equal(body.getAttribute('aria-busy'), 'false');
  assert.match(body.textContent, /Nothing waiting\. Last checked \d{1,2}:\d{2} [AP]M/);
  t.mock.timers.tick(5_000);
  const announced = live.firstElementChild ?? live.childNodes[0];
  assert.equal(live.textContent, 'Nothing waits on you.');
  source.dispatch('inbox');
  t.mock.timers.tick(150);
  await settle();
  t.mock.timers.tick(6_000);
  assert.equal(live.childNodes[0], announced);
});

test('Flow renders seat identity, literal text, exact times and the disclosure', async (t) => {
  const { flow, offices, source } = openFlow(t, async (url) => url.endsWith('/cards')
    ? [card('c1')]
    : { items: Array.from({ length: 3 }, (_, i) => ({ ...item(String(i)), at: i ? at(3) : at(-1) })) });
  source.dispatch('ready');
  await settle();
  assert.equal(flow.dataset.state, 'ready');
  assert.equal(flow.querySelector('.flow-seats').getAttribute('role'), 'list');
  assert.equal(flow.querySelectorAll('.flow-seat').length, 2);
  assert.equal(flow.querySelectorAll('.mcp-flow-row').length, 5);
  assert.match(flow.querySelector('.flow-avatar').textContent, /S/);
  assert.equal(flow.querySelector('.flow-seat-identity').style.getPropertyValue('--office'), roster[0].color);
  assert.match(flow.textContent, /<img src=x> review this/);
  assert.equal(flow.querySelector('img'), null);
  assert.equal(flow.querySelector('time').getAttribute('datetime'), at(8));
  assert.ok(flow.querySelector('time').getAttribute('title'));
  const toggle = flow.querySelector('.flow-footer').querySelector('button');
  assert.equal(toggle.textContent, 'Show 2 more');
  toggle.onclick();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(flow.querySelectorAll('.mcp-flow-row').length, 7);
  assert.match(flow.textContent, /Time unknown/);
  assert.equal(flow.querySelector('a').getAttribute('href'), '#/threads/room-build');
  toggle.onclick();
  assert.equal(flow.querySelectorAll('.mcp-flow-row').length, 5);
  assert.match(offices.textContent, /On Warren · \+3/);
  assert.equal(offices.querySelector('.office-avatar').textContent, 'S');
  assert.ok(offices.querySelector('.office-flow-age').getAttribute('title'));
});

test('Retry reads the failed GET exactly once, including a reconnect during the read', async (t) => {
  const reads = [];
  let finish;
  const inbox = '/api/agents/scout/inbox';
  const { flow, offices, source } = openFlow(t, async (url, options) => {
    assert.equal(options, undefined);
    reads.push(url);
    if (url.endsWith('/cards')) return [];
    if (url !== inbox) return { items: [] };
    if (reads.filter((path) => path === inbox).length === 1) throw new Error('Room server offline');
    return new Promise((resolve) => { finish = resolve; });
  });
  source.dispatch('ready');
  await settle();
  assert.equal(flow.dataset.state, 'failed');
  assert.match(flow.querySelector('.hint').textContent, /Same name’s inbox unavailable\. Room server offline/);
  const retry = flow.querySelector('.flow-status').querySelector('button');
  const officeRetry = offices.querySelector('.office-flow-bar').querySelector('button');
  assert.equal(retry.type, 'button');
  retry.onclick();
  officeRetry.onclick();
  source.dispatch('ready');
  t.mock.timers.tick(150);
  await settle();
  assert.equal(retry.getAttribute('aria-disabled'), 'true');
  assert.deepEqual(reads, ['/api/coordinator/cards', inbox, '/api/agents/steward/inbox', inbox]);
  finish({ items: [item('recovered')] });
  await settle();
  assert.equal(flow.dataset.state, 'ready');
  assert.equal(officeRetry.hidden, true);
});
