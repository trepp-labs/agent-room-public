import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';
import { applyEvent, compareAnswers, emptyRun } from '../src/ui/side-by-side-core.js';
import {
  currentSummary, highlight, renderColumn, renderColumns, renderSummary, runLabel,
} from '../src/ui/side-by-side.js';
import { installDom } from './helpers.js';

const UI = new URL('../src/ui/', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, UI), 'utf8');

function runState() {
  let state = applyEvent(emptyRun(), { type: 'open', run: { id: 'r1', text: 'How do we speed up CI?', lanes: [
    { seat: 'claude', name: 'Claude Hub', color: '#d08a4c', chatId: 'chat-claude' },
    { seat: 'gpt', name: 'ChatGPT Dot', color: '#3dbe86', chatId: 'chat-gpt' },
    { seat: 'grok', name: 'TOP DAWG', color: '#e2b34d', chatId: 'chat-grok' },
  ] } });
  state = applyEvent(state, { type: 'seat.done', seat: 'claude', text: 'Cache the dependencies and split the tests.', ms: 1200 });
  state = applyEvent(state, { type: 'seat.done', seat: 'gpt', text: 'Cache dependencies; run tests in parallel shards.', ms: 800 });
  state = applyEvent(state, { type: 'seat.error', seat: 'grok', error: "TOP DAWG isn't connected: hub is down", ms: 30 });
  return applyEvent(state, { type: 'done', summary: compareAnswers([
    { seat: 'claude', name: 'Claude Hub', text: state.columns.claude.text },
    { seat: 'gpt', name: 'ChatGPT Dot', text: state.columns.gpt.text },
  ]) });
}

test('highlight marks shared words green and this answer’s own words gold, as text nodes only', (t) => {
  installDom(t);
  const nodes = highlight('Caching <script>alert(1)</script> tests and shards', ['test'], ['shard']);
  const marks = nodes.filter((node) => typeof node !== 'string');
  assert.deepEqual(marks.map((m) => [m.className, m.textContent]), [['sbs-agree', 'tests'], ['sbs-own', 'shards']]);
  const text = nodes.map((node) => (typeof node === 'string' ? node : node.textContent)).join('');
  assert.equal(text, 'Caching <script>alert(1)</script> tests and shards', 'nothing is dropped or parsed as markup');
  assert.deepEqual(highlight('', ['x']), []);
});

test('a column shows status, time, the answer and a pick button only once it is done', (t) => {
  installDom(t);
  let state = applyEvent(emptyRun(), { type: 'open', run: { id: 'r', text: 'x', lanes: [{ seat: 'claude', name: 'Claude Hub', color: '#d08a4c' }] } });
  state = applyEvent(state, { type: 'seat.start', seat: 'claude', at: '2026-12-06T10:00:00.000Z' });
  state = applyEvent(state, { type: 'token', seat: 'claude', text: 'Half an ans' });
  const running = renderColumn(state.columns.claude, 0, state, { now: Date.parse('2026-12-06T10:00:02.400Z') });
  assert.equal(running.dataset.status, 'running');
  assert.equal(running.getAttribute('role'), 'listitem');
  assert.equal(running.style.getPropertyValue('--sbs-color'), '#d08a4c');
  assert.equal(running.querySelector('.sbs-key').textContent, '1');
  assert.equal(running.querySelector('.sbs-status').textContent, 'Answering…');
  assert.equal(running.querySelector('.sbs-time').textContent, '2.4 s', 'the clock runs from the start time');
  assert.equal(running.querySelector('.sbs-text').textContent, 'Half an ans');
  assert.equal(running.querySelector('.sbs-pick'), null, 'an unfinished answer cannot be picked');

  const done = runState();
  const claude = renderColumn(done.columns.claude, 0, done);
  assert.equal(claude.querySelector('.sbs-status').textContent, 'Done');
  assert.equal(claude.querySelector('.sbs-time').textContent, '1.2 s');
  const pick = claude.querySelector('.sbs-pick');
  assert.equal(pick.textContent, 'Pick this one');
  assert.equal(pick.dataset.pick, 'claude');
  assert.equal(pick.getAttribute('aria-label'), "Pick Claude Hub's answer (key 1)");
  assert.ok(claude.querySelectorAll('mark').length > 0, 'agree and differ marks show on a finished answer');
  assert.equal(claude.querySelector('.sbs-text').textContent, done.columns.claude.text);
  const plain = renderColumn(done.columns.claude, 0, done, { marks: false });
  assert.equal(plain.querySelectorAll('mark').length, 0, 'the toggle turns the marks off');
  assert.equal(claude.querySelector('.sbs-meta').textContent, '7 words');

  const grok = renderColumn(done.columns.grok, 2, done);
  assert.equal(grok.querySelector('.sbs-status').textContent, 'Failed');
  assert.match(grok.querySelector('.sbs-error').textContent, /hub is down/);
  assert.equal(grok.querySelector('.sbs-pick'), null);
  assert.equal(grok.querySelector('.sbs-text').textContent, 'No answer.');
});

test('the picked column says so, offers Unpick and links to its chat', (t) => {
  installDom(t);
  const state = applyEvent(runState(), { type: 'pick', pick: { seat: 'gpt', at: 'now' } });
  const container = document.createElement('div');
  renderColumns(container, state);
  assert.equal(container.dataset.count, '3');
  const [claude, gpt] = container.children;
  assert.equal(gpt.classList.contains('is-picked'), true);
  assert.equal(gpt.querySelector('.sbs-status').textContent, 'Picked');
  const unpick = gpt.querySelector('.sbs-pick');
  assert.equal(unpick.textContent, 'Unpick');
  assert.equal(unpick.dataset.pick, '');
  assert.equal(unpick.getAttribute('aria-pressed'), 'true');
  assert.equal(gpt.querySelector('.sbs-open').getAttribute('href'), '/#/threads/chat-gpt');
  assert.equal(claude.querySelector('.sbs-open'), null, 'only the pick links to its chat');
  assert.equal(claude.classList.contains('is-picked'), false);
});

test('the summary lists where answers agree and differ, with speed and overlap charts', (t) => {
  installDom(t);
  const state = runState();
  const box = renderSummary(state);
  assert.equal(box.querySelector('h3').textContent, 'Where they agree and differ');
  const lines = box.querySelectorAll('li').filter((li) => !li.classList.contains('sbs-bar')).map((li) => li.textContent);
  assert.ok(lines.some((line) => line.startsWith('All 2 talk about')));
  const [speed, overlap] = box.querySelectorAll('figure');
  assert.equal(speed.querySelector('figcaption').textContent, 'Time to answer');
  const speedBars = speed.querySelectorAll('.sbs-bar');
  assert.deepEqual(speedBars.map((row) => row.querySelector('.sbs-bar-label').textContent), ['ChatGPT Dot (first)', 'Claude Hub'], 'a failed seat is not in the race');
  assert.equal(speedBars[1].querySelector('.sbs-bar-fill').style.getPropertyValue('--sbs-w'), '100%', 'the slowest fills the track');
  assert.equal(speedBars[1].querySelector('.sbs-bar-value').textContent, '1.2 s');
  assert.equal(overlap.querySelectorAll('.sbs-bar').length, 1);
  assert.match(overlap.querySelector('.sbs-bar-value').textContent, /^\d+%$/);
  assert.ok(box.querySelector('.sbs-legend'));

  const early = renderSummary(applyEvent(emptyRun(), { type: 'open', run: { id: 'r', text: 'x', lanes: [{ seat: 'a' }, { seat: 'b' }] } }));
  assert.match(early.textContent, /once two answers are in/);
});

test('the page works out a summary while answers stream, and labels earlier runs', (t) => {
  installDom(t);
  let state = applyEvent(emptyRun(), { type: 'open', run: { id: 'r', text: 'x', lanes: [{ seat: 'a', name: 'A' }, { seat: 'b', name: 'B' }] } });
  assert.equal(currentSummary(state).count, 0);
  state = applyEvent(state, { type: 'seat.done', seat: 'a', text: 'alpha beta gamma', ms: 1 });
  state = applyEvent(state, { type: 'seat.done', seat: 'b', text: 'alpha beta delta', ms: 2 });
  assert.equal(currentSummary(state).count, 2, 'no need to wait for the server');
  assert.equal(runLabel({ title: 'Speed up CI', seats: [{ seat: 'a', name: 'A' }, { seat: 'b', name: 'B' }], pick: { seat: 'b' } }), 'Speed up CI (A, B; picked B)');
  assert.equal(runLabel({ title: 'T', seats: [{ seat: 'a', name: 'A' }], pick: null }), 'T (A)');
});

test('the page holds every element its script needs, and the room links to it without changing anything else', () => {
  const page = read('side-by-side.html');
  const script = read('side-by-side.js');
  for (const [, id] of script.matchAll(/getElementById\('([\w-]+)'\)/g)) {
    assert.match(page, new RegExp(`id="${id}"`), `side-by-side.html has #${id}`);
  }
  assert.match(page, /<script src="\/ui\/side-by-side.js" type="module"><\/script>/);
  assert.match(page, /sends, approves and spends nothing/);
  const room = read('index.html');
  assert.match(room, /<a class="add sbs-link" href="\/side-by-side">Side by side<\/a>/);
  assert.doesNotMatch(room, /side-by-side\.js/, 'the room page loads no extra script for this');
});

test('the room serves the page and its modules', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-sbs-ui-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const leaseTimers = { setInterval: () => ({ unref() {} }), clearInterval() {} };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }), leaseTimers });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://${HOST}:${server.address().port}`;
  for (const [url, type] of [
    ['/side-by-side', 'text/html'], ['/ui/side-by-side.js', 'text/javascript'],
    ['/ui/side-by-side-core.js', 'text/javascript'], ['/ui/side-by-side.css', 'text/css'],
  ]) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200, url);
    assert.ok(res.headers.get('content-type').startsWith(type), url);
    await res.arrayBuffer();
  }
});
