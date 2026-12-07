import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createNowStrip, roomInbox } from '../src/api/now-strip.js';
import { nowStripText } from '../src/ui/now-strip.js';

const published = new Date(Date.now() - 45_000).toISOString();
const status = { v: 2, live: true, updated_at: published, needs_you: { count: 0, items: [] },
  now: { stuck: [{ pr: 12, title: '#12 Waiting for review' }], stale: [] } };
const glance = { v: 1, live: true, updated_at: published, needs_you: { count: 0 }, all_clear: true, top_ask: null };
const clearStatus = { ...status, now: { stuck: [], stale: [] } };
const deck = { requests: [{ status: 'approved' }] };

test('stuck PRs override glance.all_clear, and the proxy reads Board and Deck with GET only', async () => {
  const calls = [];
  const signals = new Set();
  const getNowStrip = createNowStrip({
    boardUrl: 'https://board.example',
    deckUrl: 'https://deck.example',
    fetcher: async (url, { method, redirect, signal }) => {
      calls.push([new URL(url).href, method, redirect]);
      signals.add(signal);
      assert.ok(signal instanceof AbortSignal);
      return Response.json({ '/api/status': status, '/api/glance': glance, '/api/deck': deck }[new URL(url).pathname]);
    },
  });

  const [current, cached] = await Promise.all([getNowStrip(), getNowStrip()]);
  assert.deepEqual(current, cached);
  assert.deepEqual(calls, [
    ['https://board.example/api/status', 'GET', 'error'],
    ['https://board.example/api/glance', 'GET', 'error'],
    ['https://deck.example/api/deck', 'GET', 'error'],
  ]);
  // The shared read client gives each upstream request its own timeout; the strip's one deadline bounds its wait.
  assert.equal(signals.size, calls.length);
  assert.deepEqual(current.links, { board: 'https://board.example/now', deck: 'https://deck.example/#needs-h' });
  assert.equal(current.updatedAt, published, 'the Board publication time survives the read');
  const strip = nowStripText(current.board, 0);
  assert.doesNotMatch(Object.values(strip).join(' '), /all clear/i);
  assert.deepEqual(strip, { status: '', needs: '0 need you', stuck: '1 stuck', inbox: '0 in inbox' });
});

test('overlapping Board and Deck approvals are counted once', async () => {
  const getNowStrip = createNowStrip({
    fetcher: async (url) => Response.json({
      '/api/status': clearStatus,
      '/api/glance': { ...glance, needs_you: { count: 1 }, all_clear: false },
      '/api/deck': { requests: [{ status: 'pending' }] },
    }[new URL(url).pathname]),
  });
  const { board } = await getNowStrip();
  assert.equal(nowStripText(board, 0).status, '');
  assert.equal(nowStripText(board, 0).needs, '1 need you');
});

test('a pending Deck approval overrides clear Board feeds', async () => {
  const getNowStrip = createNowStrip({
    fetcher: async (url) => Response.json({
      '/api/status': clearStatus,
      '/api/glance': glance,
      '/api/deck': { requests: [...deck.requests, { status: 'pending' }] },
    }[new URL(url).pathname]),
  });
  const strip = nowStripText((await getNowStrip()).board, 0);
  assert.equal(strip.needs, '1 need you');
  assert.doesNotMatch(Object.values(strip).join(' '), /all clear/i);
});

test('fresh Board can say All clear, with stale, non-live or incomplete blockers unknown', async () => {
  const old = new Date(Date.now() - 121_000).toISOString();
  for (const [label, boardStatus, boardGlance] of [
    ['fresh', clearStatus, glance],
    ['source stale', { ...clearStatus, now: { stuck: [], stale: ['Activity ledger'] } }, glance],
    ['publication stale', { ...clearStatus, updated_at: old }, { ...glance, updated_at: old }],
    ['non-live', { ...clearStatus, live: false }, { ...glance, live: false, all_clear: false }],
    ['incomplete', { ...clearStatus, now: { stuck: [] } }, glance],
    ['invalid blockers', { ...clearStatus, now: { stuck: [null], stale: [] } }, glance],
  ]) {
    const result = await createNowStrip({ fetcher: async (url) => Response.json({
      '/api/status': boardStatus, '/api/glance': boardGlance, '/api/deck': deck,
    }[new URL(url).pathname]) })();
    const strip = nowStripText(result.board, 0);
    if (label === 'fresh') assert.equal(strip.status, 'All clear', label);
    else {
      assert.match(strip.stuck, /unknown/i, label);
      assert.notEqual(strip.status, 'All clear', label);
    }
    if (label === 'source stale') assert.deepEqual(result.board.staleSources, ['Activity ledger']);
  }
});

test('a failed or malformed Deck read leaves the approval count unknown', async () => {
  for (const [deckResponse, boardStatus] of [
    [Response.error(), clearStatus],
    [Response.json({ requests: [{}] }), status],
  ]) {
    const { board } = await createNowStrip({
      fetcher: async (url) => new URL(url).pathname === '/api/deck' ? deckResponse
        : Response.json(new URL(url).pathname === '/api/status' ? boardStatus : glance),
    })();
    const strip = nowStripText(board, 0);
    assert.match(strip.needs, /unknown/i);
    assert.equal(strip.status, 'Approval count unknown');
    assert.equal(strip.stuck, `${boardStatus.now.stuck.length} stuck`);
  }
});

test('failed or malformed Board feeds cannot produce an all-clear', async () => {
  for (const fetcher of [async () => Response.error(), async () => Response.json({})]) {
    const { board, updatedAt } = await createNowStrip({ fetcher })();
    assert.equal(updatedAt, undefined, 'a failed read has no publication timestamp');
    assert.match(nowStripText(board, 2).stuck, /unknown/i);
    assert.equal(nowStripText(board, 2).inbox, '2 in inbox');
  }
});

test('a Board timeout or non-live feed cannot produce an all-clear', { timeout: 5_000 }, async () => {
  let boardSignal;
  const getSlowBoard = createNowStrip({
    fetcher: async (url, { signal }) => {
      if (new URL(url).pathname === '/api/status') {
        boardSignal = signal;
        await delay(10_000, null, { signal });
      }
      return Response.json(new URL(url).pathname === '/api/deck' ? deck : glance);
    },
  });
  const getNonLiveBoard = createNowStrip({
    fetcher: async (url) => Response.json({
      '/api/status': clearStatus,
      '/api/glance': { ...glance, live: false },
      '/api/deck': deck,
    }[new URL(url).pathname]),
  });
  const [slow, nonLive] = await Promise.all([getSlowBoard(), getNonLiveBoard()]);
  // The upstream request has its own timer in the shared client; it may fire a moment after the strip gives up.
  if (!boardSignal.aborted) await new Promise((resolve) => boardSignal.addEventListener('abort', resolve, { once: true }));
  assert.equal(boardSignal.reason.name, 'TimeoutError');
  assert.equal(nowStripText(slow.board, 0).status, 'Board blockers unknown');
  assert.equal(nowStripText(nonLive.board, 0).status, 'Approval count unknown');
});

test('only unacked room inbox items count, and they retain their ack destination', () => {
  const inbox = {
    list: (id) => ({ items: id === 'claude' ? [
      { id: 'a', unread: true, at: '2026-12-01T08:00:00Z' },
      { id: 'b', unread: false, at: '2026-12-01T09:00:00Z' },
    ] : [{ id: 'c', unread: true, at: '2026-12-01T10:00:00Z' }] }),
  };
  const room = roomInbox([{ id: 'claude' }, { id: 'gpt' }], inbox);
  const board = { needsYou: 0, stuck: 0 };
  assert.deepEqual(room.items.map(({ id, agent }) => [id, agent]), [['c', 'gpt'], ['a', 'claude']]);
  assert.equal(nowStripText(board, room.unread).inbox, '2 in inbox');
  assert.equal(nowStripText(board, room.unread).status, '');
  assert.equal(nowStripText(board, 0).status, 'All clear');
});
