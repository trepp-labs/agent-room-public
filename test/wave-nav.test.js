import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import mount, {
  PALETTE_HINT_SHORT, canTakeFocus, fitPaletteHint, focusKey, focusTarget, homeKeyAction, isEditable, isHome,
} from '../src/ui/wave/nav/index.js';
import { installDom } from './helpers.js';

const esc = (extra = {}) => ({ key: 'Escape', code: 'Escape', ...extra });
const optH = (extra = {}) => ({ key: '˙', code: 'KeyH', altKey: true, ...extra });
const away = { hash: '#/threads/x' };

test('home is #/, an empty hash or a bare #', () => {
  for (const hash of ['', '#', '#/', undefined]) assert.equal(isHome(hash), true, String(hash));
  for (const hash of ['#/threads/x', '#/acp', '#/inbox', '#/agents/claude']) assert.equal(isHome(hash), false, hash);
});

test('Esc: blurs an editable first, then goes home; overlays, lists, the first-load tableau and home keep it', () => {
  assert.equal(homeKeyAction(esc(), away), 'home');
  assert.equal(homeKeyAction(esc(), { ...away, editable: true }), 'blur');
  assert.equal(homeKeyAction(esc(), { ...away, inList: true }), null, 'a focusable list owns Esc');
  assert.equal(homeKeyAction(esc(), { ...away, overlayOpen: true }), null);
  assert.equal(homeKeyAction(esc(), { ...away, overlayOpen: true, editable: true }), null);
  assert.equal(homeKeyAction(esc(), { ...away, tableauOpen: true }), null);
  assert.equal(homeKeyAction(esc(), { hash: '#/' }), null);
  assert.equal(homeKeyAction(esc(), { hash: '' }), null);
  assert.equal(homeKeyAction(esc({ defaultPrevented: true }), away), null);
  assert.equal(homeKeyAction(esc({ isComposing: true }), away), null);
  assert.equal(homeKeyAction(esc({ keyCode: 229 }), away), null);
  assert.equal(homeKeyAction(esc({ repeat: true }), { ...away, editable: true }), null, 'held Esc cannot blur then go home');
  assert.equal(homeKeyAction(esc({ metaKey: true }), away), null);
  assert.equal(homeKeyAction({ key: 'Escape' }, away), null, 'keys by event.code only');
});

test('Esc at #/ goes back to the entrance only from Steer or Flow; an open entrance keeps its own Esc', () => {
  assert.equal(homeKeyAction(esc(), { hash: '#/', inWork: true }), 'home');
  assert.equal(homeKeyAction(esc(), { hash: '#/', inWork: true, editable: true }), 'blur');
  assert.equal(homeKeyAction(esc(), { hash: '#/', tableauOpen: true }), null, 'whoever opened the entrance closes it');
  assert.equal(homeKeyAction(esc(), { hash: '#/', tableauOpen: true, overlayOpen: true }), null);
});

test('Option+H goes home by key code, never from a field that takes typing or over a dialog', () => {
  assert.equal(homeKeyAction(optH(), away), 'home');
  assert.equal(homeKeyAction(optH(), { ...away, editable: true }), null, 'the composer keeps its "˙"');
  assert.equal(homeKeyAction(optH(), { hash: '#/' }), 'home', 'at #/ it asks for the entrance');
  assert.equal(homeKeyAction(optH(), { ...away, overlayOpen: true }), null);
  assert.equal(homeKeyAction(optH(), { ...away, tableauOpen: true }), null);
  assert.equal(homeKeyAction({ key: '˙', altKey: true }, away), null, 'the typed character alone is not the shortcut');
  assert.equal(homeKeyAction({ key: 'h', code: 'KeyH' }, away), null);
  assert.equal(homeKeyAction(optH({ ctrlKey: true }), away), null);
  assert.equal(homeKeyAction(optH({ metaKey: true }), away), null);
  assert.equal(homeKeyAction(optH({ repeat: true }), away), null);
});

test('nav only asks: it never writes the hash or history, and never opens, closes or animates the entrance', () => {
  const source = readFileSync(new URL('../src/ui/wave/nav/index.js', import.meta.url), 'utf8')
    .replace(/\/\/.*$/gm, '');
  for (const write of [
    /location\.hash\s*=(?!=)/, /pushState|replaceState|history\.(back|forward|go)\b/,
    /classList\.(add|remove|toggle)\(\s*['"](tableau-open|is-leaving)/, /\.hidden\s*=(?!=)/,
    /startViewTransition|animationend/,
  ]) {
    assert.doesNotMatch(source, write);
  }
});

test('the palette hint: shortened at phone width so it fits a 323 px field, restored when wider', () => {
  const full = 'Search everything, or jump to a bot, thread, ask or PR';
  const attrs = { placeholder: full };
  const input = { getAttribute: (k) => attrs[k], setAttribute: (k, v) => { attrs[k] = v; } };
  fitPaletteHint(input, true);
  assert.equal(attrs.placeholder, PALETTE_HINT_SHORT);
  fitPaletteHint(input, false);
  assert.equal(attrs.placeholder, full);
  attrs.placeholder = 'Something the palette chose';
  fitPaletteHint(input, true);
  assert.equal(attrs.placeholder, 'Something the palette chose', 'only its own known hint is swapped');
  assert.doesNotThrow(() => fitPaletteHint(null, true));
});

test('editables are fields that take typing, empty or not; checkbox, radio and buttons are not', (t) => {
  const dom = installDom(t);
  const text = dom.add('textarea', 'text');
  const button = dom.add('button', 'b');
  const field = (type) => { const input = dom.add('input'); if (type) input.setAttribute('type', type); return input; };
  const textbox = dom.add('div');
  textbox.setAttribute('role', 'textbox');
  for (const el of [text, dom.add('select'), field(), field('search'), field('email'), { isContentEditable: true }, textbox]) {
    assert.equal(isEditable(el), true, el.nodeName ?? 'contenteditable');
  }
  for (const el of [button, field('checkbox'), field('radio'), field('button'), field('submit'), null]) {
    assert.equal(isEditable(el), false, el?.getAttribute?.('type') ?? el?.nodeName ?? 'null');
  }
  assert.equal(canTakeFocus({ body: dom.body, activeElement: dom.body }), true);
  assert.equal(canTakeFocus({ body: dom.body, activeElement: text }), false, 'the default focus never steals from typing');
  text.hidden = true;
  assert.equal(canTakeFocus({ body: dom.body, activeElement: text }), true, 'a hidden view cannot hold focus');
});

test('focus after a move: the saved control, else the entrance, a heading or the stage', (t) => {
  const dom = installDom(t);
  const main = dom.add('main', 'main');
  const home = dom.add('section', 'view-home', main);
  const thread = dom.add('section', 'view-thread', main);
  const head = dom.add('div', 'thread-head', thread);
  const row = dom.add('div', '', head);
  dom.add('button', '', row);
  const second = dom.add('button', '', row);
  const doc = globalThis.document;

  assert.equal(focusTarget('#/', doc), undefined, 'the held thread still covers home');
  thread.hidden = true;
  assert.equal(focusTarget('#/', doc), main, 'no heading: the stage');
  const heading = dom.add('h2', 'shelf-title', home);
  assert.equal(focusTarget('#/', doc), heading);
  const tableau = dom.add('div', 'tableau');
  const enter = dom.add('button', 'tableau-enter', tableau);
  doc.documentElement = dom.add('html');
  assert.equal(focusTarget('#/', doc), heading, 'a leaving entrance is not a target');
  doc.documentElement.classList.add('tableau-open');
  assert.equal(focusTarget('#/', doc), enter);
  doc.documentElement.classList.remove('tableau-open');
  tableau.hidden = true;

  assert.equal(focusKey(second), '#thread-head > div:nth-child(1) > button:nth-child(2)');
  assert.equal(focusKey(heading), '#shelf-title');
  const fake = (el) => ({ ...doc, getElementById: doc.getElementById, querySelector: () => el });
  assert.equal(focusTarget('#/threads/x', fake(heading), '#k'), heading, 'the saved control on a working page');
  assert.equal(focusTarget('#/threads/x', fake(null), '#k'), undefined, 'not rendered yet: wait');
  assert.equal(focusTarget('#/acp', doc, undefined), null, 'nothing saved: leave focus alone');
  assert.equal(focusTarget('#/', fake(heading), '#steer-text'), heading, 'a saved Steer or Flow control on #/');
});

function page(t) {
  const dom = installDom(t);
  const header = dom.add('header');
  header.className = 'room-header';
  const top = dom.add('div', '', header);
  top.className = 'top';
  const brand = dom.add('a', '', top);
  brand.className = 'brand';
  const search = dom.add('form', '', top);
  search.className = 'search';
  const make = globalThis.document.createElement;
  globalThis.document.createElement = (tag) => Object.assign(make(tag), { addEventListener() {} });
  globalThis.document.querySelector = (selector) => dom.body.querySelector(selector);
  globalThis.document.querySelectorAll = (selector) => dom.body.querySelectorAll(selector);
  globalThis.document.documentElement = dom.add('html');
  globalThis.location.hash = '#/threads/x';
  const listeners = [];
  const win = { location: globalThis.location, addEventListener: (type) => listeners.push(type) };
  return { dom, top, brand, search, win, listeners };
}

test('mount adds one Room control after the brand, once', (t) => {
  const { top, brand, search, win, listeners } = page(t);
  mount(undefined, { win, doc: globalThis.document });
  mount(undefined, { win, doc: globalThis.document });
  const controls = top.querySelectorAll('#wave-home');
  assert.equal(controls.length, 1);
  const [link] = controls;
  assert.equal(brand.nextElementSibling, link);
  assert.equal(link.nextElementSibling, search);
  assert.equal(link.getAttribute('href'), '#/');
  assert.equal(link.getAttribute('data-region'), 'header');
  assert.equal(link.getAttribute('aria-controls'), 'tableau');
  assert.equal(link.getAttribute('aria-keyshortcuts'), 'Alt+H');
  assert.equal(link.getAttribute('aria-current'), null);
  assert.equal(link.textContent, 'Room');
  assert.equal(listeners.filter((type) => type === 'hashchange').length, 1, 'listeners bound once');
});

test('mount works without the wave context or a header', (t) => {
  const { win } = page(t);
  globalThis.document.querySelector = () => null;
  globalThis.location.hash = '#/';
  assert.doesNotThrow(() => mount(undefined, { win, doc: globalThis.document }));
  assert.doesNotThrow(() => mount(undefined, { win: null, doc: null }));
});

test('the crossing handshake: nav emits one request; unhandled, nothing moves and nothing closes', (t) => {
  const { dom, win } = page(t);
  const html = globalThis.document.documentElement;
  const tableau = dom.add('div', 'tableau');
  tableau.hidden = true;
  let writes = 0;
  win.history = { state: null, replaceState: () => { writes += 1; }, pushState: () => { writes += 1; }, back: () => { writes += 1; } };
  const heard = [];
  let handle = true;
  const bus = { emit: (type, detail) => { if (handle) detail.handled = true; heard.push({ type, ...detail }); }, on() {} };
  const clicks = [];
  globalThis.document.createElement = ((make) => (tag) => Object.assign(make(tag), {
    addEventListener: (type, fn) => { if (type === 'click') clicks.push(fn); },
  }))(globalThis.document.createElement);
  mount({ bus }, { win, doc: globalThis.document });
  const click = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    clicks[0](event);
    return event;
  };

  assert.equal(click().prevented, true, 'the link never follows its own #/');
  assert.deepEqual(heard, [{ type: 'room:navigate', to: 'entrance', from: '#/threads/x', via: 'button', handled: true }]);

  handle = false;
  click();
  assert.equal(heard.length, 2, 'one request per press');
  assert.equal(heard[1].handled, undefined);
  assert.equal(win.location.hash, '#/threads/x', 'unhandled: no hash move');
  assert.equal(writes, 0, 'no history entry');
  assert.equal(tableau.hidden, true, 'no entrance');
  assert.equal(html.classList.contains('tableau-open'), false);
  click();
  assert.equal(heard.length, 3, 'the control stays usable');
});
