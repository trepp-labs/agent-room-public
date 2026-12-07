import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { boardReadError, compactLiveStatus, createLiveStatus, projectLiveStatus } from '../src/api/live-status.js';
import { createServer, HOST } from '../src/server.js';
import { installDom } from './helpers.js';

const NOW = Date.parse('2026-12-04T17:00:00Z');
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const seat = (id, extra = {}) => ({ id, kind: 'agent', name: id, initials: id.slice(0, 2).toUpperCase(), color: '#6e8eae', presence: { status: 'online' }, ...extra });
const word = (state, minutes, note = '', stale = minutes > 30) => ({
  seat: 'x', state, note, at: ago(minutes), stale, label: stale ? 'no word since 8:10 AM' : note || state,
});
const board = (extra = {}) => ({ reachable: true, stale: false, agents: {}, ...extra });

// The poll loop keeps the timer it was built with; unref it so this file can exit.
async function loadUi(t) {
  const realTimeout = setTimeout;
  const timer = t.mock.method(globalThis, 'setTimeout', (fn, ms) => realTimeout(fn, ms).unref());
  const ui = await import('../src/ui/live-status.js');
  timer.mock.restore();
  return ui;
}

test('a seat card takes its state from the seat\'s own word, then the Board, else Unknown', async (t) => {
  const { seatCard, CARD_STATES } = await loadUi(t);
  assert.deepEqual(CARD_STATES, ['working', 'waiting', 'blocked', 'idle', 'unreachable', 'unknown']);
  const card = (agent, words, snapshot = board()) => seatCard(agent, { snapshot, words: new Map(words), now: NOW });

  for (const state of ['working', 'waiting', 'blocked', 'idle']) {
    const view = card(seat('scout'), [['scout', word(state, 4, 'CI is red on #229')]]);
    assert.equal(view.state, state);
    assert.equal(view.line, 'CI is red on #229');
    assert.equal(view.active, 'Last active 4 min ago');
    assert.equal(view.stale, false);
    assert.equal(view.error, '');
  }
  assert.equal(card(seat('scout'), [['scout', word('done', 1)]]).state, 'idle');
  assert.equal(card(seat('scout'), [['scout', word('working', 1)]]).line, 'Working', 'no note: the state is the line');

  // Stale: the line says so, and the pill falls back to presence.
  const stale = card(seat('eggbot', { presence: { status: 'asleep' } }), [['eggbot', word('working', 50)]]);
  assert.deepEqual([stale.state, stale.stale, stale.line, stale.active], ['unknown', true, 'No word since 8:10 AM', 'Last active 50 min ago']);
  assert.equal(card(seat('eggbot', { presence: { status: 'away' } }), []).state, 'unknown', 'registry presence is static config, not evidence');
  assert.equal(card(seat('eggbot'), []).state, 'unknown', 'online with no word or row is Unknown, never Working or Idle');
  assert.equal(card(seat('eggbot'), []).active, 'No activity seen yet');

  // A live Board row stands in when the seat has said nothing fresh; last active is the newer of the two.
  const live = board({ agents: { claude: { label: 'Claude seats', activity: [{ task: 'Review', state: 'working', since: ago(2) }] } } });
  const fromBoard = card(seat('claude', { presence: { status: 'asleep' } }), [['claude', word('blocked', 40)]], live);
  assert.deepEqual([fromBoard.state, fromBoard.lastActiveAt, fromBoard.active], ['working', ago(2), 'Last active 2 min ago']);
  const staleRow = board({ agents: { claude: { label: 'Claude seats', activity: [{ task: 'Old', state: 'stale', since: ago(80) }] } } });
  assert.equal(card(seat('claude'), [], staleRow).state, 'unknown');
  assert.equal(card(seat('claude'), [], { ...live, stale: true }).state, 'unknown', 'old Board data is not live work');

  // Unreachable: a read this seat depends on failed, and nothing fresh says otherwise.
  const down = { ...live, reachable: false, stale: true, error: 'Board refused the connection' };
  const claudeDown = card(seat('claude'), [], down);
  assert.deepEqual([claudeDown.state, claudeDown.error], ['unreachable', 'Board refused the connection']);
  assert.equal(card(seat('architect'), [], down).error, '', 'a seat the Board does not cover is not affected');
  // Review of 58b4a78, P1: a first Board failure (no Board data yet) touches only the seats the Board
  // covers; eggbot and architect stay on presence, Claude is unreachable.
  const firstFailure = { reachable: false, stale: true, error: 'Board answered HTTP 503' };
  for (const id of ['architect', 'eggbot', 'scout', 'steward']) {
    const view = card(seat(id), [], firstFailure);
    assert.deepEqual([view.state, view.error], ['unknown', ''], id);
  }
  assert.equal(seatCard({ id: 'meta', kind: 'guest', name: 'Meta', presence: { status: 'idle' } }, { snapshot: firstFailure, words: undefined, now: NOW }).state, 'unknown');
  for (const id of ['claude', 'gpt', 'grok']) {
    const view = card(seat(id), [], firstFailure);
    assert.deepEqual([view.state, view.error], ['unreachable', 'Board answered HTTP 503'], id);
  }
  assert.equal(card(seat('claude'), [], { reachable: false, stale: true }).error, 'Board could not be read', 'no reason given: a plain one');
  assert.equal(card(seat('claude'), [['claude', word('waiting', 3)]], down).error, '', 'a fresh word does not need the Board');
  const noWords = seatCard(seat('scout'), { snapshot: board(), words: null, now: NOW });
  assert.deepEqual([noWords.state, noWords.error], ['unreachable', 'Seat words could not be read']);
  const both = seatCard(seat('claude'), { snapshot: down, words: null, now: NOW });
  assert.equal(both.error, 'Board refused the connection · Seat words could not be read');

  // Loading until both reads land; guests post no word, so they never wait for one.
  assert.equal(seatCard(seat('scout'), { snapshot: undefined, words: new Map(), now: NOW }).state, 'loading');
  assert.equal(seatCard(seat('scout'), { snapshot: board(), words: undefined, now: NOW }).state, 'loading');
  const guest = seatCard({ id: 'meta', kind: 'guest', name: 'Meta', presence: { status: 'idle' } }, { snapshot: board(), words: undefined, now: NOW });
  assert.deepEqual([guest.state, guest.line], ['unknown', 'Guests do not post a seat word']);
});

// Review of f2f9592, finding 1: a source that cannot establish a state or a time is not "Working".
test('future-dated or undated sources never read as work or as recent activity', async (t) => {
  const { seatCard } = await loadUi(t);
  const future = (minutes) => new Date(NOW + minutes * 60_000).toISOString();
  const card = (agent, words, snapshot = board()) => seatCard(agent, { snapshot, words: new Map(words), now: NOW });

  // A seat word stamped 90 minutes ahead (10:30 at 9:00): presence decides, and nothing is "just now".
  const ahead = card(seat('scout', { presence: { status: 'asleep' } }), [['scout', { ...word('working', 0, 'Shipping'), at: future(90), stale: false }]]);
  assert.deepEqual([ahead.state, ahead.active, ahead.lastActiveAt, ahead.line], ['unknown', 'No activity seen yet', null, 'Seat word has no usable time']);
  const undated = card(seat('scout'), [['scout', { ...word('working', 0, 'Shipping'), at: 'not a time', stale: false }]]);
  assert.deepEqual([undated.state, undated.active], ['unknown', 'No activity seen yet']);
  // Within a minute of skew still counts, and last active never reads as in the future.
  const close = card(seat('scout'), [['scout', { ...word('blocked', 0, 'CI'), at: future(0.5), stale: false }]]);
  assert.deepEqual([close.state, close.active, close.lastActiveAt], ['blocked', 'Last active just now', new Date(NOW).toISOString()]);

  // A Board row with no state and no time (what the projection makes of a bare row) is not work.
  const bare = board({ agents: { claude: { label: 'Claude seats', activity: [{ task: '', state: 'unknown', since: null }] } } });
  const fromBare = card(seat('claude', { presence: { status: 'asleep' } }), [], bare);
  assert.deepEqual([fromBare.state, fromBare.active], ['unknown', 'No activity seen yet']);
  const aheadRow = board({ agents: { claude: { label: 'Claude seats', activity: [{ task: 'Later', state: 'working', since: future(120) }] } } });
  assert.equal(card(seat('claude'), [], aheadRow).state, 'unknown');
  const undatedRow = board({ agents: { claude: { label: 'Claude seats', activity: [{ task: 'Build', state: 'working', since: null }] } } });
  assert.equal(card(seat('claude'), [], undatedRow).state, 'unknown');

  // The Board projection: a snapshot published two hours ahead is stale; thirty seconds ahead is fresh.
  const raw = (at) => ({ updated_at: at, live: true, agents: [], now: { build: { rows: [] }, stale: [] } });
  assert.equal(projectLiveStatus(raw(future(120)), NOW).stale, true);
  assert.equal(projectLiveStatus(raw(future(0.5)), NOW).stale, false);
  assert.equal(projectLiveStatus(raw(ago(1)), NOW).stale, false);
});

// Review of a21cb87, finding 2: at 9:00 a Grok row stamped 9:30 sorted first and hid the 8:56 row,
// so the awareness view (first row only) showed Idle. A usable row now always leads.
test('the awareness view keeps the latest usable Board row, not a future or undated one', async (t) => {
  const { seatCard } = await loadUi(t);
  const at = (minutes) => new Date(NOW + minutes * 60_000).toISOString();
  const raw = {
    updated_at: at(0), live: true,
    agents: [
      { who: 'grok-bot', what: 'Stamped ahead', state: 'working', since: at(30) },
      { who: 'grok-bot', what: 'Undated', state: 'working' },
      { who: 'grok-bot', what: 'Running the delegation', state: 'working', since: at(-4) },
      { who: 'grok-bot', what: 'Older', state: 'working', since: at(-20) },
      { who: 'claude', what: 'Within skew', state: 'working', since: at(0.5) },
      { who: 'claude', what: 'Earlier', state: 'working', since: at(-2) },
    ],
    now: { build: { rows: [] }, stale: [] },
  };
  const projected = projectLiveStatus(raw, NOW);
  assert.deepEqual(projected.agents.grok.activity.map((row) => row.task), ['Running the delegation', 'Older', 'Stamped ahead', 'Undated']);
  assert.equal(projected.agents.claude.activity[0].task, 'Within skew');
  const compact = compactLiveStatus({ ...projected, reachable: true });
  assert.deepEqual(compact.agents.grok.activity.map((row) => row.task), ['Running the delegation']);
  assert.equal(compact.agents.grok.activityCount, 4);
  const view = seatCard(seat('grok', { presence: { status: 'asleep' } }), { snapshot: compact, words: new Map(), now: NOW });
  assert.deepEqual([view.state, view.active], ['working', 'Last active 4 min ago']);
});

// Review of a21cb87, nit: a Board state the card does not know establishes nothing.
test('an unrecognized Board state such as paused is not read as working', async (t) => {
  const { seatCard } = await loadUi(t);
  const snapshot = board({ agents: { grok: { label: 'Grok seats', activity: [{ task: 'Hold', state: 'paused', since: ago(3) }] } } });
  const view = seatCard(seat('grok', { presence: { status: 'away' } }), { snapshot, words: new Map(), now: NOW });
  assert.deepEqual([view.state, view.active], ['unknown', 'Last active 3 min ago']);
});

// Review of 1893278, P1, and the whole class behind rounds 1-5: every card is drawn from one view-model,
// and across Board row x Board feed x seat word, the WHOLE drawn card agrees with its pill.
// Round 9: no recorded-failure axis (detection from chat text was cut); a seat with no usable fresh
// evidence is Unknown.
test('across row, feed and seat word, the whole drawn card agrees with its pill', async (t) => {
  installDom(t);
  const { seatCard, drawCard } = await loadUi(t);
  const at = (minutes) => new Date(NOW + minutes * 60_000).toISOString();
  const ROWS = {
    fresh: { state: 'working', since: at(-2), age: 2, badge: 'Live' },
    stale: { state: 'stale', since: at(-50), age: 50, badge: 'Stale' },
    undated: { state: 'working', since: undefined, age: null, badge: 'No usable time' },
    future: { state: 'working', since: at(90), age: null, badge: 'No usable time' },
  };
  const raw = (row) => ({
    updated_at: at(0), live: true,
    agents: [{ who: 'claude', what: 'Review the cards', state: row.state, ...(row.since && { since: row.since }) }],
    now: { build: { rows: [] }, stale: [] },
  });
  const failure = 'Board answered HTTP 503';
  const FEEDS = {
    ok: (row) => ({ ...compactLiveStatus({ ...projectLiveStatus(raw(row), NOW), reachable: true }), links: {} }),
    'down-after': (row) => ({ ...compactLiveStatus({ ...projectLiveStatus(raw(row), NOW), reachable: true }), reachable: false, stale: true, error: failure }),
    'down-first': () => ({ reachable: false, stale: true, error: failure, links: {} }),
    unmapped: (row) => ({ ...compactLiveStatus({ ...projectLiveStatus(raw(row), NOW), reachable: true }), links: {} }),
  };
  const SELF = {
    fresh: { state: 'blocked', note: 'CI is red on #229', at: at(-3), stale: false, label: 'CI is red on #229', age: 3 },
    stale: { state: 'working', note: 'Sweeping old leases', at: at(-50), stale: true, label: 'no word since 8:10 AM', age: 50 },
    absent: null,
  };
  const WORDS = { working: 'Working', waiting: 'Waiting', blocked: 'Blocked', idle: 'Idle', unreachable: 'Unreachable', unknown: 'Unknown', loading: 'Loading' };
  let checked = 0;
  for (const [rowName, row] of Object.entries(ROWS)) {
    for (const [feedName, feed] of Object.entries(FEEDS)) {
      for (const [selfName, self] of Object.entries(SELF)) {
        const id = feedName === 'unmapped' ? 'architect' : 'claude';
        const agent = seat(id, { name: 'Seat', presence: { status: 'asleep' } });
        const words = new Map(self ? [[id, { seat: id, ...self }]] : []);
        const view = seatCard(agent, { snapshot: feed(row), words, now: NOW });
        const card = drawCard(agent, view);
        const where = `${rowName} row, ${feedName} feed, ${selfName} word`;
        const text = (cls) => card.querySelector(`.${cls}`)?.textContent ?? '';
        const mapped = feedName !== 'unmapped';
        const down = feedName.startsWith('down');

        // The pill, from first principles.
        let pill = 'unknown';
        if (selfName === 'fresh') pill = 'blocked';
        else if (mapped && feedName === 'ok' && rowName === 'fresh') pill = 'working';
        else if (mapped && down) pill = 'unreachable';
        assert.equal(card.getAttribute('data-state'), pill, where);
        assert.equal(text('agent-card-pill'), WORDS[pill], where);

        // No other state word anywhere on the card: badges, lines, error, Board block.
        const rest = card.textContent.replace(text('agent-card-pill'), '');
        for (const word of Object.values(WORDS)) {
          if (word !== WORDS[pill]) assert.doesNotMatch(rest, new RegExp(word, 'i'), `${where}: "${word}" beside a ${WORDS[pill]} pill`);
        }

        // The Board block: only for mapped seats, and its one badge is about freshness.
        const body = card.lastElementChild;
        assert.equal(body.hidden, !mapped, where);
        const badge = mapped ? (feedName === 'down-first' ? '' : feedName === 'down-after' ? 'Stale' : row.badge) : '';
        assert.equal(mapped ? text('live-status-badges') : '', badge, where);
        if (pill === 'working') assert.equal(badge, 'Live', `${where}: Working from the Board needs a live row`);

        // The error row and the last-active line.
        const reasons = [mapped && down && selfName !== 'fresh' && failure].filter(Boolean);
        assert.equal(text('agent-card-reason'), reasons.join(' · '), where);
        assert.equal(card.querySelector('.agent-card-error').hasAttribute('data-shown'), reasons.length > 0, where);
        const ages = [self?.age, mapped && feedName !== 'down-first' ? row.age : null].filter((age) => age != null);
        assert.equal(text('agent-card-active'), ages.length ? `Last active ${Math.min(...ages)} min ago` : 'No activity seen yet', where);
        if (mapped && feedName !== 'down-first') {
          assert.equal(text('live-status-updated').startsWith('Latest activity · '), row.age !== null, where);
        }
        checked++;
      }
    }
  }
  assert.equal(checked, 48);
});

// Review nit: the seat's own note keeps its capitalization; only the room's phrases are capitalized.
test('a seat note is shown exactly as the seat wrote it', async (t) => {
  const { seatCard } = await loadUi(t);
  const card = (row) => seatCard(seat('scout'), { snapshot: board(), words: new Map([['scout', row]]), now: NOW });
  assert.equal(card(word('working', 2, 'iOS build is red')).line, 'iOS build is red');
  assert.equal(card(word('working', 2)).line, 'Working');
  assert.equal(card(word('working', 50, 'iOS build')).line, 'No word since 8:10 AM');
});

// Review finding 2: the loading skeleton must hold the Board block's space for the seats the Board covers.
test('the seats the UI reserves Board space for are the seats the Board projection covers', async (t) => {
  const { BOARD_SEATS } = await loadUi(t);
  const covered = projectLiveStatus({ updated_at: ago(0), live: true, agents: [], now: { build: { rows: [] } } }, NOW).agents;
  assert.deepEqual(BOARD_SEATS, Object.keys(covered));
});

test('a failed Board read names the kind of failure and nothing else', async () => {
  const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  assert.equal(boardReadError(refused), 'Board refused the connection');
  assert.equal(boardReadError(new DOMException('timed out', 'TimeoutError')), 'Board did not answer within 3 s');
  assert.equal(boardReadError(new Error('HTTP 503')), 'Board answered HTTP 503');
  assert.equal(boardReadError(new SyntaxError('Unexpected token')), 'Board sent a status the room cannot read');
  assert.equal(boardReadError(new Error('Invalid Board status')), 'Board sent a status the room cannot read');
  assert.equal(boardReadError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })), 'Board host not found');
  assert.equal(boardReadError(new Error('https://user:secret@board/x')), 'Board could not be reached');

  const replies = [
    () => new Response(null, { status: 503 }),
    () => { throw refused; },
    () => Response.json({ agents: [] }),
  ];
  let time = NOW;
  const read = createLiveStatus({ board: 'https://board.example', now: () => time, fetcher: async () => replies.shift()() });
  for (const reason of ['Board answered HTTP 503', 'Board refused the connection', 'Board sent a status the room cannot read']) {
    const status = await read();
    assert.equal(status.reachable, false);
    assert.equal(status.error, reason);
    time += 10_000;
  }
});

function filesIn(dir) {
  return Object.fromEntries(readdirSync(dir, { recursive: true }).map((name) => {
    const stat = statSync(join(dir, name));
    return [name, `${stat.size}:${stat.mtimeMs}`];
  }));
}

test('GET /api/agent-live-status adds only read-only fields and writes nothing', async (t) => {
  const seen = [];
  let up = true;
  const upstream = httpServer((req, res) => {
    seen.push(req.method);
    if (!up) return res.writeHead(503).end();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ updated_at: new Date().toISOString(), live: true, agents: [], now: { build: { rows: [] }, stale: [] } }));
  });
  await once(upstream.listen(0, HOST), 'listening');
  t.after(() => upstream.close());
  const saved = process.env.ROOM_BOARD_URL;
  process.env.ROOM_BOARD_URL = `http://${HOST}:${upstream.address().port}`;
  t.after(() => { if (saved === undefined) delete process.env.ROOM_BOARD_URL; else process.env.ROOM_BOARD_URL = saved; });
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-cards-api-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeFileSync(join(dataDir, 'seat-status.json'), JSON.stringify({ version: 1, seats: { scout: { seat: 'scout', state: 'blocked', note: 'CI', at: new Date().toISOString() } } }));
  // Two rooms on one data dir: each keeps its own Board cache, so the second sees the Board down at once.
  const bases = [];
  for (let i = 0; i < 2; i++) {
    const room = createServer({ dataDir });
    await once(room.listen(0, HOST), 'listening');
    t.after(() => room.close());
    bases.push(`http://${HOST}:${room.address().port}`);
    await (await fetch(`${bases[i]}/api/home`)).json();
  }
  const before = filesIn(dataDir);

  const ok = await (await fetch(`${bases[0]}/api/agent-live-status?view=awareness`)).json();
  assert.equal(ok.reachable, true);
  assert.equal('error' in ok, false);
  const words = await (await fetch(`${bases[0]}/api/seat-status`)).json();
  assert.equal(words.seats.find((row) => row.seat === 'scout').state, 'blocked');

  up = false;
  const down = await (await fetch(`${bases[1]}/api/agent-live-status?view=awareness`)).json();
  assert.equal(down.reachable, false);
  assert.equal(down.error, 'Board answered HTTP 503');

  assert.deepEqual(filesIn(dataDir), before, 'no file in the data dir changed');
  assert.deepEqual([...new Set(seen)], ['GET']);
});

test('cards are labelled groups with an icon-and-word pill, a quiet Retry that only re-reads, and throttled announcements', async (t) => {
  const dom = installDom(t);
  const section = dom.add('section');
  dom.add('a', 'live-status-board-link', section).hidden = true;
  dom.add('a', 'live-status-deck-link', section).hidden = true;
  dom.add('p', 'live-status-source', section).setAttribute('data-widget-status', '');
  dom.add('ul', 'live-status-awareness', section);
  dom.add('p', 'live-status-build-summary', section).hidden = true;

  let clock = NOW;
  t.mock.method(Date, 'now', () => clock);
  const good = { reachable: true, stale: false, updatedAt: ago(0), fetchedAt: ago(0), links: {}, agents: {
    claude: { label: 'Claude seats', activity: [{ task: 'Review UI', state: 'working', since: ago(4) }], activityCount: 1, buildCount: 0 },
  } };
  const words = { seats: [{ seat: 'architect', state: 'working', note: 'Drafting cards', at: ago(3), stale: false, label: 'Drafting cards' }] };
  let healthy = true;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    calls.push([options.method ?? 'GET', String(url).split('?')[0]]);
    if (!healthy) return url.startsWith('/api/seat-status') ? new Response(null, { status: 500 }) : Response.json({ ...good, reachable: false, stale: true, error: 'Board refused the connection' });
    return Response.json(url.startsWith('/api/seat-status') ? words : good);
  });
  const { renderAwareness, startLiveStatus } = await loadUi(t);
  const agents = [seat('architect', { name: 'Architect' }), seat('claude', { name: 'Claude Hub', presence: { status: 'asleep' } })];
  const list = document.getElementById('live-status-awareness');
  const card = (id) => list.children.find((node) => node.dataset.agent === id);
  const part = (id, cls) => card(id).querySelector(`.${cls}`);

  renderAwareness(agents);
  assert.equal(card('architect').getAttribute('data-state'), 'loading');
  assert.equal(card('architect').getAttribute('aria-busy'), 'true');
  assert.equal(part('architect', 'agent-card-pill').textContent, 'Loading');

  startLiveStatus(() => agents);
  for (let i = 0; i < 20 && card('architect').getAttribute('data-state') === 'loading'; i++) await delay(5);
  const architect = card('architect');
  assert.equal(architect.getAttribute('role'), 'group');
  assert.equal(architect.getAttribute('aria-labelledby'), part('architect', 'agent-card-name').id);
  assert.equal(part('architect', 'agent-card-name').textContent, 'Architect');
  assert.equal(part('architect', 'agent-card-avatar').getAttribute('aria-hidden'), 'true');
  assert.equal(part('architect', 'agent-card-pill').getAttribute('data-state'), 'working');
  assert.equal(part('architect', 'agent-card-pill').textContent, 'Working', 'the state is a word, not only a color');
  assert.equal(part('architect', 'agent-card-word').textContent, 'Drafting cards');
  assert.equal(part('architect', 'agent-card-active').textContent, 'Last active 3 min ago');
  assert.equal(part('architect', 'agent-card-error').getAttribute('data-shown'), null);
  assert.equal(architect.lastElementChild.hidden, true, 'no Board block for a seat the Board does not cover');
  assert.equal(card('claude').getAttribute('data-state'), 'working');
  assert.equal(card('claude').lastElementChild.hidden, false);
  assert.match(card('claude').lastElementChild.textContent, /Board · Claude seats/);

  // Both reads fail: each card says why and offers Retry; the change is spoken once.
  healthy = false;
  clock += 15_000;
  const retry = part('architect', 'agent-card-retry');
  await retry.onclick();
  assert.equal(card('architect').getAttribute('data-state'), 'unreachable');
  assert.equal(part('architect', 'agent-card-reason').textContent, 'Seat words could not be read');
  assert.equal(part('claude', 'agent-card-reason').textContent, 'Board refused the connection · Seat words could not be read');
  assert.equal(part('architect', 'agent-card-error').getAttribute('data-shown'), 'true');
  assert.equal(retry.getAttribute('type'), 'button');
  assert.equal(retry.textContent, 'Retry');
  assert.equal(part('architect', 'agent-card-retry'), retry, 'the same button survives the re-render, so focus stays');
  const region = section.querySelector('.agent-card-announce');
  assert.equal(region.getAttribute('aria-live'), 'polite');
  assert.equal(region.textContent, 'Architect is unreachable. Claude Hub is unreachable.');

  // Retry works within the quiet window: the cards recover, the region waits.
  healthy = true;
  clock += 2_000;
  await retry.onclick();
  assert.equal(card('architect').getAttribute('data-state'), 'working');
  assert.equal(part('architect', 'agent-card-error').getAttribute('data-shown'), null);
  assert.equal(region.textContent, 'Architect is unreachable. Claude Hub is unreachable.');
  clock += 10_000;
  renderAwareness(agents);
  assert.equal(region.textContent, 'Architect is working. Claude Hub is working.');

  assert.ok(calls.length >= 6);
  for (const [method, path] of calls) {
    assert.equal(method, 'GET');
    assert.ok(['/api/agent-live-status', '/api/seat-status'].includes(path), path);
  }

  renderAwareness([]);
  assert.equal(list.children.length, 0);
  assert.match(document.getElementById('live-status-source').textContent, /No seats in the room yet\./);
});

test('card styles: icons for every state, 24px Retry, visible focus, no pulsing', () => {
  const css = readFileSync(new URL('../src/ui/live-status.css', import.meta.url), 'utf8');
  for (const state of ['working', 'waiting', 'blocked', 'idle', 'unreachable', 'unknown', 'loading']) {
    assert.match(css, new RegExp(`\\.agent-card-pill\\[data-state="${state}"\\] \\{[^}]*--pill-icon:`));
  }
  assert.match(css, /\.agent-card-retry \{[^}]*min-height: 28px;/);
  assert.match(css, /\.agent-card-retry:focus-visible \{[^}]*outline: 2px solid/);
  assert.doesNotMatch(css, /animation|#6f6e78/);
  const seats = readFileSync(new URL('../src/ui/seat-presence.css', import.meta.url), 'utf8');
  assert.match(seats, /@media \(prefers-reduced-motion: reduce\) \{\s*\[data-active="true"\]\[data-motion\] \.mini \{ animation: none; \}/);
});

const chrome = process.env.CHROME;

async function waitFor(read) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  assert.fail('timed out waiting for the agent cards');
}

test('Chrome: cards fit at 1280 and 390, Retry is a 24px target, and reduced motion holds still', {
  skip: chrome ? false : 'set CHROME to run the agent card check',
  timeout: 60_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-cards-chrome-'));
  const boardClient = { async getJson() { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } };
  const server = createServer({ dataDir: dir, boardClient });
  const profile = join(dir, 'chrome');
  const portFile = join(profile, 'DevToolsActivePort');
  const browser = spawn(chrome, ['--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    await waitFor(() => existsSync(portFile));
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    for (const [width, height] of [[1280, 900], [390, 844]]) {
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      await tab.send('Page.navigate', { url: `http://${HOST}:${server.address().port}/?entry=room#/` });
      // Wait until Chrome paints Retry as visible: a page-wide reduced-motion transition (#230) can lag the attribute.
      await waitFor(() => tab.eval("[...document.querySelectorAll('#live-status-awareness > li[data-state=\"unreachable\"] .agent-card-retry')].some((retry) => getComputedStyle(retry).visibility === 'visible')"));
      const seen = await tab.eval(`(() => {
        const cards = [...document.querySelectorAll('#live-status-awareness > li')];
        const retry = cards[0].querySelector('.agent-card-retry');
        retry.focus();
        const box = retry.getBoundingClientRect();
        return {
          sideways: document.documentElement.scrollWidth > innerWidth,
          labelled: cards.every((card) => card.getAttribute('role') === 'group' && document.getElementById(card.getAttribute('aria-labelledby'))?.textContent),
          pills: cards.every((card) => card.querySelector('.agent-card-pill').textContent.trim() && getComputedStyle(card.querySelector('.agent-card-pill'), '::before').content !== 'none'),
          retry: [box.width >= 24, box.height >= 24, getComputedStyle(retry).outlineStyle],
          still: [...document.querySelectorAll('.agent-card *')].every((node) => getComputedStyle(node).animationName === 'none'),
        };
      })()`);
      assert.deepEqual(seen, { sideways: false, labelled: true, pills: true, retry: [true, true, 'solid'], still: true }, `${width}x${height}`);
    }
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await browserStopped;
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review of f2f9592, finding 2, and of a21cb87, finding 1: nothing may move when the first read lands.
// v1 grew three cards 114 -> 230 px; v2 still grew Claude 245 -> 265 px for a second Board row and moved
// Architect 102 px when a closed Board's error and Retry appeared. Both paths, both widths.
// Review of a21cb87, finding 2: a future-dated row must not hide a valid one for the same seat.
test('Chrome: cards keep their size and place whether the first read brings Board rows or an error', {
  skip: chrome ? false : 'set CHROME to run the agent card check',
  timeout: 90_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-cards-shift-'));
  let waiting = [];
  let answer;
  const release = () => { for (const resolve of waiting) resolve(); waiting = []; };
  const boardClient = {
    async getJson(path) {
      if (path !== '/api/status') throw new Error('not in this test');
      await new Promise((resolve) => waiting.push(resolve));
      return answer();
    },
  };
  const long = 'Reviewing the agent cards pull request for layout shift and contrast at every single house hour of the day';
  const rows = () => {
    const at = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
    return {
      updated_at: at(0), live: true,
      agents: [
        { who: 'claude', what: long, state: 'working', since: at(-1) },
        { who: 'claude-hub', what: 'Second Claude row', state: 'working', since: at(-3) },
        { who: 'codex', what: long, state: 'working', since: at(-2) },
        { who: 'grok-bot', what: 'Stamped half an hour ahead', state: 'working', since: at(30) },
        { who: 'grok-bot', what: 'Running the delegation', state: 'working', since: at(-4) },
      ],
      now: { build: { rows: [{ kind: 'building', title: 'codex · agent cards' }] }, stale: [] },
    };
  };
  // The Board answers, but says two of its sources are old: the status line names both.
  const stale = () => ({ ...rows(), now: { build: { rows: [] }, stale: ['Agent activity', 'Activity ledger'] } });
  const closed = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  const servers = [];
  const profile = join(dir, 'chrome');
  const portFile = join(profile, 'DevToolsActivePort');
  const browser = spawn(chrome, ['--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  // Measured from the Awareness panel's own top, outside the list, so a line growing above the list
  // (the status line, round 3) counts as movement too.
  const geometry = `[...document.querySelectorAll('#live-status-awareness > li')].map((card) => {
    const panel = document.querySelector('.live-status-awareness').getBoundingClientRect();
    const box = card.getBoundingClientRect();
    return [card.dataset.agent, Math.round(box.top - panel.top), Math.round(box.height)];
  })`;
  const cardText = (id, part) => tab.eval(`document.querySelector('#live-status-awareness > li[data-agent="${id}"] .${part}')?.textContent`);
  try {
    await waitFor(() => existsSync(portFile));
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    for (const [path, reply] of [['rows', rows], ['stale', stale], ['error', closed]]) {
      for (const [width, height] of [[1280, 900], [390, 844]]) {
        answer = reply;
        // One room per run: the live-status cache would otherwise answer the next load at once.
        const server = createServer({ dataDir: dir, boardClient });
        servers.push(server);
        await once(server.listen(0, HOST), 'listening');
        await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
        await tab.send('Page.navigate', { url: `http://${HOST}:${server.address().port}/?entry=room#/` });
        await waitFor(async () => waiting.length > 0 && tab.eval("document.querySelector('#live-status-awareness > li[data-state=\"loading\"]') !== null"));
        const loading = await tab.eval(geometry);
        release();
        await waitFor(() => tab.eval("document.querySelector('.live-status-awareness').dataset.state !== 'loading' && !document.querySelector('#live-status-awareness > li[data-state=\"loading\"]')"));
        const loaded = await tab.eval(geometry);
        assert.ok(loading.length >= 4, 'several seats on the page');
        assert.deepEqual(loaded, loading, `${path} ${width}x${height}: no card moved or changed size`);
        if (path === 'stale') {
          assert.match(await tab.eval("document.getElementById('live-status-source').textContent"), /Board data stale · Agent activity · Activity ledger/);
        } else if (path === 'rows') {
          assert.match(await cardText('claude', 'live-status-body'), /\+1 Board activity rows/);
          // The held space is enough: the fullest Board block is not clipped.
          assert.deepEqual(await tab.eval(`[...document.querySelectorAll('.agent-card[data-board] .live-status-body')]
            .filter((body) => body.scrollHeight > body.clientHeight).map((body) => body.closest('li').dataset.agent)`), []);
          assert.equal(await tab.eval(`document.querySelector('#live-status-awareness > li[data-agent="grok"]').dataset.state`), 'working');
          assert.equal(await cardText('grok', 'agent-card-active'), 'Last active 4 min ago');
          assert.match(await cardText('grok', 'live-status-work'), /Running the delegation/);
        } else {
          // Review of 58b4a78, P1: only the seats the Board covers say so; the rest stay on presence.
          assert.equal(await cardText('claude', 'agent-card-reason'), 'Board refused the connection');
          const states = await tab.eval(`Object.fromEntries([...document.querySelectorAll('#live-status-awareness > li')]
            .map((card) => [card.dataset.agent, [card.dataset.state, card.querySelector('.agent-card-error').hasAttribute('data-shown')]]))`);
          for (const id of ['claude', 'gpt', 'grok']) assert.deepEqual(states[id], ['unreachable', true], id);
          for (const [id, [state, shown]] of Object.entries(states)) {
            if (!['claude', 'gpt', 'grok'].includes(id)) assert.deepEqual([state === 'unreachable', shown], [false, false], id);
          }
        }
      }
    }
  } finally {
    release();
    tab?.ws.close();
    for (const server of servers) { server.close(); server.closeAllConnections(); }
    browser.kill();
    await browserStopped;
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review of 1893278, P1, in Chrome: after a good Board read, a 503 made Claude Unreachable while the
// same card still said "working" beside "Stale". The whole card may carry only its pill's state word.
test('Chrome: after a good read then a Board 503, no card shows a state word but its pill', {
  skip: chrome ? false : 'set CHROME to run the agent card check',
  timeout: 60_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-cards-outage-'));
  let up = true;
  const boardClient = {
    async getJson(path) {
      if (path !== '/api/status') throw new Error('not in this test');
      if (!up) throw new Error('HTTP 503');
      const at = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
      return {
        updated_at: at(0), live: true,
        agents: [
          { who: 'claude', what: 'Review the cards', state: 'working', since: at(-2) },
          { who: 'codex', what: 'Build the cards', state: 'working' },
        ],
        now: { build: { rows: [] }, stale: [] },
      };
    },
  };
  const server = createServer({ dataDir: dir, boardClient });
  const profile = join(dir, 'chrome');
  const portFile = join(profile, 'DevToolsActivePort');
  const browser = spawn(chrome, ['--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  const cards = `Object.fromEntries([...document.querySelectorAll('#live-status-awareness > li[data-board]')].map((card) => {
    const pill = card.querySelector('.agent-card-pill').textContent;
    const rest = card.textContent.replace(pill, '');
    const words = ['Working', 'Waiting', 'Blocked', 'Idle', 'Unreachable', 'Unknown'].filter((word) => word !== pill && new RegExp(word, 'i').test(rest));
    return [card.dataset.agent, [pill, card.querySelector('.live-status-badges')?.textContent ?? '', words]];
  }))`;
  try {
    await once(server.listen(0, HOST), 'listening');
    await waitFor(() => existsSync(portFile));
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.navigate', { url: `http://${HOST}:${server.address().port}/?entry=room#/` });
    await waitFor(() => tab.eval("document.querySelector('#live-status-awareness > li[data-agent=\"claude\"]')?.dataset.state === 'working'"));
    const before = await tab.eval(cards);
    assert.deepEqual(before.claude, ['Working', 'Live', []]);
    // Codex's row has no time: the feed is live, but the row proves nothing, so the pill is not Working.
    assert.equal(before.gpt[1], 'No usable time');
    assert.notEqual(before.gpt[0], 'Working');
    assert.deepEqual(before.gpt[2], []);

    up = false;
    await delay(5_200); // past the room's 5 s live-status cache
    await tab.eval("location.hash = '#/agents/claude'"); // a profile change makes the page re-read at once
    await waitFor(() => tab.eval("document.querySelector('#live-status-awareness > li[data-agent=\"claude\"]')?.dataset.state === 'unreachable'"));
    const after = await tab.eval(cards);
    for (const id of ['claude', 'gpt', 'grok']) {
      assert.deepEqual(after[id], ['Unreachable', 'Stale', []], id);
    }
    // The seat profile's Board block is drawn from the same boardView(): stale, and no state word either.
    await waitFor(() => tab.eval("document.getElementById('live-status-profile-status')?.textContent.includes('Stale')"));
    // The profile keeps the Board's own words (round 6), always marked as reported, never as the seat's state.
    const profileText = await tab.eval("document.getElementById('live-status-profile-status').textContent");
    assert.match(profileText, /Reported: working/);
    assert.doesNotMatch(profileText.replace(/Reported: \w+/g, ''), /working|idle|blocked|waiting|unknown/i);
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await browserStopped;
    rmSync(dir, { recursive: true, force: true });
  }
});
