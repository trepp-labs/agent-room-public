import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setImmediate as settle } from 'node:timers/promises';
import test from 'node:test';
import { loadRegistry } from '../src/agents/registry.js';
import roomScene from '../src/api/extra/room-scene.js';
import { createReadClient } from '../src/board/read-client.js';
import { createRoomScene, projectRoomScene } from '../src/house/room-scene.js';
import { createServer } from '../src/server.js';
import { LOCAL_EDITOR, openSlate } from '../src/slate/store.js';
import { createSteerQueue } from '../src/steer/queue.js';
import { lineFor } from '../src/thread/shared.js';
import { createBus } from '../src/ui/wave/core/bus.js';
import mount, { createSceneStore } from '../src/ui/wave/scene/index.js';

const now = Date.parse('2026-12-05T22:00:00Z');
const at = (age = 0) => new Date(now - age).toISOString();
const agent = (id, kind) => ({ id, kind, name: id, color: '#e06ca0' });
const agents = ['claude', 'gpt', 'scout', 'steward', 'eggbot', 'architect', 'grok', 'reader'].map((id) => agent(id));
const roster = { list: () => agents, get: (id) => agents.find((entry) => entry.id === id) };
const rawBoard = (...agents) => ({ updated_at: at(500), live: true, now: { stale: [] }, agents });
const good = (...agents) => ({ state: 'ok', snapshot: rawBoard(...agents), ageMs: 500, href: 'https://board.example/now' });
const unknown = { state: 'down', ageMs: null };
const post = (agent, age = 100, extra) => ({ agent, role: 'agent', text: 'One real reply', at: at(age), ...extra });
const chat = (id, messages, extra) => ({ id, room: 'build', project: { name: 'Build' }, messages, ...extra });
const word = (seat, state, age = 0, note = '') => ({ seat, state, at: at(age), note });
const task = (id, status, agent, rest) => ({ id, status, agent, title: `Task ${id}`, updatedAt: at(100), ...rest });
const lookup = (scene, id) => scene.seats.find((seat) => seat.id === id);
const view = (overrides) => projectRoomScene({ agents, board: unknown, now, seq: 1, ...overrides });
const dataDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wave-scene-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('each activity has an attributable signal; guests and aliases stay out', () => {
  const scene = view({
    agents: [...agents, agent('guest', 'guest')],
    chats: [chat('room-build', [post('architect'), post('grok')])],
    words: { scout: word('scout', 'blocked', 1, 'Waiting on access'), eggbot: word('eggbot', 'idle') },
    tasks: [
      task('working', 'claimed', null, { claim: { agent: 'claude', leasedUntil: now + 100 } }),
      task('waiting', 'waiting', 'gpt'),
      task('fail', 'failed', 'steward'),
      task('unowned', 'failed', null, { holder: 'reader' }),
    ],
    board: good({ who: 't3-codex-sol', state: 'working', since: at(5), what: 'Other work' }),
  });
  assert.deepEqual(Object.fromEntries(scene.seats.map(({ id, activity }) => [id, activity])), {
    claude: 'working', gpt: 'waiting', scout: 'blocked', steward: 'failed', eggbot: 'idle',
    architect: 'discussing', grok: 'discussing', reader: 'unknown',
  });
  assert.equal(lookup(scene, 'claude').group.key, 'task:working');
  assert.equal(lookup(scene, 'scout').evidence[0].text, 'Waiting on access');
  assert.equal(lookup(scene, 'reader').evidence.length, 0);
});

test('only two distinct recent seat authors in an eligible thread form a discussion', () => {
  const scene = view({ chats: [
    chat('solo-seat', [post('gpt'), post('gpt')], { unread: 2 }),
    chat('recent', [post('claude', 600_000), post('gpt', 99)], { shared: true, room: undefined }),
    chat('stale', [post('claude'), post('gpt', 600_001)], { unread: 1 }),
    chat('unread-only', [{ role: 'user', agent: 'gpt', text: 'Warren wrote', at: at() }], { unread: 12 }),
    chat('canned', [post('claude'), post('gpt', 1, { meta: { toy: true } }), post('scout', 1, { meta: { error: true } })]),
    chat('closed-members', [post('claude'), post('gpt')], { seats: ['claude'] }),
    chat('archived', [post('claude'), post('gpt')], { archivedAt: at() }),
    chat('future', [post('claude'), post('gpt', -1)]),
    chat('solo', [post('claude'), post('gpt')], { agent: 'claude', room: undefined }),
  ] });
  assert.deepEqual(scene.discussions, [{ threadId: 'recent', seats: ['claude', 'gpt'] }]);
  assert.deepEqual(scene.groups, [{ key: 'thread:recent', kind: 'thread', label: 'Build', seats: ['claude', 'gpt'] }]);
  assert.deepEqual(scene.nextMoves.map(({ id }) => id).sort(), ['unread:solo-seat', 'unread:stale']);
  const claude = lookup(scene, 'claude');
  assert.equal(claude.evidence[0].at, at(600_000), 'freshness comes from the seat’s own post');
  assert.deepEqual(claude.discussing, scene.discussions[0]);
});

test('the held-thread script for an added seat is not a seat reply', () => {
  const added = agent('tester');
  const scene = view({ agents: [...agents, added], chats: [
    chat('unread-script', [post(added.id, 100, { text: lineFor(added) })], { unread: 1 }),
    chat('mixed-thread', [post(added.id, 100, { text: lineFor(added) }), post('claude')]),
  ] });
  assert.deepEqual(scene.discussions, []);
  assert.deepEqual(scene.nextMoves.map(({ id }) => id), ['quiet']);
  assert.equal(lookup(scene, added.id).activity, 'unknown');
  assert.deepEqual(lookup(scene, added.id).evidence, []);
});

test('PR groups require repository-qualified evidence; proof joins by exact task assignment', () => {
  const url = 'https://github.com/trepp-labs/agent-room/pull/12';
  const board = good(...[['claude', url], ['gpt', url], ['scout', url.replace('agent-room', 'hub')], ['grok', 'PR #12']]
    .map(([who, what]) => ({ who, what, state: 'working', since: at(5) })));
  const scene = view({ board, tasks: [
    task('owned', 'done', 'claude', { result: 'PR #12' }),
    task('same-title', 'done', null, { title: 'Task owned', holder: 'gpt', result: 'PR #99' }),
  ] });
  assert.deepEqual(scene.groups, [{ key: 'pr:trepp-labs/agent-room#12', kind: 'pr', label: 'PR #12', seats: ['claude', 'gpt'] }]);
  assert.equal(lookup(scene, 'grok').group, null);
  assert.equal(lookup(scene, 'claude').freshness.board, 500);
  assert.deepEqual(lookup(scene, 'claude').actions.map(({ id, taskId }) => [id, taskId]), [['steer', undefined], ['proof', 'owned']]);
  assert.deepEqual(lookup(scene, 'gpt').actions.map(({ id }) => id), ['steer']);
});

test('malformed rows, skipped asks, seat-addressed asks and stale claims stay honest', () => {
  const scene = view({
    agents: [...agents, null, { id: 'bad/id' }],
    chats: [null, chat('bad:id', []), chat('bad-rows', [null, post('gpt', 1, { at: 'bad' })], { unread: 22 })],
    tasks: [null, task('claim', 'claimed', null, { claim: { agent: 'gpt', leasedUntil: now } })],
    inboxItems: [null, { waiting: true, text: 'Malformed id', at: at() },
      ...['warren', 'steward', 'skip'].map((id) => ({
        id: `decision:${id}`, waiting: id !== 'steward', agent: 'scout', text: 'Review the plan', at: at(50),
      }))],
    excluded: new Set(['decision:skip']),
    words: { grok: word('grok', 'working', 31 * 60_000), claude: word('gpt', 'working') },
  });
  assert.equal(lookup(scene, 'gpt').activity, 'unknown');
  assert.equal(lookup(scene, 'grok').activity, 'unknown');
  assert.equal(lookup(scene, 'claude').activity, 'unknown');
  assert.deepEqual(scene.nextMoves.map(({ id }) => id), ['ask:decision:warren', 'stale:word:grok', 'stale:claim:claim']);
  assert.deepEqual(lookup(scene, 'scout').actions.map(({ id }) => id), ['steer', 'inbox-ask']);
  assert.deepEqual(view({ agents: [], chats: [null] }).nextMoves.map(({ id }) => id), ['quiet']);
});

test('the Board deadline uses the last good publication age and leaves a cold timeout Unknown', async (t) => {
  let stamp = now;
  let requests = 0;
  let hanging;
  const boardClient = {
    origin: 'https://board.example',
    getJson(path, { signal }) {
      assert.equal(path, '/api/status');
      ++requests;
      if (!hanging) return rawBoard({ who: 'claude', state: 'working', since: at(600), what: 'Reviewing' });
      signal.addEventListener('abort', () => { hanging.aborts++; }, { once: true });
      return new Promise(() => {});
    },
  };
  const config = { dataDir: dataDir(t), registry: roster, store: { chats: [] }, boardClient, now: () => stamp };
  const read = createRoomScene(config);
  const warm = await read();
  assert.equal(lookup(warm, 'claude').activity, 'working');
  assert.deepEqual(warm.sources.board, { state: 'ok', ageMs: 500 });
  hanging = { aborts: 0 };
  stamp += 2_000;
  const started = performance.now();
  const [stale, concurrent, cold] = await Promise.all([read(), read(), createRoomScene(config)()]);
  assert.ok(performance.now() - started < 1_200);
  assert.equal(requests, 3, 'concurrent readers share one Board request');
  assert.equal(hanging.aborts, 2);
  assert.deepEqual(stale.sources.board, { state: 'stale', ageMs: 2_500 });
  assert.deepEqual(concurrent.sources.board, stale.sources.board);
  assert.equal(lookup(stale, 'claude').activity, 'unknown');
  assert.equal(lookup(stale, 'claude').evidence[0].at, at(600));
  assert.deepEqual(cold.sources.board, { state: 'down', ageMs: null });
  assert.deepEqual(lookup(cold, 'claude').evidence, []);
  assert.equal(cold.nextMoves[0].id, 'quiet');
});

test('Board connection moves require known configuration or access failures', async (t) => {
  const config = { dataDir: dataDir(t), registry: roster, store: { chats: [] }, now: () => now };
  for (const [origin, message, expected] of [[null, '', 'unconfigured'],
    ['https://board.example', 'HTTP 401', 'unconfigured'],
    ['https://board.example', 'HTTP 403', 'unconfigured'],
    ['https://board.example', 'HTTP 503', 'down'],
    ['https://board.example', 'Board host not found', 'down']]) {
    const scene = await createRoomScene({ ...config, boardClient: { origin, getJson() { throw new Error(message); } } })();
    assert.equal(scene.sources.board.state, expected);
    assert.equal(scene.nextMoves[0].id, expected === 'unconfigured' ? 'board:connect' : 'quiet');
  }
});

test('route loads in the room, uses the W0 loader and refuses foreign Host, Origin and writes', async (t) => {
  const dir = dataDir(t);
  const queue = createSteerQueue({ dataDir: dir, now: () => now });
  queue.add('claude', 'Only the steer desk needs this text');
  const card = { id: 'parked', status: 'open', addressedTo: 'warren', from: 'claude', prompt: 'Parked', createdAt: at() };
  writeFileSync(join(dir, 'coordinator.json'), JSON.stringify({ cards: { parked: card } }));
  writeFileSync(join(dir, 'inbox-parked.json'), JSON.stringify([{ id: 'decision:parked', until: '2099-01-01T00:00:00Z' }]));
  let reads = 0;
  const boardClient = createReadClient({ base: 'https://board.example', async fetcher() {
    reads++;
    return Response.json({ ...rawBoard(), updated_at: new Date().toISOString() });
  } });
  const server = createServer({ dataDir: dir, boardClient });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
  const request = (path = '/api/room-scene', { method = 'GET', headers } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path, method, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (part) => { body += part; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
  const response = await request(undefined, { method: 'POST' });
  assert.equal(response.status, 405);
  assert.equal(response.headers.allow, 'GET');
  assert.equal((await request(undefined, { headers: { Host: 'foreign.example' } })).status, 403);
  assert.equal((await request(undefined, { headers: { Origin: 'https://foreign.example' } })).status, 403);
  assert.equal(reads, 0);
  const before = readdirSync(dir).sort();
  const result = await request();
  assert.equal(result.status, 200);
  const snapshot = JSON.parse(result.body);
  assert.equal(snapshot.seq, 1);
  assert.equal(reads, 1);
  assert.match(result.headers['cache-control'], /no-store/);
  assert.deepEqual(lookup(snapshot, 'claude').evidence.map(({ text }) => text), ['Steer note queued']);
  assert.equal(snapshot.nextMoves[0].id, 'quiet');
  assert.deepEqual(readdirSync(dir).sort(), before);
  assert.equal((await request('/ui/wave/scene/index.js')).status, 200);
  assert.match((await request('/ui/wave/boot.js')).body, /\/ui\/wave\/scene\/index\.js/);
});

test('today is Pacific, receipts keep date precision, and weather follows evidenced changes', () => {
  const stamp = (hour) => `2026-12-06T0${hour}:00:00.000Z`;
  const now = Date.parse(stamp(6));
  const corrections = [{ id: 'c-old', at: '2026-12-05T07:59:59Z' }, { id: 'c1', at: stamp(4) }, { id: 'c2', at: stamp(5) }];
  const slips = [{ day: '2026-12-05', seat: 'gpt', stopped: true, receipt: 'touched' }];
  const paper = { idea: 'Try it', outcome: 'It worked', stopped: true, stoppedAt: stamp(2) };
  const chats = [chat('room-build', [post('gpt', 100, { id: 'proof-line', at: stamp(2), meta: { toy: 'proof' } })])];
  const board = { state: 'ok', ageMs: 0, href: 'https://board.example/now',
    prStatus: { pace: { open: 10 }, updated_at: stamp(5), health: {
      incidents: [{ key: 'ci-red:agent-room#253', since: stamp(3), state: 'fixing' }],
    } }, ledger: [
      { id: 'merged', kind: 'github.pr', time: stamp(2), data: { merged: true }, subject: { repo: 'trepp-labs/agent-room', pr: 253 } },
    ] };
  const scene = view({ now, corrections, slips, paper, chats, board });
  assert.equal(scene.weather.sky, 'gray');
  assert.match(scene.weather.flood, /^Flash flood/);
  assert.equal(scene.weather.openPulls, 10);
  assert.deepEqual(scene.events.filter(({ kind }) => kind === 'correction').map(({ id }) => id),
    ['slate:correction:c2', 'slate:correction:c1']);
  assert.deepEqual(scene.events.at(-1), { id: 'toy:slip_receipt:2026-12-05:gpt', at: null, day: '2026-12-05',
    kind: 'slip_receipt', seat: 'gpt', status: 'touched', source: 'toy', link: '#/' });
  assert.ok(scene.events.some(({ kind, at }) => kind === 'hearth_pass' && at === stamp(2)));
  assert.ok(scene.events.some(({ kind, seat }) => kind === 'dot_stopped' && seat === 'gpt'));
  assert.ok(scene.events.some(({ kind, source }) => kind === 'check_failed' && source === 'board-health'));
  assert.equal(view({ now, board }).weather.sky, 'rain');
  const stalled = { ...board.prStatus, health: { findings: [{ key: 'pr-stalled:agent-room#253', level: 'warn' }] } };
  const mixed = view({ now, board: { ...board, prStatus: stalled } });
  assert.equal(mixed.weather.sky, 'sun');
  assert.ok(mixed.weather.reasons.some(({ kind }) => kind === 'pr_stalled'));
  const fog = view({ now, board: { ...board, ledger: [], prStatus: stalled } });
  assert.equal(fog.weather.sky, 'fog');
  assert.equal(fog.events.some(({ kind }) => kind === 'pr_stalled'), false);
  assert.equal(view({ now, board: { ...board, prStatus: null } }).weather.sky, null);
});

test('real room reads the unified Inbox and ACP failure history, preserving local evidence on a Board timeout', async (t) => {
  for (const hanging of [false, true]) {
    await t.test(hanging ? 'Board timeout' : 'Board available', async (t) => {
      const dir = dataDir(t);
      const stamp = new Date().toISOString();
      const card = { id: 'local-ask', from: 'claude', status: 'open', addressedTo: 'warren',
        prompt: 'Choose the local plan', createdAt: stamp };
      const answered = { ...card, id: 'answered', status: 'answered', answeredAt: stamp };
      writeFileSync(join(dir, 'coordinator.json'), JSON.stringify({ cards: { 'local-ask': card, answered } }));
      const slate = openSlate({ dataDir: dir });
      const strike = slate.shelves().memory[0].id;
      const correction = slate.add({ kind: 'correction', text: 'Use the measured limit', strikes: strike, by: LOCAL_EDITOR });
      const reads = [];
      const boardClient = createReadClient({ base: 'https://board.example', timeoutMs: 1_500, async fetcher(url, { signal }) {
        const path = new URL(url).pathname;
        reads.push(path);
        if (hanging) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        if (path === '/api/handoff') return Response.json({ seq: 1 });
        if (path === '/api/ledger') {
          const since = new URL(url).searchParams.get('since');
          return Response.json({ next: 1, events: since === '0' ? [{
            id: 'recorded-merge', seq: 1, time: stamp, kind: 'github.pr', data: { merged: true },
            subject: { repo: 'trepp-labs/agent-room', pr: 253 },
          }] : [] });
        }
        return Response.json({ ...rawBoard(), v: 2, updated_at: stamp, pace: { open: 11 },
          health: { checked_at: stamp, status: 'ok' }, asks: [{ id: 'board-only', title: 'Open the Board ask', created_at: stamp }],
        });
      } });
      const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }), boardClient, acp: {
        catalog: () => [{ id: 'claude', name: 'ACP fixture', command: ['fixture'], installed: true }],
        spawn: () => ({
          async request(method) {
            if (method === 'initialize') return { protocolVersion: 1 };
            if (method === 'session/new') return { sessionId: 'fixture' };
            throw new Error('fixture run failed');
          },
          async close() {},
        }),
      } });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
      const base = `http://127.0.0.1:${server.address().port}`;
      async function call(path, body) {
        const result = await fetch(base + path, body && { method: 'POST', body: JSON.stringify(body),
          headers: { 'content-type': 'application/json' } });
        assert.ok(result.ok, `${path} ${result.status}`);
        return result.json();
      }
      const run = await call('/api/acp/sessions', { agent: 'claude' });
      await call(`/api/acp/sessions/${run.id}/prompt`, { text: 'Fixture turn' });
      const detail = await call(`/api/acp/sessions/${run.id}`);
      const failure = detail.events.find(({ state }) => state === 'error');
      assert.ok(failure);
      await call(`/api/acp/sessions/${run.id}/close`, {});
      const started = performance.now();
      const scene = await call('/api/room-scene');
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 1_000, `scene should not wait for all Inbox sources, took ${elapsed} ms`);
      assert.equal(reads.filter((path) => path === '/api/status').length, 1, 'server clients coalesce the Board read');
      assert.equal(scene.sources.board.state, hanging ? 'down' : 'ok');
      assert.equal(scene.nextMoves[0].id, 'ask:decision:local-ask');
      assert.ok(scene.events.some(({ kind, id }) => kind === 'correction' && id.endsWith(correction.id)));
      assert.ok(scene.events.some(({ kind, at }) => kind === 'ask_answered' && at === stamp));
      assert.deepEqual(scene.events.find(({ kind }) => kind === 'run_failed'), {
        id: `acp:run_failed:${run.id}:${failure.seq}`, at: failure.at, kind: 'run_failed', seat: null,
        status: 'failed', source: 'acp', link: `#/acp/${run.id}`,
      });
      assert.equal(scene.events.some(({ id }) => id === 'inbox:ask_opened:board-ask:board-only'), !hanging);
      assert.equal(scene.events.some(({ kind }) => kind === 'merge'), !hanging);
      assert.equal(scene.weather.openPulls, hanging ? null : 11);
      if (hanging) {
        assert.equal(scene.weather.sky, 'clearing');
        assert.equal(scene.weather.flood, null);
      }
    });
  }
});

test('an eight-seat, 200-chat scene keeps the highest moves and fits within 40 KB and 30 ms', async (t) => {
  const chats = Array.from({ length: 200 }, (_, i) => chat(`room-${i}`,
    agents.map(({ id }) => post(id, i)), { unread: 1, project: { name: '🦉'.repeat(30) } }));
  const dir = dataDir(t);
  const route = roomScene({ dataDir: dir, registry: roster, store: { chats }, now: () => now,
    boardClient: { origin: 'https://board.example', getJson: rawBoard },
    send(_res, status, snapshot) { return { status, snapshot, bytes: Buffer.byteLength(JSON.stringify(snapshot)) }; },
  });
  const request = { method: 'GET', socket: { localPort: 4311, remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:4311' } };
  await route.handle(request, {});
  const started = performance.now();
  const used = process.cpuUsage();
  const result = await route.handle(request, {});
  const elapsed = performance.now() - started;
  const { user, system } = process.cpuUsage(used);
  const compute = (user + system) / 1000;
  t.diagnostic(`8 seats / 200 chats: ${result.bytes} bytes, ${compute.toFixed(2)} ms CPU, ${elapsed.toFixed(2)} ms elapsed`);
  assert.equal(result.status, 200);
  assert.equal(result.snapshot.seats.length, 8);
  assert.ok(result.bytes <= 40_000);
  assert.ok(compute < 30);
  assert.ok(result.snapshot.nextMoves.length < 200);
  for (const seat of result.snapshot.seats) {
    assert.ok(result.snapshot.discussions.some(({ threadId }) => threadId === seat.discussing.threadId));
  }
});

function makeClient(t, start = 'work') {
  const bus = createBus();
  let current = start;
  const setMode = (to) => { current = to; bus.emit('mode:change', { to }); };
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const visibility = (hidden) => { doc.hidden = hidden; doc.dispatchEvent(new Event('visibilitychange')); };
  const scheduled = new Map();
  let next = 0;
  const timers = {
    setTimeout(fn, delay) { scheduled.set(++next, { fn, delay }); return next; },
    clearTimeout(id) { scheduled.delete(id); },
  };
  const requests = [];
  const events = [];
  bus.on('scene:update', (event) => events.push(event));
  const store = createSceneStore({ bus, mode: { getMode: () => current }, doc, timers,
    fetcher: (url, { signal }) => new Promise((resolve) => {
      requests.push({ url, signal, respond: (payload, ok = true) => resolve({ ok, json: async () => payload }) });
    }),
  });
  t.after(store.dispose);
  function tick(delay) {
    const [id, job] = [...scheduled].find(([, timer]) => timer.delay === delay);
    scheduled.delete(id);
    job.fn();
  }
  return { ...store, bus, setMode, visibility, requests, events, scheduled, tick };
}
const snapshot = (seq) => ({ seq, seats: [{ id: 'claude', actions: [], lastRun: null }] });

test('client discards superseded reads and accepts a lower server sequence after a restart', async (t) => {
  const page = makeClient(t);
  assert.equal(page.requests.length, 0);
  page.bus.emit('scene:refresh');
  page.bus.emit('help:open');
  assert.equal(page.requests[0].signal.aborted, true);
  page.requests[1].respond(snapshot(13));
  page.requests[0].respond(snapshot(14));
  await settle();
  assert.deepEqual(page.events, [{ seq: 2, snapshot: snapshot(13) }]);
  page.bus.emit('scene:refresh');
  page.requests[2].respond(snapshot(1));
  await settle();
  assert.equal(page.latest().seq, 1);
  assert.equal(page.scheduled.size, 0);
});

test('client stops when hidden, polls only in place, and backs off until a success', async (t) => {
  const page = makeClient(t, 'place');
  page.visibility(true);
  assert.equal(page.requests[0].signal.aborted, true);
  page.requests[0].respond(snapshot(99));
  page.bus.emit('scene:refresh');
  await settle();
  assert.equal(page.requests.length, 1);
  assert.equal(page.events.length, 0);
  assert.equal(page.scheduled.size, 0);
  page.visibility(false);
  page.requests[1].respond({}, false);
  await settle();
  assert.equal(page.events[0].error, 'Could not read the room scene.');
  page.tick(30_000);
  page.tick(8_000);
  await settle();
  assert.equal(page.events[1].error, 'Could not read the room scene.');
  page.tick(60_000);
  page.requests[3].respond(snapshot(3));
  await settle();
  assert.deepEqual([...page.scheduled.values()].map(({ delay }) => delay), [15_000]);
  page.setMode('work');
  assert.equal(page.scheduled.size, 0);
});

test('ACP is opt-in and a catalog ID cannot be used to identify a room seat', async (t) => {
  const page = makeClient(t);
  page.bus.emit('scene:refresh', { acp: true });
  const scene = page.requests.find(({ url }) => url === '/api/room-scene');
  const acp = page.requests.find(({ url }) => url === '/api/acp/sessions');
  assert.ok(scene && acp);
  scene.respond({ ...snapshot(1), seats: [...snapshot(1).seats, { id: 'gpt', actions: [], lastRun: null }] });
  acp.respond([
    { agent: { id: 'claude' }, id: 'colliding', state: 'running', createdAt: at(0) },
    { seatId: 'gpt', id: 'older', state: 'running', createdAt: at(15) },
    { seatId: 'gpt', id: 'matched', state: 'idle', createdAt: at(1) },
    { seatId: 'gpt', id: 'bad/id', state: 'running', createdAt: at(0) },
  ]);
  await settle();
  assert.equal(lookup(page.latest(), 'claude').lastRun, null);
  assert.deepEqual(lookup(page.latest(), 'gpt').lastRun, { id: 'matched', state: 'idle', createdAt: at(1) });
  assert.equal(lookup(page.latest(), 'gpt').actions[0].target.href, '#/acp/matched');
  page.bus.emit('help:open');
  assert.equal(page.requests.at(-1).url, '/api/room-scene');
});

test('mount exposes the store alongside the frozen W0 context', (t) => {
  const doc = new EventTarget();
  const bus = createBus();
  const ctx = Object.freeze({ bus, mode: { getMode: () => 'work' } });
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.document = doc;
  globalThis.window = { __agentRoomWave: ctx };
  t.after(() => { globalThis.document = previousDocument; globalThis.window = previousWindow; });
  const dispose = mount(ctx);
  t.after(dispose);
  assert.equal(window.__agentRoomWave.bus, bus);
  assert.equal(window.__agentRoomWave.scene.latest(), null);
});
