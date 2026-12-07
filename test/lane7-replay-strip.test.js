import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createReplay } from '../src/api/lane7-replay-strip.js';
import { createReadClient } from '../src/board/read-client.js';
import { createServer, HOST } from '../src/server.js';

const board = 'https://board.example:8446';
const mixed = 'shared/run + work';
const runs = [
  { id: mixed, steps: [{ id: 'build', label: 'Build', agent: 'claude' }] },
  { id: 'grok-only', steps: [] },
];

function row(seq, kind, { run = mixed, data = {}, cause, second = seq, fraction = '' } = {}) {
  return {
    id: `row-${seq}`, seq, kind, cause, time: `2026-12-01T08:00:${String(second).padStart(2, '0')}${fraction}Z`,
    subject: { run, repo: 'trepp-labs/agent-room' }, data, actor: { model: 'private-binding' },
  };
}

async function serve(t, replay) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-room-replay-'));
  const server = createServer({ dataDir, replay });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  });
  return (agent, options) => fetch(`http://${HOST}:${server.address().port}/api/agents/${agent}/replay`, options);
}

test('Replay filters each bot, orders events by time and sequence, and only reads the Board', async (t) => {
  const calls = [];
  const pages = new Map([
    ['0', [row(1, 'run.start'), row(2, 'node.start', { data: { node: 'build', agent: 'codex' }, second: 3 })]],
    ['2', [row(3, 'node.end', { data: { node: 'build', status: 'done' }, cause: 'row-2' }),
      row(4, 'node.start', { data: { node: 'build', agent: 'claude' }, second: 2 }),
      row(5, 'run.start', { run: 'grok-only', data: { graph: { nodes: [{ id: 'build', agent: 'grok-bot' }] } } }),
      row(6, 'routing.done', { run: null }),
      row(7, 'run.end', { run: 'not-in-replay', data: { agent: 'codex' } }),
      row(8, 'run.end', { second: 2, data: { verdict: 'ship' } }),
      row(9, 'run.start', { second: 0, fraction: '.000002' }),
      row(10, 'run.start', { second: 0, fraction: '.000001' }),
      row(11, 'node.end', { data: { node: 'build' } }),
      row(12, 'node.end', { run: 'grok-only', data: { node: 'build' } })]],
  ]);
  const replay = createReplay({ board, fetcher: async (href, options) => {
    const url = new URL(href);
    calls.push(url.pathname);
    assert.equal(url.origin, board);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (url.pathname === '/api/status') return Response.json({ runs: { runs } });
    if (url.pathname === '/api/board/runs') return Response.json({ runs: [] });
    if (url.pathname === '/api/board/replay') return Response.json({ runs: [mixed, 'grok-only'] });
    assert.equal(url.pathname, '/api/ledger');
    const since = url.searchParams.get('since');
    const events = pages.get(since) ?? [];
    return Response.json({ events, next: events.at(-1)?.seq ?? Number(since) });
  } });
  const request = await serve(t, replay);
  assert.equal((await request('gpt', { method: 'POST' })).status, 404);
  assert.equal((await request('gpt', { method: 'DELETE' })).status, 404);
  assert.equal((await request('missing')).status, 404);
  assert.deepEqual(calls, []);

  const [gpt, claude, grok] = await Promise.all(['gpt', 'claude', 'grok'].map(async (id) => {
    const response = await request(id);
    assert.equal(response.status, 200);
    assert.equal((await response.clone().text()).includes('private-binding'), false);
    return (await response.json()).events;
  }));
  assert.deepEqual(gpt.map(({ seq }) => seq), [10, 9, 1, 8, 2, 3]);
  assert.deepEqual(claude.map(({ seq }) => seq), [10, 9, 1, 4, 8]);
  assert.deepEqual(grok.map(({ seq }) => seq), [5, 12]);
  assert.equal(gpt.at(-1).result, 'done');
  assert.equal(gpt.at(-1).node, 'Build');
  assert.equal(gpt.at(-1).cost, 'unknown');
  assert.ok([...gpt, ...claude, ...grok].every((event) => event.cost === 'unknown'));
  const link = new URL(gpt.at(-1).url);
  assert.equal(link.origin + link.pathname, `${board}/replay`);
  assert.equal(link.searchParams.get('run'), mixed);
  assert.deepEqual(calls, ['/api/status', '/api/board/runs', '/api/ledger', '/api/ledger', '/api/ledger', '/api/board/replay']);
  await request('gpt');
  assert.equal(calls.length, 6);
});

test('Replay reports upstream failure and retries on the next read', async (t) => {
  let available = false;
  const replay = createReplay({ board, fetcher: async (href) => {
    const url = new URL(href);
    if (url.pathname === '/api/status') {
      return available ? Response.json({ runs: { runs: [] } }) : new Response(null, { status: 503 });
    }
    if (url.pathname === '/api/ledger') return Response.json({ events: [], next: 0 });
    return Response.json({ runs: [] });
  } });
  const request = await serve(t, replay);
  const unavailable = await request('gpt');
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: 'Board unreachable' });
  available = true;
  assert.deepEqual(await (await request('gpt')).json(), { events: [] });
});

test('Replay prefers ROOM_BOARD_URL and falls back to BOARD_BASE_URL or the default', async (t) => {
  const names = ['ROOM_BOARD_URL', 'BOARD_BASE_URL'];
  const original = names.map((name) => process.env[name]);
  const setOrigins = (values) => names.forEach((name, i) => {
    if (values[i] === undefined) delete process.env[name];
    else process.env[name] = values[i];
  });
  t.after(() => setOrigins(original));

  const legacy = 'https://legacy-board.example:8446';
  for (const [current, fallback, expected] of [
    [board, legacy, board],
    [undefined, legacy, legacy],
    [undefined, undefined, 'https://board.example.ts.net:8446'],
  ]) {
    setOrigins([current, fallback]);
    const origins = new Set();
    const replay = createReplay({ fetcher: async (href) => {
      const url = new URL(href);
      origins.add(url.origin);
      if (url.pathname === '/api/status') return Response.json({ runs: { runs } });
      if (url.pathname === '/api/board/runs') return Response.json({ runs });
      if (url.pathname === '/api/board/replay') return Response.json({ runs: [mixed] });
      assert.equal(url.pathname, '/api/ledger');
      const since = Number(url.searchParams.get('since'));
      return Response.json({ events: since ? [] : [row(1, 'run.start')], next: 1 });
    } });
    const { events } = await replay('claude');
    assert.deepEqual([...origins], [expected]);
    assert.equal(events?.[0]?.url, `${expected}/replay?run=shared%2Frun+%2B+work`);
  }
});

function replayWithLedger(readPage) {
  const fetcher = async (href) => {
    const url = new URL(href);
    if (url.pathname === '/api/status') return Response.json({ runs: { runs } });
    if (url.pathname === '/api/board/runs') return Response.json({ runs });
    if (url.pathname === '/api/board/replay') return Response.json({ runs: [mixed] });
    assert.equal(url.pathname, '/api/ledger');
    return Response.json(readPage(Number(url.searchParams.get('since'))));
  };
  // These tests cover cursor and deadline logic, so every read must reach the stub (no client cache).
  return createReplay({ boardClient: createReadClient({ base: board, fetcher, ttlMs: 0 }) });
}

test('Replay discards cached events when the ledger truncates or replaces a cursor row', async (t) => {
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  let ledger = [row(1, 'run.start'), row(3, 'run.end')];
  const replay = replayWithLedger((since) => {
    const events = ledger.filter(({ seq }) => seq > since);
    return { events, next: events.at(-1)?.seq ?? since };
  });
  const sequences = async () => (await replay('claude')).events?.map(({ seq }) => seq);

  assert.deepEqual(await sequences(), [1, 3]);
  now += 16_000;
  assert.deepEqual(await sequences(), [1, 3]);
  now += 16_000;
  ledger = [row(1, 'run.end')];
  assert.deepEqual(await sequences(), [1]);
  now += 16_000;
  ledger = [{ ...row(1, 'run.start'), id: 'replacement' }, row(2, 'run.end')];
  assert.deepEqual((await replay('claude')).events?.map(({ kind }) => kind), ['run.start', 'run.end']);
});

test('Replay rejects a stuck cursor and resumes valid pages after the ledger deadline', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let mode = 'stuck';
  let reads = [];
  const replay = replayWithLedger((since) => {
    reads.push(since);
    if (mode === 'stuck') {
      return since ? { events: [row(2, 'run.end')], next: since } : { events: [row(1, 'run.start')], next: 1 };
    }
    if (mode === 'slow') now += 30_001;
    const events = [row(1, 'run.start'), row(2, 'run.end')].filter(({ seq }) => seq > since);
    return { events, next: events.at(-1)?.seq ?? since };
  });
  assert.deepEqual(await replay('claude'), { error: 'Board unreachable' });
  assert.deepEqual(reads, [0, 1]);
  mode = 'slow';
  reads = [];
  assert.deepEqual(await replay('claude'), { error: 'Board unreachable' });
  assert.deepEqual(reads, [0]);
  mode = 'healthy';
  reads = [];
  assert.deepEqual((await replay('claude')).events?.map(({ seq }) => seq), [1, 2]);
  assert.deepEqual(reads, [0, 2]);
});

test('Replay keeps a ledger cost figure and says unknown when the row has none', async (t) => {
  const token = `ghp_${'a'.repeat(24)}`;
  const replay = createReplay({ board, fetcher: async (href) => {
    const url = new URL(href);
    if (url.pathname === '/api/status') return Response.json({ runs: { runs } });
    if (url.pathname === '/api/board/runs') return Response.json({ runs: [] });
    if (url.pathname === '/api/board/replay') return Response.json({ runs: [mixed] });
    assert.equal(url.pathname, '/api/ledger');
    const since = url.searchParams.get('since');
    const events = since === '0' ? [
      row(1, 'node.start', { data: { node: 'build', agent: 'codex', handoff: { to: 'architect' }, tool: 'read', cost: 0.02 } }),
      row(2, 'node.end', { data: { node: 'build', tool: token, cost: { tokens: 9 }, model: 'private-binding' }, cause: 'row-1' }),
      row(3, 'run.start', { data: { model: 'private-binding' } }),
    ] : [];
    return Response.json({ events, next: events.at(-1)?.seq ?? Number(since) });
  } });
  const request = await serve(t, replay);
  const response = await request('gpt');
  const text = await response.clone().text();
  assert.equal(text.includes(token), false);
  assert.equal(text.includes('private-binding'), false);
  const body = await response.json();
  const [read, end, start] = body.events;
  assert.equal(read.agent, 'codex');
  assert.equal(read.handoff, 'architect');
  assert.equal(read.tool, 'read');
  assert.equal(read.cost, 0.02);
  assert.equal(end.agent, 'codex');
  assert.equal(end.tool, 'unknown');
  assert.equal(end.cost, 'unknown');
  assert.equal(start.agent, 'unknown');
  assert.equal(start.handoff, 'unknown');
  assert.equal(start.tool, 'unknown');
  assert.equal(start.cost, 'unknown');
});
