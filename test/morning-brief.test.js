import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { briefWindow, clerkLines, createBoardReader, createMorningBrief, ledgerEvents, summarize } from '../src/brief/morning-brief.js';
import { createHouseHours } from '../src/house/hours.js';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { createInbox } from '../src/agents/inbox.js';

const iso = (ms) => new Date(ms).toISOString();
const BOARD = 'https://board.test';
const NOW = Date.parse('2026-12-01T08:43:00Z'); // 12:43 AM PT

test('window: default 6 PM to 7 AM PT, latest window that has started', () => {
  const night = { start: '2026-12-01T02:00:00.000Z', end: '2026-12-01T15:00:00.000Z' };
  for (const at of ['2026-12-01T08:43:00Z', '2026-12-01T02:00:00Z', '2026-12-01T17:00:00Z', '2026-12-02T01:59:00Z']) {
    const w = briefWindow(Date.parse(at));
    assert.deepEqual({ start: iso(w.start), end: iso(w.end) }, night, at);
  }
  const evening = briefWindow(Date.parse('2026-12-02T03:00:00Z')); // 7 PM PT: tonight's window, in progress
  assert.equal(iso(evening.start), '2026-12-02T02:00:00.000Z');
  assert.equal(iso(evening.end), '2026-12-02T15:00:00.000Z');
});

test('window: custom hours, same-day windows and DST', () => {
  const late = briefWindow(NOW, { startHour: 22, endHour: 6 });
  assert.equal(iso(late.start), '2026-12-01T06:00:00.000Z');
  assert.equal(iso(late.end), '2026-12-01T14:00:00.000Z');
  const early = briefWindow(Date.parse('2026-12-01T20:00:00Z'), { startHour: 1, endHour: 7 });
  assert.equal(iso(early.start), '2026-12-01T09:00:00.000Z');
  assert.equal(iso(early.end), '2026-12-01T15:00:00.000Z');
  // Spring forward on 2026-03-08: 6 PM PST to 7 AM PDT is 12 hours.
  const dst = briefWindow(Date.parse('2026-03-08T16:00:00Z'));
  assert.equal(iso(dst.start), '2026-03-08T02:00:00.000Z');
  assert.equal(iso(dst.end), '2026-03-08T14:00:00.000Z');
  const utc = briefWindow(NOW, { tz: 'UTC' });
  assert.equal(iso(utc.start), '2026-11-30T18:00:00.000Z');
});

const pr = (seq, n, time, merged, repo = 'trepp-labs/hub') => ({
  seq, kind: 'github.pr', time, seen: time, subject: { repo, pr: n, head: 'a'.repeat(40) },
  data: { state: merged ? 'closed' : 'open', merged },
});

const STATUS = {
  v: 2,
  live: true,
  updated_at: '2026-12-01T08:42:15Z',
  also_done: [{ at: '2026-12-01T08:20:34Z', what: 'fix: close three P3 follow-ups' }],
  now: { stale: [], stuck: [
    { pr: 770, title: 'draft thing', detail: 'Draft pull request.', url: 'https://github.com/trepp-labs/hub/pull/770' },
    { pr: 1, title: 'bad link', detail: '', url: 'javascript:alert(1)' },
  ] },
  asks: [
    { id: 'ask-0003', title: 'old ask', created_at: '2026-11-27T10:57:11Z' },
    { id: 'ask-0036', title: 'new ask', created_at: '2026-12-01T08:28:09Z' },
  ],
  needs_you: { count: 1, approve_url: '/approve', items: [{ pr: 9, title: 'merge me', approve_url: '/approve#0123456789abcdef' }] },
};
const LEDGER_VERSION = 'factory.event.v1';
const HANDOFF = {
  seq: 1200,
  open_asks: ['a', 'b'],
  owners: { 'lane-x': 'codex' },
  watchers: [{ repo: 'trepp-labs/hub', pr: 783, head: 'b'.repeat(40) }],
  outstanding_action_ids: [],
};
const PR_EVENTS = [
  pr(10, 600, '2026-11-30T20:00:00Z', true), // before the window
  pr(700, 779, '2026-12-01T03:12:33Z', false), // in window, not merged
  pr(701, 779, '2026-12-01T03:13:00Z', true),
  pr(1150, 781, '2026-12-01T08:20:34Z', true),
  pr(1151, 781, '2026-12-01T08:20:34Z', true), // repeat
  pr(1201, 790, '2026-12-01T08:40:00Z', true), // after the handoff snapshot
  pr(1202, 791, '2026-12-01T08:41:00Z', true, 'not a repo'),
];
const ALL_EVENTS = Array.from({ length: 1_202 }, (_, i) => {
  const seq = i + 1;
  const fallback = seq < 700 ? '2026-11-30T20:00:00Z' : '2026-12-01T08:00:00Z';
  return PR_EVENTS.find((event) => event.seq === seq) ?? { seq, kind: 'source.heartbeat', time: fallback, seen: fallback };
});

function stubBoard({ fail = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (fail) throw new Error('connect ECONNREFUSED');
    const u = new URL(url);
    let data;
    if (u.pathname === '/api/status') data = STATUS;
    else if (u.pathname === '/api/handoff') data = HANDOFF;
    else if (u.pathname === '/api/ledger') {
      const since = Number(u.searchParams.get('since'));
      const events = ALL_EVENTS.filter((e) => e.seq > since && e.seq <= since + 500);
      data = { v: LEDGER_VERSION, events, next: events.at(-1)?.seq ?? since };
    } else return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => structuredClone(data) };
  };
  return { calls, fetchImpl };
}

function roomWith(dir) {
  const registry = loadRegistry({ dataDir: dir });
  const inbox = createInbox(dir);
  return { registry, inbox };
}

test('summary: merges, stuck, asks, needs-you and handoff from the Board', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-'));
  const { calls, fetchImpl } = stubBoard();
  const brief = await createMorningBrief({ ...roomWith(dir), env: { ROOM_BOARD_URL: BOARD }, fetchImpl, now: () => NOW }).build();
  assert.equal(brief.board.ok, true);
  assert.deepEqual(brief.merges.items.map((m) => m.pr), [790, 781, 779]);
  assert.equal(brief.merges.complete, true);
  assert.equal(brief.merges.items[1].title, 'fix: close three P3 follow-ups');
  assert.equal(brief.merges.items[0].url, 'https://github.com/trepp-labs/hub/pull/790');
  assert.equal(brief.stuck.count, 2);
  assert.equal(brief.stuck.items[1].url, null, 'only github links pass through');
  assert.equal(brief.asks.count, 2);
  assert.equal(brief.asks.newCount, 1);
  assert.deepEqual(brief.needsYou, {
    count: 1, url: 'https://board.example.ts.net:8447/',
    items: [{ pr: 9, title: 'merge me', url: 'https://board.example.ts.net:8447/#0123456789abcdef' }],
  });
  assert.deepEqual(brief.handoff.owners, [{ task: 'lane-x', seat: 'codex' }]);
  assert.equal(brief.handoff.watchers[0].url, 'https://github.com/trepp-labs/hub/pull/783');
  assert.equal(brief.links.board, `${BOARD}/away`);
  assert.deepEqual(brief.lines, {
    landed: 'hub#790 · fix: close three P3 follow-ups · hub#779',
    open: 'new ask · old ask · draft thing · bad link · merge me',
    disagreed: '',
    ruleChanged: false,
  });
  assert.ok(calls.length >= 4);
});

test('the room only sends GET requests, only to the Board', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-'));
  const { calls, fetchImpl } = stubBoard();
  const brief = createMorningBrief({ ...roomWith(dir), env: { ROOM_BOARD_URL: BOARD }, fetchImpl, now: () => NOW });
  const warming = brief.warm();
  await Promise.all([warming, brief.build()]);
  const warmedCalls = calls.length;
  assert.ok(warmedCalls >= 3, 'startup loads status, handoff, and ledger');
  await brief.build();
  assert.equal(calls.length, warmedCalls, 'first view and warm cache share the startup reads');
  for (const { url, init } of calls) {
    assert.equal(init.method, 'GET', url);
    assert.equal(init.body, undefined, url);
    assert.ok(url.startsWith(`${BOARD}/api/`), url);
  }
});

test('the brief card response keeps counts while sending only the displayed rows', async () => {
  const { fetchImpl } = stubBoard();
  const asks = Array.from({ length: 7 }, (_, index) => ({ ...STATUS.asks[0], id: `ask-${index}` }));
  const brief = createMorningBrief({
    env: { ROOM_BOARD_URL: BOARD },
    now: () => NOW,
    fetchImpl: (url, init) => url.endsWith('/api/status')
      ? Response.json({ ...STATUS, asks }) : fetchImpl(url, init),
  });
  let card;
  await brief.handle({ method: 'GET' }, {
    writeHead(status) { assert.equal(status, 200); },
    end(body) { card = JSON.parse(body); },
  }, new URL('/api/morning-brief?view=card', BOARD));
  assert.equal(card.asks.count, 7);
  assert.deepEqual(card.board, { ok: true, live: true, updatedAt: STATUS.updated_at,
    expiresAt: Date.parse(STATUS.updated_at) + 120_000 });
  assert.deepEqual(card.asks.items.map(({ id }) => id), ['ask-2', 'ask-3', 'ask-4', 'ask-5', 'ask-6']);
  assert.deepEqual(Object.keys(card.asks.items[0]).sort(), ['id', 'new', 'title']);
  assert.equal(card.handoff.ownerCount, 1);
  assert.equal(card.handoff.itemCount, 2);
  assert.deepEqual(Object.keys(card.needsYou).sort(), ['count', 'url']);
  assert.deepEqual(Object.keys(card.lines), ['landed', 'open', 'disagreed', 'ruleChanged']);
});

test('Board unreachable never reads as all clear', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-'));
  const { fetchImpl } = stubBoard({ fail: true });
  const brief = await createMorningBrief({ ...roomWith(dir), env: { ROOM_BOARD_URL: BOARD }, fetchImpl, now: () => NOW }).build();
  assert.equal(brief.board.ok, false);
  for (const key of ['merges', 'stuck', 'asks', 'needsYou', 'handoff']) assert.equal(brief[key], null, key);
  assert.equal(brief.inbox.count, 0, 'the room inbox is local and still shows');
  assert.deepEqual(brief.lines, { landed: '', open: '', disagreed: '', ruleChanged: false });
});

test('room inbox: only items inside the window', () => {
  const window = briefWindow(NOW);
  const inbox = { count: 0, unread: 0, items: [] };
  const out = summarize({ status: null, handoff: null, ledger: null, inbox, window, board: BOARD, deck: 'https://deck.test' });
  assert.equal(out.inbox, inbox);
  assert.equal(out.board.ok, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-'));
  const room = roomWith(dir);
  const agent = room.registry.list()[0].id;
  room.inbox.enqueue(agent, { text: 'overnight ping', threadId: 't1' });
  const file = path.join(dir, 'inbox.json');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  rows[agent][0].at = '2026-12-01T05:00:00Z';
  rows[agent].push({ ...rows[agent][0], id: 'old', at: '2026-11-29T12:00:00Z', text: 'old' });
  fs.writeFileSync(file, JSON.stringify(rows));
  const brief = createMorningBrief({ registry: room.registry, inbox: createInbox(dir), env: { ROOM_BOARD_URL: BOARD },
    fetchImpl: stubBoard({ fail: true }).fetchImpl, now: () => NOW });
  return brief.build().then((b) => {
    assert.equal(b.inbox.count, 1);
    assert.equal(b.inbox.items[0].text, 'overnight ping');
    assert.equal(b.inbox.unread, 2);
    assert.equal(b.lines.open, 'overnight ping');
    assert.equal(b.lines.landed, '');
    assert.equal(b.lines.disagreed, '');
  });
});

test('server: /api/morning-brief degrades when the Board is down, serves the card, rejects bad hours', async () => {
  const before = process.env.ROOM_BOARD_URL;
  process.env.ROOM_BOARD_URL = 'http://127.0.0.1:9'; // discard port: nothing listens
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const brief = await (await fetch(`${base}/api/morning-brief`)).json();
    assert.equal(brief.board.ok, false);
    assert.equal(brief.merges, null);
    assert.equal(brief.lines.ruleChanged, false);
    assert.equal((await fetch(`${base}/api/morning-brief?start=99`)).status, 400);
    const card = await fetch(`${base}/ui/morning-brief.js`);
    assert.match(card.headers.get('content-type'), /javascript/);
    assert.match(await card.text(), /customElements\.define\('morning-brief'/);
    assert.match(await (await fetch(`${base}/`)).text(), /<morning-brief><\/morning-brief>/);
  } finally {
    server.close();
    if (before === undefined) delete process.env.ROOM_BOARD_URL; else process.env.ROOM_BOARD_URL = before;
  }
});

test('server: only a stopped-paper rule change inside the brief window marks Landed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'house.json'), JSON.stringify({ paper: { idea: 'where it sits', split: 'local only' } }));
  const brief = createMorningBrief({ dataDir: dir, env: { ROOM_BOARD_URL: BOARD },
    now: () => NOW, fetchImpl: stubBoard().fetchImpl });
  const file = path.join(dir, 'standing-rules.json');
  const window = briefWindow(NOW);
  const change = { rule: 'review', text: 'Review on main.', idea: 'where to review',
    at: iso(window.start), paperId: 'stopped:paper-1' };
  const saved = (...changes) => JSON.stringify({ changes });
  for (const [label, content, ruleChanged] of [
    ['missing file', null, false],
    ['stopped paper at window start', saved(change), true],
    ['stopped paper at window end', saved({ ...change, at: iso(window.end) }), false],
    ['stopped paper before window', saved({ ...change, at: iso(window.start - 1) }), false],
    ['non-stopped paper in window', saved({ ...change, paperId: 'paper-1' }), false],
    ['legacy paper without an ID', saved({ ...change, paperId: undefined }), false],
    ['malformed entries', saved(null, { ...change, at: [change.at] }), false],
    ['malformed JSON', '{', false],
  ]) {
    if (content !== null) fs.writeFileSync(file, content);
    for (const view of ['', '?view=card']) {
      let body;
      await brief.handle({ method: 'GET' }, {
        writeHead(status) { assert.equal(status, 200); },
        end(raw) { body = JSON.parse(raw); },
      }, new URL(`/api/morning-brief${view}`, BOARD));
      assert.deepEqual(body.lines, {
        landed: 'hub#790 · fix: close three P3 follow-ups · hub#779',
        open: 'new ask · old ask · draft thing · bad link · merge me',
        disagreed: 'local only',
        ruleChanged,
      }, `${label}${view}`);
      assert.doesNotMatch(`${body.lines.landed}\n${body.lines.open}\n${body.lines.disagreed}`, /\?/);
    }
    if (content === null) assert.equal(fs.existsSync(file), false);
    else assert.equal(fs.readFileSync(file, 'utf8'), content);
  }
});

test('Board reader cache stays bounded as ledger keys move', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ events: [] }) });
  const get = createBoardReader({ base: BOARD, fetchImpl });
  for (let seq = 14000; seq < 14200; seq += 1) await get(`/api/ledger?since=${seq}`);
  assert.equal(get.size(), 64);
  const quick = createBoardReader({ base: BOARD, fetchImpl, ttlMs: 1 });
  await quick('/api/ledger?since=1');
  await new Promise((resolve) => setTimeout(resolve, 5));
  await quick('/api/ledger?since=2');
  assert.equal(quick.size(), 1, 'expired entries are dropped on set');
});

test('ledger walk is incomplete when the forward catch-up runs out of pages', async () => {
  const window = briefWindow(NOW);
  const get = async (p) => {
    const since = Number(new URL(p, BOARD).searchParams.get('since'));
    if (since >= 1000) return { events: [pr(since + 1, 1, '2026-12-01T08:00:00Z', true)], next: since + 1 };
    const events = Array.from({ length: 500 }, (_, i) => pr(since + i + 1, 2, '2026-11-30T01:00:00Z', true));
    return { events, next: 1000 };
  };
  const out = await ledgerEvents(get, 1000, window);
  assert.equal(out.complete, false);
});

test('ledger walk rejects an incomplete or inconsistent HTTP 200 page', async () => {
  const window = briefWindow(NOW);
  for (const page of [{}, { v: LEDGER_VERSION, events: [] }, { v: LEDGER_VERSION, events: [], next: 1 }]) {
    await assert.rejects(ledgerEvents(async () => page, 0, window), /ledger page/i);
  }
});

test('morning card says quiet only with a fresh live Board, complete merges and zero total unread', async (t) => {
  class Element {
    attrs = new Map();
    children = [];
    dataset = {};
    isConnected = true;
    classList = { add() {} };
    append(...kids) { this.children.push(...kids); }
    replaceChildren(...kids) { this.children = kids; }
    setAttribute(key, value) { this.attrs.set(key, String(value)); }
    hasAttribute(key) { return this.attrs.has(key); }
    removeAttribute(key) { this.attrs.delete(key); }
    querySelector(sel) {
      for (const kid of this.children) {
        if (!(kid instanceof Element)) continue;
        if (sel === '[data-widget-status]' && kid.hasAttribute('data-widget-status')
          || sel === '[data-rule-changed]' && kid.hasAttribute('data-rule-changed')
          || sel === `.${kid.attrs.get('class')}`
          || sel === '.widget-status-msg' && kid.className === 'widget-status-msg'
          || sel === kid.tag) return kid;
        const match = kid.querySelector(sel);
        if (match) return match;
      }
      return null;
    }
  }
  function lineKeys(node, found = []) {
    if (node instanceof Element && node.attrs.get('data-line')) found.push(node.attrs.get('data-line'));
    for (const kid of node?.children ?? []) if (kid instanceof Element) lineKeys(kid, found);
    return found;
  }
  function lineValue(root, key) {
    function find(node) {
      if (!(node instanceof Element)) return null;
      if (node.attrs.get('data-line') === key) return node;
      for (const kid of node.children ?? []) {
        const hit = find(kid);
        if (hit) return hit;
      }
      return null;
    }
    const node = find(root);
    return (node?.children ?? []).filter((kid) => typeof kid === 'string').join('').trim();
  }
  let clock = NOW;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(globalThis, 'setInterval', () => 1);
  const timer = t.mock.method(globalThis, 'setTimeout', () => 1);
  globalThis.HTMLElement = Element;
  globalThis.customElements = { get: () => true };
  globalThis.document = {
    createElement: (tag) => Object.assign(new Element(), { tag }),
    createElementNS: (namespace, tag) => Object.assign(new Element(), { namespace, tag }),
    createTextNode: (text) => text,
  };
  t.after(() => {
    delete globalThis.HTMLElement;
    delete globalThis.customElements;
    delete globalThis.document;
  });
  const { render } = await import('../src/ui/morning-brief.js');
  const clear = { ...STATUS, now: { stuck: [], stale: [] }, asks: [], needs_you: { count: 0, items: [] } };
  const emptyPage = { v: LEDGER_VERSION, events: [], next: 0 };
  const emptyHandoff = { ...HANDOFF, seq: 0, open_asks: [], owners: {}, watchers: [] };
  for (const [label, status, page, unread, seq = 0] of [
    ['fresh', clear, emptyPage, 0],
    ['old unread', clear, emptyPage, 1],
    ['source stale', { ...clear, now: { stuck: [], stale: ['Activity ledger'] } }, emptyPage, 0],
    ['publication stale', { ...clear, updated_at: iso(NOW - 121_000) }, emptyPage, 0],
    ['non-live', { ...clear, live: false }, emptyPage, 0],
    ['incomplete Board', { ...clear, asks: undefined }, emptyPage, 0],
    ['incomplete ledger', clear, {}, 0],
    ['truncated ledger', clear, null, 0, 1],
  ]) {
    const brief = createMorningBrief({
      registry: { list: () => [{ id: 'gpt' }] },
      inbox: { list: () => ({ unread, items: unread ? [{ at: '2026-11-29T12:00:00Z', unread: true }] : [] }) },
      env: { ROOM_BOARD_URL: BOARD },
      now: () => NOW,
      fetchImpl: async (url) => Response.json(url.endsWith('/status') ? status : url.endsWith('/handoff')
        ? { ...emptyHandoff, seq } : page ?? { ...emptyPage, next: Number(new URL(url).searchParams.get('since')) }),
    });
    let card;
    await brief.handle({ method: 'GET' }, {
      writeHead(code) { assert.equal(code, 200); },
      end(body) { card = JSON.parse(body); },
    }, new URL('/api/morning-brief?view=card', BOARD));
    const root = new Element();
    render(root, card);
    const message = root.querySelector('.widget-status-msg').textContent;
    if (label === 'fresh') {
      assert.deepEqual(card.lines, { landed: 'Nothing landed.', open: 'Nothing open.', disagreed: '', ruleChanged: false });
      assert.deepEqual(lineKeys(root), ['landed', 'open', 'disagreed']);
      assert.match(message, /Quiet night/, label);
      const { arguments: [expire, delay] } = timer.mock.calls.at(-1);
      assert.equal(delay, card.board.expiresAt - NOW);
      clock += delay;
      expire();
      assert.match(root.querySelector('.widget-status-msg').textContent, /unknown/i, 'the displayed claim expires');
      clock = NOW;
      const split = { ...card, lines: { landed: 'hub#790', open: 'slate#2', disagreed: 'local only' } };
      render(root, split);
      assert.deepEqual(lineKeys(root), ['landed', 'open', 'disagreed']);
      assert.equal(lineValue(root, 'landed'), 'hub#790');
      assert.equal(lineValue(root, 'open'), 'slate#2');
      assert.equal(lineValue(root, 'disagreed'), 'local only');
      assert.doesNotMatch(root.querySelector('.widget-status-msg').textContent, /Quiet night/);
      for (const lines of [split.lines, { ...split.lines, ruleChanged: false }]) {
        render(root, { ...split, lines });
        assert.equal(root.querySelector('[data-rule-changed]'), null);
        assert.equal(root.querySelector('.tick'), null);
        assert.equal(root.querySelector('.sr'), null);
      }
      render(root, { ...split, lines: { ...split.lines, ruleChanged: true } });
      assert.deepEqual(lineKeys(root), ['landed', 'open', 'disagreed']);
      const clerk = root.querySelector('.clerk');
      assert.equal(clerk.children.length, 3);
      const [landed, open, disagreed] = clerk.children;
      assert.equal(root.querySelector('[data-rule-changed]'), landed);
      const [labelNode, tick, value] = landed.children;
      assert.equal(labelNode.tag, 'b');
      assert.equal(tick, landed.querySelector('.tick'));
      assert.equal(tick.querySelector('svg').namespace, 'http://www.w3.org/2000/svg');
      assert.deepEqual(landed.querySelector('.sr').children, ['rule changed']);
      assert.equal(value, ' hub#790');
      for (const line of [open, disagreed]) {
        assert.equal(line.hasAttribute('data-rule-changed'), false);
        assert.equal(line.querySelector('.tick'), null);
        assert.equal(line.querySelector('.sr'), null);
      }
    }
    else if (label === 'old unread') {
      assert.equal(card.inbox.count, 0);
      assert.equal(card.inbox.unread, 1);
      assert.doesNotMatch(message, /Quiet night/, label);
    } else {
      assert.match(message, /unknown/i, label);
      assert.equal(card.board.ok, label.endsWith('ledger'), label);
      if (label === 'truncated ledger') assert.equal(card.merges.complete, false);
    }
    assert.equal(card.board.live, status.live, label);
  }
});

test('still disagreed is the hearth split only when the paper has no winning line', () => {
  const window = briefWindow(NOW);
  const clear = {
    merges: { complete: true, items: [] }, stuck: { items: [] }, asks: { items: [] },
    needsYou: { items: [] }, inbox: { items: [] }, ledger: { events: [], complete: true }, window,
  };
  assert.equal(clerkLines(clear).disagreed, '');
  assert.equal(clerkLines({ ...clear, paper: { idea: 'where it sits', stopped: true } }).disagreed, '');
  assert.equal(clerkLines({ ...clear, paper: { split: 'local only', outcome: '' } }).disagreed, 'local only');
  assert.equal(clerkLines({ ...clear, paper: { split: 'local only', outcome: 'on main' } }).disagreed, '');
  assert.equal(clerkLines({ ...clear, paper: { split: 'local only', winning: 'on main' } }).disagreed, '');
  assert.equal(clerkLines({ ...clear, paper: null }).disagreed, '');
  assert.equal(clerkLines(clear).landed, 'Nothing landed.');
  assert.equal(clerkLines(clear).open, 'Nothing open.');
  assert.deepEqual(Object.keys(clerkLines({ ...clear, paper: { split: 'local only' } })), ['landed', 'open', 'disagreed', 'ruleChanged']);
});

test('the three lines hold no question', () => {
  const window = briefWindow(NOW);
  const lines = clerkLines({
    merges: { complete: true, items: [
      { repo: 'trepp-labs/hub', pr: 1, at: '2026-12-01T08:00:00Z', title: 'Did the shelf land?' },
      { repo: 'trepp-labs/hub', pr: 2, at: '2026-12-01T07:30:00Z', title: 'shelf' },
    ] },
    stuck: { items: [{ pr: 3, title: 'Is this stuck?' }, { title: 'Just a title?' }] },
    asks: { items: [
      { id: 'a', title: 'Can you look?', createdAt: '2026-12-01T06:00:00Z' },
      { id: 'b', title: 'old ask', createdAt: '2026-11-27T00:00:00Z' },
    ] },
    needsYou: { items: [{ pr: 9, title: 'merge me?' }, { title: 'What now?' }] },
    inbox: { items: [
      { text: 'are you there?', at: '2026-12-01T05:00:00Z' },
      { text: 'overnight ping', at: '2026-12-01T04:30:00Z' },
    ] },
    ledger: { events: [pr(4, 12, '2026-12-01T07:00:00Z', false, 'trepp-labs/slate')] },
    window,
    tasks: [
      { id: 't1', title: 'Done?', status: 'done', updatedAt: '2026-12-01T06:30:00Z' },
      { id: 't2', title: 'slate task', status: 'claimed', updatedAt: '2026-12-01T03:00:00Z' },
      { id: 't3', title: 'Still open?', status: 'review', updatedAt: '2026-12-01T03:30:00Z' },
    ],
    cards: [
      { id: 'c1', prompt: 'ship it?', status: 'open', createdAt: '2026-12-01T02:00:00Z' },
      { id: 'c2', prompt: 'keep the note?', status: 'answered', answeredAt: '2026-12-01T04:00:00Z' },
    ],
    paper: { split: 'local only?', outcome: '' },
  });
  assert.deepEqual(Object.keys(lines), ['landed', 'open', 'disagreed', 'ruleChanged']);
  assert.equal(lines.landed, 'hub#1 · shelf');
  assert.equal(lines.open, 'slate#12 · overnight ping · slate task · old ask · #3 · +1 more');
  assert.equal(lines.disagreed, '');
  assert.doesNotMatch(`${lines.landed}\n${lines.open}\n${lines.disagreed}`, /\?/);
});

test('landed and open stay three lines from merges, pulls, leases and cards', () => {
  const window = briefWindow(NOW);
  const lines = clerkLines({
    merges: { complete: true, items: [{ repo: 'trepp-labs/hub', pr: 781, at: '2026-12-01T08:20:34Z', title: 'shelf' }] },
    stuck: { items: [] },
    asks: { items: [] },
    needsYou: { items: [] },
    inbox: { items: [{ text: 'overnight ping', at: '2026-12-01T05:00:00Z' }] },
    ledger: { events: [
      pr(1, 781, '2026-12-01T08:00:00Z', false),
      pr(2, 12, '2026-12-01T07:00:00Z', false, 'trepp-labs/slate'),
    ] },
    window,
    tasks: [
      { id: 't1', title: 'shelf task', status: 'done', updatedAt: '2026-12-01T06:00:00Z', agent: 'gpt' },
      { id: 't2', title: 'slate task', status: 'claimed', claim: { agent: 'gpt' }, updatedAt: '2026-11-01T00:00:00Z' },
      { id: 't3', title: 'old done', status: 'done', updatedAt: '2026-11-01T00:00:00Z' },
      { id: 't4', title: 'stopped work', status: 'stopped', updatedAt: '2026-12-01T08:00:00Z' },
      { id: 't5', title: 'in review', status: 'review', updatedAt: '2026-12-01T05:30:00Z' },
    ],
    cards: [
      { id: 'c1', prompt: 'ship the shelf?', status: 'open', createdAt: '2026-11-20T00:00:00Z' },
      { id: 'c2', prompt: 'keep the note', status: 'answered', answeredAt: '2026-12-01T04:00:00Z' },
    ],
  });
  assert.equal(lines.landed, 'shelf · shelf task · keep the note');
  assert.equal(lines.open, 'slate#12 · in review · overnight ping · slate task');
  assert.doesNotMatch(`${lines.landed}\n${lines.open}\n${lines.disagreed}`, /\?/);
  assert.equal(lines.disagreed, '');
  assert.doesNotMatch(`${lines.landed}\n${lines.open}`, /gpt|old done|stopped work|#781/);
});

test('a missing hearth paper leaves still disagreed blank and writes nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-no-paper-'));
  const { fetchImpl } = stubBoard({ fail: true });
  const brief = await createMorningBrief({
    ...roomWith(dir), env: { ROOM_BOARD_URL: BOARD }, fetchImpl, now: () => NOW, dataDir: dir,
  }).build();
  assert.equal(brief.lines.disagreed, '');
  assert.deepEqual(Object.keys(brief.lines), ['landed', 'open', 'disagreed', 'ruleChanged']);
  assert.equal(fs.existsSync(path.join(dir, 'house.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'hearth.json')), false);
});

test('the brief reads the hearth paper already on the page and does not write it or the leases', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-lines-'));
  const saved = {
    tasks: {
      t1: { id: 't1', title: 'shelf', status: 'done', updatedAt: '2026-12-01T08:00:00Z', agent: 'gpt' },
      t2: { id: 't2', title: 'slate', status: 'claimed', claim: { agent: 'gpt' }, updatedAt: '2026-11-01T00:00:00Z' },
    },
    cards: {
      c1: { id: 'c1', prompt: 'ship it?', status: 'open', createdAt: '2026-11-20T00:00:00Z' },
    },
  };
  const house = {
    brief: { place: 'night-desk', pressed: true },
    note: { label: 'table', value: '', place: 'night-desk' },
    paper: { idea: 'where the shelf sits', split: 'local only', outcome: '', stopped: true, word: 'stopped', passes: 2 },
  };
  fs.writeFileSync(path.join(dir, 'coordinator.json'), JSON.stringify(saved));
  fs.writeFileSync(path.join(dir, 'house.json'), JSON.stringify(house));
  const before = {
    coord: fs.readFileSync(path.join(dir, 'coordinator.json'), 'utf8'),
    house: fs.readFileSync(path.join(dir, 'house.json'), 'utf8'),
  };
  const { fetchImpl } = stubBoard({ fail: true });
  const built = createMorningBrief({
    ...roomWith(dir), env: { ROOM_BOARD_URL: BOARD }, fetchImpl, now: () => NOW, dataDir: dir,
  });
  const brief = await built.build();
  assert.equal(brief.lines.landed, 'shelf');
  assert.equal(brief.lines.open, 'slate');
  assert.equal(brief.lines.disagreed, 'local only');
  assert.deepEqual(Object.keys(brief.lines), ['landed', 'open', 'disagreed', 'ruleChanged']);
  assert.doesNotMatch(`${brief.lines.landed} ${brief.lines.open} ${brief.lines.disagreed}`, /\?|gpt/);
  assert.equal(fs.readFileSync(path.join(dir, 'coordinator.json'), 'utf8'), before.coord);
  assert.equal(fs.readFileSync(path.join(dir, 'house.json'), 'utf8'), before.house);
  assert.equal(fs.existsSync(path.join(dir, 'hearth.json')), false);

  const won = { ...house, paper: { ...house.paper, split: '', outcome: 'on main' } };
  fs.writeFileSync(path.join(dir, 'house.json'), JSON.stringify(won));
  const settled = await built.build();
  assert.equal(settled.lines.disagreed, '');
  assert.equal(fs.existsSync(path.join(dir, 'hearth.json')), false);
});

test('opening the house keeps the split the brief reads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-open-paper-'));
  const house = {
    brief: { place: 'night-desk', pressed: true },
    note: { label: 'table', value: 'lamp', place: 'night-desk' },
    paper: { idea: 'where it sits', outcome: '', split: 'local only', stopped: true, word: 'stopped', passes: 2 },
  };
  fs.writeFileSync(path.join(dir, 'house.json'), `${JSON.stringify(house, null, 2)}\n`);
  const hours = createHouseHours({ dataDir: dir, readJson: async () => ({}), now: () => new Date(NOW) });
  const opened = hours.ritual('open');
  assert.equal(opened.brief.place, 'table');
  assert.equal(opened.paper.split, 'local only');
  assert.equal(opened.paper.outcome, '');
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8'));
  assert.equal(stored.paper.split, 'local only');
  assert.equal(fs.existsSync(path.join(dir, 'hearth.json')), false);
  const { fetchImpl } = stubBoard({ fail: true });
  return createMorningBrief({
    ...roomWith(dir), env: { ROOM_BOARD_URL: BOARD }, fetchImpl, now: () => NOW, dataDir: dir,
  }).build().then((brief) => {
    assert.equal(brief.lines.disagreed, 'local only');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8')).paper.split, 'local only');
  });
});

test('read-ahead ledger walk returns the same events as a sequential walk, with at most 2 extra reads (refs #25)', async () => {
  const window = briefWindow(NOW);
  const newest = 2_000;
  // One event per seq; seqs above 1,200 fall inside the window, so the walk stops in the third backward page.
  const at = (seq) => new Date(seq > 1_200 ? window.start + seq : window.start - 1_000).toISOString();
  const ledger = Array.from({ length: newest + 3 }, (_, i) => ({ seq: i + 1, id: `e${i + 1}`, time: at(i + 1) }));
  const reads = [];
  const get = async (p) => {
    const since = Number(new URL(p, BOARD).searchParams.get('since'));
    reads.push(since);
    const events = ledger.filter((e) => e.seq > since).slice(0, 500);
    return { events, next: events.at(-1)?.seq ?? since };
  };
  // The pre-#25 sequential walk, kept here as the reference.
  async function sequential() {
    const events = [];
    let caughtUp = false;
    for (let since = newest, i = 0; i < 4; i += 1) {
      const page = await get(`/api/ledger?since=${since}`);
      if (!page.events?.length) { caughtUp = true; break; }
      events.push(...page.events);
      since = page.next;
    }
    let complete = false;
    for (let top = newest, i = 0; i < 20; i += 1) {
      const since = Math.max(0, top - 500);
      const rows = ((await get(`/api/ledger?since=${since}`)).events ?? []).filter((e) => e.seq <= top);
      events.push(...rows);
      if (since === 0 || !rows.length || Date.parse(rows[0].time) < window.start) { complete = true; break; }
      top = since;
    }
    return { events, complete: complete && caughtUp };
  }
  const expected = await sequential();
  const needed = reads.length;
  reads.length = 0;
  const out = await ledgerEvents(get, newest, window);
  assert.deepEqual(out.events.map((e) => e.seq), expected.events.map((e) => e.seq));
  assert.equal(out.complete, expected.complete);
  assert.ok(reads.length <= needed + 2, `${reads.length} reads, sequential needed ${needed}`);
});

test('a failed read-ahead page past the stopping point does not fail the walk (refs #25)', async () => {
  const window = briefWindow(NOW);
  const get = async (p) => {
    const since = Number(new URL(p, BOARD).searchParams.get('since'));
    if (since >= 1_000) return { events: [], next: since };
    if (since === 500) return {
      events: Array.from({ length: 500 }, (_, i) => ({ seq: 501 + i, time: iso(window.start - 1) })),
      next: 1_000,
    };
    throw new Error('page past the window');
  };
  const out = await ledgerEvents(get, 1_000, window);
  assert.equal(out.complete, true);
});

test('concurrent builds share one Board walk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-'));
  const { calls, fetchImpl } = stubBoard();
  const brief = createMorningBrief({ ...roomWith(dir), env: { ROOM_BOARD_URL: BOARD }, fetchImpl, now: () => NOW });
  const [a, b] = await Promise.all([brief.build(), brief.build()]);
  assert.deepEqual(a.merges, b.merges);
  assert.equal(calls.filter((c) => c.url.endsWith('/api/status')).length, 1);
  assert.ok(brief.boardCacheSize() <= 64);
});
