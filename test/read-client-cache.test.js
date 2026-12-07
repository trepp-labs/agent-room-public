import assert from 'node:assert/strict';
import test from 'node:test';
import { createReadClient } from '../src/board/read-client.js';

const base = 'https://board.example';

test('Board GET cache hits until TTL expiry and distinguishes queries', async () => {
  let at = 100;
  let calls = 0;
  const client = createReadClient({
    base, now: () => at, ttlMs: 30,
    fetcher: async () => Response.json(++calls),
  });
  assert.equal(await client.getJson('/api/ledger?since=9'), 1);
  assert.equal(await client.getJson('/api/ledger?since=10'), 2);
  at = 129;
  assert.equal(await client.getJson(`${base}/api/ledger?since=9#unused`), 1);
  at = 130;
  assert.equal(await client.getJson('/api/ledger?since=9'), 3);
  assert.equal(calls, 3);
});

test('concurrent Board GETs share a fetch and parse', async () => {
  let reply;
  let reads = 0;
  let parses = 0;
  const client = createReadClient({
    base,
    fetcher: () => {
      reads++;
      return new Promise((resolve) => { reply = resolve; });
    },
  });
  const one = client.getJson('/api/status');
  const two = client.getJson('/api/status');
  assert.equal(reads, 1);
  reply({ ok: true, json: () => ({ sequence: ++parses }) });
  const [a, b] = await Promise.all([one, two]);
  assert.equal(a, b);
  assert.equal(parses, 1);
});

test('Board GET retries after HTTP, invalid JSON and transport failures', async () => {
  const replies = [
    () => new Response(null, { status: 503 }),
    () => new Response('invalid JSON'),
    () => { throw new Error('connection lost'); },
    () => Response.json({ live: true }),
  ];
  const client = createReadClient({ base, now: () => 100, fetcher: async () => replies.shift()() });
  await assert.rejects(client.getJson('/api/status'), /503/);
  await assert.rejects(client.getJson('/api/status'), SyntaxError);
  await assert.rejects(client.getJson('/api/status'), /connection lost/);
  assert.deepEqual(await client.getJson('/api/status'), { live: true });
  assert.deepEqual(await client.getJson('/api/status'), { live: true });
  assert.equal(replies.length, 0);
});

test('canceling one caller does not cancel a shared Board GET', async () => {
  const caller = new AbortController();
  let reply;
  let sharedSignal;
  const client = createReadClient({
    base,
    fetcher: (_, { signal }) => {
      sharedSignal = signal;
      return new Promise((resolve) => { reply = resolve; });
    },
  });
  const aborted = client.getJson('/api/status', { signal: caller.signal });
  const reading = client.getJson('/api/status');
  caller.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  assert.equal(sharedSignal.aborted, false);
  reply(Response.json({ live: true }));
  assert.deepEqual(await reading, { live: true });
  await assert.rejects(client.getJson('/api/status', { signal: caller.signal }), { name: 'AbortError' });
});
