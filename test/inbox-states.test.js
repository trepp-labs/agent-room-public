import assert from 'node:assert/strict';
import test from 'node:test';

class Element {
  children = [];
  attributes = new Map();
  parts = new Map();
  textContent = '';

  constructor(tag) { this.tag = tag; }

  set innerHTML(html) { this.markup = html; }
  get firstChild() { return this.children[0]; }
  querySelector(selector) {
    if (!this.parts.has(selector)) this.parts.set(selector, new Element(selector));
    return this.parts.get(selector);
  }
  setAttribute(key, value) { this.attributes.set(key, value); }
  getAttribute(key) { return this.attributes.get(key); }
  removeAttribute(key) { this.attributes.delete(key); }
  replaceChildren(...children) {
    this.children = [];
    this.append(...children);
  }
  append(...children) {
    for (const child of children) child.parent = this;
    this.children.push(...children);
  }
  replaceWith(replacement) {
    replacement.parent = this.parent;
    this.parent.children[this.parent.children.indexOf(this)] = replacement;
    this.parent = null;
  }
  contains(element) { return this === element || this.children.some((child) => child.contains(element)); }
  showModal() { this.open = true; }
  focus() { document.activeElement = this; }
  scrollIntoView() {}
  addEventListener() {}
}

const checkedAt = Date.parse('2026-12-05T17:00:00.000Z');
const sample = ['a', 'b'].map((id) => ({
  id: `message:${id}`, text: `Message ${id}`, kind: 'message',
  at: new Date(checkedAt).toISOString(), actions: ['edit', 'skip'],
}));
const settle = () => new Promise(setImmediate);
let fixtureId = 0;

async function mount(t) {
  const body = new Element('body');
  const trigger = new Element('button');
  const keys = new Map();
  const events = new Map();
  const requests = [];
  let stream;
  const saved = { document: globalThis.document, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  Object.assign(globalThis, {
    document: {
      body, activeElement: null,
      getElementById: () => trigger,
      createElement: (tag) => new Element(tag),
      querySelector: () => null,
      addEventListener: (event, handler) => keys.set(event, handler),
    },
    EventSource: class {
      constructor() { stream = this; }
      addEventListener(event, handler) { events.set(event, handler); }
    },
    fetch: (url, { method = 'GET', body } = {}) => {
      if (url === '/api/agents') return Promise.resolve(Response.json([]));
      return new Promise((resolve, reject) => { requests.push({ url, method, body, resolve, reject }); });
    },
  });
  t.after(() => Object.assign(globalThis, saved));

  const { inboxState } = await import(`../src/ui/lane9-inbox.js?fixture=${++fixtureId}`);
  const [dialog] = body.children;
  return {
    inboxState, dialog, requests, events, keys,
    stream: () => stream,
    open: () => trigger.onclick(),
    load: async (data = { items: sample }) => {
      trigger.onclick();
      requests.shift().resolve(Response.json(data));
      await settle();
    },
    list: dialog.querySelector('#lane9-list'),
    retry: dialog.querySelector('#lane9-retry'),
    detail: dialog.querySelector('#lane9-detail'),
    status: dialog.querySelector('[role="status"]'),
  };
}

test('loading reserves the inbox and shows the skeleton during a read', async (t) => {
  const { inboxState, open, dialog, list } = await mount(t);
  assert.deepEqual(inboxState(), { kind: 'loading', title: 'Checking the inbox…' });
  open();
  assert.equal(list.getAttribute('aria-busy'), 'true');
  assert.equal(dialog.querySelector('.lane9-skeleton').hidden, false);
});

test('a healthy empty response includes the completed check time', async (t) => {
  const { inboxState } = await mount(t);
  assert.deepEqual(inboxState({ checkedAt, data: { items: [], sources: { 'board-ask': 'ok' } } }), {
    kind: 'empty', title: 'Nothing waiting on you', note: 'Last checked at 9:00 AM PT',
  });
});

test('partial data names only failed sources and avoids a false all-clear', async (t) => {
  const { inboxState } = await mount(t);
  const sources = { message: 'ok', 'board-ask': 'error', parked: 'unknown' };
  assert.deepEqual(inboxState({ checkedAt, data: { items: sample, sources } }), {
    kind: 'partial', sources: 'Board unavailable', title: '',
  });
  assert.equal(inboxState({ checkedAt, data: { items: [], sources } }).title, 'No items from available sources');
});

test('failure explains the reason and Retry issues one GET across repeated clicks and a stream reconnect', async (t) => {
  const { inboxState, open, dialog, list, retry, requests, stream } = await mount(t);
  assert.deepEqual(inboxState({ error: 'Service unavailable' }), {
    kind: 'failed', title: 'Couldn’t load the inbox', note: 'Service unavailable',
  });
  open();
  stream().onopen();
  requests.shift().resolve(Response.json({ error: 'Service unavailable' }, { status: 503 }));
  await settle();
  assert.equal(dialog.getAttribute('data-state'), 'failed');
  assert.equal(dialog.querySelector('.lane9-state-note').textContent, 'Service unavailable');
  assert.equal(list.getAttribute('aria-busy'), 'false');
  assert.equal(retry.hidden, false);
  const retried = retry.onclick();
  retry.onclick();
  stream().onopen();
  assert.deepEqual(requests.map(({ url, method }) => ({ url, method })), [{ url: '/api/inbox', method: 'GET' }]);
  assert.equal(list.getAttribute('aria-busy'), 'true');
  requests.shift().resolve(Response.json({ items: sample, sources: { 'board-ask': 'error' } }));
  await retried;
  assert.equal(dialog.getAttribute('data-state'), 'partial');
  assert.equal(dialog.querySelector('.lane9-sources').textContent, 'Board unavailable');
  assert.equal(retry.hidden, true);
  assert.equal(list.children.length, 2);
});

test('arrow keys update the listbox selection and keep the park hooks', async (t) => {
  const { dialog, list, detail, keys, load } = await mount(t);
  await load();
  assert.equal(dialog.id, 'lane9-inbox');
  assert.match(dialog.markup, /id="lane9-list" role="listbox"/);
  assert.match(dialog.markup, /id="lane9-detail"/);
  assert.match(dialog.markup, /class="lane9-foot"[^]*<p role="status"/);
  assert.match(dialog.markup, /class="lane9-state"[^]*aria-live="polite"/);
  const [first, second] = list.children;
  assert.equal(first.className, 'lane9-option');
  assert.equal(first.getAttribute('role'), 'option');
  assert.equal(first.id, 'lane9-item-message:a');
  assert.equal(first.children.find((child) => child.tag === 'strong').textContent, 'Message a');
  assert.equal(detail.children.at(-1).className, 'lane9-actions');
  const keydown = keys.get('keydown');
  for (const [key, row] of [['ArrowDown', second], ['ArrowUp', first]]) {
    let handled = false;
    keydown({ key, target: list, preventDefault: () => { handled = true; } });
    assert.equal(handled, true);
    assert.equal(list.getAttribute('aria-activedescendant'), row.id);
    assert.equal(row.getAttribute('aria-selected'), 'true');
    assert.equal(list.children.find((option) => option !== row).getAttribute('aria-selected'), 'false');
  }
});

test('a rendering TypeError is distinct from a failed fetch', async (t) => {
  const { open, dialog, requests } = await mount(t);
  open();
  const createElement = document.createElement;
  document.createElement = (tag) => {
    if (tag === 'strong') throw new TypeError('Could not render the item.');
    return createElement(tag);
  };
  requests.shift().resolve(Response.json({ items: sample }));
  await settle();
  assert.equal(dialog.getAttribute('data-state'), 'failed');
  assert.equal(dialog.querySelector('.lane9-state-note').textContent, 'Could not render the item.');
});

test('a failed background refresh preserves the selected card and an unsent reply', async (t) => {
  const { dialog, detail, events, requests, list, status, retry, load } = await mount(t);
  await load({ items: sample, sources: { 'board-ask': 'error' } });
  list.children[1].onclick();
  detail.children.at(-1).firstChild.onclick();
  const editor = detail.children.at(-1);
  editor.firstChild.value = 'Keep this draft';
  const refreshed = events.get('thread')();
  requests.shift().reject(new TypeError('Failed to fetch'));
  await refreshed;
  assert.equal(dialog.getAttribute('data-state'), 'partial');
  assert.equal(dialog.querySelector('.lane9-sources').textContent, 'Board unavailable');
  assert.equal(retry.hidden, true);
  assert.equal(list.children.length, 2);
  assert.equal(list.getAttribute('aria-activedescendant'), 'lane9-item-message:b');
  assert.equal(detail.children.at(-1), editor);
  assert.equal(editor.firstChild.value, 'Keep this draft');
  assert.equal(document.activeElement, editor.firstChild);
  assert.equal(status.textContent, 'Couldn’t reach the room.');
});

test('a failed Send and failed follow-up read preserve the draft and send error', async (t) => {
  const { dialog, detail, requests, list, status, load } = await mount(t);
  await load();
  detail.children.at(-1).firstChild.onclick();
  const editor = detail.children.at(-1);
  editor.firstChild.value = 'My unsent reply';
  editor.onsubmit({ preventDefault() {} });
  const send = requests.shift();
  assert.equal(send.method, 'POST');
  assert.equal(send.url, '/api/inbox/act');
  assert.deepEqual(JSON.parse(send.body), { id: 'message:a', action: 'edit', text: 'My unsent reply' });
  send.resolve(Response.json({ error: 'Could not send this reply.' }, { status: 503 }));
  await settle();
  const read = requests.shift();
  assert.equal(read.url, '/api/inbox');
  read.resolve(Response.json({ error: 'Inbox temporarily unavailable.' }, { status: 503 }));
  await settle();
  assert.equal(dialog.getAttribute('data-state'), 'ready');
  assert.equal(list.children.length, 2);
  assert.equal(detail.children.at(-1), editor);
  assert.equal(editor.firstChild.value, 'My unsent reply');
  assert.equal(status.textContent, 'Could not send this reply.');
});
