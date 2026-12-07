// Small fixes from the Dec 4 click-through (lane C1-L9): the #main focus ring, the thread header line,
// one failed-send notice, the inbox's no-thread Enter, the hearth label, and the pop picture.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createSendError } from '../src/ui/send-error.js';
import { accompanyBanner } from '../src/ui/banner-layers.js';
import { paintHearthPaper } from '../src/ui/hearth-paper.js';
import { installDom } from './helpers.js';

const read = (file) => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
const appCss = read('ui/app.css');
const html = read('ui/index.html');

// 1. Enter at the entrance focuses #main for screen readers; no ring is painted around the column.
test('#main takes script focus without a visible ring', () => {
  assert.match(html, /<main class="stage" id="main" tabindex="-1">/, '#main is a script focus target, not a Tab stop');
  const rule = /#main:focus,\s*#main:focus-visible\s*\{([^}]*)\}/.exec(appCss);
  assert.ok(rule, 'app.css has a #main focus rule');
  assert.match(rule[1], /outline:\s*none/);
  // The ID selector outranks the :where(...):focus-visible ring in cockpit-a11y.css, which loads later.
  assert.match(read('ui/cockpit-a11y.css'), /:where\([^)]*\[tabindex\][^)]*\):focus-visible/);
});

// 2. Previous, Next, Call and Entrance stay on one line beside the title at 1280.
test('the thread header actions keep one line on a wide window', () => {
  assert.match(appCss, /\.thread-head > :first-child \{[^}]*min-width:\s*0/);
  assert.match(appCss, /\.thread-head \.voice-actions \{[^}]*flex-wrap:\s*nowrap/);
  const narrow = /@media \(max-width: 1200px\) \{(\s*\.thread-head[^@]*?)\n\}/.exec(appCss)?.[1] ?? '';
  assert.match(narrow, /\.thread-head \.voice-actions \{[^}]*flex-wrap:\s*wrap/, 'the actions may wrap only at 1200px and below');
  // A wrapped phone header keeps the title at its own width instead of squeezing it beside the actions.
  assert.match(narrow, /\.thread-head > :first-child \{\s*flex:\s*0 1 auto;\s*\}/);
});

// 2b. Above 980px both side panels show, so the thread column is the window minus both of them. Until the actions may
// wrap, the title keeps a usable width beside one line of actions; at 1000px it was squeezed to ~25px under Previous.
test('the thread header title is never squeezed beside one line of actions', () => {
  const grid = /grid-template-columns:\s*(\d+)px minmax\(0, 1fr\) (\d+)px;/.exec(appCss);
  assert.ok(grid, 'the page grid has two fixed side panels');
  const panels = Number(grid[1]) + Number(grid[2]);
  assert.match(appCss, /@media \(max-width: 980px\) \{\s*body \{ grid-template-columns: 240px minmax\(0, 1fr\);/, 'the right panel leaves the row only at 980px and below');
  assert.match(appCss, /\.panel-head, \.thread-head \{[^}]*gap: 12px;\s*padding: 14px 18px 8px;/);
  const wrapAt = Math.max(...[...appCss.matchAll(/@media \(max-width: (\d+)px\) \{([^@]*?)\n\}/g)]
    .filter(([, , body]) => /\.thread-head \.voice-actions \{[^}]*flex-wrap:\s*wrap/.test(body))
    .map(([, px]) => Number(px)));
  // A solo seat's Previous, Next, Call and Entrance measure 322px in headless Chrome; 120px holds a seat name.
  const titleAt = (width) => width - panels - 2 * 18 - 12 - 322;
  for (let width = 981; width <= 1600; width++) {
    if (width > wrapAt) assert.ok(titleAt(width) >= 120, `at ${width}px the title gets ${titleAt(width)}px beside one line of actions`);
  }
  assert.ok(wrapAt < 1280 && titleAt(1280) >= 250, 'at 1280 the actions stay on one line beside a roomy title');
});

// 3. A failed send says why once.
function line() {
  return { textContent: '', hidden: true };
}

test('a failure the seat\'s reply already explains leaves the red line empty, in either order', () => {
  const reason = "Claude isn't connected: hub offline";
  const failed = { id: 'r1', role: 'agent', agent: 'claude', text: reason, meta: { error: true } };

  const replyFirst = line();
  const a = createSendError(replyFirst);
  a.show('');
  a.row(failed);
  a.show(reason);
  assert.equal(replyFirst.hidden, true);
  assert.equal(replyFirst.textContent, '');

  const errorFirst = line();
  const b = createSendError(errorFirst);
  b.show('');
  b.show(reason);
  assert.equal(errorFirst.hidden, false, 'the line shows until the reply row lands');
  b.row(failed);
  assert.equal(errorFirst.hidden, true);
  assert.equal(errorFirst.textContent, '');
});

test('failures no reply explains still show the red line', () => {
  const el = line();
  const errors = createSendError(el);
  errors.row({ id: 'r1', role: 'agent', text: 'A normal reply.' });
  errors.show('text required');
  assert.equal(el.hidden, false);
  assert.equal(el.textContent, 'text required');
  // A plain reply with the same words is not a failure note.
  errors.row({ id: 'r2', role: 'agent', text: 'text required' });
  assert.equal(el.hidden, false);
  // A new send clears the line and forgets older failure replies.
  errors.row({ id: 'r3', role: 'agent', text: 'Grok isn\'t connected: x', meta: { error: true } });
  errors.show('');
  assert.equal(el.hidden, true);
  errors.show('Grok isn\'t connected: x');
  assert.equal(el.hidden, false, 'a reply from an earlier send does not hide a new failure');
  // The room stores the first 500 characters of the reason.
  const long = `Claude isn't connected: ${'x'.repeat(600)}`;
  errors.show('');
  errors.row({ id: 'r4', role: 'agent', text: long.slice(0, 500), meta: { error: true } });
  errors.show(long);
  assert.equal(el.hidden, true);
});

test('app.js paints the send error through send-error.js, and the room serves it', () => {
  const app = read('ui/app.js');
  assert.match(app, /import \{ createSendError \} from '\.\/send-error\.js';/);
  assert.match(app, /sendError\.row\(row\);/);
  assert.match(app, /if \(inThread\(threadId\)\) sendError\.show\(message\);/);
  assert.match(read('api/routes.js'), /\['\/ui\/send-error\.js', 'send-error\.js'\]/);
});

// 5. "Outcome or split" is read once.
test('the hearth pass select has its own label and the text field does not repeat it', (t) => {
  const block = /<div class="field" id="hearth-pass-field" hidden>([\s\S]*?)<\/div>/.exec(html);
  assert.ok(block, 'the pass field is a div, not a label wrapping the select');
  assert.match(block[1], /<label for="hearth-pass">Outcome or split<\/label>\s*<select id="hearth-pass"/);
  assert.doesNotMatch(block[1], /<label[^>]*>[^<]*<select/, 'no label wraps the select');
  assert.equal(html.match(/>Outcome or split</g)?.length, 1, 'the words appear once in the markup');

  const dom = installDom(t);
  dom.add('span', 'hearth-idea');
  const label = dom.add('label', 'hearth-text-label');
  paintHearthPaper({ idea: 'Ship it.', outcome: '', split: '', stopped: false, passes: 1 }, document);
  assert.equal(label.textContent, 'Line');
  paintHearthPaper({ idea: '', outcome: '', split: '', stopped: false, passes: 0 }, document);
  assert.equal(label.textContent, 'Idea');
});

// 6. The pop picture never covers the Awareness cards in a thread, and its button says what it does.
test('the pop is hidden while a thread is open and its button is named for what it does', (t) => {
  const css = read('ui/banner-layers.css');
  assert.match(css, /body:has\(#view-thread:not\(\[hidden\]\)\) \.banner-pop \{\s*display:\s*none;\s*\}/);
  const dom = installDom(t);
  dom.add('ol', 'house-timeline');
  const painted = accompanyBanner('Agent Room', { kind: 'seat', setTimer: () => 1, doc: document });
  assert.equal(painted.pop.getAttribute('aria-label'), 'Close the picture');
  assert.notEqual(painted.pop.getAttribute('aria-label'), 'Agent Room', 'the button is not named for the project');
});

// 4. Enter on an inbox item with no thread says so, politely, in the footer's status line.
class FakeEl {
  constructor(tag) {
    Object.assign(this, { tag, children: [], attrs: new Map(), parts: new Map(), textContent: '', open: false, focused: 0 });
  }
  get firstChild() { return this.children[0] ?? null; }
  set innerHTML(markup) { this.markup = markup; this.parts = new Map(); }
  querySelector(selector) {
    if (!this.parts.has(selector)) this.parts.set(selector, new FakeEl(selector));
    return this.parts.get(selector);
  }
  setAttribute(key, value) { this.attrs.set(key, String(value)); }
  removeAttribute(key) { this.attrs.delete(key); }
  append(...kids) { this.children.push(...kids); }
  replaceChildren(...kids) { this.children = kids; }
  contains(node) { return node === this || this.children.some((kid) => kid === node || kid.contains?.(node)); }
  focus() { this.focused += 1; }
  scrollIntoView() {}
  addEventListener() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
}

test('Enter on a delivery with no thread says "This item has no conversation yet."', async (t) => {
  const saved = Object.fromEntries(['document', 'location', 'EventSource', 'fetch', 'window'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const elements = new Map();
  const body = new FakeEl('body');
  let keydown = null;
  const items = [
    { id: 'delivery:x', kind: 'delivery', agent: 'scout', text: 'Delivered to Scout', actions: ['open', 'skip'], detail: {} },
    { id: 'message:y', kind: 'message', agent: 'scout', text: 'A reply', threadId: 'thread-y', actions: ['open'], detail: {} },
  ];
  const opened = [];
  const globals = {
    document: {
      body, activeElement: null,
      createElement: (tag) => new FakeEl(tag),
      getElementById: (id) => elements.get(id) ?? elements.set(id, new FakeEl(id)).get(id),
      querySelector: () => null,
      addEventListener(type, fn) { if (type === 'keydown') keydown = fn; },
    },
    location: { hash: '#/' },
    window: { open: (...args) => opened.push(args) },
    EventSource: class { addEventListener() {} close() {} },
    fetch: async (url) => ({
      ok: true,
      json: async () => (url === '/api/agents' ? [{ id: 'scout', name: 'Scout' }] : { items, undoToken: null }),
    }),
  };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  t.after(() => {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  });

  await import('../src/ui/lane9-inbox.js');
  const [dialog] = body.children;
  assert.match(dialog.markup, /<footer class="lane9-foot">\s*<p role="status"><\/p>/, 'the status line is a polite live region');
  const list = dialog.querySelector('#lane9-list');
  const status = dialog.querySelector('[role="status"]');
  const heading = () => dialog.querySelector('#lane9-detail').children[0];
  document.getElementById('lane9-open').onclick();
  for (let i = 0; i < 50 && list.children.length !== 2; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(list.children.length, 2);
  assert.equal(status.textContent, '');

  const press = (key) => {
    const event = { key, target: list, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    keydown(event);
    return event;
  };
  const enter = press('Enter');
  assert.equal(enter.defaultPrevented, true);
  assert.equal(status.textContent, 'This item has no conversation yet.');
  assert.equal(location.hash, '#/', 'nothing navigates');
  assert.deepEqual(opened, []);
  assert.equal(dialog.open, true);
  assert.equal(heading().textContent, 'Delivered to Scout');

  // Selecting another item clears the line; an item with a thread still opens it.
  press('j');
  assert.equal(status.textContent, '');
  press('Enter');
  assert.equal(location.hash, '#/threads/thread-y');
  assert.equal(dialog.open, false);
});
