import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { createServer, HOST } from '../src/server.js';
import { createBus } from '../src/ui/wave/core/bus.js';
import { createSettings } from '../src/ui/wave/core/settings.js';
import { PHONE_MAX, clearSpot, isEditable, nearestFree, isHelpKey, placement, shortcutAllowed, zoneKey } from '../src/ui/wave/help/corner.js';
import { MODE_FOCUS, chooseZones, schematic } from '../src/ui/wave/help/map.js';
import { CLEAR, TITLE_MAX, actionLabel, counter, fromScene, merge, nextIndex, pick, rankLocal, safeHref } from '../src/ui/wave/help/moves.js';
import { STEPS, record, shouldAutoStart, defineTourSettings } from '../src/ui/wave/help/tour.js';

const AT = (minute) => `2026-12-05T16:${String(minute).padStart(2, '0')}:00.000Z`;

// Shaped like the real producers: src/inbox/hub.js fromRoom, src/inbox/sources/board-ask.js, src/steer/http.js view.
const inboxBody = (over = {}) => ({
  items: [], queued: [], parked: [], cap: 2, line: '', waitingCount: 0, undoToken: null,
  sources: { message: 'ok', delivery: 'ok', decision: 'ok', 'board-ask': 'ok', blocked: 'ok', stuck: 'ok' },
  ...over,
});
const steerBody = (seats = []) => ({ banner: 'A steer note is not an approval.', max: 280, seats });
const boardAsk = (id, minute) => ({
  id: `board-ask:${id}`, kind: 'board-ask', agent: null, text: `Board ask ${id}`, at: AT(minute),
  waiting: false, actions: ['open', 'skip'], threadId: null, link: 'https://deck.example/#asks', detail: null,
});
const decision = (id, minute, agent = 'architect') => ({
  id: `decision:${id}`, kind: 'decision', agent, text: `Pick a path for ${id}`, at: AT(minute),
  waiting: true, actions: ['approve', 'skip'], threadId: null, link: null, detail: { options: ['a', 'b'] },
});
const message = (id, minute) => ({
  id: `message:claude:${id}`, kind: 'message', agent: 'claude', text: 'Warren asked for a review.', at: AT(minute),
  waiting: false, actions: ['edit', 'open', 'skip'], threadId: 'daily', link: null, detail: null,
});
const blocked = (id, minute) => ({
  id: `blocked:${id}`, kind: 'blocked', agent: 'scout', text: 'Scout is blocked on a missing fixture.', at: AT(minute),
  waiting: false, actions: ['open', 'skip'], threadId: null, link: null, detail: null,
});

// ---- Next moves: the ranker never invents ----

test('an empty, fully read room is clear, and a partly read room is Unknown, never clear', () => {
  const clear = rankLocal({ inbox: inboxBody(), steer: steerBody([{ id: 'claude', name: 'Claude Hub', notes: [] }]) });
  assert.equal(clear.state, 'clear');
  assert.deepEqual(clear.moves, []);
  assert.equal(CLEAR, 'You’re clear. Nothing needs you right now.');

  const noInbox = rankLocal({ inboxError: true, steer: steerBody() });
  assert.equal(noInbox.state, 'unknown');
  assert.match(noInbox.notes.join(' '), /Could not read the inbox/);

  const noSteer = rankLocal({ inbox: inboxBody(), steerError: true });
  assert.equal(noSteer.state, 'unknown');

  // HTTP 200 with one failed source is still a partial read.
  const sourceDown = rankLocal({ inbox: inboxBody({ sources: { stuck: 'error' } }), steer: steerBody() });
  assert.equal(sourceDown.state, 'unknown');
  assert.match(sourceDown.notes.join(' '), /stuck tasks/);

  // CI is never claimed: the room has no CI reading.
  for (const result of [clear, noInbox, sourceDown]) assert.match(result.notes.join(' '), /CI .*Unknown/);
});

test('every local move traces to one input record, in the scene order, oldest first', () => {
  const inbox = inboxBody({
    items: [blocked('b1', 5), message('m1', 1), boardAsk('ask-new', 9), boardAsk('ask-old', 2),
      { ...blocked('parked-one', 0), id: 'blocked:parked-one' },
      { id: 'delivery:d1', kind: 'delivery', agent: 'claude', text: 'Queued for Claude', at: AT(0), waiting: false, actions: ['skip'] },
      { id: 'stale-stamp:s1', kind: 'stale-stamp', agent: 'claude', text: 'Stamp is two days old.', at: AT(3), waiting: false, actions: ['skip'] }],
    queued: [decision('d-queued', 4)],
    parked: [{ id: 'blocked:parked-one' }],
  });
  const steer = steerBody([{ id: 'scout', name: 'Scout', notes: [
    { id: 'steer-1', agent: 'scout', text: 'Use the fixture.', state: 'failed', queuedAt: AT(6), failedAt: AT(7), failureReason: 'Pickup failed.' },
    { id: 'steer-2', agent: 'scout', text: 'Queued only.', state: 'queued', queuedAt: AT(8) },
  ] }]);
  const { state, moves } = rankLocal({ inbox, steer });
  assert.equal(state, 'moves');
  assert.deepEqual(moves.map((m) => m.id), [
    'board-ask:ask-old', 'decision:d-queued', 'board-ask:ask-new', // Warren's asks, oldest first, queued included
    'blocked:b1', 'steer:scout:steer-1', // evidenced blockers
    'stale-stamp:s1', // stale words
  ]);
  const inputs = new Set([...inbox.items, ...inbox.queued].map((i) => i.id).concat('steer:scout:steer-1'));
  for (const move of moves) {
    assert.ok(inputs.has(move.id), `${move.id} has no input record`);
    assert.ok(move.title.length > 0 && move.title.length <= TITLE_MAX);
    assert.ok(move.target.href || move.target.action, `${move.id} has no action`);
  }
  // Warren's own queued words and parked items are never a move.
  assert.ok(!moves.some((m) => m.id.startsWith('message:') || m.id.startsWith('delivery:') || m.id === 'blocked:parked-one'));
  // The Board ask opens the Deck link it came with; the failed steer note opens the steer desk for its seat.
  assert.equal(moves[0].target.href, 'https://deck.example/#asks');
  const note = moves.find((m) => m.id === 'steer:scout:steer-1');
  assert.deepEqual(note.target, { region: 'steer', action: 'open-steer', seatId: 'scout', noteId: 'steer-1' });
  assert.match(note.why, /^Pickup failed\. Note: Use the fixture\.$/);
  assert.equal(moves.find((m) => m.id === 'decision:d-queued').title, 'Answer architect’s decision');
});

test('a Board read failure is a move only because the inbox reported it', () => {
  const { moves, state } = rankLocal({ inbox: inboxBody({ sources: { 'board-ask': 'error' } }), steer: steerBody() });
  assert.equal(state, 'moves');
  assert.deepEqual(moves.map((m) => m.id), ['source:board-ask']);
});

test('unsafe links never become anchors', () => {
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('data:text/html,x'), null);
  assert.equal(safeHref('#/threads/abc'), '#/threads/abc');
  assert.equal(safeHref('https://deck.example/#asks'), 'https://deck.example/#asks');
  const { moves } = rankLocal({ inbox: inboxBody({ items: [{ ...boardAsk('x', 1), link: 'javascript:alert(1)' }] }), steer: steerBody() });
  assert.equal(moves[0].target.href, '#/inbox');
});

test('scene moves keep their order; quiet is clear only on a current read', () => {
  const snapshot = {
    seq: 4, generatedAt: '2026-12-05T17:00:00.000Z', sources: { board: { state: 'ok', ageMs: 0 } },
    nextMoves: [
      { id: 'a', title: 'Answer Rishi’s ask', why: 'Oldest open ask.', target: { region: 'inbox', href: '#/inbox' }, source: 'inbox' },
      { id: 'bad', title: '', why: 'No title.', target: { region: 'inbox', href: '#/inbox' }, source: 'inbox' },
      { id: 'b', title: 'Steer Scout', why: 'Blocked.', target: { region: 'steer', action: 'open-steer' }, source: 'board' },
      { id: 'c', title: 'Bad link', why: '', target: { region: 'inbox', href: 'javascript:void 0' }, source: 'x' },
    ],
  };
  const read = fromScene(snapshot);
  assert.equal(read.state, 'moves');
  assert.deepEqual(read.moves.map((m) => m.id), ['a', 'b', 'c']);
  assert.equal(read.moves[2].target.href, undefined); // dropped link, region jump only

  // Shapes from the scene producer (src/house/next-move.js on lane/w1-scene).
  const quiet = { ...snapshot, nextMoves: [{ id: 'quiet', title: 'Nothing needs you right now.', why: 'Scene · No current item needs your attention.', target: { region: 'awareness', action: 'none' }, source: 'scene' }] };
  assert.equal(fromScene(quiet).state, 'clear');
  // Quiet during a Board outage is not clear.
  assert.equal(fromScene({ ...quiet, sources: { board: { state: 'down', ageMs: null } } }).state, 'unknown');
  // Board setup has no button but is a real move with guidance, never the quiet state.
  const setup = fromScene({ ...snapshot, sources: { board: { state: 'unconfigured', ageMs: null } },
    nextMoves: [{ id: 'board:connect', title: 'Connect the Board', why: 'Board · Set the Board URL.', target: { region: 'awareness', action: 'none' }, source: 'board' }] });
  assert.equal(setup.state, 'moves');
  assert.equal(setup.moves[0].id, 'board:connect');
  assert.equal(actionLabel(setup.moves[0].target), null);
  // The last good snapshot after a failed read is not evidence of a quiet room.
  const failed = fromScene(quiet, { error: 'timeout' });
  assert.equal(failed.state, 'unknown');
  assert.match(failed.notes.join(' '), /latest room read failed/);
  assert.equal(fromScene(null).state, 'unknown');
  assert.equal(fromScene({ ...snapshot, nextMoves: [] }).state, 'unknown');
  assert.match(fromScene({ ...snapshot, sources: { board: { state: 'stale', ageMs: 9000 } } }).notes.join(' '), /last good reading/);
});

test('a scene reading merges with local reads and never hides a local failed steer note or ask', () => {
  const steer = steerBody([{ id: 'scout', name: 'Scout', notes: [
    { id: 'steer-1', agent: 'scout', text: 'Use the fixture.', state: 'failed', queuedAt: AT(6), failedAt: AT(7) }] }]);
  const local = rankLocal({ inbox: inboxBody({ items: [boardAsk('seen', 1), boardAsk('fresh', 2)] }), steer });
  const scene = fromScene({ seq: 9, generatedAt: AT(10), sources: { board: { state: 'ok', ageMs: 0 } }, nextMoves: [
    { id: 'ask:board-ask:seen', title: 'Answer an inbox ask', why: 'Inbox · Board ask seen', target: { region: 'inbox', href: '#/inbox' }, source: 'inbox' },
    { id: 'stale:word:claude', title: 'Check in with Claude Hub', why: 'Word · 3 h old', target: { region: 'awareness', href: '#/agents/claude' }, source: 'word' },
  ] });
  const merged = merge(scene, local);
  assert.deepEqual(merged.moves.map((m) => m.id), ['ask:board-ask:seen', 'board-ask:fresh', 'stale:word:claude', 'steer:scout:steer-1']);

  // The scene's quiet answer arrives after a local read that found work: the work stays.
  const quiet = fromScene({ seq: 10, generatedAt: AT(11), sources: { board: { state: 'ok', ageMs: 0 } },
    nextMoves: [{ id: 'quiet', title: 'Nothing needs you right now.', why: '', target: { region: 'awareness', action: 'none' }, source: 'scene' }] });
  assert.equal(merge(quiet, local).state, 'moves');
  // Quiet needs both readings: before the local read lands there is no claim, and a partial local read is Unknown.
  assert.equal(merge(quiet, null), null);
  assert.equal(merge(quiet, rankLocal({ inbox: inboxBody(), steer: steerBody() })).state, 'clear');
  assert.equal(merge(quiet, rankLocal({ inboxError: true, steer: steerBody() })).state, 'unknown');
  // Without a scene the local reading stands alone.
  assert.equal(merge(null, local), local);
});

// ---- Show another ----

test('show another cycles, wraps, and keeps the selection by id across updates', () => {
  const moves = ['a', 'b', 'c'].map((id) => ({ id }));
  let i = pick(moves, null);
  const seen = [];
  for (let n = 0; n < 4; n++) { seen.push(moves[i].id); i = nextIndex(i, moves.length); }
  assert.deepEqual(seen, ['a', 'b', 'c', 'a']);
  assert.equal(counter(2, 3), '3 of 3');
  assert.equal(nextIndex(0, 0), 0);
  assert.equal(counter(0, 0), '');
  // Reordered refresh keeps b; a refresh without b falls back to the first real move.
  assert.equal(pick([{ id: 'c' }, { id: 'b' }], 'b'), 1);
  assert.equal(pick([{ id: 'c' }, { id: 'a' }], 'b'), 0);
});

test('each move offers one control, or none when it has nowhere to go', () => {
  assert.equal(actionLabel({ region: 'conversation', href: '#/threads/x' }), 'Open the thread');
  assert.equal(actionLabel({ region: 'inbox', href: 'https://deck.example/' }), 'Open in a new tab');
  assert.equal(actionLabel({ region: 'steer', action: 'open-steer' }), 'Open the steer desk');
  assert.equal(actionLabel({ region: 'header', action: 'none' }), null);
  assert.equal(actionLabel({ region: 'flow', action: 'show-proof' }, 'Flow'), 'Go to Flow');
  assert.equal(actionLabel({ region: 'flow', action: 'show-proof' }), null);
});

// ---- Placement ----

test('placement: bottom-right in place mode, top-right in work mode and on phones', () => {
  assert.equal(PHONE_MAX, 720);
  assert.equal(placement('place', 1280), 'bottom-right');
  assert.equal(placement('place', 721), 'bottom-right');
  assert.equal(placement('place', 720), 'top-right');
  assert.equal(placement('place', 390), 'top-right');
  assert.equal(placement('work', 1280), 'top-right');
  assert.equal(placement('work', 390), 'top-right');
});

test('the corner slides past controls and never returns a spot on the composer or Send', () => {
  const entrance = { x: 847, y: 144, w: 91, h: 37 };
  const spot = clearSpot({ x: 860, y: 138, w: 90, h: 44 }, [entrance]);
  assert.ok(spot.y >= entrance.y + entrance.h, 'slid below the thread controls');
  const send = { x: 324, y: 726, w: 48, h: 60 };
  assert.equal(clearSpot({ x: 330, y: 700, w: 44, h: 44 }, [], { blocked: [send], direction: 1, max: 760 }), null);
  const up = clearSpot({ x: 330, y: 740, w: 44, h: 44 }, [], { blocked: [send], direction: -1, min: 0 });
  assert.ok(up.y + up.h <= send.y);
  // Out of room: null, never the spot it just rejected, for ordinary controls too.
  const tall = { x: 0, y: 0, w: 400, h: 790 };
  assert.equal(clearSpot({ x: 330, y: 10, w: 44, h: 44 }, [tall], { direction: 1, max: 800 }), null);
  assert.equal(clearSpot({ x: 330, y: -5, w: 44, h: 44 }, [], { min: 0 }), null);
});

test('at rest the button takes the nearest clean slot, a short move up before a move down', () => {
  // A phone shelf: the button would touch the first description line; a 6 px move up keeps a 2 px gap.
  const line = { x: 18, y: 350, w: 332, h: 16 };
  const notice = { x: 14, y: 254, w: 362, h: 36 };
  const slot = nearestFree({ x: 287, y: 309, w: 91, h: 44 }, [line, notice], { min: 6, max: 838 });
  assert.deepEqual(slot, { x: 287, y: 303, w: 91, h: 44 });
  // Fractional starts land on whole pixels.
  assert.equal(nearestFree({ x: 0, y: 10.6, w: 44, h: 44 }, []).y, 11);
  // Up and down are both taken within reach: null, so the caller falls back to the floating rule.
  assert.equal(nearestFree({ x: 0, y: 100, w: 44, h: 44 }, [{ x: 0, y: 0, w: 50, h: 400 }], { travel: 120 }), null);
  // Bounds hold: never above min or below max.
  assert.equal(nearestFree({ x: 0, y: 2, w: 44, h: 44 }, [], { min: 6, max: 900, travel: 2 }), null);
  assert.deepEqual(nearestFree({ x: 0, y: 2, w: 44, h: 44 }, [], { min: 6, max: 900, travel: 4 }), { x: 0, y: 6, w: 44, h: 44 });
});

// ---- Keys ----

const fakeTarget = ({ editable = false, contentEditable = false } = {}) => ({
  isContentEditable: contentEditable,
  closest: (selector) => (editable && selector.includes('input') ? {} : null),
});
const keyEvent = (over = {}) => ({ key: '?', code: 'Slash', shiftKey: true, target: fakeTarget(), ...over });

test('? opens Help only outside editables, without modifiers, IME or another dialog', () => {
  assert.equal(shortcutAllowed(keyEvent()), true);
  assert.equal(isHelpKey(keyEvent()), true);
  assert.equal(isHelpKey(keyEvent({ repeat: true })), false);
  // Matched by code: a layout or Option combo that yields '?' elsewhere does not count, and Slash alone is not ?.
  assert.equal(isHelpKey(keyEvent({ code: 'KeyM' })), false);
  assert.equal(isHelpKey(keyEvent({ shiftKey: false, key: '/' })), false);
  assert.equal(shortcutAllowed(keyEvent({ target: fakeTarget({ editable: true }) })), false);
  assert.equal(shortcutAllowed(keyEvent({ target: fakeTarget({ contentEditable: true }) })), false);
  assert.equal(shortcutAllowed(keyEvent({ composedPath: () => [fakeTarget({ editable: true })] })), false);
  for (const mod of ['metaKey', 'ctrlKey', 'altKey']) assert.equal(shortcutAllowed(keyEvent({ [mod]: true })), false, mod);
  assert.equal(shortcutAllowed(keyEvent({ isComposing: true })), false);
  assert.equal(shortcutAllowed(keyEvent({ keyCode: 229 })), false);
  assert.equal(shortcutAllowed(keyEvent({ defaultPrevented: true })), false);
  assert.equal(shortcutAllowed(keyEvent(), { blockedByDialog: true }), false);
  assert.equal(isEditable(null), false);
});

test('1 to 6 pick a map zone by key code; other keys, Shift and repeats do nothing', () => {
  assert.deepEqual(['Digit1', 'Digit2', 'Digit6', 'Numpad3'].map((code) => zoneKey({ code })), [1, 2, 6, 3]);
  assert.equal(zoneKey({ code: 'Digit7' }), null);
  assert.equal(zoneKey({ code: 'Digit0' }), null);
  assert.equal(zoneKey({ key: '1' }), null);
  assert.equal(zoneKey({ code: 'Digit1', repeat: true }), null);
  assert.equal(zoneKey({ code: 'Digit1', shiftKey: true }), null);
});

// ---- Tour persistence ----

function settingsPage() {
  const page = new EventTarget();
  const media = Object.assign(new EventTarget(), { matches: false });
  let saved = null;
  Object.assign(page, {
    document: { documentElement: { dataset: {} } },
    matchMedia: () => media,
    localStorage: { getItem: () => saved, setItem: (key, value) => { saved = value; } },
  });
  return page;
}

const ready = {
  tourDone: false, tourDismissedAt: null, tourOfferedAt: null, startedThisPage: false, mode: 'place',
  tableauOpen: false, editableFocus: false, dialogOpen: false, hidden: false, interacted: true,
};

test('the tour starts on its own only once, never while typing, on the entrance, in work mode or over a dialog', () => {
  assert.equal(shouldAutoStart(ready), true);
  for (const [key, value] of Object.entries({
    tourDone: true, tourDismissedAt: 1, tourOfferedAt: 1, startedThisPage: true, mode: 'work',
    tableauOpen: true, editableFocus: true, dialogOpen: true, hidden: true, interacted: false,
  })) assert.equal(shouldAutoStart({ ...ready, [key]: value }), false, key);
});

test('skip, finish and an automatic start persist only through W0 settings', () => {
  const page = settingsPage();
  const settings = createSettings(createBus(), page);
  // The lane's own key goes through settings.define (W0 #263); defining it twice is allowed.
  defineTourSettings(settings);
  defineTourSettings(settings);
  assert.equal(settings.get('tourOfferedAt'), null);
  assert.throws(() => settings.set('tourOfferedAt', 'soon'), TypeError);
  // Starting on its own is recorded at once, so a tab closed mid-tour never starts it on its own again,
  // and it stays apart from a real dismissal.
  record('offered', settings, 1_764_999_000_000);
  assert.equal(settings.get('tourOfferedAt'), 1_764_999_000_000);
  assert.equal(settings.get('tourDismissedAt'), null);
  assert.equal(shouldAutoStart({ ...ready, tourOfferedAt: settings.get('tourOfferedAt') }), false);
  record('skip', settings, 1_765_000_000_000);
  assert.equal(settings.get('tourDismissedAt'), 1_765_000_000_000);
  assert.equal(settings.get('tourDone'), false);
  record('done', settings);
  assert.equal(settings.get('tourDone'), true);
  // A second settings instance on the same storage (a reload) reads both back.
  const reloaded = createSettings(createBus(), page);
  defineTourSettings(reloaded);
  assert.equal(reloaded.get('tourDone'), true);
  assert.equal(reloaded.get('tourDismissedAt'), 1_765_000_000_000);
  assert.equal(reloaded.get('tourOfferedAt'), 1_764_999_000_000);
});

test('help keeps no storage of its own and never moves the page itself', () => {
  for (const file of ['index.js', 'map.js', 'tour.js', 'moves.js', 'corner.js']) {
    const source = readFileSync(new URL(`../src/ui/wave/help/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB/, `${file} stores outside W0 settings`);
    assert.doesNotMatch(source, /location\.hash\s*=(?!=)|location\.(assign|replace)\(|history\.(push|replace)State/, `${file} navigates on its own`);
    // Work mode stays idle: Help reacts to events only, with no animation-frame loops and no polling.
    assert.doesNotMatch(source, /requestAnimationFrame|setInterval/, `${file} runs a frame loop or a poll`);
  }
  const index = readFileSync(new URL('../src/ui/wave/help/index.js', import.meta.url), 'utf8');
  assert.match(index, /bus\.emit\('room:navigate', \{ from: here, to: route, via: 'help' \}\)/);
});

test('the tour has three steps: the room, work and the crossing, the helper', () => {
  assert.deepEqual(STEPS.map((s) => s.id), ['room', 'work', 'help']);
  assert.match(STEPS[1].body, /backtick/);
  assert.match(STEPS[2].body, /Press \?/);
});

// ---- Map ----

const zone = (id, x, y, w, h, extra = {}) => ({ id, name: id, description: `${id} purpose`, rect: { x, y, w, h }, onScreen: true, ...extra });

test('the map keeps at most six zones, on-screen task areas first, numbered in reading order', () => {
  const zones = [
    zone('header', 0, 0, 1280, 130), zone('conversation', 280, 130, 676, 770), zone('composer', 280, 790, 676, 89),
    zone('threads', 10, 613, 259, 271), zone('new-chat', 0, 180, 279, 397), zone('flow', 957, 130, 323, 415),
    zone('awareness', 957, 544, 323, 1699), zone('inbox', 14, 142, 251, 38), zone('seats', 10, 1053, 259, 1336, { onScreen: false }),
  ];
  const picked = chooseZones(zones, { focus: MODE_FOCUS.work });
  assert.equal(picked.length, 6);
  const ids = picked.map((z) => z.id);
  for (const id of ['conversation', 'composer', 'inbox', 'threads']) assert.ok(ids.includes(id), `${id} kept in work mode`);
  assert.ok(!ids.includes('seats'), 'an off-screen zone loses to on-screen ones');
  assert.deepEqual(picked.map((z) => z.key), [1, 2, 3, 4, 5, 6]);
  for (let i = 1; i < picked.length; i++) {
    const [a, b] = [picked[i - 1].rect, picked[i].rect];
    assert.ok(a.y <= b.y + 24, 'reading order runs top to bottom');
  }
  for (const box of schematic(picked)) {
    for (const v of [box.left, box.top, box.width, box.height]) assert.ok(v >= 0 && v <= 100);
    assert.ok(box.left + box.width <= 100.1 && box.top + box.height <= 100.1);
  }
  assert.deepEqual(schematic([]), []);
});

// ---- Served by the real room ----

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
  return (path) => new Promise((done, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path }, (res) => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (text) => { body += text; });
      res.on('end', () => done({ status: res.statusCode, type: res.headers['content-type'], body }));
    }).on('error', reject);
  });
}

test('the room serves every help file and boots the help lane', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wave-help-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const request = await listen(t, createServer({ dataDir: dir }));
  for (const file of ['index.js', 'index.css', 'moves.js', 'map.js', 'tour.js', 'corner.js']) {
    const res = await request(`/ui/wave/help/${file}`);
    assert.equal(res.status, 200, file);
    assert.match(res.type, file.endsWith('.css') ? /text\/css/ : /text\/javascript/);
  }
  const boot = await request('/ui/wave/boot.js');
  assert.match(boot.body, /"help"/);
  assert.match(boot.body, /\/ui\/wave\/help\/index\.css/);
});

test('help text is set as text, never parsed as HTML', () => {
  for (const file of ['index.js', 'map.js', 'tour.js', 'moves.js', 'corner.js']) {
    const source = readFileSync(new URL(`../src/ui/wave/help/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, file);
  }
});

// ---- Chrome: the painted corner, the dialog and the keys ----

const chrome = process.env.CHROME;

async function waitFor(read, what, tries = 160) {
  for (let i = 0; i < tries; i++) {
    const value = await read().catch(() => null);
    if (value) return value;
    await delay(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const KEYS = {
  '?': { key: '?', code: 'Slash', text: '?', windowsVirtualKeyCode: 191, modifiers: 8 },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  ShiftTab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  1: { key: '1', code: 'Digit1', text: '1', windowsVirtualKeyCode: 49 },
};
async function press(tab, name) {
  const spec = KEYS[name];
  await tab.send('Input.dispatchKeyEvent', { type: spec.text ? 'keyDown' : 'rawKeyDown', ...spec });
  await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...spec, text: undefined });
  await delay(60);
}

// One room server and one headless Chrome per test, with a seeded thread and a failed steer note.
// Console errors, page exceptions and failed loads are collected for the zero-console-errors check.
async function openRoom(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wave-help-chrome-'));
  const dataDir = join(dir, 'data');
  const profile = join(dir, 'chrome');
  mkdirSync(dataDir);
  const at = '2026-12-04T17:00:00.000Z';
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{ id: 'help-thread', agent: 'claude', project: { kind: 'new', name: 'Help' }, createdAt: at,
    messages: [{ id: 'm1', role: 'user', text: 'Check the corner.', at }, { id: 'm2', role: 'agent', agent: 'claude', text: 'On it, reading the layout.', at }] }]));
  writeFileSync(join(dataDir, 'steer.json'), JSON.stringify({ seq: 1, notes: [
    { id: 'steer-1', agent: 'scout', text: 'Use the shared fixture.', state: 'failed', queuedAt: at, failedAt: at, failureReason: 'The note could not be handed over.' }] }));
  const server = createServer({ dataDir });
  const browser = spawn(chrome, ['--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let current;
  t.after(async () => {
    current?.ws.close();
    if (browser.exitCode === null) browser.kill();
    await stopped;
    await new Promise((done) => { server.close(done); server.closeAllConnections(); });
    rmSync(dir, { recursive: true, force: true });
  });
  await once(server.listen(0, HOST), 'listening');
  const portFile = join(profile, 'DevToolsActivePort');
  await waitFor(async () => existsSync(portFile), 'Chrome');
  const [port] = readFileSync(portFile, 'utf8').split('\n');
  const devtools = `http://${HOST}:${port}`;
  const base = `http://${HOST}:${server.address().port}`;
  const errors = [];
  // Every load gets a fresh Chrome tab: one tab driven through many navigations starts stalling its loads.
  // Callers keep one handle; it always talks to the current tab. The profile (and so W0 settings) is shared.
  const tab = { eval: (expression) => current.eval(expression), send: (method, params) => current.send(method, params) };
  async function freshTab() {
    const old = current;
    const target = await fetch(`${devtools}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
    const next = new Tab(target.webSocketDebuggerUrl);
    await next.open();
    const onMessage = next.ws.onmessage;
    next.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
      // Failed loads count when they are Help's own files; the room's other assets can time out on a loaded machine.
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error'
      && (msg.params.entry.source !== 'network' || /\/ui\/wave\/help\//.test(msg.params.entry.url ?? ''))) errors.push(`${msg.params.entry.text} ${msg.params.entry.url ?? ''}`.trim());
      onMessage(event);
    };
    for (const domain of ['Page', 'Runtime', 'Log']) await next.send(`${domain}.enable`);
    current = next;
    if (old) {
      old.ws.close();
      await fetch(`${devtools}/json/close/${old.targetId}`).catch(() => {});
    }
    current.targetId = target.id;
  }

  const load = async (width, height, route) => {
    const ready = () => tab.eval(`!!document.querySelector('.wave-help-btn')?.dataset.placement && document.readyState === 'complete'`);
    // A loaded machine can still stall one load; give it 15 s, then try once more in another fresh tab.
    for (let attempt = 1; ; attempt++) {
      await freshTab();
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 720 });
      await tab.send('Page.navigate', { url: base + route });
      try {
        await waitFor(ready, `help at ${width}${attempt > 1 ? ' (second load)' : ''}`, 300);
        break;
      } catch (error) {
        if (attempt > 1) throw error;
      }
    }
    // A thread route paints Home first and shows the thread once its data arrives (slower under load).
    // Measure only once the route's own view is up, so the button is judged against the page it is on.
    if (route.includes('#/threads/')) {
      await waitFor(() => tab.eval(`document.querySelector('#view-thread')?.hidden === false && document.documentElement.dataset.roomMode === 'work'`), `thread view at ${width}`);
    }
    await delay(400);
  };

  return { tab, base, load, errors };
}

test('Chrome: Help clears every pinned control, traps focus, returns it on Esc, and ignores ? while typing', {
  skip: chrome ? false : 'set CHROME to run the help corner check',
  timeout: 120_000,
}, async (t) => {
  const { tab, load } = await openRoom(t);

  const corner = `(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
    const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    const button = document.querySelector('.wave-help-btn');
    const me = box(button);
    // At rest the button covers nothing: no control (pinned or not), no line of page text, no figure.
    const pinned = ['#composer', '#send', 'a[href]', 'button', 'input', 'textarea', 'select', 'summary', '[role="button"]', '.wf-fig']
      .flatMap((s) => [...document.querySelectorAll(s)])
      .filter((el) => el !== button && !button.contains(el) && !el.closest('[hidden], .wave-help-panel, .wave-tour') && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && el.getBoundingClientRect().width > 0);
    const words = [];
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.textContent.trim()
      && !n.parentElement.closest('.wave-help-btn, .wave-help-panel, .wave-tour, [hidden], script, style') && n.parentElement.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ? 1 : 3 });
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const range = document.createRange(); range.selectNodeContents(n);
      const under = [...range.getClientRects()].find((r) => r.width > 1 && r.height > 1 && hit(me, { x: r.left, y: r.top, w: r.width, h: r.height })
        && document.elementFromPoint(Math.min(innerWidth - 1, Math.max(0, r.left + 1)), Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2))) !== null);
      if (under) words.push(n.textContent.trim().slice(0, 30) + ' @' + [under.left, under.top, under.right, under.bottom].map(Math.round).join(',')
        + ' under ' + [me.x, me.y, me.x + me.w, me.y + me.h].map(Math.round).join(',') + ' ' + button.dataset.anchor);
    }
    return { placement: button.dataset.placement, mode: document.documentElement.dataset.roomMode, me,
      w: me.w, h: me.h, inView: me.x >= 0 && me.y >= 0 && me.x + me.w <= innerWidth && me.y + me.h <= innerHeight,
      collisions: [...pinned.filter((el) => hit(me, box(el))).map((el) => el.id || el.className?.baseVal || el.className || el.tagName), ...words.map((t) => 'text "' + t + '"')],
      // The floor everywhere: never on a control that stays put, the composer or Send.
      pinnedHits: ['#composer', '#send', '.room-header button', '.room-header a', '.room-header input', '#thread-head button']
        .flatMap((s) => [...document.querySelectorAll(s)]).filter((el) => !el.closest('[hidden]') && el.getBoundingClientRect().width > 0 && hit(me, box(el)))
        .map((el) => el.id || el.className || el.tagName),
      addsWidth: (() => { const before = document.documentElement.scrollWidth; button.style.display = 'none';
        const without = document.documentElement.scrollWidth; button.style.display = ''; return before - without; })() };
  })()`;
  // Review sizes: at rest the button covers nothing at all. Elsewhere a dense layout may leave no clean slot
  // (721 px: full-width Steer text and a button at the end of every row), so the floor is pinned controls only.
  const REVIEW = new Set(['1280x900', '1600x1000', '390x844']);
  for (const [width, height, route, expected] of [
    [1280, 900, '/?entry=room#/', 'bottom-right'], [1600, 1000, '/?entry=room#/', 'bottom-right'], [721, 900, '/?entry=room#/', 'bottom-right'],
    [390, 844, '/?entry=room#/', 'top-right'], [1600, 1000, '/#/threads/help-thread', 'top-right'],
    [720, 900, '/?entry=room#/', 'top-right'], [1280, 900, '/#/threads/help-thread', 'top-right'],
    [720, 400, '/#/threads/help-thread', 'top-right'], [390, 844, '/#/threads/help-thread', 'top-right'],
    [360, 740, '/#/threads/help-thread', 'top-right'],
  ]) {
    await load(width, height, route);
    const c = await tab.eval(corner);
    assert.equal(c.placement, expected, `${width}x${height} ${route} (mode ${c.mode})`);
    assert.ok(c.w >= 44 && c.h >= 44, `${width}: 44px target`);
    assert.ok(c.inView, `${width}x${height}: button inside the viewport`);
    const covered = REVIEW.has(`${width}x${height}`) ? c.collisions : c.pinnedHits;
    assert.deepEqual(covered, [], `${width}x${height} ${route}: covers ${covered.join(', ')}`);
    // The room itself overflows at some widths (786 px at 721); Help must add nothing to it.
    assert.equal(c.addsWidth, 0, `${width}: Help widens the page`);
  }

  // At 1280 in a thread: focus the composer, ? types instead of opening Help.
  await load(1280, 900, '/#/threads/help-thread');
  await tab.eval(`document.querySelector('#composer textarea').focus()`);
  await press(tab, '?');
  assert.equal(await tab.eval(`document.querySelector('.wave-help-panel').open`), false, '? in the composer stays text');
  assert.equal(await tab.eval(`document.querySelector('#composer textarea').value`), '?');

  // From a real control, ? opens the modal dialog with focus inside.
  await tab.eval(`document.querySelector('#composer textarea').value = ''; document.querySelector('#thread-head [data-step=next]').focus()`);
  await press(tab, '?');
  await waitFor(() => tab.eval(`document.querySelector('.wave-help-panel').open`), 'help dialog');
  const opened = await tab.eval(`(() => { const d = document.querySelector('.wave-help-panel');
    return { modal: d.matches(':modal'), role: d.getAttribute('role') ?? 'dialog(native)', label: document.getElementById(d.getAttribute('aria-labelledby'))?.textContent,
      inside: d.contains(document.activeElement), expanded: document.querySelector('.wave-help-btn').getAttribute('aria-expanded') }; })()`);
  assert.deepEqual(opened, { modal: true, role: 'dialog(native)', label: 'Help', inside: true, expanded: 'true' });
  await waitFor(() => tab.eval(`!!document.querySelector('.wave-help-move-title, .wave-help-quiet')`), 'a move or a stated quiet/Unknown');

  // Tab both ways stays inside the dialog.
  for (const name of ['Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'ShiftTab', 'ShiftTab', 'ShiftTab']) {
    await press(tab, name);
    const where = await tab.eval(`(() => { const a = document.activeElement; const d = document.querySelector('.wave-help-panel');
      return d.contains(a) || a === document.body ? 'ok' : (a.id || a.className || a.tagName); })()`);
    assert.equal(where, 'ok', `${name} left the dialog`);
  }

  // Esc closes and returns focus to the control that opened it.
  await press(tab, 'Escape');
  await waitFor(() => tab.eval(`!document.querySelector('.wave-help-panel').open`), 'dialog closed');
  assert.equal(await tab.eval(`document.activeElement?.dataset.step ?? document.activeElement?.className`), 'next');

  // While another modal dialog is open, ? belongs to it.
  await tab.eval(`(() => { const d = document.createElement('dialog'); d.id = 'other'; d.append(Object.assign(document.createElement('button'), { textContent: 'x' })); document.body.append(d); d.showModal(); })()`);
  await press(tab, '?');
  assert.equal(await tab.eval(`document.querySelector('.wave-help-panel').open`), false, '? opened Help over another dialog');
  await tab.eval(`document.getElementById('other').close(); document.getElementById('other').remove()`);

  // A numbered map jump closes Help and moves focus into that zone.
  await tab.eval(`document.querySelector('.wave-help-btn').click()`);
  await waitFor(() => tab.eval(`document.querySelector('.wave-help-panel').open && !!document.querySelector('.wave-help-zone')`), 'map');
  const first = await tab.eval(`document.querySelector('.wave-help-zone .wave-help-zone-name').textContent`);
  await press(tab, '1');
  await waitFor(() => tab.eval(`!document.querySelector('.wave-help-panel').open`), 'jump closed Help');
  const landed = await tab.eval(`(() => { const region = window.__agentRoomWave.regions.regionOf(document.activeElement); return region?.name ?? null; })()`);
  assert.equal(landed, first, 'focus landed in zone 1');

  // The failed steer note is a real move; following it lands on that note's own Retry button on Home.
  await tab.eval(`document.querySelector('.wave-help-btn').click()`);
  await waitFor(() => tab.eval(`[...document.querySelectorAll('.wave-help-move-title')].some((t) => /steer note for Scout/.test(t.textContent))
    || (document.querySelector('[data-role=another]')?.click(), false)`), 'the steer move');
  await tab.eval(`document.querySelector('.wave-help-move [data-role=action]').click()`);
  await waitFor(() => tab.eval(`location.hash === '#/' || location.hash === ''`).then(async (home) => {
    // Until the crossing lane lands, nothing performs the navigation Help asks for; do it as that owner would.
    if (!home) await tab.eval(`location.hash = '#/'`);
    return tab.eval(`document.activeElement?.closest('.steer-note')?.dataset.id === 'steer-1'`);
  }), 'focus on the failed note');
  assert.equal(await tab.eval(`document.activeElement.textContent`), 'Retry');

  // A thread held over Home on a narrow desktop stage covers Home: the map offers none of Home's areas.
  await load(900, 800, '/?entry=room#/');
  await tab.eval(`location.hash = '#/threads/help-thread'`);
  await waitFor(() => tab.eval(`document.documentElement.classList.contains('is-held') && !!document.querySelector('#view-thread:not([hidden]) #log .msg')`), 'held thread');
  await tab.eval(`document.querySelector('.wave-help-btn').click()`);
  await waitFor(() => tab.eval(`!!document.querySelector('.wave-help-zone')`), 'held map');
  const heldZones = await tab.eval(`[...document.querySelectorAll('.wave-help-zone-name')].map((n) => n.textContent)`);
  // Steer lives in Home under the thread; Flow sits in its own visible row below the stage and stays.
  assert.ok(!heldZones.includes('Steer desk'), `Steer desk is under the held thread: ${heldZones}`);
  assert.ok(heldZones.includes('Conversation') && heldZones.includes('Flow'), `visible areas missing: ${heldZones}`);
  await press(tab, 'Escape');

  // Tour: replay from Help's own button, Skip persists the dismissal, finishing sets tourDone.
  await tab.eval(`document.querySelector('.wave-help-btn').click()`);
  await waitFor(() => tab.eval(`document.querySelector('.wave-help-panel').open`), 'help for replay');
  await tab.eval(`[...document.querySelectorAll('.wave-help-foot button')].find((b) => b.textContent === 'Replay the tour').click()`);
  await waitFor(() => tab.eval(`document.querySelector('.wave-tour').open && !document.querySelector('.wave-help-panel').open`), 'tour from replay');
  assert.equal(await tab.eval(`document.querySelectorAll('.wave-tour [data-tour=skip]').length`), 1);
  await press(tab, 'Escape');
  await waitFor(() => tab.eval(`!document.querySelector('.wave-tour').open`), 'tour skipped');
  assert.ok(Number.isInteger(await tab.eval(`window.__agentRoomWave.settings.get('tourDismissedAt')`)));
  await tab.eval(`window.__agentRoomWave.bus.emit('tour:start')`);
  for (let i = 0; i < 3; i++) await tab.eval(`document.querySelector('.wave-tour [data-tour=next]').click()`);
  assert.equal(await tab.eval(`window.__agentRoomWave.settings.get('tourDone')`), true);
  assert.equal(await tab.eval(`document.querySelector('.wave-tour').open`), false);
});

// Regressions for the review checklist and for each bug fixed in review, in a real browser.
test('Chrome: Help settles honestly, keeps its rings and edges visible, and keeps the scene from hiding local work', {
  skip: chrome ? false : 'set CHROME to run the help checklist check',
  timeout: 120_000,
}, async (t) => {
  const { tab, load, errors } = await openRoom(t);
  const contrast = `(() => {
    const rgb = (c) => c.match(/[\\d.]+/g).slice(0, 3).map(Number);
    const lum = (c) => { const v = rgb(c).map((x) => x / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
    return (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  })()`;
  const openHelp = async () => {
    await tab.eval(`document.querySelector('.wave-help-btn').click()`);
    await waitFor(() => tab.eval(`document.querySelector('.wave-help-panel').open && !document.querySelector('.wave-help-loading')`), 'help settled');
  };
  const closeHelp = async () => {
    await tab.eval(`document.querySelector('.wave-help-panel').open && document.querySelector('.wave-help-close').click()`);
    await waitFor(() => tab.eval(`!document.querySelector('.wave-help-panel').open`), 'help closed');
  };

  await load(1280, 900, '/?entry=room#/');

  // Item 1: every edge, ring and icon Help draws clears 3:1 against what it sits on.
  await openHelp();
  const edges = await tab.eval(`(() => { const ratio = ${contrast};
    const css = (sel, prop) => getComputedStyle(document.querySelector(sel))[prop];
    const panel = css('.wave-help-panel', 'backgroundColor');
    return {
      button: ratio(css('.wave-help-btn', 'borderTopColor'), css('.wave-help-btn', 'backgroundColor')),
      panel: ratio(css('.wave-help-panel', 'borderTopColor'), panel),
      quiet: ratio(css('.wave-help-foot .wave-help-quiet-btn', 'borderTopColor'), panel),
      kbd: ratio(css('.wave-help-hints kbd', 'borderTopColor'), css('.wave-help-hints kbd', 'backgroundColor')),
      mapBox: ratio(css('.wave-help-map-box', 'borderTopColor'), css('.wave-help-map-box', 'backgroundColor')),
      mapKey: ratio(css('.wave-help-map-key', 'color'), css('.wave-help-map-box', 'backgroundColor')),
    }; })()`);
  for (const [name, value] of Object.entries(edges)) assert.ok(value >= 3, `${name} edge ${value.toFixed(2)}:1`);

  // Item 2: Tab through the dialog; every stop shows the accent ring, at least 3:1, never clipped by the panel.
  const seen = new Set();
  for (let i = 0; i < 24; i++) {
    await press(tab, 'Tab');
    const ring = await tab.eval(`(() => { const ratio = ${contrast}; const a = document.activeElement; const d = document.querySelector('.wave-help-panel');
      // A native modal dialog lets Tab reach the browser itself (body), then returns to the dialog element.
      if (a === document.body || a === d) return { wrapped: true };
      if (!d.contains(a)) return { outside: true };
      const cs = getComputedStyle(a); const reach = parseFloat(cs.outlineWidth) + parseFloat(cs.outlineOffset);
      const r = a.getBoundingClientRect(); const p = d.getBoundingClientRect(); const head = d.querySelector('.wave-help-head').getBoundingClientRect();
      const underHead = !d.querySelector('.wave-help-head').contains(a) && r.top - reach < head.bottom - 0.5;
      return { id: a.className + '|' + a.textContent.trim().slice(0, 24), style: cs.outlineStyle, ratio: ratio(cs.outlineColor, getComputedStyle(d).backgroundColor),
        clipped: r.left - reach < p.left + 1 - 0.5 || r.right + reach > p.right - 1 + 0.5 || r.top - reach < p.top + 1 - 0.5 || r.bottom + reach > p.bottom - 1 + 0.5 || underHead }; })()`);
    assert.ok(!ring.outside, 'focus left the dialog');
    if (ring.wrapped) continue;
    if (seen.has(ring.id)) break;
    seen.add(ring.id);
    assert.equal(ring.style, 'solid', `${ring.id}: no visible focus ring`);
    assert.ok(ring.ratio >= 3, `${ring.id}: ring ${ring.ratio.toFixed(2)}:1`);
    assert.equal(ring.clipped, false, `${ring.id}: focus ring clipped`);
  }
  assert.ok(seen.size >= 5, `only ${seen.size} focus stops`);
  await closeHelp();

  // Item 10: a visible ARIA dialog (a sheet, a palette, a stop-confirm) owns ?.
  await tab.eval(`(() => { const s = document.createElement('div'); s.id = 'sheet'; s.setAttribute('role', 'dialog'); s.textContent = 'Sheet';
    Object.assign(s.style, { position: 'fixed', inset: '20px auto auto 20px', width: '200px', height: '80px', background: '#000' }); document.body.append(s);
    document.querySelector('.wave-help-btn').focus(); })()`);
  await press(tab, '?');
  assert.equal(await tab.eval(`document.querySelector('.wave-help-panel').open`), false, '? opened Help over a role=dialog sheet');
  await tab.eval(`document.getElementById('sheet').remove()`);

  // Item 8: a read that never answers settles into an honest Unknown within ~3 s, not a lasting "Reading".
  await tab.eval(`(() => { const real = window.fetch; window.__realFetch = real;
    window.fetch = (url, init) => (/\\/api\\/(inbox|steer)/.test(String(url))
      ? new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
      : real(url, init)); })()`);
  await tab.eval(`document.querySelector('.wave-help-btn').click()`);
  const startedAt = Date.now();
  await waitFor(() => tab.eval(`document.querySelector('.wave-help-panel').open && !document.querySelector('.wave-help-loading')`), 'settled after a stalled read', 80);
  assert.ok(Date.now() - startedAt <= 3500, `took ${Date.now() - startedAt} ms to settle`);
  assert.doesNotMatch(await tab.eval(`document.querySelector('.wave-help-move').textContent`), /clear/i, 'a stalled read claimed clear');
  await closeHelp();

  // Review P1: a scene move with no control (board:connect) is guidance, never "You're clear".
  await tab.eval(`(() => { window.fetch = (url, init) => {
      if (/\\/api\\/steer/.test(String(url))) return Promise.resolve(new Response(JSON.stringify({ seats: [] }), { headers: { 'content-type': 'application/json' } }));
      if (/\\/api\\/inbox/.test(String(url))) return Promise.resolve(new Response(JSON.stringify({ items: [], queued: [], parked: [], sources: {} }), { headers: { 'content-type': 'application/json' } }));
      return window.__realFetch(url, init); }; })()`);
  const emit = (nextMoves, board, seq) => tab.eval(`window.__agentRoomWave.bus.emit('scene:update', { seq: ${seq}, snapshot: {
    generatedAt: new Date().toISOString(), nextMoves: ${JSON.stringify(nextMoves)}, sources: { board: { state: '${board}' } } } })`);
  await emit([{ id: 'board:connect', title: 'Connect the Board', why: 'The Board did not answer.', target: { region: 'inbox', action: 'none' }, source: 'board' }], 'down', 1e9);
  await openHelp();
  const connect = await tab.eval(`({ text: document.querySelector('.wave-help-move').textContent, action: !!document.querySelector('.wave-help-move [data-role=action]') })`);
  assert.match(connect.text, /Connect the Board/);
  assert.ok(!connect.text.includes(CLEAR), 'board:connect read as clear');
  assert.equal(connect.action, false, 'a move with action none has no control');
  await closeHelp();
  // The positive control: quiet, a current read, the Board ok and nothing local is the only clear.
  await emit([{ id: 'quiet', title: 'Quiet', target: { region: 'stage', action: 'none' } }], 'ok', 1e9 + 1);
  await openHelp();
  assert.equal(await tab.eval(`document.querySelector('.wave-help-quiet')?.textContent`), CLEAR);
  await closeHelp();

  // Review P1: a quiet scene arriving after the local read never erases the local failed steer note.
  await tab.eval(`window.fetch = window.__realFetch`);
  await openHelp();
  await emit([{ id: 'quiet', title: 'Quiet', target: { region: 'stage', action: 'none' } }], 'ok', 1e9 + 2);
  await delay(100);
  const titles = await tab.eval(`(async () => { const seen = []; const another = () => document.querySelector('[data-role=another]');
    for (let i = 0; i < 8; i++) { const t = document.querySelector('.wave-help-move-title')?.textContent; if (!t || seen.includes(t)) break; seen.push(t); another()?.click(); }
    return seen; })()`);
  assert.ok(titles.some((title) => /steer note for Scout/.test(title)), `steer move lost after a quiet scene: ${titles}`);

  // Review race: cycling back to what was last said must cancel the message queued in between.
  const count = await tab.eval(`document.querySelectorAll('.wave-help-move').length && Number(document.querySelector('.wave-help-count').textContent.split(' of ')[1] || 1)`);
  if (count >= 2) {
    await tab.eval(`document.querySelector('[data-role=another]').click()`);
    const said = await waitFor(() => tab.eval(`document.querySelector('.wave-help-sr').textContent.startsWith(document.querySelector('.wave-help-count').textContent) && document.querySelector('.wave-help-sr').textContent`), 'first announcement', 80);
    await tab.eval(`(() => { for (let i = 0; i < ${count}; i++) document.querySelector('[data-role=another]').click(); })()`);
    await delay(1900);
    assert.equal(await tab.eval(`document.querySelector('.wave-help-sr').textContent`), said, 'a stale message was announced after cycling back');
  }
  await closeHelp();

  // The tour card fits a short window and scrolls inside it.
  await load(1280, 360, '/?entry=room#/');
  await tab.eval(`window.__agentRoomWave.bus.emit('tour:start')`);
  await waitFor(() => tab.eval(`document.querySelector('.wave-tour').open`), 'tour in a short window');
  const card = await tab.eval(`(() => { const r = document.querySelector('.wave-tour-card').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: innerHeight }; })()`);
  assert.ok(card.top >= 0 && card.bottom <= card.h, `tour card ${card.top}-${card.bottom} outside a ${card.h} px window`);
  await press(tab, 'Escape');

  // Step 3's spotlight follows the Help button after the page scrolls (it re-places under the header on phones).
  await load(390, 844, '/?entry=room#/');
  await tab.eval(`window.__agentRoomWave.bus.emit('tour:start')`);
  await waitFor(() => tab.eval(`document.querySelector('.wave-tour').open`), 'tour on a phone');
  for (let i = 0; i < 2; i++) await tab.eval(`document.querySelector('.wave-tour [data-tour=next]').click()`);
  await tab.eval(`window.scrollBy(0, 240)`);
  await delay(300);
  const spot = await tab.eval(`(() => { const s = document.querySelector('.wave-tour-spot').getBoundingClientRect(); const b = document.querySelector('.wave-help-btn').getBoundingClientRect();
    return { hidden: document.querySelector('.wave-tour-spot').hidden, dx: Math.abs(s.left + s.width / 2 - (b.left + b.width / 2)), dy: Math.abs(s.top + s.height / 2 - (b.top + b.height / 2)) }; })()`);
  assert.equal(spot.hidden, false);
  assert.ok(spot.dx <= 2 && spot.dy <= 2, `spotlight off the Help button by ${spot.dx}, ${spot.dy}`);
  await press(tab, 'Escape');

  // Item 4: map names are never cut ("New c…" at 1600). A name that does not fit is left out; its number stays.
  for (const [w, h, path] of [[1600, 1000, '/?entry=room#/'], [1280, 900, '/#/threads/help-thread']]) {
    await load(w, h, path);
    await openHelp();
    const labels = await tab.eval(`[...document.querySelectorAll('.wave-help-map-box')].map((box) => {
      const name = box.querySelector('.wave-help-map-name'); const key = box.querySelector('.wave-help-map-key');
      return { zone: box.dataset.zone, title: box.title, shown: !name.hidden, cut: !name.hidden && (name.scrollWidth > name.clientWidth || name.offsetTop + name.offsetHeight > box.clientHeight),
        keyFits: key.offsetLeft + key.offsetWidth <= box.clientWidth && key.offsetTop + key.offsetHeight <= box.clientHeight }; })`);
    assert.ok(labels.length >= 2, `${w}x${h}: only ${labels.length} map boxes`);
    assert.deepEqual(labels.filter((l) => l.cut).map((l) => l.zone), [], `${w}x${h}: map names cut`);
    for (const l of labels) {
      assert.ok(l.keyFits, `${w}x${h} ${l.zone}: map number cut`);
      assert.ok(l.title, `${w}x${h} ${l.zone}: no full name on the box`);
    }
    assert.ok(labels.some((l) => l.shown), `${w}x${h}: every map name hidden`);
    await closeHelp();
  }

  // Item 9: no console errors or page exceptions anywhere in this session.
  assert.deepEqual(errors, []);
});
