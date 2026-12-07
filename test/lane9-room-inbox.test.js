import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { closeInbox, openInbox } from '../src/inbox/inbox.js';

async function start(dataDir) {
  const registry = loadRegistry({ dataDir });
  // The UI reads the one inbox, which asks the Board; keep tests off the real one.
  const boardClient = { origin: null, getJson: async () => { throw new Error('no Board in tests'); } };
  const server = createServer({ dataDir, registry, boardClient });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  return {
    server,
    async call(url, body) {
      const res = await fetch(`http://${HOST}:${server.address().port}${url}`, body === undefined ? {} : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    },
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

const base = '/api/room-inbox';

test('room inbox done and undo survive restart and leave source rows and decisions intact', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-lane9-'));
  const first = await start(dir);
  let room = first;
  t.after(async () => {
    if (room.server.listening) await room.stop();
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true });
  });
  const message = first.server.inbox.enqueue('grok', { text: 'Review the layout', threadId: 'thread-1' });
  openInbox(dir).enqueue({ id: 'delivery-1', agentId: 'gpt', text: 'Pending wake', meta: { chatId: 'thread-2' } });
  const { data: card } = await first.call('/api/coordinator/cards', { kind: 'yesno', prompt: 'Use the smaller layout?' });
  const inbox = await first.call(base);
  assert.equal(inbox.status, 200);
  assert.equal(inbox.data.undoToken, null);
  const { items: rows } = inbox.data;
  assert.equal(rows.length, 3);
  const messageId = `message:grok:${message.id}`;
  assert.equal(rows.find(({ id }) => id === messageId).threadId, 'thread-1');
  assert.equal(rows.find(({ id }) => id === 'delivery:delivery-1').threadId, 'thread-2');
  const decision = rows.find(({ kind }) => kind === 'decision');
  assert.match(decision.card.banner, /Not an approval/);

  assert.equal((await first.call(`${base}/done`, { id: 'missing' })).status, 404);
  assert.equal((await first.call(`${base}/done`, {})).status, 400);
  const done = await first.call(`${base}/done`, { id: messageId });
  assert.equal(done.status, 200);
  assert.equal(done.data.items.some(({ id }) => id === messageId), false);
  assert.equal((await first.call(`${base}/done`, { id: messageId })).data.undoToken, done.data.undoToken);
  const deliveryDone = await first.call(`${base}/done`, { id: 'delivery:delivery-1' });
  assert.equal(deliveryDone.status, 200);
  assert.equal(openInbox(dir).get('delivery-1').status, 'pending');
  const decisionDone = await first.call(`${base}/done`, { id: decision.id });
  assert.equal(decisionDone.status, 200);
  assert.deepEqual(decisionDone.data.items, []);
  assert.equal((await first.call(`${base}/undo`, { token: done.data.undoToken })).status, 409);
  assert.equal((await first.call('/api/agents/grok/inbox')).data.unread, 1);
  const cardPath = `/api/coordinator/cards/${card.id}`;
  assert.equal((await first.call(cardPath)).data.status, 'open');
  await first.stop();

  room = await start(dir);
  assert.deepEqual((await room.call(base)).data, decisionDone.data);
  const undone = await room.call(`${base}/undo`, { token: decisionDone.data.undoToken });
  assert.equal(undone.status, 200);
  assert.equal(undone.data.undoToken, null);
  assert.deepEqual(undone.data.items.map(({ id }) => id), [decision.id]);
  assert.equal((await room.call(`${base}/undo`, { token: decisionDone.data.undoToken })).status, 409);
  await room.stop();
  room = await start(dir);
  assert.deepEqual((await room.call(base)).data, undone.data);
});

test('a failed completion write leaves inbox selection and undo state intact', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-lane9-'));
  const room = await start(dir);
  t.after(async () => {
    await room.stop();
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true });
  });
  room.server.inbox.enqueue('grok', { text: 'Keep this visible' });
  const before = (await room.call(base)).data;
  const file = path.join(dir, 'room-inbox.json');
  fs.mkdirSync(file);
  const failed = await room.call(`${base}/done`, { id: before.items[0].id });
  assert.deepEqual(failed, { status: 500, data: { error: 'Could not save inbox changes' } });
  assert.deepEqual((await room.call(base)).data, before);
  fs.rmdirSync(file);
  assert.equal((await room.call(`${base}/done`, { id: before.items[0].id })).status, 200);
});

test('saving completion prunes rotated messages and delivered rows while retaining done rows still in the inbox', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-lane9-'));
  const room = await start(dir);
  t.after(async () => {
    await room.stop();
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true });
  });
  const box = room.server.inbox;
  const oldest = box.enqueue('grok', { text: 'Oldest message' });
  const oldestId = `message:grok:${oldest.id}`;
  const delivery = openInbox(dir);
  delivery.enqueue({ id: 'first', agentId: 'gpt', text: 'First pending delivery' });
  const done = (id) => room.call(`${base}/done`, { id });
  const savedIds = () => JSON.parse(fs.readFileSync(path.join(dir, 'room-inbox.json'), 'utf8')).done;

  assert.equal((await done(oldestId)).status, 200);
  assert.equal((await done('delivery:first')).status, 200);
  for (let i = 0; i < 200; i++) box.enqueue('grok', { text: `Message ${i}` });
  const newestId = `message:grok:${box.list('grok').items[0].id}`;
  const newest = await done(newestId);
  assert.equal(newest.status, 200);
  assert.deepEqual(savedIds(), ['delivery:first', newestId]);

  await delivery.wake('gpt', () => {});
  assert.equal((await room.call(`${base}/undo`, { token: newest.data.undoToken })).status, 200);
  assert.deepEqual(savedIds(), []);

  assert.equal((await done(newestId)).status, 200);
  const { data: card } = await room.call('/api/coordinator/cards', { kind: 'yesno', prompt: 'Keep the new layout?' });
  const cardId = `decision:${card.id}`;
  assert.equal((await done(cardId)).status, 200);
  assert.deepEqual(savedIds(), [newestId, cardId]);
});

test('room reads follow a reopened transport queue and stopping the room leaves that queue open', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-lane9-'));
  const room = await start(dir);
  t.after(async () => {
    if (room.server.listening) await room.stop();
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true });
  });
  openInbox(dir).enqueue({ id: 'first', agentId: 'gpt', text: 'First delivery' });
  assert.deepEqual((await room.call(base)).data.items.map(({ id }) => id), ['delivery:first']);

  closeInbox(dir);
  const reopened = openInbox(dir);
  reopened.enqueue({ id: 'second', agentId: 'gpt', text: 'Second delivery' });
  assert.deepEqual((await room.call(base)).data.items.map(({ id }) => id).sort(), ['delivery:first', 'delivery:second']);

  await room.stop();
  assert.equal(reopened.closed, false);
  assert.equal(openInbox(dir), reopened);
});

test('a Scout turn queued for TOP DAWG under its real Grok key shows as a delivery', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-lane9-'));
  const room = await start(dir);
  t.after(async () => {
    await room.stop();
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true });
  });
  // The key createGrokAgent().reply uses for Scout; test/hub-transport.test.js pins the same string.
  openInbox(dir).enqueue({
    id: 'scout-turn', agentId: 'grok-bot-scout', autoWake: false, text: 'Scout, check the layout',
    meta: { chatId: 'thread-scout', targetAgent: 'scout', targetName: 'Scout', expiresAt: Date.now() + 60_000 },
  });
  const { items } = (await room.call(base)).data;
  assert.deepEqual(items.map(({ id, kind, agent, threadId }) => ({ id, kind, agent, threadId })),
    [{ id: 'delivery:scout-turn', kind: 'delivery', agent: 'Scout', threadId: 'thread-scout' }]);
});

// Just enough DOM to run src/ui/lane9-inbox.js in Node against a real room server.
class FakeEl {
  constructor(tag) {
    Object.assign(this, { tag, children: [], attrs: new Map(), listeners: new Map(), textContent: '', open: false });
  }
  get firstChild() { return this.children[0] ?? null; }
  set innerHTML(_) { this.parts = new Map(); }
  querySelector(selector) {
    if (!this.parts.has(selector)) this.parts.set(selector, new FakeEl(selector));
    return this.parts.get(selector);
  }
  setAttribute(key, value) { this.attrs.set(key, String(value)); }
  removeAttribute(key) { this.attrs.delete(key); }
  append(...kids) { this.children.push(...kids); }
  replaceChildren(...kids) { this.children = kids; }
  contains(node) { return node === this || this.children.some((kid) => kid === node || kid.contains?.(node)); }
  focus() {}
  scrollIntoView() {}
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  showModal() { this.open = true; }
  close() { this.open = false; this.listeners.get('close')?.(); }
  text() { return [this.textContent, ...this.children.map((kid) => kid.text())].join(' ').trim(); }
}

// A browser-shaped EventSource: unnamed frames fire `message`, `event: x` frames fire `x`.
function eventSourceFor(origin, streams) {
  return class {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.controller = new AbortController();
      streams.push(this);
      fetch(origin + url, { signal: this.controller.signal }).then(async (res) => {
        this.opened = true;
        this.onopen?.();
        let buffer = '';
        for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
          buffer += chunk;
          let end;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const type = /^event: (.*)$/m.exec(frame)?.[1] ?? 'message';
            if (/^data:/m.test(frame)) for (const fn of this.listeners.get(type) ?? []) fn();
          }
        }
      }).catch(() => {});
    }
    addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
    close() { this.controller.abort(); }
  };
}

async function until(check, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a decision card opened while the Inbox dialog is open appears without a reopen', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-lane9-'));
  const room = await start(dir);
  const origin = `http://${HOST}:${room.server.address().port}`;
  const streams = [];
  let inFlight = 0;
  const realFetch = globalThis.fetch;
  const saved = Object.fromEntries(['document', 'location', 'EventSource', 'fetch'].map((k) => [k, globalThis[k]]));
  const elements = new Map();
  const body = new FakeEl('body');
  Object.assign(globalThis, {
    document: {
      body, activeElement: null,
      createElement: (tag) => new FakeEl(tag),
      getElementById: (id) => elements.get(id) ?? elements.set(id, new FakeEl(id)).get(id),
      querySelector: () => null,
      addEventListener() {},
    },
    location: { hash: '' },
    EventSource: eventSourceFor(origin, streams),
    fetch: async (url, init) => {
      if (typeof url !== 'string' || !url.startsWith('/api/')) return realFetch(url, init);
      inFlight++;
      try { return await realFetch(origin + url, init); } finally { inFlight--; }
    },
  });
  t.after(async () => {
    for (const stream of streams) stream.close();
    Object.assign(globalThis, saved);
    await room.stop();
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true });
  });

  await import('../src/ui/lane9-inbox.js');
  const [dialog] = body.children;
  const list = dialog.querySelector('#lane9-list');
  const status = dialog.querySelector('[role="status"]');
  document.getElementById('lane9-open').onclick();
  await until(() => streams.length && streams.every((s) => s.opened) && !inFlight && status.textContent === 'Inbox is clear.');

  const res = await realFetch(`${origin}/api/coordinator/cards`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'yesno', prompt: 'Ship the smaller layout?' }),
  });
  assert.equal(res.status, 201);
  await until(() => list.children.length === 1);
  assert.match(list.text(), /Decision Ship the smaller layout\?/);
  assert.equal(status.textContent, '');
  assert.equal(dialog.open, true);
  assert.deepEqual(streams.map(({ url }) => url), ['/api/events'], 'one stream: the room bus carries card events');
  dialog.close();
});
