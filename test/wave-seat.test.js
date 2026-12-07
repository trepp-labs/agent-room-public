import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ACTIONS, activityWords, chipText, discColors, contrast, evidenceRows, freshnessLine, initials,
  noteLine, noteWords, proofWords, roomRoute, safeHref, seatActions, steerRules, steerWrite,
  NOTE_TIMEOUT_MS, READ_TIMEOUT_MS,
} from '../src/ui/wave/seat/actions.js';
import { createSeatSheet, ANNOUNCE_MS, LOADING_MS } from '../src/ui/wave/seat/sheet.js';
import mountSeat, { BOOT_URL, FIGURES_URL, figurePortraits, loadFiguresIfMounted } from '../src/ui/wave/seat/index.js';
import { createBus } from '../src/ui/wave/core/bus.js';

// ---- a small DOM with events and focus, enough for the sheet ----------------------------------------
class Text {
  constructor(data, doc) { this.nodeType = 3; this.nodeName = '#text'; this.data = String(data); this.parentNode = null; this.ownerDocument = doc; }
  get textContent() { return this.data; }
  remove() { this.parentNode?.removeChild(this); }
}

class Element {
  constructor(tag, doc) {
    this.nodeType = 1;
    this.nodeName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.attrs = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.dataset = {};
    this.hidden = false;
    this.disabled = false;
    this.readOnly = false;
    this.maxLength = -1;
    this.value = '';
    this.listeners = [];
    const props = new Map();
    this.style = {
      props,
      setProperty: (k, v) => props.set(k, String(v)),
      removeProperty: (k) => props.delete(k),
      getPropertyValue: (k) => props.get(k) ?? '',
    };
  }
  get tabIndex() { return Number(this.getAttribute('tabindex') ?? -1); }
  set tabIndex(v) { this.setAttribute('tabindex', v); }
  set innerHTML(v) { throw new Error(`innerHTML used: ${v}`); }
  insertAdjacentHTML() { throw new Error('insertAdjacentHTML used'); }
  setAttribute(n, v) { this.attrs.set(n, String(v)); }
  getAttribute(n) { return this.attrs.get(n) ?? null; }
  hasAttribute(n) { return this.attrs.has(n); }
  removeAttribute(n) { this.attrs.delete(n); }
  get id() { return this.getAttribute('id') ?? ''; }
  set id(v) { this.setAttribute('id', v); }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(v) { this.setAttribute('class', v); }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstElementChild() { return this.children[0] ?? null; }
  get nextElementSibling() { const s = this.parentNode?.children ?? []; return s[s.indexOf(this) + 1] ?? null; }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
  set textContent(v) { this.replaceChildren(...(v === '' || v == null ? [] : [String(v)])); }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === this.ownerDocument.documentElement; }
  adopt(node) {
    const child = typeof node === 'string' ? new Text(node, this.ownerDocument) : node;
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    return child;
  }
  append(...nodes) { for (const n of nodes) this.childNodes.push(this.adopt(n)); }
  replaceChildren(...nodes) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; this.append(...nodes); }
  insertBefore(node, ref) {
    const child = this.adopt(node);
    const at = ref ? this.childNodes.indexOf(ref) : -1;
    if (at < 0) this.childNodes.push(child); else this.childNodes.splice(at, 0, child);
    return child;
  }
  removeChild(node) { const at = this.childNodes.indexOf(node); if (at >= 0) this.childNodes.splice(at, 1); node.parentNode = null; }
  remove() { this.parentNode?.removeChild(this); }
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
  matches(sel) {
    return sel.split(',').map((s) => s.trim()).some((s) => {
      if (s.startsWith('#')) return this.id === s.slice(1);
      if (s.startsWith('.')) return this.className.split(/\s+/).includes(s.slice(1));
      const attr = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(s);
      if (attr) {
        const name = attr[1];
        const value = name.startsWith('data-') ? this.dataset[name.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] ?? this.getAttribute(name) : this.getAttribute(name);
        return attr[2] === undefined ? value != null : value === attr[2];
      }
      return this.nodeName === s.toUpperCase();
    });
  }
  closest(sel) { for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (n.matches(sel)) return n; return null; }
  querySelectorAll(sel) { return this.children.flatMap((c) => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)]); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  addEventListener(type, fn, opts) { this.listeners.push({ type, fn, capture: opts === true || opts?.capture === true }); }
  removeEventListener(type, fn) { this.listeners = this.listeners.filter((l) => l.type !== type || l.fn !== fn); }
  focus() { this.ownerDocument.activeElement = this; }
  click() { return dispatch(this, 'click'); }
  getBoundingClientRect() { return this.rect ?? { left: 0, top: 0, width: 380, height: 320, right: 380, bottom: 320 }; }
}

function dispatch(target, type, init = {}) {
  const event = {
    type, target, defaultPrevented: false, propagationStopped: false, ...init,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
  };
  const path = [];
  for (let n = target; n; n = n.parentNode) path.push(n);
  const doc = target.ownerDocument;
  for (const l of doc.listeners.filter((x) => x.type === type && x.capture)) l.fn(event);
  for (const node of path) {
    for (const l of node.listeners.filter((x) => x.type === type && !x.capture)) l.fn(event);
    if (event.propagationStopped) break;
  }
  if (!event.propagationStopped) for (const l of doc.listeners.filter((x) => x.type === type && !x.capture)) l.fn(event);
  // A submit button inside a form submits it.
  if (type === 'click' && !event.defaultPrevented && target.nodeName === 'BUTTON' && target.getAttribute('type') === 'submit') {
    let form = target.parentNode;
    while (form && form.nodeName !== 'FORM') form = form.parentNode;
    if (form) dispatch(form, 'submit');
  }
  return event;
}

function makeDom() {
  const doc = { listeners: [], hidden: false };
  doc.documentElement = new Element('html', doc);
  doc.body = new Element('body', doc);
  doc.documentElement.append(doc.body);
  doc.activeElement = doc.body;
  doc.createElement = (tag) => new Element(tag, doc);
  doc.getElementById = (id) => doc.documentElement.querySelector(`#${id}`);
  doc.querySelector = (sel) => doc.documentElement.querySelector(sel);
  doc.addEventListener = (type, fn, opts) => doc.listeners.push({ type, fn, capture: opts === true || opts?.capture === true });
  doc.removeEventListener = (type, fn) => { doc.listeners = doc.listeners.filter((l) => l.fn !== fn); };
  const win = { innerWidth: 1280, innerHeight: 900, location: { hash: '#/' }, listeners: [], addEventListener(t, fn) { this.listeners.push([t, fn]); }, removeEventListener() {} };
  return { doc, win };
}

function fakeTimers() {
  let id = 0;
  const pending = new Map();
  return {
    pending,
    setTimeout(fn, ms) { pending.set(++id, { fn, ms, every: false }); return id; },
    clearTimeout(t) { pending.delete(t); },
    setInterval(fn, ms) { pending.set(++id, { fn, ms, every: true }); return id; },
    clearInterval(t) { pending.delete(t); },
    flush() {
      for (const [key, timer] of [...pending]) {
        if (!timer.every) pending.delete(key);
        timer.fn();
      }
    },
  };
}

// A fetch that answers when the test says so.
function fakeFetch() {
  const calls = [];
  const fetcher = (url, init = {}) => new Promise((resolve, reject) => {
    const call = { url, init, resolve, reject, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    init.signal?.addEventListener?.('abort', () => reject(new Error('aborted')), { once: true });
  });
  return { calls, fetcher };
}
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(n = 6) { for (let i = 0; i < n; i++) await tick(); }

const NOW = Date.parse('2026-12-05T22:00:00.000Z');
const ago = (ms) => new Date(NOW - ms).toISOString();
const BANNER = 'A steer note is not an approval. Gates stay on the Deck.';
const queueView = (notes = []) => ({ banner: BANNER, max: 280, seats: [{ id: 'scout', name: 'Scout', notes }, { id: 'architect', name: 'Architect', notes: [] }] });

function seat(over = {}) {
  return {
    id: 'scout', name: 'Scout', color: '#e06ca0', activity: 'working',
    group: { key: 'pr:trepp-labs/agent-room#12', kind: 'pr', label: 'trepp-labs/agent-room#12' },
    discussing: null,
    evidence: [
      { source: 'board', text: 'Building the seat sheet', at: ago(120_000), href: 'https://board.example/row/1' },
      { source: 'chat', text: 'Posted in #room', at: ago(30_000), href: '#/threads/room-1' },
    ],
    freshness: { board: 120_000 },
    actions: [
      { id: 'steer', target: { region: 'steer', action: 'open-steer' }, seatId: 'scout' },
      { id: 'open-thread', target: { region: 'threads', href: '#/threads/room-1' }, threadId: 'room-1' },
      { id: 'inbox-ask', target: { region: 'inbox', href: '#/inbox' }, itemId: 'ask-1' },
      { id: 'proof', target: { region: 'awareness', action: 'show-proof' }, taskId: 'task-7' },
    ],
    lastRun: null,
    ...over,
  };
}
const snap = (seats = [seat()], over = {}) => ({ seq: 4, generatedAt: new Date(NOW).toISOString(), seats, groups: [], discussions: [], nextMoves: [], sources: { board: { state: 'ok', ageMs: 0 } }, ...over });

// handle: a stand-in crossing that takes every route request (marks it handled while dispatched).
function setup(t, { width = 1280, handle = false } = {}) {
  const { doc, win } = makeDom();
  win.innerWidth = width;
  const timers = fakeTimers();
  const { calls, fetcher } = fakeFetch();
  const refreshes = [];
  const navigations = [];
  const sheet = createSeatSheet({ doc, win, fetcher, timers, now: () => NOW, portrait: () => null, displayName: () => null, refresh: () => refreshes.push(1), navigate: (detail) => { navigations.push({ ...detail }); if (handle) detail.handled = true; } });
  const figure = doc.createElement('button');
  figure.dataset.seat = 'scout';
  figure.rect = { left: 200, top: 300, width: 60, height: 90 };
  doc.body.append(figure);
  t.after(() => sheet.destroy());
  const $ = (cls) => sheet.root.querySelector(`.${cls}`);
  const actionButtons = () => sheet.root.querySelectorAll('.seat-sheet-act');
  const button = (id) => actionButtons().find((b) => b.dataset.action === id);
  const codeOf = (k) => (/^[0-9]$/.test(k) ? `Digit${k}` : k);
  const key = (k, extra = {}, target = doc.activeElement) => dispatch(target, 'keydown', { key: k, code: codeOf(k), ...extra });
  const openOn = (s = 'scout') => { figure.focus(); sheet.open(s, { rect: figure.rect }); };
  return { doc, win, timers, calls, fetcher, sheet, figure, $, button, actionButtons, key, openOn, refreshes, navigations };
}

// ---- pure words ---------------------------------------------------------------------------------------
test('every activity reads as plain words, and anything else is Unknown', () => {
  const words = Object.fromEntries(['working', 'waiting', 'discussing', 'blocked', 'failed', 'idle', 'unknown', 'sleeping', undefined]
    .map((activity) => [String(activity), activityWords({ id: 'scout', activity }).word]));
  assert.deepEqual(words, {
    working: 'Working', waiting: 'Waiting', discussing: 'In a discussion', blocked: 'Blocked', failed: 'Failed',
    idle: 'Idle', unknown: 'Unknown', sleeping: 'Unknown', undefined: 'Unknown',
  });
  const s = snap([seat(), { id: 'architect', name: 'Architect' }, { id: 'steward', name: 'Floor Steward' }]);
  assert.equal(activityWords({ id: 'scout', activity: 'discussing', discussing: { threadId: 't', seats: ['scout', 'architect', 'steward', 'architect'] } }, s).about,
    'With Architect and Floor Steward');
  assert.equal(activityWords(seat(), s).about, 'Pull request · trepp-labs/agent-room#12');
  assert.equal(activityWords({ id: 'x', activity: 'toString' }).word, 'Unknown');
});

test('evidence keeps at most three rows with source, age and only safe links', () => {
  const rows = evidenceRows({ evidence: [
    { source: 'board', text: 'a', at: ago(120_000), href: 'https://board.example/1' },
    { source: 'seat', text: '', at: 'not a time', href: 'javascript:alert(1)' },
    { source: '', text: 'c', at: ago(10_000), href: '#/nowhere' },
    { source: 'chat', text: 'd', at: ago(1), href: null },
  ] }, NOW);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => [r.source, r.text, r.age, r.href]), [
    ['Board', 'a', '2 min ago', 'https://board.example/1'],
    ['Seat word', 'Unknown', 'Time unknown', null],
    ['Unknown source', 'c', '10 s ago', null],
  ]);
  assert.equal(safeHref('http://evil.example/'), null);
  assert.equal(safeHref('http://127.0.0.1:8080/x'), 'http://127.0.0.1:8080/x');
  assert.equal(safeHref('https://user:pw@example.com/'), null);
  assert.equal(roomRoute('#/acp/abc/child/def'), '#/acp/abc/child/def');
  assert.equal(roomRoute('#/threads/../x'), null);
});

test('freshness ages from the snapshot time and says Unknown without usable ages', () => {
  const s = snap([], { generatedAt: ago(60_000) });
  assert.equal(freshnessLine({ freshness: { board: 60_000, seat: 1000 } }, s, NOW), 'Seat word 1 min ago · Board 2 min ago');
  assert.equal(freshnessLine({ freshness: {} }, s, NOW), 'Unknown');
  assert.equal(freshnessLine({ freshness: { board: -5 } }, s, NOW), 'Unknown');
  assert.equal(freshnessLine({ freshness: { board: 1 } }, snap([], { generatedAt: 'nope' }), NOW), 'Unknown');
});

test('only the actions in the snapshot, each with a fixed digit, and never start, stop or approve', () => {
  assert.deepEqual(ACTIONS.map((a) => [a.id, a.key]), [['steer', '1'], ['open-thread', '2'], ['inbox-ask', '3'], ['proof', '4'], ['last-run', '5']]);
  const all = seatActions(seat({ actions: [...seat().actions, { id: 'last-run', target: { region: 'acp', href: '#/acp/run-1' } }, { id: 'stop', target: { region: 'x', action: 'stop' } }], lastRun: { id: 'run-1', state: 'done', createdAt: ago(1) } }));
  assert.deepEqual(all.map((a) => [a.id, a.key, a.to]), [
    ['steer', '1', null], ['open-thread', '2', '#/threads/room-1'], ['inbox-ask', '3', '#/inbox'], ['proof', '4', null], ['last-run', '5', '#/acp/run-1'],
  ]);
  const some = seatActions(seat({ actions: [{ id: 'proof', taskId: 't' }, { id: 'open-thread', target: { href: '#/threads/x' } }] }));
  assert.deepEqual(some.map((a) => a.key), ['2', '4']);
  // Last run needs an attributable run; a steer note for another seat or an unknown route is dropped.
  assert.equal(seatActions(seat({ actions: [{ id: 'last-run', target: { href: '#/acp/x' } }], lastRun: null })).length, 0);
  assert.equal(seatActions(seat({ actions: [{ id: 'steer', seatId: 'architect' }] })).length, 0);
  assert.equal(seatActions(seat({ actions: [{ id: 'open-thread', target: { href: '#/elsewhere' } }] })).length, 0);
  assert.equal(seatActions(seat({ actions: [{ id: 'inbox-ask', target: { href: '#/threads/x' } }] })).length, 0);
  // A Board ask is answered on the Deck's #asks page, in a tab of its own.
  const deck = seatActions(seat({ actions: [{ id: 'inbox-ask', target: { region: 'inbox', href: 'http://127.0.0.1:7777/#asks' }, itemId: 'a1' }] }))[0];
  assert.deepEqual([deck.to, deck.where, deck.external], ['http://127.0.0.1:7777/#asks', 'Deck', true]);
  assert.equal(seatActions(seat({ actions: [{ id: 'inbox-ask', target: { href: 'http://evil.example/#asks' } }] })).length, 0);
  const source = ['actions.js', 'sheet.js', 'index.js'].map((f) => readFileSync(new URL(`../src/ui/wave/seat/${f}`, import.meta.url), 'utf8')).join('\n');
  assert.doesNotMatch(source, /\b(Start|Stop|Approve)\b['"`]/);
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|outerHTML/);
});

test('proof shows chip words only on an exact task id join', () => {
  const tasks = [{ id: 'task-7', title: 'Seat sheet', proven: true, kind: 'pr', evidence: 'PR #214' }, { id: 'task-8', title: 'Seat sheet', proven: false }];
  assert.equal(proofWords(tasks, 'task-7'), 'proven: PR #214');
  assert.equal(proofWords(tasks, 'task-8'), 'no proof');
  assert.equal(proofWords(tasks, 'task-9'), 'Unknown · no done task with this id');
  assert.equal(proofWords(null, 'task-7'), 'Unknown · the proof list did not answer');
  assert.equal(proofWords(tasks, undefined), 'Unknown · no task is joined to this seat');
  assert.equal(chipText({ proven: true, kind: 'commit', evidence: 'abcdef123456' }), 'proven: commit abcdef1');
});

test('note words, initials and disc ink match the room', () => {
  assert.equal(noteWords({ state: 'queued' }, 'Scout').words, 'Waiting for Scout');
  assert.equal(noteWords({ state: 'queued' }, 'Scout', true).words, 'In the queue until Scout is back · not seen yet');
  assert.equal(noteWords({ state: 'picked-up', pickedUpAt: '2026-12-05T22:05:00.000Z', stepId: 's9' }, 'Scout').words, 'Picked up 14:05 PT · s9');
  assert.equal(noteWords({ state: 'failed' }, 'Scout').words, 'Not sent · The room could not hand it over.');
  assert.equal(noteWords({ state: 'withdrawn' }, 'Scout').words, 'Withdrawn');
  assert.equal(noteLine(' one\ntwo three\u0007 '), 'one two three');
  assert.equal(initials('Floor Steward'), 'FS');
  assert.equal(initials('dr eggbot'), 'DE');
  for (const color of ['#e06ca0', '#6e8eae', '#c084fc', '#5ec8d8', '#3dbe86', '#e2b34d', '#d08a4c', '#777777', '#757575', '#7a7a7a', 'nope']) {
    const { background, ink } = discColors(color);
    assert.ok(contrast(background, ink) >= 4.5, `${color} ${contrast(background, ink)}`);
  }
  assert.equal(steerRules({ seats: [], banner: ' ', max: 280 }), null);
  assert.deepEqual(steerRules(queueView()), { banner: BANNER, max: 280 });
});

// ---- the one write ----------------------------------------------------------------------------------
test('steerWrite posts { text } as JSON to the seat and reads every failure honestly', async () => {
  const seen = [];
  const answer = (r) => async (url, init) => { seen.push({ url, init }); if (r instanceof Error) throw r; return r; };
  const sent = await steerWrite('scout', 'look at #12', answer(reply(201, { note: { id: 'steer-1', state: 'queued' } })));
  assert.equal(sent.outcome, 'sent');
  assert.equal(seen[0].url, '/api/steer/scout');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(seen[0].init.body), { text: 'look at #12' });
  assert.deepEqual(await steerWrite('scout', 'x', answer(reply(400, { error: 'A steer note is one line.' }))), { outcome: 'failed', reason: 'A steer note is one line.' });
  assert.deepEqual(await steerWrite('scout', 'x', answer(reply(404, null))), { outcome: 'failed', reason: 'The room answered 404.' });
  assert.equal((await steerWrite('scout', 'x', answer(reply(500, { error: 'disk' })))).outcome, 'unsure');
  assert.equal((await steerWrite('scout', 'x', answer(new TypeError('network')))).outcome, 'unsure');
  assert.equal((await steerWrite('scout', 'x', answer(reply(201, {})))).outcome, 'unsure');
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  assert.equal((await steerWrite('scout', 'x', hang, 20)).outcome, 'unsure');
});

// ---- the sheet ----------------------------------------------------------------------------------------
test('opening shows loading, then real data from scene:update, with focus on the heading', async (t) => {
  const s = setup(t);
  s.openOn();
  assert.equal(s.sheet.root.hidden, false);
  assert.equal(s.sheet.root.dataset.state, 'loading');
  assert.equal(s.$('seat-sheet-word').textContent, 'Reading the room…');
  assert.equal(s.$('seat-sheet-title').textContent, 'scout', 'with no name anywhere yet, the seat id');
  s.figure.setAttribute('aria-label', 'Scout');
  s.openOn();
  assert.equal(s.$('seat-sheet-title').textContent, 'Scout', 'the figure’s own label until the snapshot names it');
  assert.equal(s.doc.activeElement, s.$('seat-sheet-title'));
  assert.equal(s.refreshes.length, 1, 'asks the scene store once when it has no snapshot');
  assert.equal(s.calls.length, 0, 'never fetches the scene');
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  assert.equal(s.sheet.root.dataset.state, 'ready');
  assert.equal(s.$('seat-sheet-title').textContent, 'Scout');
  assert.equal(s.$('seat-sheet-word').textContent, 'Working');
  assert.equal(s.$('seat-sheet-about').textContent, 'Pull request · trepp-labs/agent-room#12');
  assert.equal(s.$('seat-sheet-face').textContent, 'SC');
  assert.equal(s.sheet.root.querySelectorAll('dd')[0].textContent, 'Board 2 min ago');
  assert.equal(s.sheet.root.querySelectorAll('dd')[1].textContent, 'Unknown', 'a null lastRun reads Unknown');
  const ev = s.sheet.root.querySelectorAll('.seat-sheet-ev');
  assert.deepEqual(ev.map((li) => li.querySelector('.seat-sheet-ev-source').textContent), ['Board', 'Chat']);
  assert.equal(ev[0].querySelector('a').getAttribute('rel'), 'noopener noreferrer');
  assert.equal(ev[1].querySelector('a').getAttribute('href'), '#/threads/room-1');
  assert.deepEqual(s.actionButtons().map((b) => b.textContent), ['1Leave a note', '2Open threadThread', '3Answer its askInbox', '4Proof']);
  assert.equal(s.doc.activeElement, s.$('seat-sheet-title'), 'a scene update never moves focus');
  // The steer composer asks the queue for its rules once the action shows.
  assert.equal(s.calls.at(-1).url, '/api/steer');
});

test('a seat missing from the snapshot, or a failed first read, is Unknown with no actions', (t) => {
  const s = setup(t);
  s.openOn('architect');
  s.sheet.scene({ snapshot: null, seq: 1, error: 'timeout' });
  assert.equal(s.sheet.root.dataset.state, 'unknown');
  assert.equal(s.$('seat-sheet-word').textContent, 'Unknown');
  assert.equal(s.$('seat-sheet-about').textContent, 'The room read did not answer.');
  s.sheet.scene({ snapshot: snap(), seq: 2 });
  assert.equal(s.$('seat-sheet-about').textContent, 'This seat is not in the room’s latest reading.');
  assert.equal(s.actionButtons().length, 0);
  assert.equal(s.sheet.root.querySelector('.seat-sheet-evidence-list').textContent, 'Unknown');
  assert.deepEqual(s.sheet.root.querySelectorAll('dd').map((d) => d.textContent), ['Unknown', 'Unknown']);
  // A seat with no evidence and no freshness says Unknown for both.
  s.sheet.scene({ snapshot: snap([seat({ id: 'architect', name: 'Architect', activity: 'unknown', evidence: [], freshness: {}, actions: [] })]), seq: 3 });
  assert.equal(s.$('seat-sheet-word').textContent, 'Unknown');
  assert.equal(s.sheet.root.querySelector('.seat-sheet-evidence-list').textContent, 'Unknown');
  assert.equal(s.sheet.root.querySelectorAll('dd')[0].textContent, 'Unknown');
  // An older scene event cannot replace a newer one.
  s.sheet.scene({ snapshot: snap([]), seq: 1 });
  assert.equal(s.$('seat-sheet-title').textContent, 'Architect');
});

test('hostile strings render as text only', (t) => {
  const s = setup(t);
  const evil = '<img src=x onerror=alert(1)>';
  s.openOn();
  s.sheet.scene({ snapshot: snap([seat({ name: evil, evidence: [{ source: evil, text: evil, at: ago(1), href: `javascript:${evil}` }], group: { kind: 'task', label: evil, key: 'k' } })]), seq: 1 });
  assert.equal(s.$('seat-sheet-title').textContent, evil);
  assert.equal(s.$('seat-sheet-ev-text').textContent, evil);
  assert.equal(s.$('seat-sheet-ev-link'), null, 'a javascript: href never becomes a link');
  assert.equal(s.$('seat-sheet-title').childNodes[0].nodeType, 3);
});

test('keys 1-5 trigger their own action, Esc closes and returns focus to the figure', async (t) => {
  const s = setup(t);
  s.openOn();
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  s.key('2');
  assert.deepEqual(s.navigations.at(-1), { from: '#/', to: '#/threads/room-1', via: 'seat-sheet' }, 'asks the crossing to navigate');
  s.timers.flush();
  assert.equal(s.win.location.hash, '#/', 'the sheet never writes the route; with no crossing nothing moves');
  assert.equal(s.sheet.root.hidden, false, 'an unhandled request dismisses nothing');
  // A key is matched by its code, so an Option-modified character on macOS still counts.
  s.key('¡', { code: 'Digit3' });
  assert.equal(s.navigations.at(-1).to, '#/inbox');
  s.timers.flush();
  assert.equal(s.win.location.hash, '#/');
  // Typing a digit in the note never triggers an action; modifiers and repeats are ignored.
  s.key('1');
  assert.equal(s.$('seat-sheet-composer').hidden, false);
  s.key('2', {}, s.$('seat-sheet-note-text'));
  s.key('2', { ctrlKey: true }, s.$('seat-sheet-title'));
  s.key('2', { repeat: true }, s.$('seat-sheet-title'));
  assert.equal(s.sheet.root.hidden, false);
  // One Esc closes the sheet from anywhere in it, even the composer, and keeps the draft.
  s.$('seat-sheet-note-text').value = 'half a thought';
  dispatch(s.$('seat-sheet-note-text'), 'input');
  s.$('seat-sheet-note-text').focus();
  const esc = s.key('Escape');
  assert.equal(esc.defaultPrevented, true);
  assert.equal(esc.propagationStopped, true, 'the room behind does not also act on it');
  assert.equal(s.sheet.root.hidden, true);
  assert.equal(s.doc.activeElement, s.figure);
  s.openOn();
  assert.equal(s.$('seat-sheet-note-text').value, 'half a thought');
  // Cancel closes only the composer.
  s.$('seat-sheet-note-cancel').click();
  assert.equal(s.$('seat-sheet-composer').hidden, true);
  assert.equal(s.sheet.root.hidden, false);
});

test('Tab order runs heading to actions, and Tab and Shift+Tab cycle inside the sheet', (t) => {
  const s = setup(t);
  s.openOn();
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  const title = s.$('seat-sheet-title');
  const close = s.$('seat-sheet-close');
  const shift = s.key('Tab', { shiftKey: true }, title);
  assert.equal(shift.defaultPrevented, true);
  assert.equal(s.doc.activeElement, close);
  s.key('Tab', {}, close);
  assert.equal(s.doc.activeElement, title);
  const forward = s.key('Tab', {}, title);
  assert.equal(forward.defaultPrevented, false, 'the browser moves on to the first action');
  const order = s.sheet.root.querySelectorAll('button').filter((b) => !b.hidden);
  assert.equal(order[0], s.button('steer'));
});

test('a live update keeps focus on its action and repairs focus only when it removed it', (t) => {
  const s = setup(t);
  s.openOn();
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  const proof = s.button('proof');
  proof.focus();
  s.sheet.scene({ snapshot: snap([seat({ activity: 'blocked' })]), seq: 2 });
  assert.equal(s.doc.activeElement, proof, 'same node, focus untouched');
  assert.equal(s.$('seat-sheet-word').textContent, 'Blocked');
  s.sheet.scene({ snapshot: snap([seat({ actions: seat().actions.filter((a) => a.id !== 'proof') })]), seq: 3 });
  assert.equal(s.doc.activeElement, s.$('seat-sheet-title'));
  assert.equal(s.button('steer').getAttribute('aria-keyshortcuts'), '1');
  assert.equal(s.button('inbox-ask').getAttribute('aria-keyshortcuts'), '3');
  // Focus elsewhere on the page is never pulled into the sheet.
  const outside = s.doc.createElement('input');
  s.doc.body.append(outside);
  outside.focus();
  s.sheet.scene({ snapshot: snap([seat({ actions: [] })]), seq: 4 });
  assert.equal(s.doc.activeElement, outside);
});

async function openComposer(s) {
  s.openOn();
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  s.calls.at(-1).resolve(reply(200, queueView()));
  await settle();
  s.button('steer').click();
  await settle();
  return s.$('seat-sheet-note-text');
}

test('the composer queues one note with the steer API and shows the server state', async (t) => {
  const s = setup(t);
  const text = await openComposer(s);
  assert.equal(s.doc.activeElement, text);
  assert.equal(s.$('seat-sheet-note-banner').textContent, BANNER);
  assert.equal(s.$('seat-sheet-note-label').textContent, 'Note for Scout');
  assert.equal(s.$('seat-sheet-note-hint').textContent, 'Scout reads it on its next step. Nothing wakes Scout now. To withdraw or retry a note, use the Steer desk.');
  assert.equal(text.maxLength, 280);
  assert.equal(s.$('seat-sheet-notes-empty').textContent, 'No notes for Scout yet.');
  text.value = 'Check the\nproof first';
  dispatch(text, 'input');
  assert.equal(s.$('seat-sheet-note-count').textContent, '21 / 280');
  const before = s.calls.length;
  // Double click and Ctrl+Enter while sending: one POST.
  s.$('seat-sheet-note-send').click();
  s.$('seat-sheet-note-send').click();
  s.key('Enter', { ctrlKey: true }, text);
  assert.equal(s.calls.length, before + 1);
  const post = s.calls.at(-1);
  assert.equal(post.url, '/api/steer/scout');
  assert.equal(post.init.method, 'POST');
  assert.deepEqual(post.body, { text: 'Check the proof first' });
  assert.equal(s.$('seat-sheet-note-send').textContent, 'Sending…');
  assert.equal(s.$('seat-sheet-note-result').textContent, 'Sending to Scout…');
  assert.equal(text.readOnly, true);
  post.resolve(reply(201, { note: { id: 'steer-1', agent: 'scout', text: 'Check the proof first', state: 'queued', queuedAt: ago(0) }, ...queueView() }));
  await settle();
  assert.equal(text.value, '');
  assert.equal(s.$('seat-sheet-composer').hidden, true);
  assert.equal(s.doc.activeElement, s.button('steer'));
  assert.equal(s.$('seat-sheet-note-status').textContent, '◷ Waiting for Scout');
  s.timers.flush();
  assert.equal(s.$('seat-sheet-live').textContent, 'Note for Scout: Waiting for Scout.');
  // A queued note is re-read while the sheet is open; a later read shows the pickup.
  const poll = [...s.timers.pending.values()].find((x) => x.every);
  assert.ok(poll, 'a bounded note re-read runs while a note is queued');
  poll.fn();
  s.calls.at(-1).resolve(reply(200, queueView([{ id: 'steer-1', agent: 'scout', text: 'Check the proof first', state: 'picked-up', pickedUpAt: '2026-12-05T22:05:00.000Z' }])));
  await settle();
  assert.equal(s.$('seat-sheet-note-status').textContent, '✓ Picked up 14:05 PT');
  assert.equal([...s.timers.pending.values()].some((x) => x.every), false, 'the re-read stops once nothing is queued');
});

test('a refused note keeps the draft, offers Retry, and Retry sends the same draft', async (t) => {
  const s = setup(t);
  const text = await openComposer(s);
  text.value = 'Hold the merge';
  dispatch(text, 'input');
  s.key('Enter', { metaKey: true }, text);
  s.calls.at(-1).resolve(reply(400, { error: 'A steer note is one line.' }));
  await settle();
  assert.equal(text.value, 'Hold the merge');
  assert.equal(s.$('seat-sheet-note-result').textContent, 'Not sent · A steer note is one line.');
  assert.equal(s.$('seat-sheet-note-send').textContent, 'Retry');
  s.$('seat-sheet-note-send').click();
  assert.deepEqual(s.calls.at(-1).body, { text: 'Hold the merge' });
  s.calls.at(-1).resolve(reply(201, { note: { id: 'steer-2', agent: 'scout', text: 'Hold the merge', state: 'queued' } }));
  await settle();
  assert.equal(text.value, '');
});

test('an empty note is not sent', async (t) => {
  const s = setup(t);
  const text = await openComposer(s);
  const before = s.calls.length;
  text.value = ' \n ';
  s.$('seat-sheet-note-send').click();
  assert.equal(s.calls.length, before);
  assert.equal(s.$('seat-sheet-note-result').textContent, 'Write the note first.');
});

test('a send that may have landed keeps the draft, says it is not sure, and shows the queue', async (t) => {
  const s = setup(t);
  const text = await openComposer(s);
  // The same words were already queued earlier: that is not proof this send landed.
  text.value = 'Rebase on main';
  dispatch(text, 'input');
  s.$('seat-sheet-note-send').click();
  s.calls.at(-1).reject(new TypeError('network'));
  await settle();
  assert.equal(s.$('seat-sheet-note-result').textContent, 'Not sure it arrived. Check the notes below: retrying may queue it twice.');
  assert.equal(s.$('seat-sheet-note-send').textContent, 'Retry');
  assert.equal(text.value, 'Rebase on main');
  assert.equal(s.calls.at(-1).url, '/api/steer', 'reads the queue so Warren can check');
  s.calls.at(-1).resolve(reply(200, queueView([{ id: 'steer-4', agent: 'scout', text: 'Rebase on main', state: 'queued', queuedAt: ago(30_000) }])));
  await settle();
  assert.equal(s.$('seat-sheet-note-said').textContent, 'Rebase on main');
  assert.equal(text.value, 'Rebase on main', 'a matching note does not clear the draft');
  assert.equal(s.$('seat-sheet-note-result').textContent, 'Not sure it arrived. Check the notes below: retrying may queue it twice.');
  // A 5xx may come after the queue saved the note: not sure either, never "Not sent".
  s.$('seat-sheet-note-send').click();
  s.calls.at(-1).resolve(reply(500, { error: 'steer store is unreadable' }));
  await settle();
  assert.match(s.$('seat-sheet-note-result').textContent, /^Not sure it arrived/);
});

test('a steer queue that does not answer keeps the composer closed to typing', async (t) => {
  const s = setup(t);
  s.openOn();
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  s.calls.at(-1).resolve(reply(500, null));
  await settle();
  s.button('steer').click();
  await settle();
  const text = s.$('seat-sheet-note-text');
  assert.equal(text.disabled, true);
  assert.equal(s.$('seat-sheet-notes-empty').textContent, 'The steer queue did not answer. Notes can be left once it does.');
  assert.equal(s.$('seat-sheet-note-send').getAttribute('aria-disabled'), 'true');
  const before = s.calls.filter((c) => c.init.method === 'POST').length;
  s.key('Enter', { ctrlKey: true }, text);
  assert.equal(s.calls.filter((c) => c.init.method === 'POST').length, before);
  // Opening the composer asked again; when the queue answers, typing opens up.
  s.calls.at(-1).resolve(reply(200, queueView()));
  await settle();
  assert.equal(text.disabled, false);
});

test('switching seats mid-send drops the old answer from view but keeps it for that seat', async (t) => {
  const s = setup(t);
  const text = await openComposer(s);
  text.value = 'Scout, stop and read #12';
  dispatch(text, 'input');
  s.$('seat-sheet-note-send').click();
  const post = s.calls.at(-1);
  const architect = s.doc.createElement('button');
  architect.dataset.seat = 'architect';
  s.doc.body.append(architect);
  architect.focus();
  s.sheet.scene({ snapshot: snap([seat(), seat({ id: 'architect', name: 'Architect', actions: [{ id: 'steer', seatId: 'architect' }] })]), seq: 2 });
  s.sheet.open('architect', { el: architect });
  assert.equal(s.$('seat-sheet-title').textContent, 'Architect');
  assert.equal(text.value, '', 'the other seat has its own draft');
  post.resolve(reply(201, { note: { id: 'steer-3', agent: 'scout', text: 'Scout, stop and read #12', state: 'queued' } }));
  await settle();
  s.timers.flush();
  assert.equal(s.$('seat-sheet-live').textContent, '', 'nothing is announced for the wrong seat');
  assert.doesNotMatch(s.sheet.root.textContent, /Scout, stop and read/);
  assert.equal(s.doc.activeElement, s.$('seat-sheet-title'));
  // Back on Scout, the outcome is there.
  s.sheet.open('scout', { el: s.figure });
  assert.match(s.sheet.root.textContent, /Scout, stop and read #12/);
});

test('a superseded queue read is discarded', async (t) => {
  const s = setup(t);
  s.openOn();
  s.sheet.scene({ snapshot: snap([seat(), seat({ id: 'architect', name: 'Architect', actions: [{ id: 'steer', seatId: 'architect' }] })]), seq: 1 });
  const oldRead = s.calls.at(-1);
  s.sheet.open('architect', {});
  oldRead.resolve(reply(200, queueView([{ id: 'n1', agent: 'scout', text: 'old', state: 'queued' }])));
  await settle();
  assert.doesNotMatch(s.sheet.root.textContent, /old/);
});

test('proof reads the proof list once and joins on the exact task id; a retarget drops the answer', async (t) => {
  const s = setup(t);
  s.openOn();
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  s.calls.at(-1).resolve(reply(200, queueView()));
  await settle();
  s.key('4');
  assert.equal(s.calls.at(-1).url, '/api/proof');
  assert.equal(s.$('seat-sheet-proof-value').textContent, 'Reading…');
  const first = s.calls.at(-1);
  // The task under the proof action changes before the answer: the answer is dropped.
  s.sheet.scene({ snapshot: snap([seat({ actions: seat().actions.map((a) => (a.id === 'proof' ? { ...a, taskId: 'task-8' } : a)) })]), seq: 2 });
  first.resolve(reply(200, { tasks: [{ id: 'task-7', title: 'x', proven: true, kind: 'pr', evidence: 'PR #214' }] }));
  await settle();
  assert.equal(s.$('seat-sheet-proof').hidden, true);
  s.key('4');
  s.calls.at(-1).resolve(reply(200, { tasks: [{ id: 'task-7', title: 'x', proven: true, kind: 'pr', evidence: 'PR #214' }, { id: 'task-8', title: 'x', proven: true, kind: 'pr', evidence: 'PR #215' }] }));
  await settle();
  assert.equal(s.$('seat-sheet-proof-value').textContent, 'proven: PR #215');
  assert.equal(s.button('proof').getAttribute('aria-expanded'), 'true');
});

test('last run opens the ACP session when it is attributable', (t) => {
  const s = setup(t);
  s.openOn();
  s.sheet.scene({ snapshot: snap([seat({ lastRun: { id: 'acp-1', state: 'ended', createdAt: ago(300_000) }, actions: [{ id: 'last-run', target: { region: 'acp', href: '#/acp/acp-1' } }] })]), seq: 1 });
  assert.equal(s.sheet.root.querySelectorAll('dd')[1].textContent, 'ended · started 5 min ago');
  s.key('5');
  assert.equal(s.navigations.at(-1).to, '#/acp/acp-1');
  s.timers.flush();
  assert.equal(s.win.location.hash, '#/', 'asked for, never written by the sheet');
});

test('anchored beside the figure on desktop, a bottom sheet at 720 px and below', (t) => {
  const s = setup(t);
  s.openOn();
  assert.equal(s.sheet.root.dataset.layout, 'anchored');
  assert.equal(s.sheet.root.style.getPropertyValue('left'), '272px');
  assert.equal(s.sheet.root.style.getPropertyValue('top'), '300px');
  s.figure.rect = { left: 1100, top: 800, width: 60, height: 90 };
  s.win.listeners.find(([type]) => type === 'resize')[1]();
  assert.equal(s.sheet.root.style.getPropertyValue('left'), '708px', 'flips to the left when the right has no room');
  assert.equal(s.sheet.root.style.getPropertyValue('top'), '468px', 'above the figure row when it fits (800 - 12 - 320), clear of neighbouring name plates');
  const phone = setup(t, { width: 390 });
  phone.openOn();
  assert.equal(phone.sheet.root.dataset.layout, 'bottom');
});

test('a click outside closes without stealing focus; navigation closes it', (t) => {
  const s = setup(t);
  s.openOn();
  const other = s.doc.createElement('button');
  s.doc.body.append(other);
  other.focus();
  dispatch(other, 'pointerdown');
  assert.equal(s.sheet.root.hidden, true);
  assert.equal(s.doc.activeElement, other);
  s.openOn();
  s.sheet.navigate();
  assert.equal(s.sheet.root.hidden, true);
});

test('mount wires agent:focus, scene:update and room:navigate on the wave bus', (t) => {
  const { doc, win } = makeDom();
  const saved = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch };
  Object.assign(globalThis, { document: doc, window: win, fetch: () => new Promise(() => {}) });
  t.after(() => { Object.assign(globalThis, saved); doc.getElementById('seat-sheet')?.remove(); });
  const bus = createBus();
  const refreshes = [];
  bus.on('scene:refresh', () => refreshes.push(1));
  mountSeat({ bus, scene: { latest: () => ({ snapshot: snap([seat({ actions: [] })]), seq: 1 }) } });
  mountSeat({ bus });
  assert.equal(doc.documentElement.querySelectorAll('.seat-sheet').length, 1, 'mounts once');
  bus.emit('agent:focus', { seat: 'scout' });
  const root = doc.getElementById('seat-sheet');
  assert.equal(root.hidden, false);
  assert.equal(root.querySelector('.seat-sheet-word').textContent, 'Working');
  assert.equal(refreshes.length, 0);
  bus.emit('scene:update', { snapshot: snap([seat({ activity: 'idle', actions: [] })]), seq: 2 });
  assert.equal(root.querySelector('.seat-sheet-word').textContent, 'Idle');
  bus.emit('room:navigate', { from: '#/', to: '#/inbox', via: 'stage' });
  assert.equal(root.hidden, false, 'a request dismisses nothing until a move is committed');
  bus.emit('room:navigate', { from: '#/', to: '#/inbox' });
  assert.equal(root.hidden, true, 'a committed move (no via) closes the sheet');
  bus.emit('agent:focus', { seat: '../../etc' });
  assert.equal(root.hidden, true, 'a malformed seat id opens nothing');
});

test('announcements are throttled, joined inside one window, and dropped on a seat switch', async (t) => {
  assert.ok(ANNOUNCE_MS >= 1500);
  const s = setup(t);
  const text = await openComposer(s);
  text.value = 'one';
  dispatch(text, 'input');
  s.$('seat-sheet-note-send').click();
  s.calls.at(-1).resolve(reply(400, { error: 'A steer note is one line.' }));
  await settle();
  s.$('seat-sheet-note-send').click();
  s.calls.at(-1).resolve(reply(201, { note: { id: 'steer-5', agent: 'scout', text: 'one', state: 'queued' } }));
  await settle();
  const pending = [...s.timers.pending.values()].filter((x) => !x.every && x.ms !== 240 && x.ms !== LOADING_MS);
  assert.equal(pending.length, 1, 'one region update for the whole window');
  s.timers.flush();
  assert.equal(s.$('seat-sheet-live').textContent, 'Note for Scout: Not sent · A steer note is one line. Note for Scout: Waiting for Scout.');
  // A pickup seen by a later read is spoken, as the agent-card composer does.
  [...s.timers.pending.values()].find((x) => x.every).fn();
  s.calls.at(-1).resolve(reply(200, queueView([{ id: 'steer-5', agent: 'scout', text: 'one', state: 'picked-up', pickedUpAt: ago(0) }])));
  await settle();
  s.timers.flush();
  assert.equal(s.$('seat-sheet-live').textContent, 'Scout picked up your note.');
  // An outcome still waiting for its window is dropped when the sheet moves to another seat.
  s.button('steer').click();
  text.value = 'two';
  dispatch(text, 'input');
  s.$('seat-sheet-note-send').click();
  s.calls.at(-1).resolve(reply(400, { error: 'A steer note is one line.' }));
  await settle();
  s.sheet.scene({ snapshot: snap([seat(), seat({ id: 'architect', name: 'Architect', actions: [] })]), seq: 9 });
  s.sheet.open('architect', {});
  s.timers.flush();
  assert.equal(s.$('seat-sheet-live').textContent, '');
});

test('a send for one seat does not block another seat’s notes', async (t) => {
  const s = setup(t);
  const text = await openComposer(s);
  text.value = 'for scout';
  dispatch(text, 'input');
  s.$('seat-sheet-note-send').click();
  const post = s.calls.at(-1);
  s.sheet.scene({ snapshot: snap([seat(), seat({ id: 'architect', name: 'Architect', actions: [{ id: 'steer', seatId: 'architect' }] })]), seq: 2 });
  s.sheet.open('architect', {});
  const read = s.calls.at(-1);
  assert.equal(read.url, '/api/steer');
  read.resolve(reply(200, { ...queueView(), seats: [{ id: 'scout', notes: [] }, { id: 'architect', notes: [{ id: 'n7', agent: 'architect', text: 'hello architect', state: 'queued' }] }] }));
  await settle();
  s.button('steer').click();
  await settle();
  assert.equal(s.$('seat-sheet-note-said').textContent, 'hello architect');
  post.resolve(reply(201, { note: { id: 'steer-6', agent: 'scout', text: 'for scout', state: 'queued' } }));
  await settle();
});

test('a focus event with only a rect never adopts an unrelated focused control', (t) => {
  const s = setup(t);
  const toolbar = s.doc.createElement('button');
  toolbar.rect = { left: 1000, top: 10, width: 40, height: 40 };
  s.doc.body.append(toolbar);
  toolbar.focus();
  s.sheet.open('scout', { rect: { left: 200, top: 300, width: 60, height: 90 } });
  assert.equal(s.sheet.root.style.getPropertyValue('left'), '272px', 'anchored to the given rect');
  s.key('Escape');
  assert.equal(s.doc.activeElement, s.figure, 'Esc lands on the seat’s own figure, found by data-seat');
});

test('Answer its ask opens the room’s one inbox when it is there, and the Deck in a new tab', (t) => {
  const s = setup(t);
  const opener = s.doc.createElement('button');
  opener.id = 'lane9-open';
  let opened = 0;
  opener.addEventListener('click', () => { opened += 1; });
  s.doc.body.append(opener);
  s.openOn();
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  s.key('3');
  assert.equal(opened, 1);
  assert.equal(s.sheet.root.hidden, true);
  assert.equal(s.navigations.length, 0);
  const tabs = [];
  s.win.open = (...a) => tabs.push(a);
  s.openOn();
  s.sheet.scene({ snapshot: snap([seat({ actions: [{ id: 'inbox-ask', target: { region: 'inbox', href: 'http://127.0.0.1:7777/#asks' } }] })]), seq: 2 });
  assert.equal(s.button('inbox-ask').getAttribute('aria-label'), 'Answer its ask, opens the Deck in a new tab');
  s.key('3');
  assert.deepEqual(tabs, [['http://127.0.0.1:7777/#asks', '_blank', 'noopener,noreferrer']]);
});

test('on a phone the sheet sits above the keyboard and fits what is visible', (t) => {
  const s = setup(t, { width: 390 });
  s.win.innerHeight = 844;
  s.win.visualViewport = { height: 330, offsetTop: 0 };
  s.openOn();
  assert.equal(s.sheet.root.dataset.layout, 'bottom');
  assert.equal(s.sheet.root.style.getPropertyValue('--seat-sheet-lift'), '514px');
  assert.equal(s.sheet.root.style.getPropertyValue('--seat-sheet-room'), '306px');
});

test('portraits come from the figures module for registry seats only, and its absence keeps initials', async () => {
  assert.equal(FIGURES_URL, '/ui/wave/figures/figures.js');
  const asked = [];
  const mod = { seats: [{ id: 'scout' }], portrait: (id, opts) => { asked.push([id, opts]); return { nodeType: 1, id }; } };
  const kit = figurePortraits(async () => mod);
  assert.equal(kit.portrait('scout'), null, 'nothing before the module arrives');
  assert.equal(await kit.ready, true);
  assert.deepEqual(kit.portrait('scout'), { nodeType: 1, id: 'scout' });
  assert.equal(kit.portrait('stranger'), null, 'a seat outside the registry keeps the initials disc');
  assert.deepEqual(asked, [['scout', { size: 48 }]]);
  const missing = figurePortraits(() => Promise.reject(new Error('404')));
  assert.equal(await missing.ready, false);
  assert.equal(missing.portrait('scout'), null);
  const thrown = figurePortraits(() => { throw new Error('sync'); });
  assert.equal(await thrown.ready, false);
  assert.equal(await figurePortraits(async () => ({ portrait: 'no' })).ready, false, 'a module without the contract is ignored');
});

test('a portrait source that arrives after opening redraws the face without moving focus', async (t) => {
  const { doc, win } = makeDom();
  const saved = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch };
  Object.assign(globalThis, { document: doc, window: win, fetch: () => new Promise(() => {}) });
  t.after(() => { Object.assign(globalThis, saved); doc.getElementById('seat-sheet')?.remove(); });
  let arrive;
  const art = doc.createElement('span');
  art.className = 'figure-art';
  const bus = createBus();
  mountSeat({ bus, scene: { latest: () => ({ snapshot: snap([seat({ actions: [] })]), seq: 1 }) } },
    { loadFigures: () => new Promise((resolve) => { arrive = resolve; }) });
  bus.emit('agent:focus', { seat: 'scout' });
  const root = doc.getElementById('seat-sheet');
  const face = root.querySelector('.seat-sheet-face');
  assert.equal(face.dataset.kind, 'initials');
  const held = doc.activeElement;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof arrive, 'function', 'the figures module was asked for');
  arrive({ seats: [{ id: 'scout' }], portrait: () => art });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(face.dataset.kind, 'figure');
  assert.ok(face.querySelector('.figure-art') === art, 'the figures portrait is in the face');
  assert.ok(doc.activeElement === held, 'the redraw keeps focus where it was');
});

test('a late portrait redraws only the face: a focused evidence link survives an age boundary', (t) => {
  const { doc, win } = makeDom();
  win.innerWidth = 1280;
  const timers = fakeTimers();
  const { fetcher } = fakeFetch();
  let clock = NOW;
  let art = null;
  const sheet = createSeatSheet({ doc, win, fetcher, timers, now: () => clock, portrait: () => art, displayName: () => null });
  t.after(() => sheet.destroy());
  sheet.scene({ snapshot: snap(), seq: 1 });
  sheet.open('scout', { rect: { left: 200, top: 300, width: 60, height: 90 } });
  const face = sheet.root.querySelector('.seat-sheet-face');
  assert.equal(face.dataset.kind, 'initials');
  const link = sheet.root.querySelector('.seat-sheet-ev-link');
  const age = link.closest('.seat-sheet-ev').querySelector('.seat-sheet-ev-age').textContent;
  link.focus();
  clock = NOW + 10 * 60_000; // every row's age now reads differently
  art = doc.createElement('span');
  sheet.repaint();
  assert.equal(face.dataset.kind, 'figure');
  assert.ok(face.querySelector('span') === art, 'the figures portrait is in the face');
  assert.ok(doc.activeElement === link, 'the focused link is the same node');
  assert.ok(sheet.root.querySelector('.seat-sheet-ev-link') === link, 'the evidence list was not rebuilt');
  assert.equal(link.closest('.seat-sheet-ev').querySelector('.seat-sheet-ev-age').textContent, age, 'ages wait for the next scene update');
});

// ---- review checklist (Dec 5, 6 PM) ------------------------------------------------------------------
test('checklist 8: with no scene answer the sheet settles into Unknown within about 3 s, and reads are bounded', (t) => {
  assert.ok(LOADING_MS <= 3_000 && READ_TIMEOUT_MS <= 3_000 && NOTE_TIMEOUT_MS <= 5_000);
  const s = setup(t);
  s.openOn();
  assert.equal(s.sheet.root.dataset.state, 'loading');
  assert.equal(s.refreshes.length, 1, 'asks the scene once');
  const wait = [...s.timers.pending.values()].find((x) => x.ms === LOADING_MS);
  assert.ok(wait, 'a settle timer is armed');
  wait.fn();
  assert.equal(s.sheet.root.dataset.state, 'unknown');
  assert.equal(s.$('seat-sheet-about').textContent, 'The room read did not answer.');
  assert.equal(s.sheet.root.querySelectorAll('.seat-sheet-act').length, 0, 'no actions without a reading');
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  assert.equal(s.sheet.root.dataset.state, 'ready', 'a later reading replaces Unknown');
  // A reading that lands first is never overwritten by the settle timer.
  s.sheet.close(false);
  const fresh = setup(t);
  fresh.openOn();
  fresh.sheet.scene({ snapshot: snap(), seq: 1 });
  fresh.timers.flush();
  assert.equal(fresh.sheet.root.dataset.state, 'ready');
});

test('checklist 11: the sheet only asks; a handled request closes the sheet and the entrance, an unhandled one leaves both', (t) => {
  for (const handled of [true, false]) {
    const s = setup(t, { handle: handled });
    let open = true;
    s.doc.documentElement.classList = { contains: (name) => name === 'tableau-open' && open };
    const exit = s.doc.createElement('button');
    exit.id = 'tableau-enter';
    exit.addEventListener('click', () => { open = false; });
    s.doc.body.append(exit);
    s.openOn();
    s.sheet.scene({ snapshot: snap(), seq: 1 });
    s.key('2');
    assert.deepEqual(s.navigations, [{ from: '#/', to: '#/threads/room-1', via: 'seat-sheet' }]);
    s.timers.flush();
    assert.equal(s.win.location.hash, '#/', 'no write to the hash, ever: the crossing owns the move');
    assert.equal(s.sheet.root.hidden, handled, handled ? 'a handled request closes the sheet' : 'an unhandled request keeps the sheet');
    assert.equal(open, !handled, handled ? 'and steps out of the entrance' : 'and the entrance');
    const status = s.$('seat-sheet-nav-status');
    assert.equal(status.hidden, handled);
    if (!handled) {
      assert.equal(status.textContent, 'Can’t open that from here yet.');
      assert.equal(s.$('seat-sheet-live').textContent, 'Can’t open that from here yet.', 'and says so in the live region');
    }
  }
});

test('checklist 12: work mode never polls the steer queue, and returning to place re-reads it', async (t) => {
  const s = setup(t);
  const root = s.doc.documentElement;
  root.dataset.roomMode = 'place';
  const text = await openComposer(s);
  text.value = 'one';
  dispatch(text, 'input');
  s.$('seat-sheet-note-send').click();
  s.calls.at(-1).resolve(reply(201, { note: { id: 'steer-5', agent: 'scout', text: 'one', state: 'queued' } }));
  await settle();
  const polls = () => [...s.timers.pending.values()].filter((x) => x.every);
  assert.equal(polls().length, 1, 'a queued note is re-read in place');
  root.dataset.roomMode = 'work';
  s.sheet.mode('work');
  assert.equal(polls().length, 0, 'entering work stops the poll');
  const before = s.calls.length;
  s.sheet.scene({ snapshot: snap(), seq: 2 });
  await settle();
  assert.equal(polls().length, 0, 'a render in work does not restart it');
  root.dataset.roomMode = 'place';
  s.sheet.mode('place');
  assert.equal(s.calls.length, before + 1, 'returning to place re-reads the queue once');
  assert.equal(s.calls.at(-1).url, '/api/steer');
  s.calls.at(-1).resolve(reply(200, queueView([{ id: 'steer-5', agent: 'scout', text: 'one', state: 'queued' }])));
  await settle();
  assert.equal(polls().length, 1, 'and the poll resumes in place');
});

test('checklist 9: figures.js is asked for only when the boot list mounts the figures lane', async () => {
  assert.equal(BOOT_URL, '/ui/wave/boot.js');
  const asked = [];
  const importer = (lanes) => async (url) => { asked.push(url); return url === BOOT_URL ? { default: lanes } : { seats: [], portrait: () => null }; };
  assert.equal(await loadFiguresIfMounted(importer([{ dir: 'scene' }, { dir: 'seat' }])), null);
  assert.deepEqual(asked, [BOOT_URL], 'no request for a lane that is not there, so no 404 in the console');
  asked.length = 0;
  const mod = await loadFiguresIfMounted(importer([{ dir: 'figures' }, { dir: 'seat' }]));
  assert.deepEqual(asked, [BOOT_URL, FIGURES_URL]);
  assert.equal(typeof mod.portrait, 'function');
  assert.equal(await loadFiguresIfMounted(async () => ({})), null, 'a boot module without a list mounts nothing');
});

test('checklist 8: a reopen after our own timeout reads again; an error the scene lane reported stands', (t) => {
  const s = setup(t);
  s.openOn();
  [...s.timers.pending.values()].find((x) => x.ms === LOADING_MS).fn();
  assert.equal(s.sheet.root.dataset.state, 'unknown');
  s.sheet.close(false);
  s.openOn();
  assert.equal(s.sheet.root.dataset.state, 'loading', 'a new opening tries again');
  assert.equal(s.refreshes.length, 2, 'and asks the scene again');
  s.sheet.scene({ snapshot: null, error: 'Could not read the room scene.', seq: 1 });
  assert.equal(s.sheet.root.dataset.state, 'unknown');
  s.sheet.close(false);
  s.openOn();
  assert.equal(s.sheet.root.dataset.state, 'unknown', 'the scene lane said it failed; that is not hidden behind loading');
});

// ---- critic round 4 (checklist pass) -------------------------------------------------------------------
test('the stage figure: its plain { x, y } rect anchors the sheet, and a move steps out of the entrance', (t) => {
  const s = setup(t, { handle: true });
  let open = true;
  s.doc.documentElement.classList = { contains: (name) => name === 'tableau-open' && open };
  const exit = s.doc.createElement('button');
  exit.id = 'tableau-enter';
  let exits = 0;
  exit.addEventListener('click', () => { exits += 1; open = false; });
  s.doc.body.append(exit);
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  s.sheet.open('scout', { seat: 'scout', rect: { x: 200, y: 300, width: 60, height: 90 } });
  assert.equal(s.sheet.root.dataset.layout, 'anchored', 'the stage rect is used, not dropped to the bottom sheet');
  assert.equal(s.sheet.root.style.getPropertyValue('left'), '272px');
  s.key('2');
  assert.equal(s.navigations.at(-1).to, '#/threads/room-1');
  assert.equal(exits, 1, 'the entrance is left by its own exit, so the thread is not hidden behind it');
  s.sheet.open('scout', { rect: { x: 200, y: 300, width: 60, height: 90 } });
  s.key('2');
  assert.equal(exits, 1, 'no exit click once the entrance is gone');
});

test('evidence Open for a room route asks the navigation owner; an outside page opens in a new tab', (t) => {
  const s = setup(t, { handle: true });
  s.openOn();
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  const links = s.sheet.root.querySelectorAll('.seat-sheet-ev-link');
  const room = links.find((link) => link.getAttribute('href') === '#/threads/room-1');
  const outside = links.find((link) => link.getAttribute('href').startsWith('https://'));
  assert.equal(outside.getAttribute('target'), '_blank');
  const click = dispatch(room, 'click', { button: 0 });
  assert.equal(click.defaultPrevented, true, 'the hash is not changed by the link itself');
  assert.deepEqual(s.navigations.at(-1), { from: '#/', to: '#/threads/room-1', via: 'seat-sheet' });
  assert.equal(s.sheet.root.hidden, true);
});

test('checklist 12: a background queue read in flight when work begins is dropped, and none starts in work', async (t) => {
  const s = setup(t);
  const root = s.doc.documentElement;
  root.dataset.roomMode = 'place';
  await openComposer(s);
  const before = s.calls.length;
  s.sheet.scene({ snapshot: snap(), seq: 2 }); // composer open: a background re-read
  assert.equal(s.calls.length, before + 1);
  const inFlight = s.calls.at(-1);
  root.dataset.roomMode = 'work';
  s.sheet.mode('work');
  inFlight.resolve(reply(200, queueView([{ id: 'steer-9', agent: 'scout', text: 'late', state: 'picked-up' }])));
  await settle();
  assert.equal(s.sheet.root.querySelectorAll('.seat-sheet-note').length, 0, 'the late answer is not applied in work');
  s.sheet.scene({ snapshot: snap(), seq: 3 });
  assert.equal(s.calls.length, before + 1, 'no background read starts in work');
});

test('critic round 5: Answer its ask steps out of the entrance before the inbox modal opens', (t) => {
  const s = setup(t);
  let open = true;
  s.doc.documentElement.classList = { contains: (name) => name === 'tableau-open' && open };
  const order = [];
  const exit = s.doc.createElement('button');
  exit.id = 'tableau-enter';
  exit.addEventListener('click', () => { order.push('exit'); open = false; });
  const opener = s.doc.createElement('button');
  opener.id = 'lane9-open';
  opener.addEventListener('click', () => order.push(open ? 'inbox behind the entrance' : 'inbox'));
  s.doc.body.append(exit, opener);
  s.openOn();
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  s.key('3');
  assert.deepEqual(order, ['exit', 'inbox']);
});

test('critic round 5: a background queue read in flight is aborted on the way into work', async (t) => {
  const s = setup(t);
  const root = s.doc.documentElement;
  root.dataset.roomMode = 'place';
  await openComposer(s);
  s.sheet.scene({ snapshot: snap(), seq: 2 }); // composer open: a background re-read
  const inFlight = s.calls.at(-1);
  assert.ok(inFlight.init.signal && !inFlight.init.signal.aborted);
  root.dataset.roomMode = 'work';
  s.sheet.mode('work');
  assert.equal(inFlight.init.signal.aborted, true, 'the request itself stops, not only its answer');
});

test('critic round 5: a sheet taller than the room above the figure row scrolls there instead of covering the row', (t) => {
  const s = setup(t);
  s.figure.rect = { left: 200, top: 700, width: 60, height: 90 };
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  s.sheet.root.rect = { left: 0, top: 0, width: 380, height: 640, right: 380, bottom: 640 }; // natural height
  s.sheet.open('scout', { seat: 'scout', el: s.figure });
  assert.equal(s.sheet.root.style.getPropertyValue('--seat-sheet-above'), '672px', 'capped to 700 - 12 - 16');
  s.sheet.root.rect = { left: 0, top: 0, width: 380, height: 672, right: 380, bottom: 672 }; // capped by the CSS
  s.win.listeners.find(([type]) => type === 'resize')[1]();
  assert.equal(s.sheet.root.style.getPropertyValue('top'), '16px', 'foot above the figure head (700 - 12 - 672)');
  s.figure.rect = { left: 200, top: 200, width: 60, height: 90 };
  s.win.listeners.find(([type]) => type === 'resize')[1]();
  assert.equal(s.sheet.root.style.getPropertyValue('--seat-sheet-above'), '', 'too little room above: level with the figure');
});

test('a failed or unsure send brings its outcome into view inside the sheet', async (t) => {
  const s = setup(t);
  const text = await openComposer(s);
  const seen = [];
  s.$('seat-sheet-note-result').scrollIntoView = (options) => seen.push(options);
  text.value = 'Hold the merge.';
  dispatch(text, 'input');
  s.key('Enter', { ctrlKey: true }, text);
  s.calls.at(-1).resolve(reply(400, { error: 'A steer note is one line.' }));
  await settle();
  assert.deepEqual(seen, [{ block: 'nearest', inline: 'nearest' }]);
});

test('critic round 6: closing or switching seats ends a background read even without AbortSignal.any', async (t) => {
  const any = AbortSignal.any;
  AbortSignal.any = undefined;
  t.after(() => { AbortSignal.any = any; });
  const s = setup(t);
  s.doc.documentElement.dataset.roomMode = 'place';
  await openComposer(s);
  s.sheet.scene({ snapshot: snap(), seq: 2 }); // composer open: a background re-read
  const first = s.calls.at(-1);
  s.key('Escape');
  assert.equal(first.init.signal.aborted, true, 'closing ends it');
  s.openOn();
  s.calls.at(-1)?.resolve(reply(200, queueView()));
  await settle();
  if (s.button('steer').getAttribute('aria-expanded') !== 'true') s.button('steer').click(); // the composer may still be open for this seat
  await settle();
  s.calls.at(-1)?.resolve(reply(200, queueView()));
  await settle();
  const before = s.calls.length;
  s.sheet.scene({ snapshot: snap(), seq: 3 });
  assert.equal(s.calls.length, before + 1, 'a background re-read started');
  const second = s.calls.at(-1);
  s.sheet.open('scribe', { rect: s.figure.rect }); // another seat: a new opening
  assert.equal(second.init.signal.aborted, true, 'switching seats ends it');
});

test('verdict M1: the "can’t open" line belongs to the last action and the current seat only', (t) => {
  const s = setup(t);
  s.openOn();
  s.sheet.scene({ snapshot: snap([seat(), seat({ id: 'scribe', name: 'Scribe' })]), seq: 1 });
  s.key('2');
  assert.equal(s.$('seat-sheet-nav-status').hidden, false);
  s.key('4'); // proof: another action
  assert.equal(s.$('seat-sheet-nav-status').hidden, true);
  s.key('2');
  assert.equal(s.$('seat-sheet-nav-status').hidden, false);
  s.sheet.open('scribe', { rect: s.figure.rect }); // another seat
  assert.equal(s.$('seat-sheet-nav-status').hidden, true);
});

test('critic 13: a cleared "can’t open" line is not announced later, and it is brought into view without moving focus', (t) => {
  const s = setup(t);
  s.openOn();
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  const seen = [];
  s.$('seat-sheet-nav-status').scrollIntoView = (options) => seen.push(options);
  const focused = s.doc.activeElement;
  s.key('2');
  assert.deepEqual(seen, [{ block: 'nearest', inline: 'nearest' }]);
  assert.equal(s.doc.activeElement, focused, 'focus stays where it was');
  s.key('4'); // the next action, before the announcement timer fires
  s.timers.flush();
  assert.equal(s.$('seat-sheet-live').textContent.includes('from here yet'), false, 'the stale line is never said');
  s.key('2');
  s.timers.flush();
  assert.equal(s.$('seat-sheet-live').textContent.includes('from here yet'), true);
  s.key('4'); // already said: the next action takes it out of the live region too
  assert.equal(s.$('seat-sheet-live').textContent.includes('from here yet'), false);
});

test('critic 14: clearing the "can’t open" line leaves other announcements alone, and is never rewritten', (t) => {
  const s = setup(t);
  s.openOn();
  s.sheet.scene({ snapshot: snap(), seq: 1 });
  s.timers.flush();
  const live = s.$('seat-sheet-live');
  live.textContent = 'Architect picked up your note.'; // said earlier
  s.key('2');
  s.key('4'); // before the timer: the queue empties
  s.timers.flush();
  assert.equal(live.textContent, 'Architect picked up your note.', 'an empty batch writes nothing');
  live.textContent = 'Architect picked up your note. Can’t open that from here yet.'; // said together
  s.key('4');
  assert.equal(live.textContent, '', 'emptied, not rewritten, so the pickup is not said twice');
});
