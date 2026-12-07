import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAsksHealth } from '../src/api/lane5-asks-health.js';
import { createServer, HOST } from '../src/server.js';

const topAsk = { title: 'Review the handoff\nwith the Hub', done: 0, total: 0, eta: '' };
const statusAt = (at, health = 'ok', asks = []) => ({
  v: 2, live: true, updated_at: new Date(at).toISOString(), asks,
  now: { stale: [], stuck: [] }, health: { checked_at: new Date(at).toISOString(), status: health },
});

function setUrlEnv(t, values) {
  const keys = ['ROOM_BOARD_URL', 'ROOM_DECK_URL', 'BOARD_BASE_URL', 'DECK_BASE_URL'];
  const previous = keys.map((key) => [key, process.env[key]]);
  for (const key of keys) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('the room serves asks, the first title and health from one Board status GET', async (t) => {
  const board = 'https://board.example.test';
  const deck = 'https://deck.example.test';
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  setUrlEnv(t, {
    ROOM_BOARD_URL: board,
    ROOM_DECK_URL: deck,
    BOARD_BASE_URL: 'https://legacy-board.example.test',
    DECK_BASE_URL: 'https://legacy-deck.example.test',
  });

  const localFetch = globalThis.fetch;
  const upstream = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(url, `${board}/api/status`);
    return Response.json(statusAt(now - 500, 'warn', [
      { id: 'ask-0001', ...topAsk }, { id: 'ask-0002', ...topAsk, title: 'Second ask' },
    ]));
  });
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-room-lane5-'));
  const server = createServer({ dataDir });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  });
  const url = `http://${HOST}:${server.address().port}/api/asks-health?url=${deck}`;
  const read = async () => {
    const { updatedAt, expiresAt, ...rest } = await (await localFetch(url)).json();
    assert.equal(updatedAt, new Date(now - 500).toISOString(), 'the chip receives the publication time');
    assert.equal(expiresAt, now - 500 + 120_000);
    return rest;
  };
  const expected = {
    openAsks: 2,
    topAsk: 'Review the handoff with the Hub',
    health: 'degraded',
    asksUrl: `${deck}/#asks`,
    healthUrl: `${board}/health`,
  };
  assert.deepEqual(await Promise.all([read(), read()]), [expected, expected]);
  assert.equal((await localFetch(url, { method: 'POST' })).status, 404);
  assert.equal(upstream.mock.callCount(), 1);
  now += 15_000;
  assert.deepEqual(await read(), expected);
  assert.equal(upstream.mock.callCount(), 2);
});

test('valid empty Board data displays zero and preserves ok or down health', async () => {
  for (const health of ['ok', 'down']) {
    const read = createAsksHealth({
      boardBase: 'https://board.example.test',
      deckBase: 'https://deck.example.test',
      fetcher: async () => Response.json(statusAt(Date.now(), health)),
    });
    const result = await read();
    assert.equal(result.openAsks, 0);
    assert.equal(result.topAsk, null);
    assert.equal(result.health, health);
  }
});

test('legacy URL names still work without ROOM_ overrides', async (t) => {
  const board = 'https://legacy-board.example.test';
  const deck = 'https://legacy-deck.example.test';
  setUrlEnv(t, { BOARD_BASE_URL: board, DECK_BASE_URL: deck });
  const fetcher = t.mock.fn(async () => new Response('', { status: 503 }));
  const result = await createAsksHealth({ fetcher })();
  assert.deepEqual(fetcher.mock.calls.map(({ arguments: [url] }) => url), [
    `${board}/api/status`,
  ]);
  assert.equal(result.healthUrl, `${board}/health`);
  assert.equal(result.asksUrl, `${deck}/#asks`);
});

test('a refused connection, upstream error or malformed payload never reports zero asks', async (t) => {
  setUrlEnv(t, {});
  for (const fetcher of [
    async () => { throw new TypeError('connection refused'); },
    async () => new Response('', { status: 503 }),
    async () => Response.json({ all_clear: true }),
  ]) {
    const read = createAsksHealth({ fetcher });
    const result = await read();
    assert.equal(result.openAsks, null);
    assert.equal(result.topAsk, null);
    assert.equal(result.health, 'unknown');
    assert.equal(result.updatedAt, undefined, 'a failed read has no publication timestamp');
    assert.equal(result.healthUrl, 'https://board.example.ts.net:8446/health');
    assert.equal(result.asksUrl, 'https://board.example.ts.net:8447/#asks');
  }
});

test('asks and Board health are unknown for stale, non-live or incomplete status', async (t) => {
  const now = Date.now();
  const fresh = statusAt(now);
  for (const [label, status] of [
    ['source stale', { ...fresh, now: { ...fresh.now, stale: ['Activity ledger'] } }],
    ['publication stale', statusAt(now - 121_000)],
    ['non-live', { ...fresh, live: false }],
    ['missing asks', { ...fresh, asks: undefined }],
    ['invalid asks', { ...fresh, asks: [null] }],
    ['missing health', { ...fresh, health: undefined }],
    ['health from another poll', { ...fresh, health: statusAt(now - 121_000).health }],
  ]) {
    await t.test(label, async () => {
      const read = createAsksHealth({ fetcher: async () => Response.json(status) });
      const result = await read();
      assert.equal(result.openAsks, null);
      assert.equal(result.topAsk, null);
      assert.equal(result.health, 'unknown');
    });
  }
});
