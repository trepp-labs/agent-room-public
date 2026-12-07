import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import {
  createBoardReader, createPalette, boardItems, fuzzyScore, rank, BOARD_URL, DECK_URL,
} from '../src/api/lane4-palette.js';

const BOARD = 'https://board.test:8446';
const DECK = 'https://deck.test:8447';

const STATUS = {
  v: 2,
  live: true,
  updated_at: new Date().toISOString(),
  asks: [
    { id: 'ask-0003', title: 'Use GBrain more everywhere', done: 0, total: 0, prs: [] },
    { id: 'ask-0123456789abcdef', title: 'Pick a deploy window', done: 1, total: 3, prs: [] },
  ],
  now: {
    stale: [],
    stuck: [
      {
        pr: 783,
        title: 'fix(factory-review): pick a reviewer outside every builder vendor',
        gate_reasons: [{ name: 'required check `checks` is IN_PROGRESS', url: null }],
        kind: 'held',
        detail: 'The gate is holding this pull request.',
        url: 'https://github.com/trepp-labs/hub/pull/783',
      },
      { pr: 9, title: 'odd link', kind: 'held', url: 'javascript:alert(1)' },
    ],
  },
};

function stubFetch(body = STATUS, { fail = false } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body });
    if (fail) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetch, calls };
}

test('fuzzy: substring beats subsequence, word start beats middle, misses are null', () => {
  assert.equal(fuzzyScore('zzz', 'claude hub'), null);
  assert.ok(fuzzyScore('hub', 'claude hub') > fuzzyScore('chb', 'claude hub'));
  assert.ok(fuzzyScore('hub', 'hub queue') > fuzzyScore('hub', 'github'));
  assert.ok(fuzzyScore('cdhb', 'claude hub') !== null);
  assert.equal(fuzzyScore('', 'anything'), 0);
});

test('rank orders by score, then type, and strips the search field', () => {
  const items = [
    { type: 'pr', title: 'hub#1 grok', search: 'grok pr' },
    { type: 'bot', title: 'Grok Bot', search: 'Grok Bot grok' },
    { type: 'thread', title: 'grok chat', search: 'grok chat' },
    { type: 'ask', title: 'unrelated', search: 'unrelated' },
  ];
  const ranked = rank(items, 'grok');
  assert.deepEqual(ranked.map((item) => item.type), ['bot', 'thread', 'pr']);
  assert.ok(ranked.every((item) => !('search' in item)));
  assert.equal(rank(items, '').length, 4, 'empty query lists everything');
});

test('empty query caps each type so many threads never hide Board items', () => {
  const threads = Array.from({ length: 60 }, (_, i) => ({ type: 'thread', title: `t${i}`, search: `t${i}` }));
  const items = [...threads, { type: 'ask', title: 'a', search: 'a' }, { type: 'pr', title: 'p', search: 'p' }];
  const opening = rank(items, '');
  assert.deepEqual(opening.filter((item) => item.type !== 'thread').map((item) => item.type), ['ask', 'pr']);
  assert.ok(opening.filter((item) => item.type === 'thread').length <= 12);
  assert.equal(rank(items, 't').length, 50, 'a typed query keeps the plain top-50');
});

test('board items: asks link to the Deck, stuck PRs to GitHub and Board /now', () => {
  const items = boardItems({ ok: true, data: STATUS }, { board: BOARD, deck: DECK });
  const asks = items.filter((item) => item.type === 'ask');
  assert.equal(asks[0].target, `${DECK}/`, 'Board ask ids open the Deck list');
  assert.equal(asks[1].target, `${DECK}/#ask-0123456789abcdef`, 'Deck ask ids deep-link');
  const prs = items.filter((item) => item.type === 'pr');
  assert.equal(prs[0].target, 'https://github.com/trepp-labs/hub/pull/783');
  assert.equal(prs[0].title.startsWith('hub#783 '), true);
  assert.deepEqual(prs[0].links, [{ label: 'Board /now', url: `${BOARD}/now` }]);
  assert.equal(prs[1].target, `${BOARD}/now`, 'a non-GitHub url never becomes a link');
  assert.ok(items.every((item) => item.external === true));
  assert.deepEqual(boardItems({ ok: false, error: 'x' }, { board: BOARD, deck: DECK }), []);
});

test('reader sends only GET to the Board, and caches', async () => {
  const { fetch, calls } = stubFetch();
  let clock = Date.parse(STATUS.updated_at);
  const reader = createBoardReader({ boardUrl: BOARD, deckUrl: DECK, fetch, ttlMs: 1000, now: () => clock });
  const [a, b] = await Promise.all([reader.status(), reader.status()]);
  assert.deepEqual(a, b);
  assert.equal(a.ok, true);
  await reader.status();
  clock += 2000;
  await reader.status();
  assert.equal(calls.length, 2, 'one call per ttl, concurrent callers share it');
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.body, undefined);
    assert.equal(call.url, `${BOARD}/api/status`);
  }
});

test('reader defaults to the operator-1 Board and Deck and honours env overrides', () => {
  const saved = { b: process.env.ROOM_BOARD_URL, d: process.env.ROOM_DECK_URL };
  delete process.env.ROOM_BOARD_URL;
  delete process.env.ROOM_DECK_URL;
  const plain = createBoardReader({ fetch: async () => { throw new Error('unused'); } });
  assert.equal(plain.board, BOARD_URL);
  assert.equal(plain.deck, DECK_URL);
  process.env.ROOM_BOARD_URL = 'http://127.0.0.1:9/';
  process.env.ROOM_DECK_URL = 'http://127.0.0.1:10';
  const custom = createBoardReader({ fetch: async () => { throw new Error('unused'); } });
  assert.equal(custom.board, 'http://127.0.0.1:9');
  assert.equal(custom.deck, 'http://127.0.0.1:10');
  if (saved.b === undefined) delete process.env.ROOM_BOARD_URL; else process.env.ROOM_BOARD_URL = saved.b;
  if (saved.d === undefined) delete process.env.ROOM_DECK_URL; else process.env.ROOM_DECK_URL = saved.d;
  assert.throws(() => createBoardReader({ boardUrl: 'file:///etc/passwd' }), /http/);
});

test('an unreachable Board says so and never invents asks or an all clear', async () => {
  const { fetch } = stubFetch(STATUS, { fail: true });
  const palette = createPalette(createBoardReader({ boardUrl: BOARD, deckUrl: DECK, fetch }));
  const out = await palette.search('', { agents: [{ id: 'grok', name: 'Grok Bot', role: 'front door' }], threads: [] });
  assert.equal(out.board.ok, false);
  assert.match(out.board.error, /Board unreachable/);
  assert.deepEqual(out.results.map((item) => item.type), ['bot']);
});

test('palette Board is unknown for stale, non-live or incomplete status while local results remain', async (t) => {
  const now = Date.parse(STATUS.updated_at);
  for (const [label, body] of [
    ['source stale', { ...STATUS, now: { ...STATUS.now, stale: ['Activity ledger'] } }],
    ['publication stale', { ...STATUS, updated_at: new Date(now - 120_000).toISOString() }],
    ['non-live', { ...STATUS, live: false }],
    ['missing asks', { ...STATUS, asks: undefined }],
    ['missing blockers', { ...STATUS, now: { stale: [] } }],
    ['invalid blockers', { ...STATUS, now: { stale: [], stuck: [null] } }],
  ]) {
    await t.test(label, async () => {
      const { fetch } = stubFetch(body);
      const reader = createBoardReader({ boardUrl: BOARD, deckUrl: DECK, fetch, now: () => now });
      const out = await createPalette(reader).search('', {
        agents: [{ id: 'gpt', name: 'Codex' }], threads: [{ id: 'test', title: 'Local chat', agent: 'gpt', count: 1 }],
      });
      assert.equal(out.board.ok, false);
      assert.match(out.board.error, /unknown/i);
      assert.deepEqual(out.results.map((item) => item.type), ['bot', 'thread']);
    });
  }
});

test('a cached palette snapshot loses its live status at the Board age limit', async () => {
  const { fetch, calls } = stubFetch();
  let now = Date.parse(STATUS.updated_at) + 119_999;
  const reader = createBoardReader({ boardUrl: BOARD, deckUrl: DECK, fetch, now: () => now });
  assert.equal((await reader.status()).ok, true);
  now++;
  assert.equal((await reader.status()).ok, false);
  assert.equal(calls.length, 1, 'publication expiry is independent of the request cache');
});

async function start(board) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-palette-'));
  const registry = loadRegistry({ dataDir: dir });
  const server = createServer({ dataDir: dir, registry, board });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  return { server, base: `http://${HOST}:${server.address().port}`, registry };
}

test('GET /api/search keeps its old keys for bin/room and adds typed results', async () => {
  const { fetch, calls } = stubFetch();
  const { server, base, registry } = await start(createBoardReader({ boardUrl: BOARD, deckUrl: DECK, fetch }));
  try {
    const agent = registry.list()[0];
    const res = await globalThis.fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: agent.id, project: { kind: 'new', name: 'palette-demo' } }),
    });
    const chat = await res.json();

    const empty = await (await globalThis.fetch(`${base}/api/search?q=`)).json();
    assert.deepEqual({ agents: empty.agents, projects: empty.projects, threads: empty.threads },
      { agents: [], projects: [], threads: [] }, 'empty query keeps the old empty lists');
    assert.deepEqual(new Set(empty.results.map((item) => item.type)), new Set(['bot', 'thread', 'ask', 'pr']));

    const found = await (await globalThis.fetch(`${base}/api/search?q=palette`)).json();
    assert.equal(found.threads[0].id, chat.id);
    assert.equal(found.projects[0].name, 'palette-demo');
    assert.deepEqual(Object.keys(found.threads[0]).sort(), ['agent', 'count', 'createdAt', 'id', 'project', 'title']);
    assert.deepEqual(found.results[0], {
      type: 'thread',
      id: chat.id,
      title: 'palette-demo',
      detail: `${agent.name} · 0 messages`,
      target: `#/threads/${chat.id}`,
      external: false,
    });
    assert.equal(found.board.ok, true);
    assert.equal(found.board.deck, DECK);
    const compact = await (await globalThis.fetch(`${base}/api/search?view=palette&q=palette`)).json();
    assert.deepEqual(compact, {
      results: found.results.map(({ id, ...row }) => row),
      board: { ok: true, updatedAt: found.board.updatedAt, expiresAt: found.board.expiresAt },
    });

    const bot = await (await globalThis.fetch(`${base}/api/search?q=${encodeURIComponent(agent.name)}`)).json();
    assert.equal(bot.agents[0].id, agent.id);
    assert.deepEqual(bot.results[0], {
      ...bot.results[0], type: 'bot', id: agent.id, target: `#/agents/${agent.id}`, external: false,
    });

    const pr = await (await globalThis.fetch(`${base}/api/search?q=reviewer`)).json();
    assert.equal(pr.results[0].type, 'pr');
    assert.equal(pr.results[0].target, 'https://github.com/trepp-labs/hub/pull/783');

    assert.ok(calls.every((call) => call.method === 'GET'), 'the room only reads the Board');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
