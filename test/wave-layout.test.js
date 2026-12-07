import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createBus } from '../src/ui/wave/core/bus.js';
import { createSettings } from '../src/ui/wave/core/settings.js';
import mount, {
  CLAMP, KNOWN, SETTINGS_KEY, STORAGE_KEY, clampInfo, countLabel, createStore, currentIndex, emptyState, isEditable,
  paintSection, parseStored, reduceState, routeKey, serialize, settingsStorage, stepIndex,
} from '../src/ui/wave/layout/index.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    map,
  };
}

// A tiny element shim: enough DOM for mount() and paintSection() without jsdom.
class El {
  constructor(tag, doc, attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentElement = null;
    this.attrs = new Map(Object.entries(attrs));
    this.dataset = {};
    this.listeners = {};
    this.hidden = false;
    this.textContent = '';
    this.style = {};
  }
  get id() { return this.attrs.get('id') ?? ''; }
  set id(value) { this.attrs.set('id', value); }
  get className() { return this.attrs.get('class') ?? ''; }
  set className(value) { this.attrs.set('class', value); }
  get isConnected() { return true; }
  get nextElementSibling() {
    const siblings = this.parentElement?.children ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  hasAttribute(name) { return this.attrs.has(name); }
  removeAttribute(name) { this.attrs.delete(name); }
  toggleAttribute(name, force) {
    const on = force ?? !this.attrs.has(name);
    if (on) this.attrs.set(name, ''); else this.attrs.delete(name);
    return on;
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  click() { for (const fn of this.listeners.click ?? []) fn({ type: 'click' }); }
  focus() { this.ownerDocument.activeElement = this; }
  adopt(node) {
    node.parentElement?.children.splice(node.parentElement.children.indexOf(node), 1);
    node.parentElement = this;
  }
  append(...nodes) { for (const node of nodes) { this.adopt(node); this.children.push(node); } }
  prepend(...nodes) { for (const node of nodes.reverse()) { this.adopt(node); this.children.unshift(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  before(node) { const parent = this.parentElement; parent.adopt(node); parent.children.splice(parent.children.indexOf(this), 0, node); }
  after(node) { const parent = this.parentElement; parent.adopt(node); parent.children.splice(parent.children.indexOf(this) + 1, 0, node); }
  contains(node) {
    for (let at = node; at; at = at.parentElement) if (at === this) return true;
    return false;
  }
  *walk() { for (const child of this.children) { yield child; yield* child.walk(); } }
  matches(selector) {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.className.split(' ').includes(selector.slice(1));
    return this.tagName === selector.toUpperCase();
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector) {
    if (selector.startsWith(':scope > h2')) return [...this.walk()].filter((el) => el.tagName === 'H2').slice(0, 1);
    if (selector === ':scope > header') return this.children.filter((el) => el.tagName === 'HEADER');
    if (selector.includes(' ') || selector.startsWith(':') || selector.startsWith('[')) return [];
    return [...this.walk()].filter((el) => el.matches(selector));
  }
  getClientRects() { return [{}]; }
  getBoundingClientRect() { return { top: 0, bottom: 0 }; }
  compareDocumentPosition(other) {
    const all = [...this.ownerDocument.root.walk()];
    return all.indexOf(other) > all.indexOf(this) ? 4 : 2;
  }
  scrollIntoView(options) { this.scrolled = options; }
}

function fakePage({ sections = true, away = false } = {}) {
  const doc = {
    activeElement: null,
    listeners: {},
    documentElement: { dataset: {}, classList: { contains: () => false } },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    createElement(tag) { return new El(tag, doc); },
    createElementNS(_ns, tag) { return new El(tag, doc); },
    getElementById(id) { return [...doc.root.walk()].find((el) => el.id === id) ?? null; },
    querySelector(selector) {
      if (selector === 'dialog[open]') return null;
      if (selector === '#main > .away-paper') return doc.root.querySelector('.away-paper');
      const id = selector.match(/#([\w-]+)$/)?.[1];
      if (id) return doc.getElementById(id);
      const tag = selector.match(/> ([a-z-]+)$/)?.[1];
      return tag ? doc.root.querySelector(tag) : null;
    },
  };
  doc.body = new El('body', doc);
  doc.root = doc.body;
  doc.scrollingElement = { scrollTop: 0, clientHeight: 900, scrollHeight: 900 };
  const main = new El('main', doc, { id: 'main' });
  const home = new El('section', doc, { id: 'view-home' });
  doc.body.append(main);
  main.append(home);
  if (away) {
    const paper = new El('article', doc, { class: 'away-paper' });
    const head = new El('header', doc);
    const title = new El('h2', doc, { id: 'away-paper-title' });
    title.textContent = 'While you were away';
    const stop = new El('button', doc, { class: 'away-paper-read' });
    head.append(title, stop);
    const body = new El('div', doc, { class: 'away-paper-sections' });
    paper.append(head, body);
    home.before(paper);
  }
  if (sections) {
    const shelf = new El('section', doc, { id: 'shelf' });
    const head = new El('header', doc);
    const title = new El('h2', doc, { id: 'shelf-title' });
    title.textContent = 'The Shelf';
    head.append(title);
    shelf.append(head);
    const steer = new El('section', doc, { id: 'steer' });
    const rows = new El('ul', doc, { id: 'steer-rows' });
    for (let i = 0; i < 8; i++) rows.append(new El('li', doc));
    steer.append(rows);
    home.append(shelf, steer);
  }
  const win = {
    localStorage: memoryStorage(),
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    setTimeout: () => 1,
    clearTimeout: () => {},
    getComputedStyle: (el) => ({ overflowY: 'auto', position: el?.className === 'away-paper' ? win.awayPosition ?? 'static' : 'static' }),
  };
  home.scrollHeight = 900;
  home.clientHeight = 900;
  return { doc, win, main, home };
}

test('stored layout survives a reload and rejects junk', () => {
  const storage = memoryStorage();
  const first = createStore(storage);
  first.dispatch({ type: 'toggle', key: 'steer' });
  first.dispatch({ type: 'more', key: 'steer:0', open: true });
  first.dispatch({ type: 'keys', off: true });
  const reloaded = createStore(storage);
  assert.deepEqual(reloaded.get(), { collapsed: { steer: true }, more: { 'steer:0': true }, keysOff: true });
  assert.equal(JSON.parse(storage.map.get(STORAGE_KEY)).v, 1);

  for (const junk of [null, '', '{', '[]', '{"v":2,"collapsed":{"a":true}}', '{"v":1,"collapsed":{"BAD KEY":true,"ok":1}}']) {
    assert.deepEqual(parseStored(junk), emptyState(), String(junk));
  }
  assert.deepEqual(parseStored(serialize({ collapsed: { a: true }, more: {}, keysOff: false })).collapsed, { a: true });
});

// A page for W0's real settings store, sharing one localStorage with the layout lane.
function settingsPage(localStorage = memoryStorage()) {
  const target = new EventTarget();
  Object.assign(target, {
    document: { documentElement: { dataset: {} } },
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
    localStorage,
  });
  return target;
}

test('state goes through W0 settings: the lane defines its key and never writes its own', () => {
  assert.equal(settingsStorage(undefined), null);
  assert.equal(settingsStorage({ get: () => undefined, set() {} }), null, 'an older core without define or the key: no W0 path');
  const local = memoryStorage();
  const settings = createSettings(createBus(), settingsPage(local));
  const store = createStore(settingsStorage(settings, local));
  assert.equal(settings.get(SETTINGS_KEY), null, 'defined with a null default');
  store.dispatch({ type: 'toggle', key: 'house' });
  assert.deepEqual(settings.get(SETTINGS_KEY).collapsed, { house: true });
  assert.deepEqual(JSON.parse(local.map.get('agentRoom.settings.v1'))[SETTINGS_KEY].collapsed, { house: true });
  assert.equal(local.map.has(STORAGE_KEY), false, 'no lane-owned localStorage key while W0 is present');
  settings.set('sound', true);
  const reloaded = createSettings(createBus(), settingsPage(local));
  assert.deepEqual(createStore(settingsStorage(reloaded, local)).get().collapsed, { house: true }, 'survives a reload and a core write');
  assert.throws(() => settings.set(SETTINGS_KEY, ['junk']), TypeError, 'the registered check keeps out non-records');
});

test('a layout saved before W0 knew the key carries over once', () => {
  const local = memoryStorage();
  local.setItem(STORAGE_KEY, serialize({ collapsed: { room: true }, more: { 'steer:0': true }, keysOff: true }));
  const settings = createSettings(createBus(), settingsPage(local));
  const store = createStore(settingsStorage(settings, local));
  assert.deepEqual(store.get(), { collapsed: { room: true }, more: { 'steer:0': true }, keysOff: true });
  store.dispatch({ type: 'toggle', key: 'room' });
  const again = createStore(settingsStorage(createSettings(createBus(), settingsPage(local)), local));
  assert.deepEqual(again.get().collapsed, {}, 'W0 now wins over the old key');
});

test('mount persists through W0 settings and follows a change from another tab', () => {
  const page = fakePage();
  const bus = createBus();
  const settings = createSettings(bus, settingsPage(page.win.localStorage));
  settings.reducedMotion = () => true;
  const api = mount({ bus, settings }, { document: page.doc, window: page.win });
  api.entries.get('shelf').toggle.click();
  assert.deepEqual(settings.get(SETTINGS_KEY).collapsed, { shelf: true });
  assert.equal(page.win.localStorage.map.has(STORAGE_KEY), false);
  settings.set(SETTINGS_KEY, { v: 1, collapsed: { steer: true }, more: {}, keysOff: false });
  assert.equal(api.entries.get('shelf').section.hasAttribute('data-layout-collapsed'), false);
  assert.equal(api.entries.get('steer').section.hasAttribute('data-layout-collapsed'), true);
});

test('a store with blocked storage keeps working in memory', () => {
  const blocked = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  const store = createStore(blocked);
  assert.deepEqual(store.dispatch({ type: 'toggle', key: 'shelf' }).collapsed, { shelf: true });
  assert.deepEqual(createStore(null).get(), emptyState());
});

test('disclosure state: toggle, set, and collapse or expand all', () => {
  let state = emptyState();
  state = reduceState(state, { type: 'toggle', key: 'a' });
  assert.deepEqual(state.collapsed, { a: true });
  state = reduceState(state, { type: 'toggle', key: 'a' });
  assert.deepEqual(state.collapsed, {});
  state = reduceState(state, { type: 'set', key: 'b', collapsed: true });
  // One section is open, so "all" collapses every one.
  state = reduceState(state, { type: 'all', keys: ['a', 'b', 'c'] });
  assert.deepEqual(state.collapsed, { a: true, b: true, c: true });
  // All are closed, so "all" opens every one.
  state = reduceState(state, { type: 'all', keys: ['a', 'b', 'c'] });
  assert.deepEqual(state.collapsed, {});
  assert.equal(reduceState(state, { type: 'nope' }), state);
});

test('clamp shows five and counts the rest', () => {
  assert.equal(CLAMP, 5);
  assert.deepEqual(clampInfo(0, false), { clamped: false, hidden: 0, shown: 0, label: '' });
  assert.deepEqual(clampInfo(5, false), { clamped: false, hidden: 0, shown: 5, label: '' });
  assert.deepEqual(clampInfo(6, false), { clamped: true, hidden: 1, shown: 5, label: 'Show 1 more' });
  assert.deepEqual(clampInfo(12, false), { clamped: true, hidden: 7, shown: 5, label: 'Show 7 more' });
  assert.deepEqual(clampInfo(12, true), { clamped: false, hidden: 7, shown: 12, label: 'Show fewer' });
  assert.deepEqual(clampInfo(-3, false).shown, 0);
  assert.deepEqual(clampInfo('x', false).shown, 0);
  assert.equal(countLabel(1, ['seat', 'seats']), '1 seat');
  assert.equal(countLabel(6, ['seat', 'seats']), '6 seats');
  assert.equal(countLabel(2), '2 items');
  const css = readFileSync(new URL('../src/ui/wave/layout/index.css', import.meta.url), 'utf8');
  assert.match(css, new RegExp(`:nth-child\\(n \\+ ${CLAMP + 1} of :not\\(\\[hidden\\]\\)\\)`));
});

test('the layout stylesheet paints with tokens only', () => {
  const css = readFileSync(new URL('../src/ui/wave/layout/index.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  assert.doesNotMatch(css, /animation\s*:/);
});

const CODES = { g: 'KeyG', c: 'KeyC', C: 'KeyC', x: 'KeyX', '[': 'BracketLeft', ']': 'BracketRight' };
const codeOf = (k) => CODES[k] ?? (/^\d$/.test(k) ? `Digit${k}` : k);
const key = (k, extra = {}) => ({ key: k, code: codeOf(k), target: { closest: () => null }, ...extra });

test('keys: g then a digit jumps, brackets step, Shift+C toggles all', () => {
  let route = routeKey(key('g'), { now: 100 });
  assert.deepEqual(route, { command: { type: 'arm' }, chord: 100 });
  assert.deepEqual(routeKey(key('3'), { chord: 100, now: 900 }).command, { type: 'jump', index: 2 });
  assert.equal(routeKey(key('3'), { chord: 100, now: 1700 }).command, null, 'the chord expires');
  assert.equal(routeKey(key('3'), { now: 900 }).command, null, 'a bare digit does nothing');
  assert.equal(routeKey(key('0'), { chord: 100, now: 200 }).command, null);
  assert.deepEqual(routeKey(key('['), {}).command, { type: 'step', delta: -1 });
  assert.deepEqual(routeKey(key(']'), {}).command, { type: 'step', delta: 1 });
  assert.deepEqual(routeKey(key('C', { shiftKey: true }), {}).command, { type: 'all' });
  assert.equal(routeKey(key('c'), {}).command, null);
  // Physical keys: a remapped character on KeyG still arms, and Numpad digits jump.
  assert.deepEqual(routeKey({ key: '©', code: 'KeyG', target: { closest: () => null } }, { now: 5 }).command, { type: 'arm' });
  assert.deepEqual(routeKey({ key: '7', code: 'Numpad7', target: { closest: () => null } }, { chord: 5, now: 6 }).command, { type: 'jump', index: 6 });
  assert.equal(routeKey(key('[', { shiftKey: true }), {}).command, null, 'Shift+[ is {, not a step');
  route = routeKey(key('x'), { chord: 100, now: 200 });
  assert.deepEqual(route, { command: null, chord: null }, 'any other key clears the chord');
});

test('keys: editables, modifiers, dialogs, composition and an off switch all stand down', () => {
  const input = { closest: (sel) => (sel.includes('input') ? {} : null) };
  const editable = { isContentEditable: true, closest: () => null };
  const textbox = { closest: (sel) => (sel.includes('[role="textbox"]') ? {} : null) };
  for (const target of [input, editable, textbox]) {
    assert.equal(isEditable(target), true);
    assert.equal(routeKey({ key: ']', code: 'BracketRight', target }, {}).command, null);
    assert.equal(routeKey({ key: '2', code: 'Digit2', target }, { chord: 0, now: 1 }).command, null);
  }
  // A shadow-DOM field reports its host as the target; composedPath names the real field.
  const shadowed = { key: ']', code: 'BracketRight', target: { closest: () => null }, composedPath: () => [input] };
  assert.equal(routeKey(shadowed, {}).command, null);
  assert.equal(isEditable(null), false);
  for (const mod of ['metaKey', 'ctrlKey', 'altKey']) assert.equal(routeKey(key(']', { [mod]: true }), {}).command, null);
  assert.equal(routeKey(key(']', { isComposing: true }), {}).command, null);
  assert.equal(routeKey(key(']', { keyCode: 229 }), {}).command, null);
  assert.equal(routeKey(key(']', { defaultPrevented: true }), {}).command, null);
  assert.equal(routeKey(key(']'), { blocked: true }).command, null);
  assert.equal(routeKey(key(']'), { active: false }).command, null);
  assert.equal(routeKey(key(']', { repeat: true }), {}).command, null);
});

test('stepping and the current pill', () => {
  assert.equal(stepIndex(-1, 1, 4), 0);
  assert.equal(stepIndex(-1, -1, 4), 3);
  assert.equal(stepIndex(2, 1, 4), 3);
  assert.equal(stepIndex(3, 1, 4), 3);
  assert.equal(stepIndex(0, -1, 4), 0);
  assert.equal(stepIndex(0, 1, 0), -1);
  assert.equal(currentIndex([], 50, false), -1);
  assert.equal(currentIndex([60, 400, 900], 50, false), 0, 'before any header passes, the first is current');
  assert.equal(currentIndex([-300, 20, 900], 50, false), 1);
  assert.equal(currentIndex([-900, -300, 400], 50, true), 2, 'the end of the scroll selects the last');
});

test('missing containers do not throw', () => {
  assert.equal(mount({}, { document: undefined, window: undefined }), null);
  assert.equal(mount({}, { document: { getElementById: () => null }, window: {} }), null);
  const { doc, win } = fakePage({ sections: false });
  const api = mount({}, { document: doc, window: win });
  assert.equal(api.entries.size, 0, 'no section is on the page, so none is registered');
  assert.equal(api.nav.hidden, true, 'the bar hides with fewer than two sections');
});

test('mount wraps present sections in disclosure headers and remembers state across a reload', () => {
  const page = fakePage();
  const api = mount({ settings: { reducedMotion: () => true } }, { document: page.doc, window: page.win });
  assert.deepEqual([...api.entries.keys()], ['shelf', 'steer']);
  const shelf = api.entries.get('shelf');
  assert.equal(shelf.toggle.getAttribute('aria-controls'), 'shelf');
  assert.equal(shelf.toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(shelf.head.nextElementSibling, shelf.section, 'the header sits right before its section');
  assert.equal(page.doc.getElementById('shelf-title').getAttribute('aria-hidden'), 'true');

  const steer = api.entries.get('steer');
  assert.equal(steer.meta.textContent, '8 seats');
  const rows = page.doc.getElementById('steer-rows');
  assert.equal(rows.hasAttribute('data-layout-clamped'), true);
  const more = rows.nextElementSibling;
  assert.equal(more.textContent, 'Show 3 more');
  assert.equal(more.getAttribute('aria-controls'), 'steer-rows');
  more.click();
  assert.equal(rows.hasAttribute('data-layout-clamped'), false);
  assert.equal(more.textContent, 'Show fewer');

  shelf.toggle.click();
  assert.equal(shelf.toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(shelf.section.hasAttribute('data-layout-collapsed'), true);

  // Reload: a fresh page with the same storage comes back the way it was left.
  const again = fakePage();
  again.win.localStorage = page.win.localStorage;
  const api2 = mount({}, { document: again.doc, window: again.win });
  assert.equal(api2.entries.get('shelf').toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(again.doc.getElementById('steer-rows').nextElementSibling.textContent, 'Show fewer');
});

test('collapsing a section that holds focus moves focus to its header', () => {
  const doc = { activeElement: null, body: {} };
  const section = new El('section', doc);
  const head = new El('div', doc);
  const toggle = new El('button', doc);
  const field = new El('button', doc);
  section.append(field);
  field.focus();
  const entry = { key: 'steer', section, head, toggle };
  paintSection(entry, { collapsed: { steer: true } }, doc);
  assert.equal(doc.activeElement, toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(head.getAttribute('data-layout-state'), 'collapsed');
  paintSection(entry, { collapsed: {} }, doc);
  assert.equal(section.hasAttribute('data-layout-collapsed'), false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
});

test('the keyboard drives the mounted page and stays off when switched off', () => {
  const page = fakePage();
  const api = mount({ settings: { reducedMotion: () => true } }, { document: page.doc, window: page.win });
  const [onKey] = page.doc.listeners.keydown;
  const press = (k, extra = {}) => {
    const event = { key: k, code: codeOf(k), target: page.doc.body, timeStamp: 10, preventDefault() { this.prevented = true; }, ...extra };
    page.doc.body.closest = () => null;
    onKey(event);
    return event;
  };
  press('g');
  const jump = press('2');
  assert.equal(jump.prevented, true);
  assert.equal(page.doc.activeElement, api.entries.get('steer').toggle);
  assert.deepEqual(api.entries.get('steer').head.scrolled, { block: 'start', behavior: 'instant' });
  press('C', { shiftKey: true });
  assert.deepEqual(api.store.get().collapsed, { shelf: true, steer: true });
  api.store.dispatch({ type: 'keys', off: true });
  assert.equal(press(']').prevented, undefined);
  api.store.dispatch({ type: 'keys', off: false });
  assert.equal(press(']').prevented, true);
  // A held thread over Home (phones) takes the keys away from Home.
  page.doc.documentElement.classList.contains = (name) => name === 'is-held';
  assert.equal(press(']').prevented, undefined);
});

test('showing fewer rows hands focus from a hidden row to the Show more button', () => {
  const page = fakePage();
  mount({}, { document: page.doc, window: page.win });
  const rows = page.doc.getElementById('steer-rows');
  const more = rows.nextElementSibling;
  more.click(); // open: all eight rows show
  rows.children[6].focus();
  more.click(); // fewer: row seven hides
  assert.equal(page.doc.activeElement, more);
  assert.equal(rows.hasAttribute('data-layout-clamped'), true);
});

test('with one section the bar hides and the keys stand down', () => {
  const page = fakePage();
  const steer = page.doc.getElementById('steer');
  page.home.children.splice(page.home.children.indexOf(steer), 1);
  const api = mount({}, { document: page.doc, window: page.win });
  assert.equal(api.nav.hidden, true);
  const [onKey] = page.doc.listeners.keydown;
  const event = { key: 'C', code: 'KeyC', shiftKey: true, target: page.doc.body, timeStamp: 1, preventDefault() { this.prevented = true; } };
  page.doc.body.closest = () => null;
  onKey(event);
  assert.equal(event.prevented, undefined);
  assert.deepEqual(api.store.get().collapsed, {});
});

test('every known section names a short pill and a selector', () => {
  for (const def of KNOWN) {
    assert.match(def.key, /^[a-z]+$/);
    assert.ok(def.sel && def.pill.length <= 12, def.key);
  }
  const away = KNOWN.find((def) => def.key === 'away');
  assert.ok(away.inline && away.body && !away.lists, 'the away paper: inline disclosure, no second clamp');
});

test('a jump makes its target the current pill until the person scrolls', () => {
  const page = fakePage();
  const api = mount({}, { document: page.doc, window: page.win });
  const steer = api.entries.get('steer');
  steer.pill.click();
  assert.equal(steer.pill.getAttribute('aria-current'), 'location');
  assert.equal(api.entries.get('shelf').pill.getAttribute('aria-current'), null);
  // A wheel releases the pin; the scroll position decides again (both headers sit at 0 in the shim).
  for (const fn of page.win.listeners.wheel) fn({});
  for (const fn of page.win.listeners.scroll) fn({});
  return Promise.resolve().then(() => {
    assert.equal(api.entries.get('shelf').pill.getAttribute('aria-current'), null);
    assert.equal(steer.pill.getAttribute('aria-current'), 'location', 'the last header at the line wins');
  });
});

test('scrolling to a collapsed or clamped section opens it first, so a following focus lands', () => {
  const page = fakePage();
  const api = mount({}, { document: page.doc, window: page.win });
  const steer = api.entries.get('steer');
  steer.toggle.click();
  assert.equal(steer.section.hasAttribute('data-layout-collapsed'), true);
  const rows = page.doc.getElementById('steer-rows');
  assert.equal(rows.hasAttribute('data-layout-clamped'), true);
  steer.section.scrollIntoView({ block: 'start' }); // what another lane's "go to Steer" does
  assert.equal(steer.section.hasAttribute('data-layout-collapsed'), false);
  assert.equal(rows.hasAttribute('data-layout-clamped'), false, 'the sixth seat is visible');
  assert.deepEqual(steer.section.scrolled, { block: 'start' }, 'the native scroll still runs');
});

test('layout:reveal on the bus opens the section holding a target', () => {
  const page = fakePage();
  const handlers = {};
  const bus = { on: (type, fn) => { handlers[type] = fn; return () => {}; } };
  const api = mount({ bus }, { document: page.doc, window: page.win });
  api.store.dispatch({ type: 'set', key: 'steer', collapsed: true });
  const row = page.doc.getElementById('steer-rows').children[6];
  handlers['layout:reveal']({ target: row });
  assert.equal(api.store.get().collapsed.steer, undefined);
  assert.equal(api.store.get().more['steer:0'], true);
  handlers['layout:reveal']({ key: 'shelf' });
  handlers['layout:reveal']({ target: null }); // nothing matches: no throw
});

test('the away paper gets a disclosure inside its own header that hides only its body', () => {
  const page = fakePage({ away: true });
  const api = mount({}, { document: page.doc, window: page.win });
  const away = api.entries.get('away');
  const header = away.section.children[0];
  assert.equal(header.children[0], away.toggle, 'the chevron sits first in the paper header');
  assert.equal(away.toggle.getAttribute('aria-labelledby'), 'away-paper-title');
  assert.equal(away.toggle.getAttribute('aria-controls'), away.body.id);
  away.toggle.click();
  assert.equal(away.body.hasAttribute('data-layout-collapsed'), true);
  assert.equal(away.section.hasAttribute('data-layout-collapsed'), false, 'Read/Stop and Dismiss stay');
  assert.equal(page.doc.getElementById('away-paper-title').getAttribute('aria-hidden'), null);
});

test('keys stand down while the open away paper is a fixed sheet over Home', () => {
  const page = fakePage({ away: true });
  page.win.awayPosition = 'fixed';
  const api = mount({}, { document: page.doc, window: page.win });
  const [onKey] = page.doc.listeners.keydown;
  page.doc.body.closest = () => null;
  const press = () => {
    const event = { key: 'C', code: 'KeyC', shiftKey: true, target: page.doc.body, timeStamp: 1, preventDefault() { this.prevented = true; } };
    onKey(event);
    return event;
  };
  assert.equal(press().prevented, undefined);
  assert.deepEqual(api.store.get().collapsed, {});
  api.entries.get('away').toggle.click(); // folded to its header bar: Home has the keys again
  assert.equal(press().prevented, true);
});
