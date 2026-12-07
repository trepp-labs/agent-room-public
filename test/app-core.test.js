import test from 'node:test';
import assert from 'node:assert/strict';
import { api, createDrafts, createNavigation, createSerialRefresh, replaceKeepingFocus } from '../src/ui/app-core.js';

function withFetch(t, impl) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  t.after(() => { globalThis.fetch = original; });
}

test('api says the room server is not answering when the request never lands', async (t) => {
  withFetch(t, async () => { throw new TypeError('Failed to fetch'); });
  await assert.rejects(api('/api/home'), { message: 'the room server is not answering' });
});

test('api keeps an aborted request as an abort', async (t) => {
  withFetch(t, async () => { throw new DOMException('aborted', 'AbortError'); });
  await assert.rejects(api('/api/home'), { name: 'AbortError' });
});

test('api names the status when an error answer is not JSON', async (t) => {
  withFetch(t, async () => new Response('<html>Bad Gateway</html>', { status: 502, statusText: 'Bad Gateway' }));
  await assert.rejects(api('/api/home'), { message: 'the room server answered 502 Bad Gateway' });
});

test('api passes the server error text and returns JSON bodies', async (t) => {
  withFetch(t, async (url, init) => {
    if (url === '/bad') return Response.json({ error: 'pick a project' }, { status: 400 });
    return Response.json({ echo: JSON.parse(init.body), type: init.headers['content-type'] });
  });
  await assert.rejects(api('/bad'), { message: 'pick a project' });
  assert.deepEqual(await api('/ok', { method: 'POST', body: { a: 1 } }), { echo: { a: 1 }, type: 'application/json' });
});

test('api reports an unreadable success body instead of a parse error', async (t) => {
  withFetch(t, async () => new Response('not json', { status: 200 }));
  await assert.rejects(api('/api/home'), { message: 'the room server sent an unreadable answer' });
});

test('a page change that lands late cannot paint over a newer one, and only the newest releases the composer', () => {
  let hash = '#/threads/a';
  const pages = createNavigation(() => hash);
  assert.equal(pages.loading, false);
  const first = pages.begin();
  assert.equal(pages.loading, true);
  hash = '#/threads/b';
  const second = pages.begin();
  assert.equal(first(), false);
  assert.equal(second(), true);
  first.end();
  assert.equal(pages.loading, true, 'the older change finishing late keeps sends held');
  second.end();
  assert.equal(pages.loading, false);
});

test('a redraw guard outside a page change goes stale when the page changes', () => {
  let hash = '#/agents/claude';
  const pages = createNavigation(() => hash);
  const redraw = pages.guard();
  assert.equal(redraw(), true);
  hash = '#/';
  assert.equal(redraw(), false, 'a hash change alone makes it stale');
  hash = '#/agents/claude';
  pages.begin();
  assert.equal(redraw(), false, 'a new page change makes it stale even on the same hash');
});

test('each chat keeps its own draft, and a draft never follows into another chat', () => {
  const drafts = createDrafts();
  assert.equal(drafts.open('a', ''), '');
  assert.equal(drafts.open('b', 'half a thought for a'), '', 'b starts empty');
  assert.equal(drafts.open('b', 'for b'), 'for b', 'reopening the same chat keeps the composer');
  assert.equal(drafts.open('a', 'for b'), 'half a thought for a');
  assert.equal(drafts.open('b', ''), 'for b');
  assert.equal(drafts.open('a', ''), '', 'a sent or cleared draft stays cleared');
});

test('refreshes run one at a time and fold the asks made meanwhile into one more read', async () => {
  const calls = [];
  let inFlight = 0;
  let release;
  const queue = createSerialRefresh(async () => {
    inFlight++;
    assert.equal(inFlight, 1, 'never two reads at once');
    calls.push(calls.length);
    await new Promise((resolve) => { release = resolve; });
    inFlight--;
  });
  const first = queue();
  queue();
  queue();
  await null;
  await null;
  assert.deepEqual(calls, [0], 'asks in the same turn fold into the first read');
  const second = queue();
  queue();
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [0, 1], 'asks made during a read become one read after it');
  release();
  await Promise.all([first, second]);
  assert.equal(first, second, 'every ask resolves once the reads it asked for are done');
  assert.deepEqual(calls, [0, 1]);
  const failing = createSerialRefresh(async () => { throw new Error('offline'); });
  await failing();
});

test('a redraw puts keyboard focus back on the replacement node with the same key', () => {
  const node = (key) => ({ dataset: { key }, focused: false, focus() { this.focused = true; } });
  const box = (children) => ({
    children,
    contains(target) { return this.children.includes(target); },
    replaceChildren(...next) { this.children = next; },
    querySelectorAll() { return this.children.filter((child) => child.dataset.key); },
  });
  const old = [node('agent:claude'), node('agent:grok')];
  const list = box(old);
  const fresh = [node('agent:claude'), node('agent:grok')];
  replaceKeepingFocus(list, fresh, old[1]);
  assert.equal(list.children[1], fresh[1]);
  assert.deepEqual(fresh.map((item) => item.focused), [false, true]);

  const elsewhere = node('composer');
  const again = [node('agent:claude')];
  replaceKeepingFocus(list, again, elsewhere);
  assert.equal(again[0].focused, false, 'focus outside the box is left alone');
  replaceKeepingFocus(list, [node('agent:grok')], again[0]);
  assert.equal(list.children[0].focused, false, 'a node that went away takes focus nowhere');
});
