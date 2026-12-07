import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as settle } from 'node:timers/promises';
import test from 'node:test';
import { createNowStrip } from '../src/api/now-strip.js';
import { api } from '../src/ui/app-core.js';
import { nowStripView, startNowStrip } from '../src/ui/now-strip.js';
import { rosterButton, startRoster } from '../src/ui/roster.js';
import { refreshSeatGlance } from '../src/ui/seat-glance.js';
import { installDom } from './helpers.js';

const checkedAt = Date.parse('2026-12-05T17:12:00Z');
const links = { deck: 'http://127.0.0.1:4311/', board: 'http://127.0.0.1:4312/' };
const current = {
  board: { needsYou: 0, stuck: 0 }, links,
  updatedAt: new Date(checkedAt).toISOString(), expiresAt: checkedAt + 120_000,
};

function installStrip(t) {
  const { add } = installDom(t);
  document.hidden = true;
  const strip = add('nav', 'now-strip');
  const parts = ['needs', 'stuck', 'inbox'].map((name) => {
    const part = add('a', null, strip);
    part.dataset.nowPart = name;
    return part;
  });
  const queryAll = strip.querySelectorAll.bind(strip);
  t.mock.method(strip, 'querySelectorAll', (selector) => selector.startsWith('[data-now-part]') ? parts : queryAll(selector));
  return strip;
}

test('the strip distinguishes loading, current, unknown and expired readings', () => {
  const view = (snapshot, inbox = 0, now = checkedAt) => nowStripView(snapshot, inbox, now);
  assert.equal(view(undefined).state, 'loading');
  assert.equal(view(current, null).state, 'loading');
  assert.equal(view(current).state, 'ok');
  assert.equal(view(current).labels.status, 'All clear');
  const missing = view({ board: null, unreachable: 'Board', checkedAt });
  assert.equal(missing.state, 'unknown');
  assert.equal(missing.labels.status, 'Board not reachable');
  assert.equal(missing.checkedAt, checkedAt);
  const stale = view(current, 0, current.expiresAt);
  assert.equal(stale.state, 'stale');
  assert.equal(stale.labels.status, 'Board data is out of date');
  assert.equal(stale.labels.stuck, 'Stuck: unknown');
  assert.equal(stale.stuck, false);
});

test('a missing upstream response is distinguished from incomplete or out-of-date data', async () => {
  const updated_at = new Date().toISOString();
  const status = { live: true, updated_at, now: { stuck: [], stale: [] }, needs_you: { count: 0 } };
  const replies = { '/api/status': status, '/api/glance': status, '/api/deck': { requests: [] } };
  const project = (path, reply) => createNowStrip({
    boardUrl: links.board,
    deckUrl: links.deck,
    fetcher: async (url) => {
      const endpoint = new URL(url).pathname;
      return endpoint === path ? reply : Response.json(replies[endpoint]);
    },
  })();
  const boardDown = await project('/api/status', Response.error());
  assert.equal(boardDown.unreachable, 'Board status');
  const glanceDown = await project('/api/glance', Response.error());
  const glanceView = nowStripView(glanceDown, 0);
  assert.equal(glanceView.labels.status, 'Board glance not reachable');
  assert.equal(glanceView.labels.stuck, '0 stuck');
  assert.equal(glanceView.labels.needs, 'Needs you: unknown');
  const deckDown = await project('/api/deck', Response.error());
  assert.equal(deckDown.unreachable, 'Deck');
  const deckView = nowStripView({ ...deckDown, checkedAt }, 0);
  assert.equal(deckView.labels.status, 'Deck not reachable');
  assert.equal(deckView.labels.stuck, '0 stuck');
  const incomplete = await project('/api/deck', Response.json({}));
  assert.equal(incomplete.unreachable, undefined);
  assert.equal(nowStripView(incomplete, 0).labels.status, 'Approval count unknown');
  const old = await project('/api/glance', Response.json({ ...status, updated_at: '2020-01-01T00:00:00Z' }));
  assert.equal(nowStripView(old, 0).state, 'stale');
});

test('Home replaces the roster skeleton and the seat line resolves in place', async (t) => {
  const { add, body } = installDom(t);
  const list = add('div', 'agent-list');
  let home;
  document.addEventListener = (name, listener) => { if (name === 'agent-room:home') home = listener; };
  startRoster(document);
  assert.ok(list.querySelector('.roster-skeleton'));
  const agent = rosterButton({ id: 'dot', name: 'Dot' }, 'Idle');
  const line = agent.querySelector('.seat-glance');
  assert.ok(line.classList.contains('glance-loading'));
  list.append(agent, rosterButton({ id: 'scout', name: 'Scout' }, 'Idle'));
  home();
  assert.equal(list.querySelector('.roster-skeleton'), null);
  assert.equal(list.firstElementChild, agent);
  await refreshSeatGlance(async () => ({ seats: [{ agent: 'dot', line: 'At the table' }] }));
  assert.equal(line.classList.contains('glance-loading'), false);
  assert.equal(line.textContent, 'At the table');
  await refreshSeatGlance(async () => { throw new Error('unavailable'); });
  const error = body.querySelector('.glance-error');
  assert.equal(error.textContent, 'Glance unavailable.');
  assert.equal(line.textContent, '');
  await refreshSeatGlance(async () => { throw new Error('still unavailable'); });
  assert.deepEqual(body.querySelectorAll('.glance-error'), [error]);
  await refreshSeatGlance(async () => ({ seats: [] }));
  assert.equal(error.hidden, true);
});

test('Retry issues one existing GET and shares an in-flight request', async (t) => {
  const strip = installStrip(t);
  const gets = [];
  let complete;
  t.mock.method(globalThis, 'fetch', async (url, { method }) => {
    if (url === '/api/seat-glance') return Response.json({ seats: [] });
    gets.push([url, method]);
    if (gets.length === 1) return Response.json({ board: null, unreachable: 'Board', links });
    return new Promise((resolve) => { complete = resolve; });
  });
  startNowStrip(api)(0);
  const retry = strip.querySelector('.now-retry');
  assert.equal(retry.hidden, true);
  await settle();
  assert.equal(retry.hidden, false);
  assert.deepEqual(gets, [['/api/now-strip', 'GET']]);
  const reading = retry.onclick();
  assert.equal(retry.onclick(), reading);
  await settle();
  assert.equal(retry.getAttribute('aria-disabled'), 'true');
  assert.deepEqual(gets, Array(2).fill(['/api/now-strip', 'GET']));
  complete(Response.json({ board: current.board, links }));
  await reading;
  assert.equal(retry.hidden, true);
  assert.equal(strip.dataset.state, 'empty');
});

test('a continuing outage updates only the non-live timestamp', async (t) => {
  const strip = installStrip(t);
  let lastCheck = checkedAt;
  startNowStrip(async (path) => path === '/api/seat-glance' ? { seats: [] }
    : { board: null, unreachable: 'Board', checkedAt: lastCheck, links })(0);
  await settle();
  const status = strip.querySelector('[data-widget-status]');
  const message = status.querySelector('.widget-status-msg');
  const time = strip.querySelector('.now-checked');
  assert.equal(status.getAttribute('role'), 'status');
  assert.equal(message.textContent, 'Board not reachable');
  assert.equal(status.querySelector('.now-checked'), null);
  assert.equal(time.getAttribute('aria-live'), 'off');
  assert.match(time.textContent, /last checked 9:12/);
  const mutations = t.mock.method(message, 'replaceChildren');
  lastCheck += 60_000;
  await strip.querySelector('.now-retry').onclick();
  assert.equal(mutations.mock.callCount(), 0);
  assert.equal(message.textContent, 'Board not reachable');
  assert.match(time.textContent, /last checked 9:13/);
});

test('the Now status token clears 4.5:1 on the bright room surface', () => {
  const css = readFileSync(new URL('../src/ui/now-strip.css', import.meta.url), 'utf8');
  const status = css.match(/\.now-strip \.widget-status-msg[^{}]*\{ color: (#\w{6});/);
  assert.ok(status);
  const luminance = (hex) => hex.slice(1).match(/../g).map((part) => parseInt(part, 16) / 255)
    .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  assert.ok((luminance(status[1]) + 0.05) / (luminance('#485170') + 0.05) >= 4.5);
});
