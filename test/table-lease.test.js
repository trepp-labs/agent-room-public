// An open lease lies on the table and leaves when the claim ends.
// The thread names the seat and one of Queued, Running, Review, Done.
// A folder path is a label. The room does not read it, open it, or schedule it.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.js';
import { paintHandoff } from '../src/ui/sitting-handoff.js';
import { paintTableLeases, startTableLeases } from '../src/ui/table-lease.js';
import { installDom } from './helpers.js';

const realFetch = globalThis.fetch;

function models() {
  return [...fs.readFileSync(new URL('../config/grades.yaml', import.meta.url), 'utf8').matchAll(/^ {4}model:\s*(\S+)/gm)].map((match) => match[1]);
}

function assertNoModel(value) {
  const wire = typeof value === 'string' ? value : JSON.stringify(value);
  for (const model of models()) assert.equal(wire.includes(model), false, model);
  assert.equal(wire.includes('"model"'), false);
}

function lease(task, extras = {}) {
  return {
    id: 'lease-1',
    title: 'Fix the lock',
    status: 'claimed',
    holder: 'Claude Hub',
    folder: '/tmp/recipe',
    claim: { agent: 'claude' },
    handoff: { status: 'running', label: 'Running', grade: 'A', effort: 'high' },
    ...task,
    ...extras,
  };
}

async function until(check, what) {
  for (let i = 0; i < 50; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

function parts(slot) {
  return Object.fromEntries([...slot.querySelectorAll('[data-lease-part]')].map((node) => [
    node.getAttribute('data-lease-part'),
    node.textContent,
  ]));
}

describe('open lease on the table', { concurrency: false }, () => {
test('the table keeps a held lease and drops it when the claim ends', async (t) => {
  const dom = installDom(t);
  const slot = dom.add('div', 'table-leases');
  const status = dom.add('p', 'table-lease-status');
  let tasks = [];
  let fail = false;
  const api = async () => {
    if (fail) throw new Error('Leases unavailable.');
    return tasks;
  };

  const seen = [];
  await startTableLeases({
    api,
    root: document,
    onTasks(next) { seen.push(next); },
  });
  const source = dom.sources.at(-1);
  assert.equal(source.url, '/api/coordinator/events');
  assert.equal(slot.hidden, true);
  assert.equal(slot.querySelector('.table-lease'), null);

  tasks = [lease()];
  source.dispatch('message');
  await until(() => slot.querySelector('.table-lease'), 'lease on the table');
  assert.equal(seen.at(-1)[0].title, 'Fix the lock');
  assert.equal(slot.hidden, false);
  assert.equal(slot.querySelector('.handoff').textContent, 'Running');
  assert.deepEqual(parts(slot), { holder: 'Claude Hub', folder: '/tmp/recipe' });
  assert.equal(slot.querySelector('a'), null);
  assert.equal(slot.querySelector('button'), null);
  assert.equal(slot.querySelector('[href]'), null);
  assert.equal(slot.textContent.includes('claude'), false);
  assertNoModel(slot.textContent);
  assert.equal(status.textContent, '');

  tasks = [lease({ status: 'review', claim: null, handoff: { status: 'review', label: 'Review', grade: 'A', effort: 'high' } })];
  source.dispatch('message');
  await until(() => slot.hidden === true && !slot.querySelector('.table-lease'), 'lease left the table');

  tasks = [lease({ status: 'done', claim: null, handoff: { status: 'done', label: 'Done', grade: 'A', effort: 'high' } })];
  paintTableLeases(document, tasks);
  assert.equal(slot.querySelector('.table-lease'), null);

  fail = true;
  tasks = [lease()];
  source.dispatch('message');
  await until(() => status.textContent === 'Leases unavailable.', 'lease error');
  assert.equal(slot.querySelector('.table-lease'), null);
});

test('a held lease points at a folder, and the thread names who has it', async (t) => {
  const dom = installDom(t);
  const slot = dom.add('div', 'table-leases');
  const handoff = dom.add('ul', 'sitting-handoff');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-lease-'));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-folder-'));
  const secret = path.join(folder, 'note.txt');
  fs.writeFileSync(secret, 'recipe-secret-line');
  let server;
  const close = async () => {
    if (!server) return;
    const current = server;
    server = null;
    current.closeAllConnections?.();
    await new Promise((resolve) => current.close(resolve));
  };
  t.after(close);

  const boot = async () => {
    await close();
    server = createServer({ dataDir });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
  };

  const base = await boot();
  const call = async (url, body) => {
    const response = await realFetch(base + url, body === undefined ? {} : {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = text; }
    return { status: response.status, data };
  };

  const page = await call('/');
  assert.equal(page.status, 200);
  assert.match(page.data, /id="table-leases"/);
  assert.equal((await call('/ui/table-lease.js')).status, 200);
  assert.equal((await call('/ui/table-lease.css')).status, 200);
  const app = await call('/ui/app.js');
  assert.match(app.data, /startTableLeases/);

  const body = { title: 'Fix the lock', agent: 'claude', grade: 'A', effort: 'high', folder };
  const sneaky = await call('/api/coordinator/tasks', { ...body, model: 'grade-a' });
  assert.equal(sneaky.status, 400);
  const file = await call('/api/coordinator/tasks', { ...body, folder: secret });
  assert.equal(file.status, 400);
  assert.equal(file.data.error, 'not a folder');
  const missing = await call('/api/coordinator/tasks', { ...body, folder: path.join(folder, 'nope') });
  assert.equal(missing.status, 400);

  const created = await call('/api/coordinator/tasks', body);
  assert.equal(created.status, 201);
  assert.equal(created.data.folder, path.resolve(folder));
  assert.equal(created.data.holder, 'Claude Hub');
  assert.equal(created.data.handoff.label, 'Queued');
  assert.equal(JSON.stringify(created.data).includes('recipe-secret-line'), false);
  assertNoModel(created.data);
  paintTableLeases(document, [created.data]);
  assert.equal(slot.querySelector('.table-lease'), null);
  paintHandoff(handoff, [created.data]);
  assert.match(handoff.textContent, /Claude Hub · Fix the lock · A · high/);
  assert.match(handoff.textContent, /Queued/);

  const held = await call(`/api/coordinator/tasks/${created.data.id}/claim`, { agent: 'claude' });
  assert.equal(held.status, 200);
  assert.equal(held.data.task.handoff.label, 'Running');
  assert.equal(held.data.task.holder, 'Claude Hub');
  assert.equal(held.data.task.folder, path.resolve(folder));
  assertNoModel(held.data);

  const again = await boot();
  const loaded = await (await realFetch(`${again}/api/coordinator/tasks/${created.data.id}`)).json();
  assert.equal(loaded.status, 'claimed');
  assert.equal(loaded.holder, 'Claude Hub');
  assert.equal(loaded.folder, path.resolve(folder));
  assert.equal(loaded.handoff.label, 'Running');
  assert.equal(JSON.stringify(loaded).includes('recipe-secret-line'), false);
  paintTableLeases(document, [loaded]);
  assert.equal(slot.hidden, false);
  assert.equal(slot.querySelector('.table-lease').querySelector('h3').textContent, 'Fix the lock');
  assert.equal(slot.querySelector('.handoff').textContent, 'Running');
  assert.deepEqual(parts(slot), { holder: 'Claude Hub', folder: path.resolve(folder) });
  assert.equal(slot.querySelector('a'), null);
  assert.equal(slot.querySelector('button'), null);
  assert.equal(slot.querySelector('[href]'), null);
  assert.equal(slot.textContent.includes('recipe-secret-line'), false);
  assert.equal(slot.textContent.replaceAll(path.resolve(folder), '').includes('claude'), false);
  assertNoModel(slot.textContent);
  paintHandoff(handoff, [loaded]);
  assert.match(handoff.textContent, /Running/);
  assert.match(handoff.textContent, /Claude Hub · Fix the lock · A · high/);
  assertNoModel(handoff.textContent);

  const reviewed = await (await realFetch(`${again}/api/coordinator/tasks/${created.data.id}/review`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: held.data.token }),
  })).json();
  assert.equal(reviewed.task.status, 'review');
  assert.equal(reviewed.task.claim, null);
  assert.equal(reviewed.task.handoff.label, 'Review');
  assert.equal(reviewed.task.holder, 'Claude Hub');
  assert.equal(reviewed.task.folder, path.resolve(folder));
  paintTableLeases(document, [reviewed.task]);
  assert.equal(slot.hidden, true);
  assert.equal(slot.querySelector('.table-lease'), null);
  paintHandoff(handoff, [reviewed.task]);
  assert.match(handoff.textContent, /Review/);
  assert.match(handoff.textContent, /Claude Hub/);

  const accepted = await (await realFetch(`${again}/api/coordinator/tasks/${created.data.id}/accept`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })).json();
  assert.equal(accepted.task.handoff.label, 'Done');
  paintTableLeases(document, [accepted.task]);
  assert.equal(slot.querySelector('.table-lease'), null);
  paintHandoff(handoff, [accepted.task]);
  assert.match(handoff.textContent, /Done/);
  assert.match(handoff.textContent, /Claude Hub · Fix the lock · A · high/);
  assertNoModel(accepted);

  const ui = fs.readFileSync(new URL('../src/ui/table-lease.js', import.meta.url), 'utf8');
  const coord = fs.readFileSync(new URL('../src/coordinator/coordinator.js', import.meta.url), 'utf8');
  for (const word of ['setInterval', 'setTimeout', 'child_process', 'window.open', 'file:', 'readdir', 'readFile', 'spawn']) {
    assert.equal(ui.includes(word), false, word);
  }
  assert.equal(coord.includes('child_process'), false);
  assert.equal(coord.includes('readdir'), false);
  assert.equal(coord.includes('readFile'), false);
  assert.equal(coord.includes('spawn'), false);
});
});
