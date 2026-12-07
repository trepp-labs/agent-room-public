import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as httpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { compactLiveStatus, createLiveStatus, projectLiveStatus } from '../src/api/live-status.js';
import { createServer, HOST } from '../src/server.js';
import { installDom } from './helpers.js';

const updatedAt = '2026-12-01T08:42:00Z';
const now = Date.parse(updatedAt);
const earlier = '2026-12-01T08:30:00Z';
const fixture = () => ({
  updated_at: updatedAt,
  live: true,
  agents: [
    { who: 'claude example-model', what: 'Review UI', state: 'working', since: earlier },
    { who: 'T3-Claude-Subagent example-model', what: 'Check API', state: 'working', since: updatedAt },
    { who: 'codex-sol example-model', what: 'Build cards', state: 'working', since: updatedAt },
    { who: 'grok-bot', what: 'Coordinate lanes', state: 'stale', since: earlier },
    { who: 'claude-other', what: 'Unmapped seat', state: 'working', since: updatedAt },
  ],
  now: {
    build: {
      rows: [
        { kind: 'building', title: 'codex · build', url: '/runs' },
        { kind: 'building', title: 'grok-bot', url: '/runs' },
        { kind: 'review', title: 'claude · PR review' },
        { kind: 'building', title: 'unmapped · build' },
      ],
      more: 2,
    },
    stale: [],
  },
});

test('maps Board seats to room IDs and attributes only explicitly owned builds', () => {
  const raw = fixture();
  const projected = projectLiveStatus(raw, now);
  assert.deepEqual(projected.agents, {
    claude: {
      label: 'Claude seats',
      activity: [
        { task: 'Check API', state: 'working', since: updatedAt },
        { task: 'Review UI', state: 'working', since: earlier },
      ],
      builds: [],
    },
    gpt: {
      label: 'Codex seats',
      activity: [{ task: 'Build cards', state: 'working', since: updatedAt }],
      builds: ['codex · build'],
    },
    grok: {
      label: 'Grok seats',
      activity: [{ task: 'Coordinate lanes', state: 'stale', since: earlier }],
      builds: ['grok-bot'],
    },
  });
  assert.equal(projected.unassignedBuilds, 2);
  assert.equal(projected.moreBuilds, 2);
  assert.equal(projected.updatedAt, updatedAt);
  assert.equal(projected.stale, false);
  assert.doesNotMatch(JSON.stringify(projected), /example-model/);
});

test('honors Board staleness and ages out a snapshot at two minutes', () => {
  const raw = fixture();
  assert.equal(projectLiveStatus(raw, now + 119_999).stale, false);
  assert.equal(projectLiveStatus(raw, now + 120_000).stale, true);
  assert.equal(projectLiveStatus({ ...raw, updated_at: null }, now).stale, true);
  assert.equal(projectLiveStatus({ ...raw, live: false }, now).stale, true);
  assert.equal(projectLiveStatus({ ...raw, live: undefined }, now).stale, true);
  raw.now.stale = ['Deck details'];
  assert.equal(projectLiveStatus(raw, now).stale, false);
  raw.now.stale.push('Agent activity', 'Activity ledger');
  const status = projectLiveStatus(raw, now);
  assert.equal(status.stale, true);
  assert.deepEqual(status.staleSources, ['Agent activity', 'Activity ledger']);
});

test('coalesces Board GETs, retains stale data across failure, and recovers', async () => {
  let time = now;
  let calls = 0;
  let reply = () => Response.json(fixture());
  const read = createLiveStatus({
    board: 'https://board.example',
    deck: 'https://deck.example',
    now: () => time,
    fetcher: async (url, options) => {
      assert.equal(url, 'https://board.example/api/status');
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      calls++;
      return reply();
    },
  });
  const [first, same] = await Promise.all([read(), read()]);
  assert.equal(calls, 1);
  assert.equal(first, same);
  assert.equal(first.reachable, true);
  assert.deepEqual(first.links, { board: 'https://board.example/now', deck: 'https://deck.example/' });
  assert.equal(await read(), first);

  time += 10_000;
  reply = () => { throw new Error('connection refused'); };
  const outage = await read();
  assert.equal(outage.reachable, false);
  assert.equal(outage.stale, true);
  assert.deepEqual(outage.agents, first.agents);
  assert.equal(first.fetchedAt, new Date(now).toISOString());
  assert.equal(outage.fetchedAt, first.fetchedAt, 'an outage keeps the last good read time');
  assert.equal(await read(), outage);
  assert.equal(calls, 2);

  time += 10_000;
  reply = () => Response.json({ agents: [] });
  assert.equal((await read()).reachable, false);
  time += 10_000;
  reply = () => Response.json(fixture());
  assert.equal((await read()).reachable, true);
  assert.equal(calls, 4);
});

test('an initial Board failure yields no bot activity or clear state', async () => {
  const read = createLiveStatus({ fetcher: async () => new Response(null, { status: 503 }) });
  const result = await read();
  assert.equal(result.reachable, false);
  assert.equal(result.stale, true);
  assert.equal(result.agents, undefined);
});

test('room route sends GET only and rejects mutation methods without contacting Board or Deck', async (t) => {
  const seen = [];
  const upstream = httpServer((req, res) => {
    seen.push([req.method, req.url, req.headers.cookie]);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(fixture()));
  });
  await new Promise((resolve) => upstream.listen(0, HOST, resolve));
  t.after(() => upstream.close());
  const upstreamOrigin = `http://${HOST}:${upstream.address().port}`;
  const originalBoard = process.env.ROOM_BOARD_URL;
  const originalDeck = process.env.ROOM_DECK_URL;
  process.env.ROOM_BOARD_URL = upstreamOrigin;
  process.env.ROOM_DECK_URL = upstreamOrigin;
  t.after(() => {
    if (originalBoard === undefined) delete process.env.ROOM_BOARD_URL;
    else process.env.ROOM_BOARD_URL = originalBoard;
    if (originalDeck === undefined) delete process.env.ROOM_DECK_URL;
    else process.env.ROOM_DECK_URL = originalDeck;
  });
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-room-live-status-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const room = createServer({ dataDir });
  await new Promise((resolve) => room.listen(0, HOST, resolve));
  t.after(() => room.close());
  const status = `http://${HOST}:${room.address().port}/api/agent-live-status?url=/approve`;
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const response = await fetch(status, { method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET');
    await response.body.cancel();
  }
  assert.deepEqual(seen, []);
  const response = await fetch(status, { headers: { cookie: 'local=only' } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).agents.gpt.activity[0].task, 'Build cards');
  const home = await fetch(`http://${HOST}:${room.address().port}/`);
  assert.match(await home.text(), /href="\/ui\/live-status\.css"/);
  for (const file of ['live-status.js', 'live-status.css']) {
    const asset = await fetch(`http://${HOST}:${room.address().port}/ui/${file}`);
    assert.equal(asset.status, 200);
    await asset.body.cancel();
  }
  const compact = await (await fetch(`${status}&view=awareness`)).json();
  assert.deepEqual(compact.agents.claude, {
    label: 'Claude seats',
    activity: [{ task: 'Check API', state: 'working', since: updatedAt }],
    activityCount: 2, buildCount: 0,
  });
  const profile = await (await fetch(`${status}&view=awareness&agent=claude`)).json();
  assert.equal(profile.agents.claude.activity.length, 2);
  assert.equal(profile.agents.gpt.buildCount, 1);
  assert.deepEqual(seen, [['GET', '/api/status', undefined]]);
});

test('awareness card drops the "+N Board activity rows" line when a bot falls to one row', async (t) => {
  const dom = installDom(t);
  const section = dom.add('section');
  dom.add('a', 'live-status-board-link', section).hidden = true;
  dom.add('a', 'live-status-deck-link', section).hidden = true;
  dom.add('p', 'live-status-source', section).setAttribute('data-widget-status', '');
  dom.add('ul', 'live-status-awareness', section);
  dom.add('p', 'live-status-build-summary', section).hidden = true;

  // Each reply runs the real Board projection and compact view, as GET /api/agent-live-status does.
  const two = fixture();
  const one = fixture();
  one.agents = one.agents.filter((row) => row.what !== 'Review UI');
  const boards = [two, one];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const read = createLiveStatus({ board: 'https://board.example', now: () => now, fetcher: async () => Response.json(boards.shift()) });
    return Response.json(compactLiveStatus(await read(), new URL(url, 'http://room.test').searchParams.get('agent')));
  });
  // The poll loop keeps the timer it is built with: unref it so this test file can exit.
  const realTimeout = setTimeout;
  const timer = t.mock.method(globalThis, 'setTimeout', (fn, ms) => realTimeout(fn, ms).unref());
  const { startLiveStatus } = await import('../src/ui/live-status.js');
  timer.mock.restore();

  const body = () => document.getElementById('live-status-awareness').firstElementChild.lastElementChild;
  startLiveStatus(() => [{ id: 'claude', name: 'Claude', color: '#a33' }]);
  await settle();
  assert.match(body().textContent, /\+1 Board activity rows/);

  globalThis.location.hash = '#/agents/gpt'; // any profile change refreshes the awareness list
  dom.window.dispatch('hashchange');
  await settle();
  assert.doesNotMatch(body().textContent, /Board activity rows/);
  assert.equal(body().textContent.match(/Board · Claude seats/g).length, 1);
  assert.deepEqual(body().children.map((node) => node.className), [
    'live-status-meta live-status-seat', 'live-status-badges', 'live-status-work',
    'live-status-build', 'live-status-meta live-status-updated',
  ]);
});
