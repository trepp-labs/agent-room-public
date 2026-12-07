import assert from 'node:assert/strict';
import test from 'node:test';

class Element {
  children = [];
  attributes = new Map();
  selectors = new Map();
  value = '';
  writes = 0;
  styles = new Map();

  constructor(tag, doc) {
    this.tag = tag;
    this.doc = doc;
    this.style = { setProperty: (key, value) => this.styles.set(key, value) };
  }

  get firstChild() { return this.children[0]; }
  get textContent() { return this.value + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) { this.value = value ?? ''; this.children = []; this.writes++; }
  set innerHTML(value) { this.markup = value; }
  setAttribute(key, value) { this.attributes.set(key, value); }
  getAttribute(key) { return this.attributes.get(key); }
  removeAttribute(key) { this.attributes.delete(key); }
  querySelector(selector) {
    if (!this.selectors.has(selector)) this.selectors.set(selector, new Element(selector, this.doc));
    return this.selectors.get(selector);
  }
  append(...children) { for (const child of children) child.parent = this; this.children.push(...children); }
  replaceChildren(...children) { this.textContent = ''; this.append(...children); }
  replaceWith(node) { node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this), 1, node); }
  contains(node) { return this === node || this.children.some((child) => child.contains(node)); }
  focus() { this.doc.activeElement = this; }
  showModal() { this.open = true; }
  scrollIntoView() {}
  addEventListener() {}
}

const NOW = Date.parse('2026-12-05T22:00:00Z');
const AT = new Date(NOW - 600_000).toISOString();
const row = (kind, fields = {}) => ({
  id: `${kind}:sample`, kind, at: AT, agent: 'dot', text: 'Review this request.', actions: ['skip'], ...fields,
});
const decision = row('decision', {
  text: 'Use the shorter template? Here is the background.',
  actions: ['approve', 'skip'], detail: { options: ['yes', 'no'] },
});
const ask = row('board-ask', { agent: null, actions: ['open', 'skip'], link: 'http://127.0.0.1:4311/#asks' });
const fixtures = [
  [decision, 'Record your pick', 'Dot'],
  [ask, 'Open Deck', 'Board'],
  [row('message', { actions: ['edit', 'open', 'skip'], threadId: 'shared' }), 'Posts your reply', 'Dot'],
  [row('delivery', { actions: ['open', 'skip'], threadId: 'shared' }), 'Opens the room conversation', 'Dot'],
  [row('blocked', { actions: ['approve', 'edit', 'skip'], detail: { reason: '<img onerror=alert(1)>' } }), 'Clear blocker', 'Dot'],
  [row('stuck', { actions: ['nudge', 'release', 'skip'], detail: { state: 'stuck' } }), 'Frees the stale claim', 'Dot'],
  [row('mismatch', { detail: { chatSays: 'Done.', recordSays: 'Queued.' } }), 'Task record', 'Dot'],
  [row('unproven'), 'What you can do', 'Dot'],
  [row('parked'), 'What you can do', 'Dot'],
  [row('stale-stamp', { agent: null }), 'Stale', 'Room'],
];

let id = 0;
async function mount(t, sample = [], arrivingOnUndo = []) {
  const keys = new Map();
  const doc = { addEventListener: (event, listener) => keys.set(event, listener), querySelector: () => null };
  const parts = new Map();
  const trigger = new Element('button', doc);
  Object.assign(doc, {
    createElement: (tag) => new Element(tag, doc),
    getElementById: () => trigger,
    body: new Element('body', doc),
  });
  doc.activeElement = doc.body;
  const requests = [];
  let items = sample;
  let skipped;
  t.mock.method(Date, 'now', () => NOW);
  const saved = { document: globalThis.document, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  t.after(() => Object.assign(globalThis, saved));
  Object.assign(globalThis, {
    document: doc,
    EventSource: class {
      addEventListener(type, listener) { parts.set(type, listener); }
    },
    fetch: async (url, init) => {
      if (url === '/api/agents') {
        return Response.json([
          { id: 'other', name: 'Dot', initials: 'XX', color: '#000000' },
          { id: 'dot', name: 'Dot', avatar: 'CD', color: '#3dbe86' },
        ]);
      }
      if (url === '/api/inbox/act') {
        const action = JSON.parse(init.body);
        requests.push(action);
        if (action.action === 'skip') skipped = items.find(({ id }) => id === action.id);
        items = items.filter((item) => item.id !== action.id);
      }
      if (url === '/api/room-inbox/undo') {
        assert.deepEqual(JSON.parse(init.body), { token: 'skip-token' });
        items = [...arrivingOnUndo, skipped];
        skipped = undefined;
      }
      return Response.json({ items, undoToken: skipped ? 'skip-token' : null });
    },
  });
  const helpers = await import(`../src/ui/lane9-inbox.js?detail=${++id}`);
  const [dialog] = doc.body.children;
  const ready = async () => { trigger.onclick(); await new Promise(setImmediate); };
  return {
    ...helpers, ready, doc, dialog, requests, refresh: () => parts.get('inbox')(),
    detail: dialog.querySelector('#lane9-detail'),
    list: dialog.querySelector('#lane9-list'),
    status: dialog.querySelector('[role="status"]'),
    empty: dialog.querySelector('.lane9-state-title'),
    press: (key) => keys.get('keydown')({ key, target: doc.activeElement, preventDefault() {} }),
  };
}

test('action descriptions reflect the room action and which paths have Undo', async (t) => {
  const { answerEffect } = await mount(t);
  assert.match(answerEffect(decision, 'approve', 'no'), /“no”.*closes the card/);
  assert.match(answerEffect(decision, 'approve', 'the short one'), /“the short one”/);
  assert.match(answerEffect(ask, 'open'), /Deck in a new tab/);
  assert.match(answerEffect(row('message'), 'edit'), /Posts your reply/);
  assert.match(answerEffect(row('blocked'), 'approve'), /Clears the blocker/);
  assert.match(answerEffect(row('blocked'), 'edit'), /Saves your note.*clears the blocker/);
  assert.match(answerEffect(row('stuck'), 'nudge'), /queues a check-in/);
  assert.match(answerEffect(row('stuck'), 'release'), /Frees the stale claim/);
  for (const [item] of fixtures) assert.match(answerEffect(item, 'skip'), /Undo \(U\).*before you skip another/);
});

test('age and stale state use the timestamp and source signals independently', async (t) => {
  const { itemTiming } = await mount(t);
  assert.deepEqual(itemTiming(decision, NOW), { age: '10 min ago', stale: false });
  for (const at of [undefined, 'bad', new Date(NOW + 1).toISOString()]) {
    assert.deepEqual(itemTiming({ ...decision, at }, NOW), { age: 'Age unknown', stale: false });
  }
  assert.equal(itemTiming(row('stale-stamp'), NOW).stale, true);
  assert.equal(itemTiming(row('stuck', { detail: { state: 'dead' } }), NOW).stale, true);
  assert.equal(itemTiming(row('stuck', { detail: { state: 'slow' } }), NOW).stale, false);
});

test('long text is capped initially and expands in bounded increments', async (t) => {
  const sample = row('blocked', { detail: { reason: 'x'.repeat(1_000_000) } });
  const { truncateDetail, ready, detail } = await mount(t, [sample]);
  assert.deepEqual(truncateDetail('abc', 3), { text: 'abc', more: false });
  assert.deepEqual(truncateDetail('a💡b', 2), { text: 'a…', more: true });
  await ready();
  const notes = detail.children.find((child) => child.tag === 'details');
  const [summary, preview, more] = notes.children;
  assert.equal(summary.tag, 'summary');
  assert.equal(preview.textContent.length, 1201);
  assert.equal(more.textContent, 'Show more');
  more.onclick();
  assert.equal(preview.textContent.length, 2401);
});

test('each kind paints its own request and response, retaining the park and proof hooks', async (t) => {
  const { ready, dialog, detail, list } = await mount(t, fixtures.map(([item]) => item));
  await ready();
  assert.equal(dialog.id, 'lane9-inbox');
  assert.match(dialog.markup, /id="lane9-list"[^]*id="lane9-detail"[^]*class="lane9-foot"[^]*role="status"/);
  for (const [i, [item, effect, name]] of fixtures.entries()) {
    const option = list.children[i];
    assert.equal(option.id, `lane9-item-${item.id}`);
    assert.equal(option.children.find((child) => child.tag === 'strong').textContent, item.text);
    option.onclick();
    assert.equal(detail.firstChild.tag, 'h2');
    assert.ok(detail.children.some((child) => child.tag === 'h3'));
    assert.ok(detail.textContent.includes(effect));
    assert.equal(detail.children[1].children.find((child) => child.tag === 'strong').textContent, name);
    assert.equal(detail.children.at(-1).className, 'lane9-actions');
  }
  list.children[0].onclick();
  assert.equal(detail.firstChild.textContent, 'Use the shorter template?');
  assert.equal(detail.children[1].firstChild.textContent, 'CD');
  assert.equal(detail.children[1].firstChild.styles.get('--lane9-seat'), '#3dbe86');
  assert.match(detail.textContent, /Nothing is spent or sent outside the room/);
  list.children[4].onclick();
  assert.ok(detail.textContent.includes('<img onerror=alert(1)>'));
  assert.equal(detail.children.find((child) => child.tag === 'details').children[1].tag, 'p');
});

test('answer moves focus to the next item and then to the empty state, with one announcement per action', async (t) => {
  const second = { ...decision, id: 'decision:second' };
  const { ready, detail, list, empty, status, requests, doc, refresh } = await mount(t, [decision, second]);
  await ready();
  const answerNo = async () => {
    const choices = detail.children.find((child) => child.className?.includes('lane9-choices'));
    const no = choices.children.find((child) => child.getAttribute('aria-keyshortcuts') === '2');
    no.focus();
    await no.onclick();
  };
  assert.equal(status.getAttribute('aria-live'), 'polite');
  await answerNo();
  assert.equal(doc.activeElement, list);
  assert.equal(list.getAttribute('aria-activedescendant'), 'lane9-item-decision:second');
  const announced = status.writes;
  await refresh();
  assert.equal(status.writes, announced);
  await answerNo();
  assert.equal(doc.activeElement, empty);
  assert.equal(status.textContent, 'Answer recorded.');
  assert.equal(status.writes, announced + 1);
  assert.deepEqual(requests, [decision, second].map(({ id }) => ({ id, action: 'approve', choice: 'no' })));
});

test('gated decisions show the server approval notice alongside the Deck action', async (t) => {
  const banner = 'Not an approval: approvals happen in the Deck or with Warren directly';
  const gated = ['spend', 'merge', 'contact', 'share', 'rules'].map((gate) => ({
    ...decision, id: `decision:${gate}`, link: ask.link, actions: ['open', 'skip'],
    detail: { ...decision.detail, banner, gateFlags: [gate] },
  }));
  const { ready, detail, list } = await mount(t, gated);
  await ready();
  for (const option of list.children) {
    option.onclick();
    assert.equal(detail.children.find((child) => child.className === 'lane9-banner')?.textContent, banner);
    assert.match(detail.textContent, /Open Deck/);
    assert.ok(!detail.children.some((child) => child.className?.includes('lane9-choices')));
  }
});

test('the heading keeps abbreviations and decimals within the first sentence', async (t) => {
  const examples = [
    'Compare compact vs. wide.',
    'Use an existing layout, e.g. Compact.',
    'Use the local one, i.e. the second copy.',
    'Check notes, diagrams, etc. before publishing.',
    'Ask Dr. Lee to review the 3.5-inch drawing.',
    'Use version 3.5 for the test.',
  ];
  const { ready, detail, list } = await mount(t, examples.map((line, index) => ({
    ...decision, id: `decision:${index}`, text: `${line} This is background.`,
  })));
  await ready();
  for (const [i, option] of list.children.entries()) {
    option.onclick();
    assert.equal(detail.firstChild.textContent, examples[i]);
    assert.match(detail.children.find((child) => child.tag === 'details').textContent, /This is background\./);
  }
});

test('Undo from the empty state focuses the restored option even if another item arrives', async (t) => {
  const { ready, detail, empty, list, doc, press, status } = await mount(t, [decision], [ask]);
  await ready();
  const skip = detail.children.at(-1).firstChild;
  skip.focus();
  await skip.onclick();
  assert.equal(doc.activeElement, empty);
  press('u');
  await new Promise(setImmediate);
  assert.equal(status.textContent, 'Restored.');
  assert.ok(doc.activeElement === list);
  assert.equal(list.getAttribute('aria-activedescendant'), `lane9-item-${decision.id}`);
  assert.equal(list.children[1].getAttribute('aria-selected'), 'true');
});

test('gated blockers offer Release blocker with the existing release action', async (t) => {
  const blocked = row('blocked', { link: ask.link, actions: ['open', 'release', 'skip'] });
  const { ready, detail, requests } = await mount(t, [blocked]);
  await ready();
  const control = detail.children.at(-1).children.find((child) => child.tag === 'button' && child.textContent === 'Release blocker');
  assert.ok(control);
  control.focus();
  await control.onclick();
  assert.deepEqual(requests, [{ id: blocked.id, action: 'release' }]);
});
