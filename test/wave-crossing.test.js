import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';
import http from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';
import waveUi from '../src/api/extra/wave-ui.js';
import { createBus } from '../src/ui/wave/core/bus.js';
import mount, { DOOR_SHUT } from '../src/ui/wave/crossing/index.js';
import { DOOR_SHUT as LEGACY_DOOR_SHUT } from '../src/ui/door-shut.js';
import { BLOCKING, isCrossingKey } from '../src/ui/wave/crossing/keys.js';
import { createSound, mayPlay, SOUNDS, INPUT_WINDOW_MS } from '../src/ui/wave/crossing/sound.js';
import { CROSSING_MS, createVeil, crossingMs, isWorkHash, kindFor } from '../src/ui/wave/crossing/transitions.js';

const DIR = new URL('../src/ui/wave/crossing/', import.meta.url);
const CSS = readFileSync(new URL('index.css', DIR), 'utf8');

// A small fake DOM: only what the crossing touches.
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parent = null;
    this.attrs = new Map();
    this.dataset = {};
    this.listeners = {};
    this.hidden = false;
    this.inert = false;
    this.title = '';
    this.textContent = '';
    this.animations = [];
    const props = new Map();
    this.style = { props, setProperty: (k, v) => props.set(k, v), removeProperty: (k) => props.delete(k) };
    const classes = new Set();
    this.classList = { contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c) };
  }
  set className(value) { for (const c of value.split(' ')) this.classList.add(c); }
  append(...nodes) {
    for (const node of nodes) {
      if (typeof node === 'string') { this.textContent += node; continue; }
      node.parent = this;
      this.children.push(node);
    }
  }
  before(node) {
    const list = this.parent.children;
    node.parent = this.parent;
    list.splice(list.indexOf(this), 0, node);
  }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
  get parentNode() { return this.parent; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  removeAttribute(k) { this.attrs.delete(k); }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  click() { for (const fn of this.listeners.click ?? []) fn({ isTrusted: true }); }
  querySelector(sel) { return this.children.find((c) => c.tagName === sel.toUpperCase()) ?? null; }
  focus() { this.focused = true; }
  animate(frames, opts) {
    let finish;
    const animation = { frames, opts, cancelled: false, finished: new Promise((r) => { finish = r; }) };
    animation.cancel = () => { animation.cancelled = true; finish(); };
    animation.end = () => finish();
    this.animations.push(animation);
    return animation;
  }
  closest(sel) {
    if (sel === '[hidden]') for (let node = this; node; node = node.parent) if (node.hidden) return node;
    return null;
  }
}

class FakeAudio {
  static made = 0;
  static started = [];
  constructor() { FakeAudio.made += 1; this.state = 'running'; this.destination = {}; }
  createGain() { return { gain: { value: 1 }, connect: (n) => n }; }
  createBufferSource() {
    const source = { connect: (n) => n, start: () => FakeAudio.started.push(source), stop: () => { source.stopped = true; } };
    return source;
  }
  async decodeAudioData(bytes) { return { bytes }; }
  async resume() { this.state = 'running'; }
  async suspend() { this.state = 'suspended'; }
}

function env({ hash = '#/', entrance = false, dialog = false, vt = false } = {}) {
  // View transitions whose update callbacks the test runs later, as the browser does.
  const transitions = [];
  const html = new El('html');
  if (entrance) html.classList.add('tableau-open');
  const body = new El('body');
  const top = new El('div');
  const brand = new El('a');
  const light = new El('p');
  const strip = new El('nav');
  strip.append(new El('strong'));
  top.append(brand, light);
  const main = new El('main');
  // The router's views. Home shows; the rest wait for data in the real app.
  const VIEW_IDS = ['#view-home', '#view-room-inbox', '#view-agent', '#view-thread', '#view-acp'];
  const views = Object.fromEntries(VIEW_IDS.map((id) => [id, new El('section')]));
  for (const id of VIEW_IDS.slice(1)) views[id].hidden = true;
  const parts = { '#thread-head': new El('div'), '#profile': new El('div') };
  views['#view-thread'].append(parts['#thread-head']);
  views['#view-agent'].append(parts['#profile']);
  const transcript = new El('div');
  // The entrance: shown at load when `entrance`, otherwise already left (tableau.js hid it).
  const tableau = new El('div');
  tableau.hidden = !entrance;
  const enter = new El('button');
  enter.closest = (sel) => (sel === '#tableau-enter' ? enter : null);
  tableau.append(enter);
  const docListeners = {};
  const doc = {
    documentElement: html,
    body,
    hidden: false,
    createElement: (tag) => new El(tag),
    getElementById: (id) => ({ main, 'house-transcript': transcript, tableau, 'tableau-enter': enter, 'now-strip': strip })[id] ?? null,
    querySelector(sel) {
      if (sel === '.room-header .top #house-light') return light;
      if (sel === '.room-header .top') return top;
      return views[sel] ?? parts[sel] ?? null;
    },
    querySelectorAll: (sel) => (sel.startsWith('dialog[open]') && dialog ? [{}] : []),
    addEventListener: (type, fn) => { (docListeners[type] ??= []).push(fn); },
    ...(vt ? {
      startViewTransition(update) {
        const t = { update, skipped: false, skipTransition() { t.skipped = true; }, finished: new Promise(() => {}) };
        transitions.push(t);
        return t;
      },
    } : {}),
  };
  const listeners = {};
  const observers = [];
  let frames = [];
  let rafCount = 0;
  let clock = 1000;
  const win = {
    document: doc,
    location: { hash },
    performance: { now: () => clock },
    requestAnimationFrame: (fn) => { rafCount += 1; return frames.push(fn); },
    setTimeout: () => 0,
    clearTimeout: () => {},
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
    MutationObserver: class {
      constructor(fn) { this.fn = fn; this.targets = []; observers.push(this); }
      observe(target) { this.targets.push(target); }
      disconnect() { this.targets = []; }
    },
    fetch: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }),
    AudioContext: FakeAudio,
  };
  const fire = (type, event) => { for (const fn of listeners[type] ?? []) fn(event); };
  const key = (k, extra = {}) => {
    const target = extra.target ?? { closest: () => null, isContentEditable: false };
    const code = k === '`' ? 'Backquote' : k === 'Escape' ? 'Escape' : `Key${k.toUpperCase()}`;
    const event = { key: k, code, isTrusted: true, target, composedPath: () => [target], defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
    fire('keydown', event);
    return event;
  };
  const mutate = (target, records = [{ addedNodes: [] }]) => {
    for (const o of observers) if (o.targets.includes(target)) o.fn(records);
  };
  const e = {
    html, body, top, brand, light, strip, main, views, parts, transcript, tableau, enter, doc, win, fire, key, observers, docListeners, mutate, transitions,
    clickDoc(target) { for (const fn of docListeners.click ?? []) fn({ target, isTrusted: true }); },
    rafCalls: () => rafCount,
    tick: (ms) => { clock += ms; },
    frame() { const due = frames; frames = []; clock += 16; for (const fn of due) fn(); },
    // Core's notice: the hash changes, then room:navigate fires (Back and Forward look the same).
    navigate(c, to) { const from = win.location.hash || '#/'; win.location.hash = to; c.bus.emit('room:navigate', { from, to }); },
    // The router finishing a route: its view shows (or repaints) and W0 sets the mode.
    render(c, to = win.location.hash || '#/') {
      const view = VIEW_IDS.find((id) => ({
        '#view-thread': /^#\/threads\//, '#view-agent': /^#\/agents\//, '#view-room-inbox': /^#\/inbox$/,
        '#view-acp': /^#\/acp/, '#view-home': /^(#\/?)?$/,
      })[id].test(to));
      for (const id of VIEW_IDS) views[id].hidden = id !== view;
      // The router repaints a reused view with replaceChildren.
      const paint = { '#view-thread': '#thread-head', '#view-agent': '#profile' }[view];
      if (paint) {
        for (const child of [...parts[paint].children]) child.remove();
        parts[paint].append(new El('h2'), new El('p'));
      }
      c.mode.setMode(isWorkHash(to) ? 'work' : 'place');
      mutate(body);
      e.frame();
    },
    // A full route move: notice, then render.
    open(c, to) { e.navigate(c, to); e.render(c, to); },
  };
  return e;
}

function ctx({ mode = 'place', values = {}, interacted = false, reduced = false } = {}) {
  const bus = createBus();
  let current = mode;
  const store = { sound: false, music: false, transitions: true, motion: 'system', ...values };
  return {
    bus,
    mode: {
      getMode: () => current,
      setMode(next) { const from = current; current = next; if (from !== next) bus.emit('mode:change', { from, to: next, reason: 'test' }); },
    },
    settings: {
      get: (k) => store[k],
      set(k, v) { const previous = store[k]; store[k] = v; bus.emit('settings:change', { key: k, value: v, previous }); },
      subscribe: (fn) => bus.on('settings:change', fn),
      reducedMotion: () => reduced || store.motion === 'reduced',
      userHasInteracted: () => interacted,
      unlock() { interacted = true; },
    },
  };
}


test('the crossing key is a bare backtick outside anything you type in', () => {
  const doc = { querySelectorAll: () => [] };
  const plain = { closest: () => null, isContentEditable: false };
  const ev = (extra = {}) => ({ key: '`', code: 'Backquote', target: plain, composedPath: () => [extra.target ?? plain], ...extra });
  assert.equal(isCrossingKey(ev(), doc), true);
  for (const mod of ['metaKey', 'ctrlKey', 'altKey', 'shiftKey', 'repeat', 'isComposing', 'defaultPrevented']) {
    assert.equal(isCrossingKey(ev({ [mod]: true }), doc), false, mod);
  }
  assert.equal(isCrossingKey(ev({ key: 'Dead' }), doc), true, 'matched by code: a layout that makes it a dead key still works');
  assert.equal(isCrossingKey(ev({ key: '`', code: 'KeyE' }), doc), false, 'a ` typed from another key does not cross');
  assert.equal(isCrossingKey(ev({ keyCode: 229 }), doc), false, 'IME composition');
  for (const editable of ['input', 'textarea', 'select', '[role="textbox"]']) {
    const target = { isContentEditable: false, closest: (sel) => (sel.includes(editable) ? {} : null) };
    assert.equal(isCrossingKey(ev({ target }), doc), false, editable);
  }
  const rich = { isContentEditable: true, closest: () => null };
  assert.equal(isCrossingKey(ev({ target: rich }), doc), false, 'contenteditable');
  const modal = (rects) => ({ querySelectorAll: () => [{ getClientRects: () => ({ length: rects }) }] });
  assert.equal(isCrossingKey(ev(), modal(1)), false, 'a rendered dialog keeps the key');
  assert.equal(isCrossingKey(ev(), modal(0)), true, 'a hidden aria-modal (the closed entrance) does not');
  // The selector covers the artifact room (role=dialog, no aria-modal), sheets, menus, popups and ACP's stop confirm.
  for (const part of ['[role="dialog"]', '[role="alertdialog"]', 'dialog[open]', '[aria-modal="true"]', '.acp-stop-confirm', '[role="menu"]']) {
    assert.ok(BLOCKING.includes(part), part);
  }
  const styled = (visible) => ({ querySelectorAll: () => [{ checkVisibility: (o) => (o?.visibilityProperty ? visible : true) }] });
  assert.equal(isCrossingKey(ev(), styled(false)), true, 'visibility:hidden (entrance leaving in cut mode) does not block');
  assert.equal(isCrossingKey(ev(), styled(true)), false);
});

test('crossing kinds follow the effective mode, and work-to-work is a plain cut', () => {
  assert.equal(kindFor({ type: 'mode', to: 'work', moved: true }), null, 'arriving in work never animates');
  assert.equal(kindFor({ type: 'mode', to: 'place', moved: true }), 'home');
  assert.equal(kindFor({ type: 'mode', to: 'work', moved: false }), null, 'Steer focus does not play a door');
  assert.equal(kindFor({ type: 'navigate', from: '#/', to: '#/agents/a', mode: 'place' }), 'area');
  assert.equal(kindFor({ type: 'navigate', from: '#/', to: '#/threads/a', mode: 'place' }), 'door', 'the door plays in the house while work loads');
  assert.equal(kindFor({ type: 'navigate', from: '#/acp', to: '#/threads/a', mode: 'work' }), null);
  assert.equal(kindFor({ type: 'navigate', from: '#/', to: '#/', mode: 'place' }), null);
  assert.equal(kindFor({ type: 'entrance' }), 'entrance');
  assert.equal(kindFor({ type: 'time', mode: 'place' }), 'time');
  assert.equal(kindFor({ type: 'time', mode: 'work' }), null);
  assert.equal(isWorkHash('#/acp'), true);
  assert.equal(isWorkHash('#/threads/x'), true);
  assert.equal(isWorkHash('#/inbox'), true, 'core counts the room inbox as work');
  assert.equal(isWorkHash('#/agents/a'), false);
});

test('reduced motion or Themed transitions off means 0 ms; otherwise at most 240 ms', () => {
  assert.equal(CROSSING_MS <= 240, true);
  assert.equal(crossingMs({ transitions: true, reduced: false }), CROSSING_MS);
  assert.equal(crossingMs({ transitions: false, reduced: false }), 0);
  assert.equal(crossingMs({ transitions: true, reduced: true }), 0);
});

test('the veil is inert, hidden between crossings, and a new crossing interrupts the old one', async () => {
  const e = env();
  const veil = createVeil(e.doc);
  assert.equal(veil.el.getAttribute('aria-hidden'), 'true');
  assert.equal(veil.el.inert, true);
  assert.equal(veil.el.hidden, true);
  assert.equal(veil.play('door', 0), null, '0 ms plays nothing');
  assert.equal(veil.el.hidden, true);
  const first = veil.play('door', 240);
  assert.equal(veil.el.hidden, false);
  assert.equal(first.opts.duration, 240);
  const second = veil.play('home', 240);
  assert.equal(first.cancelled, true);
  assert.equal(veil.el.dataset.kind, 'home');
  second.end();
  await second.finished;
  await Promise.resolve();
  assert.equal(veil.el.hidden, true);
  assert.equal(veil.playing(), false);
  const rule = CSS.match(/\.crossing-veil\s*\{([^}]*)\}/)[1];
  assert.match(rule, /pointer-events:\s*none/);
  assert.match(rule, /position:\s*fixed/);
});

test('a veil counts from the move, not from the first frame the compositor commits', () => {
  const e = env();
  let now = 5000;
  e.doc.defaultView = { performance: { now: () => now } };
  e.doc.timeline = { currentTime: 4990 }; // the last frame's time, before the press
  const veil = createVeil(e.doc);
  const lamps = veil.play('home', 120);
  assert.equal(lamps.startTime, 5000, 'started at the press: a slow first frame cannot push the end out');
  now = 5300;
  assert.equal(veil.play('door', 160).startTime, 5300);
  // Without a document timeline (older engines, the fake DOM) the browser picks the start as before.
  const bare = createVeil(env().doc);
  assert.equal(bare.play('home', 120).startTime, undefined);
});

test('the stylesheet holds the work firewall, replaces the legacy 780 ms moves, and honours reduced motion', () => {
  assert.match(CSS, /:root\[data-room-mode="work"\][^{]*#view-home[^{]*\{\s*animation-play-state:\s*paused !important/);
  assert.match(CSS, /\.house-light/);
  assert.match(CSS, /#doorway\.doorway\s*\{\s*display:\s*none !important/);
  assert.match(CSS, /html:is\(\.is-hash-move, \.is-doorway\) \.stage \.view\s*\{\s*animation:\s*none !important/);
  // W0's data-motion (OS preference or an explicit pick) and Themed transitions off both hide the veil.
  assert.match(CSS, /:root:is\(\[data-motion="reduced"\], \[data-crossing="off"\]\) \.crossing-veil\s*\{\s*display:\s*none !important/);
  assert.doesNotMatch(CSS, /prefers-reduced-motion/, 'the raw media query would override an explicit Full pick');
  // The entrance fade is capped at 240 ms and is gone at once when motion is off.
  assert.match(CSS, /:root\[data-motion="full"\] #tableau\.is-leaving\s*\{\s*animation:\s*tableau-leave 160ms/);
  assert.match(CSS, /\[data-crossing="off"\]\) #tableau\.is-leaving\s*\{\s*visibility:\s*hidden !important/);
  assert.doesNotMatch(CSS, /@layer/, 'unlayered so legacy rules cannot outrank it');
  assert.doesNotMatch(CSS, /#6f6e78/i);
});

test('sounds wait for a press, their setting, a visible tab, and stay out of work', () => {
  const base = { unlocked: true, enabled: true, mode: 'place', hidden: false, sinceInput: 10 };
  for (const name of Object.keys(SOUNDS)) assert.equal(mayPlay(name, base), true, name);
  for (const name of Object.keys(SOUNDS)) {
    assert.equal(mayPlay(name, { ...base, unlocked: false }), false, `${name} before a gesture`);
    assert.equal(mayPlay(name, { ...base, enabled: false }), false, `${name} with its setting off`);
    assert.equal(mayPlay(name, { ...base, hidden: true }), false, `${name} in a hidden tab`);
  }
  assert.deepEqual(Object.keys(SOUNDS).filter((name) => mayPlay(name, { ...base, mode: 'work' })), [], 'work is silent');
  assert.equal(mayPlay('door', { ...base, sinceInput: INPUT_WINDOW_MS + 1 }), false, 'a view changing by itself stays quiet');
  assert.equal(mayPlay('pad', { ...base, sinceInput: INPUT_WINDOW_MS + 1 }), false);
  assert.equal(SOUNDS.pad.setting, 'music');
  assert.equal(SOUNDS.door.setting, 'sound');
});

test('no audio context exists before the first trusted press, and settings stop live voices', async () => {
  FakeAudio.made = 0;
  FakeAudio.started = [];
  const e = env();
  const c = ctx({ values: { sound: true, music: true } });
  const sound = createSound({ settings: c.settings, mode: c.mode, win: e.win, base: new URL('http://127.0.0.1/ui/wave/crossing/') });
  assert.equal(await sound.play('door'), false);
  assert.equal(await sound.play('chime'), false);
  assert.equal(FakeAudio.made, 0, 'nothing is created before a gesture');

  c.settings.unlock();
  e.fire('pointerdown', { isTrusted: false });
  assert.equal(await sound.play('door'), false, 'an untrusted press does not count as input');
  e.fire('pointerdown', { isTrusted: true });
  assert.equal(await sound.play('door'), true);
  assert.equal(await sound.play('pad'), true);
  assert.equal(await sound.play('chime'), true);
  assert.deepEqual(sound.playing().sort(), ['chime', 'pad'], 'the pad replaced the door: one move cue at a time');

  c.settings.set('music', false);
  assert.deepEqual(sound.playing(), ['chime'], 'Music off stops the pad');

  c.settings.set('sound', false);
  assert.deepEqual(sound.playing(), []);
  assert.equal(await sound.play('step'), false);

  c.settings.set('sound', true);
  e.doc.hidden = true;
  assert.equal(await sound.play('chime'), false, 'hidden tab is silent');
  e.doc.hidden = false;
  e.tick(INPUT_WINDOW_MS + 1);
  assert.equal(await sound.play('door'), false, 'stale input');
  assert.equal(await sound.play('chime'), true, 'a banner chime only needs the opt-in and a past gesture');
});

test('entering work stops every voice, and nothing starts in work', async () => {
  FakeAudio.started = [];
  const e = env();
  const c = ctx({ values: { sound: true, music: true }, interacted: true });
  const sound = createSound({ settings: c.settings, mode: c.mode, win: e.win, base: new URL('http://127.0.0.1/x/') });
  e.fire('keydown', { isTrusted: true });
  await sound.play('door');
  await sound.play('step');
  sound.quiet();
  assert.deepEqual(sound.playing(), []);
  c.mode.setMode('work');
  assert.equal(await sound.play('chime'), false);
  assert.equal(await sound.play('pad'), false);
});

test('mount: the pill is one Work switch at the end of the Honest Now strip, checked in work', () => {
  const e = env();
  const c = ctx();
  mount(c, { win: e.win });
  const pill = e.strip.children.at(-1);
  assert.equal(e.top.children.length, 2, 'the full first header row gets nothing new');
  assert.equal(pill.tagName, 'BUTTON');
  assert.equal(pill.getAttribute('role'), 'switch');
  assert.equal(pill.children[1].textContent, 'Work', 'one fixed name; the track and key hint are aria-hidden');
  assert.equal(pill.children[1].getAttribute('aria-hidden'), null);
  assert.equal(pill.getAttribute('aria-keyshortcuts'), '`');
  assert.equal(pill.getAttribute('aria-checked'), 'false');
  assert.equal(pill.children[0].getAttribute('aria-hidden'), 'true');
  assert.equal(pill.children[2].getAttribute('aria-hidden'), 'true');
  c.mode.setMode('work');
  assert.equal(pill.getAttribute('aria-checked'), 'true');
  c.mode.setMode('place');
  assert.equal(pill.getAttribute('aria-checked'), 'false');
});

const veilIn = (e) => e.body.children.find((el) => el.classList.contains('crossing-veil'));

test('mount: backtick crosses both ways, and is ignored at the entrance, in fields and with modifiers', () => {
  const e = env();
  const c = ctx();
  mount(c, { win: e.win });
  e.key('`');
  assert.equal(e.win.location.hash, '#/acp', 'place goes to work');
  e.render(c);
  e.key('`');
  assert.equal(e.win.location.hash, '#/', 'work goes back to the room');
  e.render(c);

  const field = { closest: (sel) => (sel.includes('textarea') ? {} : null), isContentEditable: false };
  e.open(c, '#/threads/t1');
  e.key('`', { target: field });
  assert.equal(e.win.location.hash, '#/threads/t1');
  e.key('`', { metaKey: true });
  e.key('`', { altKey: true });
  assert.equal(e.win.location.hash, '#/threads/t1');

  const gate = env({ entrance: true });
  const g = ctx();
  mount(g, { win: gate.win });
  const ev = gate.key('`');
  assert.equal(gate.win.location.hash, '#/');
  assert.equal(ev.defaultPrevented, false, 'the entrance keeps the key');
});

test('mount: the crossing key has a setting to turn it off (crossingKey through settings.define)', () => {
  const e = env();
  const c = ctx();
  const defined = [];
  c.settings.define = (key, fallback, check) => { defined.push([key, fallback, check(fallback), check('yes')]); return fallback; };
  mount(c, { win: e.win });
  assert.deepEqual(defined, [['crossingKey', true, true, false]]);
  c.settings.set('crossingKey', false);
  e.key('`');
  assert.equal(e.win.location.hash, '#/', 'off: the key does nothing');
  c.settings.set('crossingKey', true);
  e.key('`');
  assert.equal(e.win.location.hash, '#/acp');
});

test('mount: Esc and backtick inside an open dialog belong to the dialog', () => {
  const e = env({ dialog: true });
  const c = ctx();
  mount(c, { win: e.win });
  e.open(c, '#/acp');
  const esc = e.key('Escape');
  const tick = e.key('`');
  assert.equal(e.win.location.hash, '#/acp');
  assert.equal(esc.defaultPrevented, false);
  assert.equal(tick.defaultPrevented, false);
});

test('mount: one navigation owner; requests are committed once and marked handled', () => {
  const e = env();
  const c = ctx();
  mount(c, { win: e.win });
  const ask = { to: '#/agents/scout', from: '#/', via: 'stage' };
  c.bus.emit('room:navigate', ask);
  assert.equal(e.win.location.hash, '#/agents/scout');
  assert.equal(ask.handled, true);
  const same = { to: '#/agents/scout', from: '#/agents/scout', via: 'stage' };
  c.bus.emit('room:navigate', same);
  assert.equal(e.win.location.hash, '#/agents/scout', 'same hash: no second history entry');
  const work = { to: 'work', via: 'palette' };
  c.bus.emit('room:navigate', work);
  assert.equal(e.win.location.hash, '#/acp');
  assert.equal(work.handled, true);
  // A non-hash notice (a lane announcing an area id) is not mistaken for a committed route.
  const before = veilIn(e).animations.length;
  c.bus.emit('room:navigate', { from: 'room', to: 'inbox' });
  assert.equal(veilIn(e).animations.length, before);
});

test('mount: no frame loop at all, even while a slow work route loads', () => {
  const e = env();
  const c = ctx();
  mount(c, { win: e.win });
  e.open(c, '#/threads/a');
  e.navigate(c, '#/threads/b'); // slow response: #view-thread still shows a
  for (let i = 0; i < 20; i += 1) e.frame();
  e.render(c, '#/threads/b');
  e.open(c, '#/inbox');
  assert.equal(e.rafCalls(), 0);
});

test('mount: a house-to-house move gets the soft step, once, after a press', async () => {
  const e = env();
  const c = ctx({ values: { sound: true }, interacted: true });
  const crossing = mount(c, { win: e.win });
  e.fire('pointerdown', { isTrusted: true });
  e.open(c, '#/agents/scout');
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(crossing.sound.playing(), ['step']);
});

test('mount: the switch does what it showed at the press, even if focus flips the mode first', () => {
  const e = env();
  const c = ctx();
  mount(c, { win: e.win });
  const pill = e.strip.children.at(-1);
  c.mode.setMode('work'); // Steer focus on the room page: the switch shows checked
  for (const fn of pill.listeners.pointerdown) fn({});
  c.mode.setMode('place'); // focus moves to the switch, Steer loses it
  pill.click();
  assert.equal(e.win.location.hash, '#/', 'not sent into ACP');
});

test('mount: a house move still loading does not veil or sound once work has begun', async () => {
  const e = env();
  const c = ctx({ values: { sound: true }, interacted: true });
  const crossing = mount(c, { win: e.win });
  e.fire('pointerdown', { isTrusted: true });
  const veil = veilIn(e);
  e.navigate(c, '#/agents/scout'); // slow profile
  c.mode.setMode('work'); // Steer takes focus while it loads
  e.views['#view-agent'].hidden = false;
  e.views['#view-home'].hidden = true;
  e.mutate(e.body);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(veil.animations.length, 0);
  assert.deepEqual(crossing.sound.playing(), []);
});

test('mount: Escape closes a reopened entrance even when the legacy handler marks it handled', () => {
  const e = env();
  const c = ctx();
  mount(c, { win: e.win });
  c.bus.emit('room:navigate', { to: 'entrance', from: '#/', via: 'button' });
  assert.equal(e.html.classList.contains('tableau-open'), true);
  e.fire('keydown', { code: 'Escape', key: 'Escape', isTrusted: true, defaultPrevented: true });
  assert.equal(e.html.classList.contains('tableau-open'), false);
});

test('mount: crossing opens the entrance itself, closes it on Enter, and cuts it on Back', () => {
  const e = env();
  const c = ctx();
  mount(c, { win: e.win });
  e.open(c, '#/acp');
  const ask = { to: 'entrance', from: '#/acp', via: 'escape' };
  c.bus.emit('room:navigate', ask);
  assert.equal(ask.handled, true, "nav's fallback does not run");
  assert.equal(e.win.location.hash, '#/');
  assert.equal(e.html.classList.contains('tableau-open'), true);
  assert.equal(e.tableau.hidden, false);
  assert.equal(e.enter.focused, true);
  e.key('`');
  assert.equal(e.win.location.hash, '#/', 'the key waits while the entrance is up');
  e.clickDoc(e.enter);
  assert.equal(e.html.classList.contains('tableau-open'), false);

  c.bus.emit('room:navigate', { to: 'entrance', from: '#/', via: 'button' });
  assert.equal(e.html.classList.contains('tableau-open'), true);
  e.navigate(c, '#/acp'); // Back to work
  assert.equal(e.html.classList.contains('tableau-open'), false);
  assert.equal(e.tableau.hidden, true, 'gone at once');
});

test('mount: rapid backtick, artifact, Back ends on one route with one veil and one sound cue', async () => {
  FakeAudio.started = [];
  const e = env();
  const c = ctx({ values: { sound: true, music: true }, interacted: true });
  const crossing = mount(c, { win: e.win });
  const veil = veilIn(e);
  e.fire('keydown', { isTrusted: true });
  e.key('`'); // into work, before the route renders
  e.navigate(c, '#/acp');
  c.bus.emit('room:navigate', { to: '#/agents/scout', from: '#/acp', via: 'artifact' });
  e.navigate(c, '#/agents/scout');
  e.navigate(c, '#/'); // Back, before anything rendered
  e.render(c, '#/');
  e.frame();
  assert.equal(e.win.location.hash, '#/');
  assert.equal(c.mode.getMode(), 'place');
  assert.ok(veil.animations.filter((a) => !a.cancelled).length <= 1, 'one live veil at most');
  assert.equal(e.views['#view-acp'].hidden, true);

  // Two quick returns home: the later arrival replaces the first door and pad.
  e.open(c, '#/acp');
  e.open(c, '#/');
  e.open(c, '#/acp');
  e.open(c, '#/');
  await new Promise((r) => setTimeout(r, 0));
  const playing = crossing.sound.playing();
  assert.deepEqual(playing, ['pad'], 'one cue per arrival: the pad with Music on, not the door as well');
});

test('mount: the return home lands in the same turn, its lamps-up veil starting at the press; no view transition', () => {
  const e = env({ vt: true }); // even where the browser offers view transitions
  const c = ctx();
  mount(c, { win: e.win });
  const veil = veilIn(e);
  e.open(c, '#/threads/a'); // the door played in the house and was cut when work showed
  const before = veil.animations.length;
  e.key('`');
  assert.equal(e.transitions.length, 0, 'no view-transition snapshot before the room can paint');
  assert.equal(e.win.location.hash, '#/', 'the hash lands at once');
  assert.equal(veil.dataset.kind, 'home');
  assert.equal(veil.animations.length, before + 1, 'the veil starts at the press');
  const lamps = veil.animations.at(-1);
  assert.equal(lamps.opts.duration, 120, 'the return veil is the short one');
  e.navigate(c, '#/'); // core's notice
  e.render(c, '#/'); // the room shows: W0 reports place
  assert.equal(veil.animations.length, before + 1, 'the room arrives inside the running veil, which does not restart');
  assert.equal(lamps.cancelled, false);

  // A newer move or Back right after the press simply wins: nothing is left deferred to overwrite it.
  e.open(c, '#/threads/a');
  e.key('`');
  e.navigate(c, '#/threads/a'); // Back
  e.render(c, '#/threads/a');
  assert.equal(e.win.location.hash, '#/threads/a', 'Back wins');
  assert.equal(veil.hidden, true, 'work starts still: the veil is cut');

  // With transitions off the return is a plain cut.
  const o = env();
  const d = ctx({ values: { transitions: false } });
  mount(d, { win: o.win });
  o.open(d, '#/acp');
  o.key('`');
  assert.equal(o.win.location.hash, '#/');
  assert.equal(veilIn(o).animations.length, 0);
});

// A small history: entries of [hash, state]; Back and Forward fire popstate and, across hashes, core's notice.
function fakeHistory(e, c) {
  const entries = [[e.win.location.hash || '#/', null]];
  let at = 0;
  const history = {
    get state() { return entries[at][1]; },
    get length() { return entries.length; },
    pushState(state) { entries.splice(at + 1); entries.push([e.win.location.hash, structuredClone(state)]); at += 1; },
    replaceState(state) { entries[at] = [entries[at][0], structuredClone(state)]; },
    back: () => traverse(-1),
  };
  // A hash assignment is a new entry with no state, as in the browser.
  let hash = e.win.location.hash;
  Object.defineProperty(e.win.location, 'hash', {
    get: () => hash,
    set(value) { if (value === hash) return; hash = value; entries.splice(at + 1); entries.push([value, null]); at += 1; },
  });
  const traverse = (step) => {
    const from = hash;
    at += step;
    hash = entries[at][0];
    e.fire('popstate', { state: entries[at][1] });
    if (hash !== from) c.bus.emit('room:navigate', { from, to: hash });
  };
  e.win.history = history;
  return { history, back: () => traverse(-1), forward: () => traverse(1), entries: () => entries.map(([h, st]) => [h, st?.crossingEntrance ?? null]) };
}

test('mount: the entrance is its own history entry; Back leaves it and Forward brings it back', () => {
  const e = env();
  const c = ctx();
  const h = fakeHistory(e, c);
  mount(c, { win: e.win });
  e.open(c, '#/acp');
  const ask = (via = 'button') => c.bus.emit('room:navigate', { to: 'entrance', from: e.win.location.hash, via });
  const open = () => e.html.classList.contains('tableau-open') && !e.tableau.hidden;

  // Work -> Entrance -> Back -> Forward.
  ask();
  assert.equal(open(), true);
  assert.deepEqual(h.entries(), [['#/', null], ['#/acp', null], ['#/', 'from-work']], 'the move home is the entrance entry');
  h.back();
  e.render(c, '#/acp');
  assert.equal(open(), false, 'Back to work leaves the entrance');
  assert.equal(e.tableau.hidden, true);
  h.forward();
  e.render(c, '#/');
  assert.equal(open(), true, 'Forward shows the entrance again, not the plain room');
  assert.equal(c.mode.getMode(), 'place');

  // Enter: a 'from-work' entry becomes the room it opened onto.
  e.clickDoc(e.enter);
  assert.equal(open(), false);
  assert.equal(h.history.state?.crossingEntrance, undefined);

  // Room -> Entrance -> Back -> Forward: opening from the room adds an entry on the same hash.
  const depth = h.history.length;
  ask();
  assert.equal(h.history.length, depth + 1, 'opening the entrance from the room adds one entry');
  assert.equal(open(), true);
  h.back();
  assert.equal(open(), false, 'Back from the entrance is the plain room');
  assert.equal(e.win.location.hash, '#/');
  h.forward();
  assert.equal(open(), true, 'Forward brings the entrance back');
  // Enter on a pushed entry steps Back to the room below it, so no duplicate room entry is left.
  e.clickDoc(e.enter);
  assert.equal(open(), false);
  assert.deepEqual(h.entries().slice(-2), [['#/', null], ['#/', 'pushed']]);
  assert.equal(h.history.state?.crossingEntrance, undefined, 'on the room entry');
  h.forward();
  assert.equal(open(), true, 'Forward still reopens it');
  h.back();
  h.back();
  e.render(c, '#/acp');
  assert.equal(e.win.location.hash, '#/acp', 'and one more Back is work');
  assert.equal(open(), false);
});

test('mount: a fast Forward reopen outlives the exit it interrupted; Enter and Esc never reach tableau.js', () => {
  const e = env();
  const c = ctx();
  const h = fakeHistory(e, c);
  const timers = [];
  e.win.setTimeout = (fn) => timers.push(fn); // run by hand, after the reopen
  mount(c, { win: e.win });
  const open = () => e.html.classList.contains('tableau-open') && !e.tableau.hidden;
  c.bus.emit('room:navigate', { to: 'entrance', from: '#/', via: 'button' }); // pushed over the room
  assert.equal(open(), true);
  let stopped = 0;
  for (const fn of e.docListeners.click ?? []) fn({ target: e.enter, isTrusted: true, stopPropagation: () => { stopped += 1; } });
  assert.equal(stopped, 1, "Enter stops at crossing: tableau.js's own 700 ms leave never starts");
  assert.equal(h.history.state?.crossingEntrance, undefined, 'Enter stepped Back to the room entry');
  h.forward(); // the moment Back lands
  assert.equal(open(), true);
  for (const fn of timers.splice(0)) fn(); // the interrupted exit's finish
  assert.equal(open(), true, 'the earlier exit callback does nothing after the reopen');
  assert.equal(e.tableau.hidden, false);

  const esc = { code: 'Escape', key: 'Escape', isTrusted: true, stopped: false, stopPropagation() { this.stopped = true; } };
  e.fire('keydown', esc);
  assert.equal(esc.stopped, true, 'Esc stops at crossing too');
  assert.equal(e.html.classList.contains('tableau-open'), false);
});

test('mount: the legacy "The door is shut." line is never inserted, so no observer sees it', () => {
  const e = env();
  const c = ctx();
  mount(c, { win: e.win });
  const seen = [];
  const append = e.transcript.append; // after mount: the guard is in place
  const line = (words) => {
    const article = new El('article');
    article.className = 'msg agent house-voice';
    const text = new El('p');
    text.textContent = words;
    article.append(text);
    article.querySelector = (sel) => (sel === 'p' ? text : null);
    return article;
  };
  const shut = line(DOOR_SHUT);
  const kept = line('Shelf landed.');
  append.call(e.transcript, shut);
  assert.equal(shut.parent, null, 'door-shut.js appended it; it was never inserted');
  append.call(e.transcript, kept);
  seen.push(...e.transcript.children);
  assert.deepEqual(seen, [kept], 'other house lines go in as before');
});

test('mount: a thread the router opened at boot is the one Work returns to', () => {
  const e = env({ hash: '#/threads/boot' });
  const c = ctx(); // W0 detected place before the thread view showed
  mount(c, { win: e.win });
  e.render(c, '#/threads/boot'); // no hashchange: the router opens the boot hash directly
  e.strip.children.at(-1).click();
  assert.equal(e.win.location.hash, '#/');
  e.render(c, '#/');
  e.strip.children.at(-1).click();
  assert.equal(e.win.location.hash, '#/threads/boot');
});

test('mount: Work reopens the last work view that rendered, and a stranded route falls back to ACP', () => {
  const e = env();
  const c = ctx();
  mount(c, { win: e.win });
  e.open(c, '#/threads/a');
  e.open(c, '#/threads/b'); // work to work: no mode change, #view-thread repaints
  e.open(c, '#/');
  e.strip.children.at(-1).click();
  assert.equal(e.win.location.hash, '#/threads/b', 'the last thread, not the first');

  const s = env();
  const d = ctx();
  mount(d, { win: s.win });
  s.navigate(d, '#/threads/missing'); // the router falls back home on the same hash
  s.render(d, '#/');
  s.key('`');
  assert.equal(s.win.location.hash, '#/acp', 'a route that never rendered is not remembered');

  const t = env();
  const f = ctx();
  mount(f, { win: t.win });
  t.open(f, '#/threads/gone');
  t.open(f, '#/');
  t.navigate(f, '#/threads/gone'); // deleted since
  t.render(f, '#/');
  t.key('`');
  assert.equal(t.win.location.hash, '#/acp', 'never a same-hash no-op');
});

test('mount: veils play on real crossings only, never on Steer focus, never when off or reduced', () => {
  const run = ({ values, reduced, hash } = {}) => {
    const e = env({ hash });
    const c = ctx({ values, reduced });
    mount(c, { win: e.win });
    return { e, c, veil: veilIn(e) };
  };
  const { e, c, veil } = run();
  c.mode.setMode('work'); // Steer focus: no route move
  assert.equal(veil.animations.length, 0);
  c.mode.setMode('place');
  e.navigate(c, '#/threads/a');
  assert.equal(veil.animations.length, 1, 'the door starts in the house as the move is made');
  assert.equal(veil.dataset.kind, 'door');
  assert.ok(veil.animations[0].opts.duration <= 240);
  e.render(c, '#/threads/a');
  assert.equal(veil.animations[0].cancelled, true, 'cut the moment work shows');
  assert.equal(veil.hidden, true, 'work starts still');
  assert.equal(veil.animations.length, 1, 'nothing new plays in work');
  e.open(c, '#/');
  assert.equal(veil.dataset.kind, 'home');

  // A profile, then home (both place), then Steer focus: no door.
  const s = run({ hash: '#/agents/a' });
  s.e.open(s.c, '#/');
  const before = s.veil.animations.length;
  s.c.mode.setMode('work');
  assert.equal(s.veil.animations.length, before, 'Steer focus after a place move');

  // A missing thread falls back home; Steer focus right after is still not a door.
  const m = run();
  m.e.navigate(m.c, '#/threads/missing');
  m.e.render(m.c, '#/');
  const tries = m.veil.animations.length;
  m.c.mode.setMode('work');
  assert.equal(m.veil.animations.length, tries, 'no route view showed: no home veil, no door');

  for (const opts of [{ values: { transitions: false } }, { reduced: true }]) {
    const r = run(opts);
    r.e.open(r.c, '#/threads/a');
    r.c.bus.emit('room:time', { from: 'morning', to: 'afternoon', reason: 'pick' });
    assert.equal(r.veil.animations.length, 0, JSON.stringify(opts));
    assert.equal(r.veil.hidden, true);
    assert.equal(r.e.html.dataset.crossing, 'off');
  }
});

test('mount: a place move waits for its destination to render, and a newer move cancels it', () => {
  const e = env();
  const c = ctx();
  mount(c, { win: e.win });
  const veil = veilIn(e);
  e.navigate(c, '#/agents/a');
  e.frame();
  assert.equal(veil.animations.length, 0, 'the profile is still loading');
  e.render(c, '#/agents/a');
  assert.equal(veil.animations.length, 1);
  assert.equal(veil.dataset.kind, 'area');

  e.open(c, '#/agents/b');
  const count = veil.animations.length;
  e.navigate(c, '#/agents/c'); // #view-agent still shows agent b
  e.frame();
  // A live refresh swaps agent b's small circle-step control while c loads.
  const step = new El('nav');
  step.className = 'circle-step';
  e.parts['#profile'].append(step);
  e.mutate(e.body);
  e.frame();
  e.frame();
  assert.equal(veil.animations.length, count, 'the old profile, refreshed, is not the arrival');
  e.render(c, '#/agents/c'); // #profile repaints
  assert.equal(veil.animations.length, count + 1);

  e.navigate(c, '#/agents/d');
  e.navigate(c, '#/');
  e.render(c, '#/');
  assert.equal(veil.animations.length, count + 2, 'only the latest move plays');
});

test('mount: the hour pad needs a pick in Settings; the clock is silent', async () => {
  FakeAudio.started = [];
  const e = env();
  const c = ctx({ values: { music: true }, interacted: true });
  const crossing = mount(c, { win: e.win });
  e.fire('keydown', { isTrusted: true });
  c.bus.emit('room:time', { from: 'morning', to: 'afternoon', reason: 'clock' });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(crossing.sound.playing(), []);
  c.bus.emit('room:time', { from: 'afternoon', to: 'evening', reason: 'pick' });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(crossing.sound.playing(), ['pad']);
});

test('mount: the banners lane chime goes through the crossing gates', async () => {
  const e = env();
  const c = ctx({ values: { sound: true }, interacted: true });
  const crossing = mount(c, { win: e.win });
  c.bus.emit('sound:play', { name: 'banner' });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(crossing.sound.playing(), ['chime']);
  e.open(c, '#/acp');
  c.bus.emit('sound:play', { name: 'banner' });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(!crossing.sound.playing().includes('chime'), 'no chime in work');
});

test('mount: the legacy doorway swing and its "The door is shut." line are absorbed', () => {
  const e = env();
  const c = ctx();
  mount(c, { win: e.win });
  e.html.classList.add('is-doorway');
  e.html.setAttribute('data-door', 'artifact');
  e.mutate(e.html);
  assert.equal(e.html.classList.contains('is-doorway'), false);
  assert.equal(e.html.getAttribute('data-door'), null);

  const line = new El('article');
  line.className = 'msg agent house-voice';
  const text = new El('p');
  assert.equal(DOOR_SHUT, LEGACY_DOOR_SHUT, 'matches the line door-shut.js posts');
  text.textContent = DOOR_SHUT;
  line.append(text);
  line.querySelector = (sel) => (sel === 'p' ? text : null);
  e.transcript.append(line);
  e.mutate(e.transcript, [{ addedNodes: [line] }]);
  assert.equal(e.transcript.children.length, 0, 'the fake TOP DAWG line is removed');

  const real = new El('article');
  real.className = 'msg agent house-voice';
  const words = new El('p');
  words.textContent = 'Shelf landed.';
  real.append(words);
  real.querySelector = (sel) => (sel === 'p' ? words : null);
  e.transcript.append(real);
  e.mutate(e.transcript, [{ addedNodes: [real] }]);
  assert.equal(e.transcript.children.length, 1, 'other house lines stay');
});

test('mount: leaving the entrance plays the entrance veil, but a deep link into work cuts in', () => {
  for (const [hash, expected] of [['#/', 1], ['#/acp', 0]]) {
    const e = env({ hash, entrance: true });
    const c = ctx();
    mount(c, { win: e.win });
    e.html.classList.remove('tableau-open');
    e.mutate(e.html);
    assert.equal(veilIn(e).animations.length, expected, hash);
  }
});

test('every shipped sound is licensed, small, and served by the wave route', async (t) => {
  const doc = readFileSync(new URL('../docs/sounds-LICENSES.md', import.meta.url), 'utf8');
  const root = new URL('../src/ui/wave/', import.meta.url);
  const audio = [];
  for (const dir of readdirSync(root)) {
    for (const file of readdirSync(new URL(`${dir}/`, root))) if (/\.(mp3|m4a|ogg)$/.test(file)) audio.push(`${dir}/${file}`);
  }
  for (const { file } of Object.values(SOUNDS)) assert.ok(audio.includes(`crossing/${file}`), file);
  for (const path of audio) {
    const row = doc.split('\n').find((line) => line.includes(`\`src/ui/wave/${path}\``));
    assert.ok(row, `${path} is listed`);
    assert.match(row, /\| CC0 1\.0/, `${path} is CC0`);
    const bytes = statSync(new URL(path, root)).size;
    assert.ok(bytes <= 60_000, `${path} is ${bytes} bytes`);
    assert.ok(row.includes(`| ${bytes} |`), `${path} byte count matches the doc`);
  }

  const send = (res, code, data) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  const route = waveUi({ send });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (route.match(req, url)) route.handle(req, res); else send(res, 404, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const get = (path) => new Promise((done, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => done({ status: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
  const boot = await get('/ui/wave/boot.js');
  assert.match(boot.body.toString(), /"crossing"/);
  for (const name of ['index.js', 'index.css', 'keys.js', 'transitions.js', 'sound.js']) {
    assert.equal((await get(`/ui/wave/crossing/${name}`)).status, 200, name);
  }
  for (const { file } of Object.values(SOUNDS)) {
    const res = await get(`/ui/wave/crossing/${file}`);
    assert.equal(res.status, 200, file);
    assert.equal(res.type, 'audio/mpeg');
    assert.equal(res.body.length, statSync(new URL(file, DIR)).size);
  }
  // The crossing imports the legacy key guard by a path the server also serves.
  assert.ok(statSync(join(new URL('../src/ui/', import.meta.url).pathname, 'keys.js')).isFile());
});

// The Work -> Room return budget. Returns are measured until CLEAN_WANTED of them ran clean (no long task
// and no frame gap over 50 ms in the page) or MAX_RETURNS were tried. Only clean returns say anything about
// the crossing, and a return is clean or stalled the same way at any host load (load is only reported):
// with at least CLEAN_MIN clean returns, their median under 240 ms passes and 240 ms or more fails; with
// fewer the run is inconclusive, a skip and never a pass.
const RETURN_BUDGET_MS = 240;
const CLEAN_WANTED = 5;
const CLEAN_MIN = 3;
const MAX_RETURNS = 12;
const median = (values) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]; };
const stalled = (run) => run.long.length > 0 || run.gap > 50;
function returnBudget(runs, { load, cpus }) {
  const clean = runs.filter((run) => !stalled(run)).map((run) => run.ms);
  const shown = runs.map((run) => `${Math.round(run.ms)}${stalled(run) ? '*' : ''}`).join(' ');
  const note = (text) => `return ms ${shown} (* stalled), load ${load.toFixed(1)}/${cpus} cpus: ${text}`;
  if (clean.length < CLEAN_MIN) {
    return { verdict: 'inconclusive', note: note(`timing inconclusive: ${clean.length} clean samples (need ${CLEAN_MIN})`) };
  }
  const value = median(clean);
  return { verdict: value < RETURN_BUDGET_MS ? 'pass' : 'fail', note: note(`clean median ${Math.round(value)} ms of ${clean.length}`) };
}

test('the return budget: only a clean median decides, at any host load; too few clean samples is inconclusive', () => {
  const run = (ms, stall = false) => ({ ms, long: stall ? [80] : [], gap: 17 });
  const low = { load: 7.9, cpus: 8 };
  const high = { load: 72.5, cpus: 8 };
  const allStalled = [run(190, true), run(185, true), run(195, true), run(180, true), run(200, true)]; // raw median 190
  for (const host of [low, { load: 8.1, cpus: 8 }, high]) {
    const result = returnBudget(allStalled, host);
    assert.equal(result.verdict, 'inconclusive', `all stalled at load ${host.load}`);
    assert.match(result.note, /timing inconclusive: 0 clean samples/);
  }
  const overStalled = [run(337, true), run(290, true), run(420, true), run(310, true), run(360, true)];
  assert.equal(returnBudget(overStalled, high).verdict, 'inconclusive', 'the v3 case is never a pass');
  assert.equal(returnBudget([run(337, true), run(290, true), run(190), run(185)], low).verdict, 'inconclusive', 'two clean samples are not a median');
  for (const host of [low, high]) {
    assert.equal(returnBudget([run(170), run(180), run(175), run(400, true), run(500, true)], host).verdict, 'pass', `3 clean under budget at load ${host.load}`);
    assert.equal(returnBudget([run(250), run(260), run(245), run(170, true), run(160, true)], host).verdict, 'fail', `3 clean over budget at load ${host.load}`);
  }
  assert.equal(returnBudget([run(240), run(240), run(240)], low).verdict, 'fail', 'a clean median of 240 ms is over');
  assert.equal(returnBudget([run(239), run(239), run(239)], low).verdict, 'pass');
  assert.match(returnBudget([run(170), run(400, true), run(180), run(175)], low).note, /400\* .*clean median 175 ms of 3/);
});

// Real Chromium regressions for the review findings. Runs when CHROME (or a known Chrome path) exists; skips otherwise.
const chrome = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(existsSync);

test('Chrome: artifact dialog keeps the key, palette commands, still work, fast return, no legacy cues, phone switch', {
  skip: chrome ? false : 'set CHROME to run the browser checks',
  timeout: 120_000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wave-crossing-'));
  const dataDir = join(dir, 'data');
  const at = '2026-12-04T17:00:00.000Z';
  mkdirSync(dataDir);
  const messages = [{ id: 'm1', role: 'user', at, text: 'Open the crossing.' }];
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{ id: 'fit', agent: 'claude', project: { kind: 'new', name: 'Fit' }, createdAt: at, messages }]));
  const registry = loadRegistry({ dataDir, env: {} });
  const boardClient = { async getJson() { throw new Error('Board unavailable in the crossing test'); } };
  const server = createServer({ dataDir, registry, boardClient });
  const profile = join(dir, 'chrome');
  const browser = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  const waitFor = async (check, what) => {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const value = await check().catch(() => null);
      if (value) return value;
      await delay(100);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const portFile = join(profile, 'DevToolsActivePort');
    await waitFor(async () => existsSync(portFile), 'Chrome');
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    const base = `http://${HOST}:${server.address().port}`;
    const press = async () => {
      await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '`', code: 'Backquote', text: '`', windowsVirtualKeyCode: 192 });
      await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: '`', code: 'Backquote', windowsVirtualKeyCode: 192 });
    };
    const room = async () => {
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
      await waitFor(() => tab.eval("!!document.querySelector('.crossing-pill') && !!document.querySelector('[data-door=\"artifact\"]')"), 'the room');
      await delay(500);
    };
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    // 1. An open artifact (role=dialog, Close focused) keeps Backquote: no navigation.
    await room();
    await tab.eval("document.querySelector('[data-door=\"artifact\"]').click(), true");
    await waitFor(() => tab.eval("document.activeElement?.id === 'artifact-room-close'"), 'the artifact room');
    await press();
    await delay(300);
    assert.equal(await tab.eval('location.hash'), '#/', 'Backquote under the artifact dialog');
    await tab.eval("document.getElementById('artifact-room-close').click(), true");

    // 2. The palette offers "Go to work" in the room, and it works.
    await tab.eval("document.getElementById('palette-trigger').click(), true");
    await waitFor(() => tab.eval("document.querySelector('dialog.palette')?.open"), 'the palette');
    assert.deepEqual(await tab.eval("[...document.querySelectorAll('.crossing-commands button')].filter((b) => !b.hidden).map((b) => b.textContent)"), ['Go to work']);
    // Count crossing frame callbacks from here on: work must have none.
    await tab.eval(`window.__crossingFrames = 0; const raf = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (fn) => { if (/wave\\/crossing\\//.test(new Error().stack)) window.__crossingFrames += 1; return raf(fn); }; true`);
    await tab.eval("document.querySelector('.crossing-commands button:not([hidden])').click(), true");
    await waitFor(() => tab.eval("document.documentElement.dataset.roomMode === 'work' && location.hash === '#/acp'"), 'work through the palette');

    // 3. Work starts still: no running veil animation once work shows, and no crossing frame loop.
    assert.equal(await tab.eval("document.getAnimations().filter((a) => a.effect?.target?.id === 'crossing-veil' && a.playState === 'running').length"), 0);
    await tab.eval("location.hash = '#/threads/fit', true");
    await delay(400);
    assert.equal(await tab.eval('window.__crossingFrames'), 0, 'crossing frame callbacks while work is visible');

    // 4. The return's 240 ms budget is its own test below, so too few clean samples can leave it inconclusive.

    // 5. A move from the room to a profile shows no legacy flash, picture, mark, door-shut line or saved moment.
    await room();
    const seat = await tab.eval("document.querySelector('[data-door=\"artifact\"]').dataset.agent");
    // Watch every frame of the move: the legacy flash lives 900 ms, so it must never be painted at all.
    await tab.eval(`window.__legacyFrames = 0; (() => { const t0 = performance.now(); const look = () => {
      if (document.querySelector('.banner-flash, .banner-pop, #doorway') || document.documentElement.classList.contains('is-doorway')) window.__legacyFrames += 1;
      if (performance.now() - t0 < 1200) requestAnimationFrame(look); }; requestAnimationFrame(look); })(); true`);
    await tab.eval(`location.hash = '#/agents/${seat}', true`);
    await delay(1300);
    assert.equal(await tab.eval('window.__legacyFrames'), 0, 'frames that painted a legacy door cue');
    assert.deepEqual(await tab.eval(`({
      flash: document.querySelectorAll('.banner-flash').length,
      pop: document.querySelectorAll('.banner-pop').length,
      mark: [...document.querySelectorAll('.banner-mark')].filter((m) => /Opened the artifact|Joined the circle/.test(m.textContent)).length,
      shut: [...document.querySelectorAll('.house-voice p')].filter((p) => p.textContent === ${JSON.stringify(DOOR_SHUT)}).length,
      doorway: !!document.getElementById('doorway'),
      moment: /Opened the artifact|Joined the circle/.test(localStorage.getItem('agent-room-moment') || ''),
    })`), { flash: 0, pop: 0, mark: 0, shut: 0, doorway: false, moment: false });

    // 6. On a phone a held thread covers the header; the Work switch stays on top and takes the tap.
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await room();
    await tab.eval("location.hash = '#/threads/fit', true");
    await waitFor(() => tab.eval("document.documentElement.classList.contains('is-held') && !!document.querySelector('#log .msg')"), 'the held thread');
    await delay(400);
    const pill = await tab.eval(`(() => { const p = document.querySelector('.crossing-pill'); const b = p.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, top: p.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)) }; })()`);
    assert.equal(pill.top, true, 'switch on top of the held thread');
    await tab.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: pill.x, y: pill.y }] });
    await tab.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await waitFor(() => tab.eval("location.hash === '#/' && document.documentElement.dataset.roomMode === 'place'"), 'the tap taking the thread home');

    // 7. On the room page with Steer focused (work), the checked switch takes you to the room, not into ACP.
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await room();
    await tab.eval("document.querySelector('#steer input, #steer textarea')?.focus(), true");
    await waitFor(() => tab.eval("document.documentElement.dataset.roomMode === 'work'"), 'Steer focus making it work');
    const sw = await tab.eval(`(() => { const b = document.querySelector('.crossing-pill').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x: sw.x, y: sw.y, button: 'left', clickCount: 1 });
    await delay(300);
    assert.deepEqual(await tab.eval("({ hash: location.hash, mode: document.documentElement.dataset.roomMode })"), { hash: '#/', mode: 'place' });

    // 8. In the palette, an exact command wins Enter over stale result rows.
    await tab.eval("document.getElementById('palette-trigger').click(), true");
    await waitFor(() => tab.eval("document.querySelector('dialog.palette')?.open && !!document.querySelector('.palette-list [role=\"option\"]')"), 'palette rows');
    await tab.eval("(() => { const i = document.querySelector('.palette-input'); i.focus(); i.value = 'work'; i.dispatchEvent(new Event('input', { bubbles: true })); })(), true");
    await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await waitFor(() => tab.eval("location.hash === '#/acp'"), 'Enter on the exact command');
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await browserStopped;
    rmSync(dir, { recursive: true, force: true });
  }
});

// One Chromium on the test server, for the tests below: `fn` gets the tab, the base URL and waitFor.
async function withChrome(chats, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'wave-crossing-chrome-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir);
  if (chats) writeFileSync(join(dataDir, 'chats.json'), JSON.stringify(chats));
  const registry = loadRegistry({ dataDir, env: {} });
  const boardClient = { async getJson() { throw new Error('Board unavailable in the crossing test'); } };
  const server = createServer({ dataDir, registry, boardClient });
  const profile = join(dir, 'chrome');
  const browser = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  const waitFor = async (check, what) => {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const value = await check().catch(() => null);
      if (value) return value;
      await delay(100);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const portFile = join(profile, 'DevToolsActivePort');
    await waitFor(async () => existsSync(portFile), 'Chrome');
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    const base = `http://${HOST}:${server.address().port}`;
    await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
    await waitFor(() => tab.eval("!!window.__agentRoomWave && !!document.querySelector('.crossing-pill') && !document.documentElement.classList.contains('tableau-open')"), 'the room');
    await delay(500);
    await fn({ tab, base, waitFor });
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await browserStopped;
    rmSync(dir, { recursive: true, force: true });
  }
}

// Review v2 #1 and v3 #2: Backquote from a thread back to the room settles (the room shows, its veil is
// done) inside 240 ms, judged by returnBudget: a clean median, or inconclusive with too few clean samples.
test('Chrome: the Work -> Room return settles inside 240 ms (a clean median; inconclusive with too few clean samples)', {
  skip: chrome ? false : 'set CHROME to run the browser checks',
  timeout: 180_000,
}, async (t) => {
  const at = '2026-12-04T17:00:00.000Z';
  const chats = [{ id: 'fit', agent: 'claude', project: { kind: 'new', name: 'Fit' }, createdAt: at, messages: [{ id: 'm1', role: 'user', at, text: 'Open the crossing.' }] }];
  let result;
  await withChrome(chats, async ({ tab, waitFor }) => {
    const press = async () => {
      await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '`', code: 'Backquote', text: '`', windowsVirtualKeyCode: 192 });
      await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: '`', code: 'Backquote', windowsVirtualKeyCode: 192 });
    };
    const runs = [];
    while (runs.length < MAX_RETURNS && runs.filter((run) => !stalled(run)).length < CLEAN_WANTED) {
      await tab.eval("location.hash = '#/threads/fit', true");
      await waitFor(() => tab.eval("document.documentElement.dataset.roomMode === 'work' && !!document.querySelector('#log .msg')"), 'the thread');
      await delay(300);
      await tab.eval(`window.__settled = new Promise((done) => {
        const long = [];
        const frames = [];
        let t0 = 0;
        const observer = new PerformanceObserver((list) => { for (const entry of list.getEntries()) if (t0 && entry.startTime + entry.duration >= t0) long.push(Math.round(entry.duration)); });
        observer.observe({ type: 'longtask' });
        addEventListener('keydown', (event) => {
          if (event.code !== 'Backquote') return;
          t0 = performance.now();
          let last = t0;
          const frame = (now) => { frames.push(Math.round(now - last)); last = now; if (now - t0 < 400) requestAnimationFrame(frame); };
          requestAnimationFrame(frame);
          const check = () => {
            const veil = document.getElementById('crossing-veil');
            if (location.hash === '#/' && document.documentElement.dataset.roomMode === 'place' && veil.hidden) {
              const ms = performance.now() - t0;
              setTimeout(() => { observer.disconnect(); done({ ms, long, gap: Math.max(0, ...frames) }); }, 0);
            } else setTimeout(check, 5);
          };
          setTimeout(check, 5);
        }, { capture: true, once: true });
      }); true`);
      await tab.eval('document.activeElement?.blur(), true'); // the thread focuses its composer; the key never fires from a field
      await press();
      runs.push(await tab.eval('window.__settled'));
    }
    result = returnBudget(runs, { load: loadavg()[0], cpus: availableParallelism() });
  });
  t.diagnostic(result.note);
  if (result.verdict === 'inconclusive') { t.skip(result.note); return; }
  assert.equal(result.verdict, 'pass', result.note);
});

// Review v2 #2 and v3 #1 (checklist #11): the entrance is a history entry. Browser Back and Forward through
// DevTools history navigation, as the toolbar buttons do.
test('Chrome: Work -> Entrance -> Back -> Forward shows the entrance; Room -> Entrance -> Back is the room; a fast Forward keeps it', {
  skip: chrome ? false : 'set CHROME to run the browser checks',
  timeout: 120_000,
}, async () => {
  await withChrome(null, async ({ tab, base, waitFor }) => {
    const state = () => tab.eval(`({ hash: location.hash, mode: document.documentElement.dataset.roomMode,
      entrance: document.documentElement.classList.contains('tableau-open') && !document.getElementById('tableau').hidden })`);
    const entrance = () => tab.eval(`(() => { const ask = { to: 'entrance', from: location.hash, via: 'button' };
      window.__agentRoomWave.bus.emit('room:navigate', ask); return ask.handled === true; })()`);
    // The toolbar's Back and Forward.
    const go = async (step) => {
      const { currentIndex, entries } = await tab.send('Page.getNavigationHistory');
      await tab.send('Page.navigateToHistoryEntry', { entryId: entries[currentIndex + step].id });
    };
    const settle = async (want, what) => {
      await waitFor(async () => {
        const now = await state();
        return Object.entries(want).every(([key, value]) => now[key] === value);
      }, what);
      await delay(250); // anything late (a hashchange after popstate, the router) has landed
      assert.deepEqual(await state(), { ...(await state()), ...want }, `${what} holds`);
    };

    // Work -> Entrance -> Back -> Forward.
    await tab.eval("location.hash = '#/acp', true");
    await settle({ hash: '#/acp', mode: 'work', entrance: false }, 'work');
    assert.equal(await entrance(), true, 'crossing handles the entrance request');
    await settle({ hash: '#/', mode: 'place', entrance: true }, 'the entrance');
    await go(-1);
    await settle({ hash: '#/acp', mode: 'work', entrance: false }, 'Back: work');
    await go(1);
    await settle({ hash: '#/', mode: 'place', entrance: true }, 'Forward: the entrance, not the plain room');

    // Enter the room, then Room -> Entrance -> Back -> Forward -> Back -> Back.
    await tab.eval("document.getElementById('tableau-enter').click(), true");
    await settle({ hash: '#/', mode: 'place', entrance: false }, 'the room through Enter');
    const before = (await tab.send('Page.getNavigationHistory')).entries.length;
    assert.equal(await entrance(), true);
    await settle({ hash: '#/', entrance: true }, 'the entrance from the room');
    assert.equal((await tab.send('Page.getNavigationHistory')).entries.length, before + 1, 'opening it from the room adds one entry');
    await go(-1);
    await settle({ hash: '#/', mode: 'place', entrance: false }, 'Back: the plain room');
    await go(1);
    await settle({ hash: '#/', mode: 'place', entrance: true }, 'Forward: the entrance again');
    await go(-1);
    await settle({ hash: '#/', entrance: false }, 'Back: the room');
    await go(-1);
    await settle({ hash: '#/acp', mode: 'work', entrance: false }, 'Back again: work');

    // Review v3 #1: Enter on a pushed entrance steps Back; Forward pressed the moment Back lands brings the
    // entrance back, and no earlier exit callback (crossing's or tableau.js's 700 ms leave) hides it after.
    // A freshly loaded room, so this is the page's first Enter: tableau.js's own leave() is still armed.
    await tab.send('Page.navigate', { url: 'about:blank' });
    await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
    await waitFor(() => tab.eval("!!window.__agentRoomWave && !!document.querySelector('.crossing-pill') && !document.documentElement.classList.contains('tableau-open')"), 'the room again');
    await delay(500);
    await settle({ hash: '#/', mode: 'place', entrance: false }, 'the room again');
    assert.equal(await entrance(), true);
    await settle({ hash: '#/', entrance: true }, 'a pushed entrance');
    await tab.eval(`window.__visits = []; (() => { const t0 = performance.now(); const pulse = () => {
      const entry = history.state?.crossingEntrance ?? null;
      window.__visits.push({ at: Math.round(performance.now() - t0), entry });
      if (!entry) history.forward(); else removeEventListener('popstate', pulse, true);
    }; addEventListener('popstate', pulse, true); })(), true`);
    await tab.eval("document.getElementById('tableau-enter').focus(), true");
    await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
    await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await waitFor(() => tab.eval('window.__visits.length === 2'), 'Back, then Forward at once');
    assert.deepEqual(await tab.eval('window.__visits.map((v) => v.entry)'), [null, 'pushed']);
    // Past every exit timer (crossing 160 ms, tableau.js 700 ms), sampled while the pushed entry is current.
    for (let sample = 0; sample < 6; sample += 1) {
      await delay(200);
      const now = await tab.eval(`({ entry: history.state?.crossingEntrance ?? null,
        open: document.documentElement.classList.contains('tableau-open'), hidden: document.getElementById('tableau').hidden })`);
      assert.deepEqual(now, { entry: 'pushed', open: true, hidden: false }, `entrance at ${(sample + 1) * 200} ms after the fast Forward`);
    }

    // A reopen inside tableau.js's own first leave: the boot entrance is entered, and crossing opens it
    // again at once; that leave's finish() (animationend or 700 ms) must not hide it.
    await tab.send('Page.navigate', { url: 'about:blank' });
    await tab.send('Page.navigate', { url: `${base}/#/` });
    await waitFor(() => tab.eval("!!window.__agentRoomWave && !!document.querySelector('.crossing-pill') && document.documentElement.classList.contains('tableau-open')"), 'the boot entrance');
    await delay(300);
    await tab.eval("document.getElementById('tableau-enter').click(), true"); // tableau.js's own leave()
    assert.equal(await entrance(), true, 'crossing reopens it inside the leave');
    for (let sample = 0; sample < 5; sample += 1) {
      await delay(200);
      assert.deepEqual(await state(), { ...(await state()), entrance: true }, `reopened entrance at ${(sample + 1) * 200} ms`);
    }
  });
});
