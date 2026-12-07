// Handoff status a person can read: Queued, Running, Review, Done.
// The word matches the task. Grade and effort stay. Model names stay off the wire and the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from '../src/server.js';
import { handoffOf } from '../src/coordinator/handoff.js';

const realFetch = globalThis.fetch;
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function models() {
  return [...fs.readFileSync(new URL('../config/grades.yaml', import.meta.url), 'utf8').matchAll(/^ {4}model:\s*(\S+)/gm)].map((match) => match[1]);
}

function assertNoModel(value) {
  const wire = typeof value === 'string' ? value : JSON.stringify(value);
  for (const model of models()) assert.equal(wire.includes(model), false, model);
  assert.equal(wire.includes('"model"'), false);
}

test('handoff words match the real phase, and carry grade and effort only', () => {
  const task = { grade: 'A', effort: 'high' };
  assert.deepEqual(handoffOf({ ...task, status: 'waiting' }), { status: 'queued', label: 'Queued', grade: 'A', effort: 'high' });
  assert.deepEqual(handoffOf({ ...task, status: 'ready' }), { status: 'queued', label: 'Queued', grade: 'A', effort: 'high' });
  assert.deepEqual(handoffOf({ ...task, status: 'claimed' }), { status: 'running', label: 'Running', grade: 'A', effort: 'high' });
  assert.deepEqual(handoffOf({ ...task, status: 'review' }), { status: 'review', label: 'Review', grade: 'A', effort: 'high' });
  assert.deepEqual(handoffOf({ ...task, status: 'done' }), { status: 'done', label: 'Done', grade: 'A', effort: 'high' });
  for (const status of ['blocked', 'stopped', 'failed', 'canceled']) {
    assert.equal(handoffOf({ ...task, status }), null, status);
  }
  assert.throws(() => handoffOf({ status: 'composing' }), /unexpected handoff status: composing/);
  const shown = handoffOf({ ...task, status: 'ready' });
  assert.equal(Object.hasOwn(shown, 'model'), false);
});

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-handoff-'));
  const server = createServer({ dataDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (url, body) => {
    const r = await realFetch(base + url, body === undefined ? {} : {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  };
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };
  return { dataDir, base, call, stop };
}

test('a handoff moves queued, running, review, done, and review is not done', async () => {
  const { call, stop } = await start();
  try {
    const fix = (await call('/api/coordinator/tasks', { title: 'fix auth', agent: 'claude', grade: 'A', effort: 'high' })).data;
    const next = (await call('/api/coordinator/tasks', { title: 'write the note', agent: 'gpt', grade: 'A', effort: 'medium', needs: [fix.id] })).data;
    assert.equal(fix.status, 'ready');
    assert.deepEqual(fix.handoff, { status: 'queued', label: 'Queued', grade: 'A', effort: 'high' });
    assert.equal(next.status, 'waiting');
    assert.equal(next.handoff.status, 'queued');
    assert.equal(next.handoff.grade, 'A');
    assert.equal(next.handoff.effort, 'medium');

    const early = await call(`/api/coordinator/tasks/${fix.id}/review`, {});
    assert.equal(early.status, 409);

    const held = await call(`/api/coordinator/tasks/${fix.id}/claim`, { agent: 'claude' });
    assert.equal(held.status, 200);
    assert.equal(held.data.task.status, 'claimed');
    assert.equal(held.data.task.handoff.status, 'running');
    assert.equal(held.data.task.handoff.label, 'Running');
    assert.equal(held.data.task.grade, 'A');
    assert.equal(held.data.task.effort, 'high');

    const sneaky = await call(`/api/coordinator/tasks/${fix.id}/review`, { token: held.data.token, model: 'grade-a' });
    assert.equal(sneaky.status, 400);

    const reviewed = await call(`/api/coordinator/tasks/${fix.id}/review`, { token: held.data.token });
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.data));
    assert.equal(reviewed.data.task.status, 'review');
    assert.equal(reviewed.data.task.claim, null);
    assert.deepEqual(reviewed.data.task.handoff, { status: 'review', label: 'Review', grade: 'A', effort: 'high' });
    assert.equal((await call(`/api/coordinator/tasks/${next.id}`)).data.status, 'waiting');
    assert.equal((await call(`/api/coordinator/tasks/${next.id}`)).data.handoff.label, 'Queued');

    const stillRunning = await call(`/api/coordinator/tasks/${fix.id}/complete`, { token: held.data.token, result: 'nope' });
    assert.equal(stillRunning.status, 409);
    const accepted = await call(`/api/coordinator/tasks/${fix.id}/accept`, {});
    assert.equal(accepted.status, 200);
    assert.equal(accepted.data.task.status, 'done');
    assert.deepEqual(accepted.data.task.handoff, { status: 'done', label: 'Done', grade: 'A', effort: 'high' });
    assert.deepEqual(accepted.data.ready, [next.id]);
    const ready = await call(`/api/coordinator/tasks/${next.id}`);
    assert.equal(ready.data.status, 'ready');
    assert.equal(ready.data.handoff.label, 'Queued');
    assert.equal(ready.data.grade, 'A');
    assert.equal(ready.data.effort, 'medium');

    const again = await call(`/api/coordinator/tasks/${fix.id}/accept`, {});
    assert.equal(again.status, 409);
    assert.equal(again.data.error, 'not in review');

    const state = await call('/api/coordinator/state');
    assertNoModel(state.data);
    const listed = await call('/api/coordinator/tasks?status=review');
    assert.deepEqual(listed.data, []);
  } finally {
    await stop();
  }
});

test('claiming a review takes it back to running, and a direct finish is done', async () => {
  const { dataDir, call, stop } = await start();
  try {
    const job = (await call('/api/coordinator/tasks', { title: 'check the lock', agent: 'grok', grade: 'B', effort: 'low' })).data;
    const held = await call(`/api/coordinator/tasks/${job.id}/claim`, { agent: 'grok' });
    const reviewed = await call(`/api/coordinator/tasks/${job.id}/review`, { token: held.data.token });
    assert.equal(reviewed.data.task.handoff.label, 'Review');
    const again = await call(`/api/coordinator/tasks/${job.id}/claim`, { agent: 'grok' });
    assert.equal(again.status, 200);
    assert.equal(again.data.task.status, 'claimed');
    assert.equal(again.data.task.handoff.label, 'Running');
    assert.equal(again.data.task.grade, 'B');
    assert.equal(again.data.task.effort, 'low');

    await stop();
    const server = createServer({ dataDir });
    try {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;
      const loaded = await (await fetch(`${base}/api/coordinator/tasks/${job.id}`)).json();
      assert.equal(loaded.status, 'claimed');
      assert.equal(loaded.handoff.label, 'Running');
      assertNoModel(loaded);
      const done = await (await fetch(`${base}/api/coordinator/tasks/${job.id}/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: again.data.token, result: 'holds' }),
      })).json();
      assert.equal(done.task.status, 'done');
      assert.equal(done.task.handoff.label, 'Done');
      assert.equal(done.task.grade, 'B');
      assert.equal(done.task.effort, 'low');
      assertNoModel(done);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await stop();
  }
});

test('blocked, stopped, failed, and canceled are not called queued or done', async () => {
  const { call, stop } = await start();
  try {
    const card = await call('/api/coordinator/cards', { kind: 'yesno', prompt: 'Hold this?' });
    const blocked = (await call('/api/coordinator/tasks', { title: 'hold the line', agent: 'claude', grade: 'A', effort: 'low' })).data;
    const held = await call(`/api/coordinator/tasks/${blocked.id}/claim`, { agent: 'claude' });
    const parked = await call(`/api/coordinator/tasks/${blocked.id}/block`, { token: held.data.token, cardId: card.data.id });
    assert.equal(parked.data.task.status, 'blocked');
    assert.equal(parked.data.task.handoff, null);
    assert.equal(parked.data.task.grade, 'A');
    assert.equal(parked.data.task.effort, 'low');

    const running = (await call('/api/coordinator/tasks', { title: 'in hand', agent: 'claude', grade: 'S', effort: 'medium' })).data;
    const live = await call(`/api/coordinator/tasks/${running.id}/claim`, { agent: 'claude' });
    const killed = await call('/api/coordinator/kill', { on: true });
    assert.equal(killed.status, 200);
    const stopped = await call(`/api/coordinator/tasks/${running.id}`);
    assert.equal(stopped.data.status, 'stopped');
    assert.equal(stopped.data.handoff, null);
    await call('/api/coordinator/kill', { on: false });

    const bad = (await call('/api/coordinator/tasks', { title: 'red tests', agent: 'gpt', grade: 'A', effort: 'high' })).data;
    const badHeld = await call(`/api/coordinator/tasks/${bad.id}/claim`, { agent: 'gpt' });
    const failed = await call(`/api/coordinator/tasks/${bad.id}/fail`, { token: badHeld.data.token, reason: 'tests red' });
    assert.equal(failed.data.task.status, 'failed');
    assert.equal(failed.data.task.handoff, null);

    const drop = (await call('/api/coordinator/tasks', { title: 'drop it', agent: 'grok', grade: 'B', effort: 'low' })).data;
    const canceled = await call(`/api/coordinator/tasks/${drop.id}/cancel`, { reason: 'not now' });
    assert.equal(canceled.data.task.status, 'canceled');
    assert.equal(canceled.data.task.handoff, null);

    assertNoModel([parked.data, stopped.data, failed.data, canceled.data]);
    assert.equal(live.status, 200);
  } finally {
    await stop();
  }
});

class El {
  constructor(tag) {
    Object.assign(this, { tag, children: [], parent: null, attrs: new Map(), dataset: {}, textContent: '', hidden: false, options: [], picked: '' });
  }
  get className() { return this.attrs.get('class') ?? ''; }
  set className(v) { this.attrs.set('class', v); }
  get classList() {
    const set = (on, c) => {
      const all = new Set(this.className.split(' ').filter(Boolean));
      if (on) all.add(c); else all.delete(c);
      this.className = [...all].join(' ');
    };
    return { add: (c) => set(true, c), toggle: (c, on) => set(on, c) };
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
  get isConnected() { return true; }
  append(...kids) {
    for (const kid of kids) {
      if (typeof kid === 'object' && kid.parent) kid.parent.children = kid.parent.children.filter((item) => item !== kid);
      if (typeof kid === 'object') kid.parent = this;
      this.children.push(kid);
    }
  }
  replaceChildren(...kids) {
    for (const kid of this.children) if (typeof kid === 'object') kid.parent = null;
    this.children = [];
    this.append(...kids);
  }
  matches(sel) {
    if (sel.startsWith('.')) return this.className.split(' ').includes(sel.slice(1));
    if (sel.startsWith('[')) return this.attrs.has(sel.slice(1, -1)) || sel.slice(1, -1) in this.dataset;
    return this.tag === sel;
  }
  querySelectorAll(sel) {
    return this.children.flatMap((kid) => (typeof kid === 'object' ? [...(kid.matches(sel) ? [kid] : []), ...kid.querySelectorAll(sel)] : []));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  focus() {}
  add(option) { this.options.push(option); if (this.options.length === 1) this.picked = option.value; }
  get value() { return this.picked; }
  set value(v) { if (this.options.some((option) => option.value === v)) this.picked = v; }
}

function fakeDocument() {
  const body = new El('body');
  const ids = new Map();
  return {
    body,
    activeElement: body,
    createElement: (tag) => new El(tag),
    createTextNode: (text) => text,
    getElementById(id) {
      if (!ids.has(id)) {
        const el = new El('div');
        ids.set(id, el);
        body.append(el);
      }
      return ids.get(id);
    },
  };
}

async function until(check, what) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('the coordinator page reads queued, running, review, and done', async (t) => {
  const { base, call, stop } = await start();
  const page = await call('/coordinator');
  assert.equal(page.status, 200);
  assert.match(page.data, /task\.handoff/);
  assertNoModel(page.data);

  const card = await call('/api/coordinator/cards', { kind: 'yesno', prompt: 'Hold this?' });
  const blocked = (await call('/api/coordinator/tasks', { title: 'hold the line', agent: 'claude', grade: 'A', effort: 'low' })).data;
  const blockedHeld = await call(`/api/coordinator/tasks/${blocked.id}/claim`, { agent: 'claude' });
  await call(`/api/coordinator/tasks/${blocked.id}/block`, { token: blockedHeld.data.token, cardId: card.data.id });
  const job = (await call('/api/coordinator/tasks', { title: 'fix auth', agent: 'claude', grade: 'A', effort: 'high' })).data;

  const doc = fakeDocument();
  let events;
  const realSetInterval = globalThis.setInterval;
  Object.assign(globalThis, {
    document: doc,
    Option: class { constructor(text, value) { Object.assign(this, { text, value }); } },
    EventSource: class { constructor() { events = this; } },
    fetch: (url, opts) => realFetch(base + url, opts),
    setInterval: (...args) => { const timer = realSetInterval(...args); timer.unref(); return timer; },
  });
  t.after(async () => {
    Object.assign(globalThis, { fetch: realFetch, setInterval: realSetInterval });
    for (const name of ['document', 'Option', 'EventSource']) delete globalThis[name];
    await stop();
  });

  const html = fs.readFileSync(path.join(ROOT, 'public/coordinator.html'), 'utf8');
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1]
    .replace(/from '\/ui\/([^']+)'/g, (_, file) => `from '${pathToFileURL(path.join(ROOT, 'src/ui', file)).href}'`);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-handoff-page-')), 'page.mjs');
  fs.writeFileSync(file, script);
  await import(pathToFileURL(file).href);

  const row = (title) => [...doc.getElementById('tasks').querySelectorAll('li')]
    .find((item) => item.querySelector('strong')?.textContent === title);
  const shown = (title) => {
    const item = row(title);
    const chip = item.querySelector('.handoff');
    return {
      label: chip.textContent,
      phase: chip.dataset.handoff,
      aria: chip.getAttribute('aria-label'),
      meta: item.querySelector('.dim').textContent,
    };
  };

  await until(() => row('fix auth')?.querySelector('.handoff')?.textContent === 'Queued', 'queued');
  assert.deepEqual(shown('fix auth'), {
    label: 'Queued',
    phase: 'queued',
    aria: 'Handoff: Queued',
    meta: 'claude · A · high',
  });
  assert.equal(shown('hold the line').label, 'Blocked');
  assert.equal(shown('hold the line').phase, undefined);
  assert.match(shown('hold the line').meta, /claude · A · low/);

  const held = await call(`/api/coordinator/tasks/${job.id}/claim`, { agent: 'claude' });
  events.onmessage();
  await until(() => shown('fix auth').label === 'Running', 'running');
  assert.equal(shown('fix auth').phase, 'running');
  assert.equal(shown('fix auth').aria, 'Handoff: Running');
  assert.match(shown('fix auth').meta, /claude · A · high/);

  await call(`/api/coordinator/tasks/${job.id}/review`, { token: held.data.token });
  events.onmessage();
  await until(() => shown('fix auth').label === 'Review', 'review');
  assert.equal(shown('fix auth').phase, 'review');
  assert.equal(shown('fix auth').aria, 'Handoff: Review');
  assert.match(shown('fix auth').meta, /claude · A · high/);
  assert.equal(shown('hold the line').label, 'Blocked');

  await call(`/api/coordinator/tasks/${job.id}/accept`, { result: 'landed' });
  events.onmessage();
  await until(() => shown('fix auth').label === 'Done', 'done');
  assert.equal(shown('fix auth').phase, 'done');
  assert.equal(shown('fix auth').aria, 'Handoff: Done');
  assert.match(shown('fix auth').meta, /claude · A · high/);
  assert.equal(shown('hold the line').label, 'Blocked');
  assertNoModel(doc.getElementById('tasks').querySelectorAll('.handoff').map((chip) => chip.textContent).join('\n')
    + doc.getElementById('tasks').querySelectorAll('.dim').map((line) => line.textContent).join('\n'));
});
