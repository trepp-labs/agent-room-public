// Runs the real public/coordinator.html script against a real server, with a tiny fake DOM,
// to prove a background refresh keeps the answer Warren picked on a decision card (audit #4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from '../src/server.js';

const realFetch = globalThis.fetch;
const ROOT = fileURLToPath(new URL('..', import.meta.url));

let doc;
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
  get isConnected() { return doc.body.contains(this); }
  // Like a browser: taking the focused node out of the page sends focus to <body>.
  #detach(kid) {
    if (typeof kid !== 'object' || !kid.parent) return;
    const was = kid.parent;
    was.children = was.children.filter((k) => k !== kid);
    kid.parent = null;
    if (kid.contains(doc.activeElement)) doc.activeElement = doc.body;
  }
  append(...kids) {
    for (const kid of kids) {
      this.#detach(kid);
      if (typeof kid === 'object') kid.parent = this;
      this.children.push(kid);
    }
  }
  replaceChildren(...kids) {
    for (const kid of [...this.children]) this.#detach(kid);
    this.append(...kids);
  }
  matches(sel) {
    if (sel.startsWith('.')) return this.className.split(' ').includes(sel.slice(1));
    if (sel.startsWith('[')) {
      const name = sel.slice(1, -1);
      const key = name.replace(/^data-/, '').replace(/-(\w)/g, (_, c) => c.toUpperCase());
      return this.attrs.has(name) || (name.startsWith('data-') && key in this.dataset);
    }
    return this.tag === sel;
  }
  querySelectorAll(sel) {
    return this.children.flatMap((kid) => typeof kid === 'object' ? [...(kid.matches(sel) ? [kid] : []), ...kid.querySelectorAll(sel)] : []);
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  focus() { if (this.isConnected) doc.activeElement = this; }
  // <select>
  add(option) { this.options.push(option); if (this.options.length === 1) this.picked = option.value; }
  get value() { return this.picked; }
  set value(v) { if (this.options.some((o) => o.value === v)) this.picked = v; }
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
      if (!ids.has(id)) { const el = new El('div'); ids.set(id, el); body.append(el); }
      return ids.get(id);
    },
  };
}

async function until(check, what) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('coordinator page: a task update keeps the picked card choice and its focus', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-keep-choice-'));
  const server = createServer({ dataDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (url, body) => {
    const r = await realFetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.ok(r.ok, `${url}: ${r.status}`);
    return r.json();
  };

  await post('/api/coordinator/cards', { kind: 'choice', prompt: 'Which way?', options: ['approve spend', 'keep it'] });
  const job = await post('/api/coordinator/tasks', { title: 'fix auth', agent: 'claude', grade: 'A', effort: 'high' });
  const held = await post(`/api/coordinator/tasks/${job.id}/claim`, { agent: 'claude' });

  // Browser globals the page script uses. Relative URLs go to the real server.
  doc = fakeDocument();
  const answers = [];
  let events;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const pageSetInterval = globalThis.setInterval;
  const intervals = [];
  Object.assign(globalThis, {
    document: doc,
    Option: class { constructor(text, value) { Object.assign(this, { text, value }); } },
    EventSource: class { constructor() { events = this; } },
    fetch: (url, opts) => {
      if (url.endsWith('/answer')) answers.push(JSON.parse(opts.body));
      return realFetch(base + url, opts);
    },
    setInterval: (...args) => {
      const timer = pageSetInterval(...args);
      intervals.push(timer);
      return timer;
    },
  });
  t.after(async () => {
    for (const timer of intervals) clearInterval(timer);
    Object.assign(globalThis, { fetch: realFetch, setInterval: pageSetInterval });
    for (const name of ['document', 'Option', 'EventSource']) delete globalThis[name];
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    // A leaked page callback would access document after the fake DOM was removed.
    t.mock.timers.tick(1000);
  });

  const html = fs.readFileSync(path.join(ROOT, 'public/coordinator.html'), 'utf8');
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1]
    .replace(/from '\/ui\/([^']+)'/g, (_, file) => `from '${pathToFileURL(path.join(ROOT, 'src/ui', file)).href}'`);
  const file = path.join(dataDir, 'coordinator-page.mjs');
  fs.writeFileSync(file, script);
  await import(pathToFileURL(file).href);
  assert.ok(intervals.length, 'the coordinator page started a poll');

  const cards = doc.getElementById('cards');
  const select = () => cards.querySelector('select');
  await until(() => select(), 'the card form');

  select().value = 'keep it';
  select().focus();

  // An unrelated task update: progress on a running task, then the event stream says something changed.
  await post(`/api/coordinator/tasks/${job.id}/progress`, { token: held.token, progress: 40 });
  events.onmessage();
  await until(() => doc.getElementById('tasks').querySelectorAll('div').some((el) => el.textContent.includes('40%')), 'the refresh');

  assert.equal(select().value, 'keep it', 'the refresh kept the picked choice');
  assert.equal(doc.activeElement, select(), 'the refresh kept focus on the choice');

  cards.querySelector('form').onsubmit({ preventDefault() {} });
  await until(() => answers.length, 'the answer');
  assert.deepEqual(answers, [{ by: 'warren', choice: 'keep it' }]);
  await until(() => !select(), 'the answered card to drop its form');
});
