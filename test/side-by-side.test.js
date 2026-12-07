import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadRegistry } from '../src/agents/registry.js';
import sideBySide, { readTask } from '../src/api/extra/side-by-side.js';
import { briefRun, laneText, openSideBySide, presentRun, snippet } from '../src/house/side-by-side.js';
import { createServer, HOST } from '../src/server.js';
import {
  applyEvent, compareAnswers, emptyRun, formatMs, numbersIn, parseSse, seatForKey, terms,
} from '../src/ui/side-by-side-core.js';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-side-by-side-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startRoom(t) {
  const dataDir = scratch(t);
  const leaseTimers = { setInterval: () => ({ unref() {} }), clearInterval() {} };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }), leaseTimers });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const base = `http://${HOST}:${server.address().port}`;
  const json = async (pathname, body) => {
    const res = await fetch(base + pathname, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const stream = async (body) => {
    const res = await fetch(`${base}/api/side-by-side`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!res.headers.get('content-type')?.startsWith('text/event-stream')) return { status: res.status, json: await res.json() };
    return { status: res.status, events: parseSse(await res.text()).events };
  };
  return { dataDir, server, registry: server.registry, base, json, stream };
}

const tick = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// ---- pure helpers -------------------------------------------------------------------------

test('terms keep content words, fold plurals and drop stopwords', () => {
  assert.deepEqual(terms('The tests and the Test runner: retries, caches.'), ['test', 'test', 'runner', 'retrie', 'cache']);
  assert.deepEqual(terms(''), []);
  assert.deepEqual(terms(undefined), []);
  assert.deepEqual(numbersIn('Use 3 retries, a 2.5 s wait, 40% and v1 never; 3 again'), ['3', '2.5', '40%']);
});

test('compareAnswers finds shared terms, each answer’s own, numbers that differ and the middle answer', () => {
  const summary = compareAnswers([
    { seat: 'claude', name: 'Claude Hub', text: 'Add a cache in front of the database and retry 3 times on timeout.' },
    { seat: 'gpt', name: 'ChatGPT Dot', text: 'Put a cache before the database. Retry 5 times when a timeout hits.' },
    { seat: 'grok', name: 'TOP DAWG', text: 'Shard the database across regions and add a cache layer with monitoring dashboards.' },
  ]);
  assert.equal(summary.count, 3);
  assert.ok(summary.shared.includes('cache'));
  assert.ok(summary.shared.includes('database'));
  assert.ok(summary.mostly.includes('retry'));
  assert.ok(summary.unique.grok.includes('shard'));
  assert.deepEqual(summary.numbers, { claude: ['3'], gpt: ['5'], grok: [] });
  assert.equal(summary.numbersDiffer, true);
  assert.equal(summary.similarity.length, 3);
  for (const pair of summary.similarity) assert.ok(pair.score >= 0 && pair.score <= 1);
  assert.ok(['claude', 'gpt'].includes(summary.closest.seat), 'the outlier is not the middle answer');
  assert.ok(summary.lines.some((line) => /^All 3 talk about .*cache/.test(line)));
  assert.ok(summary.lines.some((line) => line.startsWith('Only TOP DAWG brings up')));
  assert.ok(summary.lines.some((line) => line.startsWith('The numbers differ: Claude Hub 3; ChatGPT Dot 5; TOP DAWG none')));
});

test('compareAnswers stays calm with nothing to compare', () => {
  assert.deepEqual(compareAnswers([]).lines, []);
  const one = compareAnswers([{ seat: 'a', text: 'only one' }, { seat: 'b', text: '   ' }]);
  assert.equal(one.count, 1);
  assert.deepEqual(one.lines, []);
  const two = compareAnswers([{ seat: 'a', text: 'Same words here' }, { seat: 'b', text: 'Same words here' }]);
  assert.equal(two.similarity[0].score, 1);
  assert.equal(two.closest, null, 'with two answers neither is closer');
  assert.equal(two.lines[0], 'The answers mostly agree.');
  const code = compareAnswers([{ seat: 'a', name: 'A', text: 'Run:\n```\nnpm test\n```' }, { seat: 'b', name: 'B', text: 'word '.repeat(40) }]);
  assert.ok(code.lines.includes('Code from A only.'));
  assert.ok(code.lines.some((line) => line.startsWith('B is the longest (40 words)')));
});

test('formatMs reads like a stopwatch', () => {
  assert.equal(formatMs(0), '0 ms');
  assert.equal(formatMs(-5), '0 ms');
  assert.equal(formatMs(850), '850 ms');
  assert.equal(formatMs(2430), '2.4 s');
  assert.equal(formatMs(12_400), '12 s');
  assert.equal(formatMs(65_000), '1 min 5 s');
  assert.equal(formatMs(120_000), '2 min');
});

test('parseSse returns whole events and keeps the unfinished rest', () => {
  const { events, rest } = parseSse('event: token\ndata: {"type":"token","text":"a"}\n\ndata: nope\n\ndata: {"type":"do');
  assert.deepEqual(events, [{ type: 'token', text: 'a' }]);
  assert.equal(rest, 'data: {"type":"do');
  assert.deepEqual(parseSse('data: {"a":1}\r\n\r\n').events, [{ a: 1 }]);
});

test('applyEvent folds a stream into columns, and number keys pick only finished answers', () => {
  let state = emptyRun();
  state = applyEvent(state, { type: 'open', run: { id: 'r1', text: 'task', lanes: [
    { seat: 'claude', name: 'Claude Hub' }, { seat: 'gpt', name: 'ChatGPT Dot' }, { seat: 'grok', name: 'TOP DAWG' },
  ] } });
  assert.deepEqual(state.seats, ['claude', 'gpt', 'grok']);
  state = applyEvent(state, { type: 'seat.start', seat: 'claude', at: 'x' });
  state = applyEvent(state, { type: 'token', seat: 'claude', text: 'Hel' });
  state = applyEvent(state, { type: 'token', seat: 'claude', text: 'lo' });
  assert.equal(state.columns.claude.text, 'Hello');
  assert.equal(state.columns.claude.status, 'running');
  assert.equal(seatForKey(state, '1'), null, 'a running answer cannot be picked');
  state = applyEvent(state, { type: 'seat.done', seat: 'claude', text: 'Hello.', ms: 40 });
  state = applyEvent(state, { type: 'seat.error', seat: 'gpt', error: 'down', ms: 9 });
  const before = state;
  assert.equal(applyEvent(state, { type: 'unknown' }), before);
  assert.equal(applyEvent(state, null), before);
  state = applyEvent(state, { type: 'done', summary: { lines: ['x'] } });
  assert.equal(state.done, true);
  assert.equal(state.columns.claude.text, 'Hello.');
  assert.equal(state.columns.gpt.status, 'failed');
  assert.equal(seatForKey(state, '1'), 'claude');
  assert.equal(seatForKey(state, '2'), null);
  assert.equal(seatForKey(state, '9'), null);
  assert.equal(seatForKey(state, 'a'), null);
  state = applyEvent(state, { type: 'pick', pick: { seat: 'claude' } });
  assert.equal(state.pick.seat, 'claude');
});

// ---- record ---------------------------------------------------------------------------------

test('the record keeps the newest runs, heals runs a restart cut off, and reads late replies', (t) => {
  const dataDir = scratch(t);
  let now = Date.parse('2026-12-06T10:00:00Z');
  const book = openSideBySide({ dataDir, now: () => now, keep: 2 });
  const lanes = [{ seat: 'claude', name: 'Claude Hub', chatId: 'c1', askId: 'u1' }, { seat: 'gpt', name: 'ChatGPT Dot', chatId: 'c2', askId: 'u2' }];
  const first = book.create({ text: 'one', lanes });
  now += 1000;
  book.create({ text: 'two', lanes });
  book.create({ text: 'three', lanes });
  assert.deepEqual(book.list().map((run) => run.text), ['three', 'two'], 'only the newest two stay');
  assert.equal(book.get(first.id), undefined);
  const live = book.list()[0];
  book.lane(live.id, 'claude', { status: 'running' });
  assert.throws(() => book.lane(live.id, 'claude', { status: 'odd' }), /unknown lane status/);
  assert.equal(book.lane(live.id, 'nobody', { status: 'done' }), null);

  const reopened = openSideBySide({ dataDir, now: () => now });
  const healed = reopened.get(live.id);
  assert.equal(healed.lanes[0].status, 'failed');
  assert.match(healed.lanes[0].error, /restarted/);
  assert.ok(healed.finishedAt);

  // A hub reply that arrived after the run gave up still shows, and the lane counts as done.
  const chat = { id: 'c1', messages: [
    { id: 'u1', role: 'user', text: 'three' },
    { id: 'a1', role: 'agent', text: 'Posted. No reply yet.' },
    { id: 'a2', role: 'agent', text: 'The real answer.' },
    { id: 'u9', role: 'user', text: 'follow-up' },
    { id: 'a9', role: 'agent', text: 'Follow-up answer.' },
  ] };
  assert.equal(laneText({ askId: 'u1', text: 'old' }, chat), 'The real answer.');
  assert.equal(laneText({ askId: 'missing', text: 'old' }, chat), 'old');
  const shown = presentRun(healed, [chat]);
  assert.equal(shown.lanes[0].status, 'done');
  assert.equal(shown.lanes[0].late, true);
  assert.equal(shown.lanes[1].status, 'failed');
  assert.equal(briefRun(healed).title, 'three');
  assert.equal(snippet('a  b\n c'), 'a b c');
  assert.equal(snippet('x'.repeat(60), 10), `${'x'.repeat(9)}…`);
});

test('readTask refuses bad input before anything is sent', () => {
  const registry = loadRegistry({});
  const bad = [
    [{}, /text required/],
    [{ text: '  ' }, /text required/],
    [{ text: 'x'.repeat(8001), seats: ['claude', 'gpt'] }, /longer than/],
    [{ text: 'hi' }, /seats must be a list/],
    [{ text: 'hi', seats: ['claude'] }, /pick 2 to 8 seats/],
    [{ text: 'hi', seats: ['claude', 'claude'] }, /listed twice/],
    [{ text: 'hi', seats: ['claude', 'nobody'] }, /unknown agent: nobody/],
    [{ text: 'hi', seats: ['claude', 7] }, /strings/],
  ];
  for (const [body, message] of bad) assert.throws(() => readTask(body, registry), (error) => error.statusCode === 400 && message.test(error.message));
  const { text, profiles } = readTask({ text: '  ship it  ', seats: ['claude', 'gpt'] }, registry);
  assert.equal(text, 'ship it');
  assert.deepEqual(profiles.map((p) => p.id), ['claude', 'gpt']);
  assert.equal(sideBySide({}), null, 'no room, no route');
});

// ---- the route over HTTP --------------------------------------------------------------------

test('one task goes to every picked seat at once and streams each answer in its own column', async (t) => {
  const room = await startRoom(t);
  const started = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  room.registry.setReply('claude', async function* ({ text, chat }) {
    started.push(['claude', chat.agent]);
    await gate;
    yield 'Cache the ';
    yield `answer to "${text}".`;
  });
  room.registry.setReply('gpt', async ({ text }) => {
    started.push(['gpt']);
    await gate;
    return `Retry 3 times for ${text}.`;
  });
  room.registry.setReply('grok', async () => {
    started.push(['grok']);
    throw new Error('hub is down');
  });
  const pending = room.stream({ text: 'speed up the build', seats: ['claude', 'gpt', 'grok'] });
  // Both slow seats are asked before either answers: the calls run side by side.
  for (let i = 0; i < 50 && started.length < 3; i += 1) await tick(10);
  assert.deepEqual(started.map(([seat]) => seat).sort(), ['claude', 'gpt', 'grok']);
  release();
  const { status, events } = await pending;
  assert.equal(status, 200);
  const types = events.map((event) => event.type);
  assert.equal(types[0], 'open');
  assert.equal(types.at(-1), 'done');
  const open = events[0].run;
  assert.deepEqual(open.lanes.map((lane) => [lane.seat, lane.status]), [['claude', 'waiting'], ['gpt', 'waiting'], ['grok', 'waiting']]);
  assert.deepEqual(events.filter((e) => e.type === 'token' && e.seat === 'claude').map((e) => e.text), ['Cache the ', 'answer to "speed up the build".']);
  const done = Object.fromEntries(events.filter((e) => e.type === 'seat.done').map((e) => [e.seat, e]));
  assert.equal(done.claude.text, 'Cache the answer to "speed up the build".');
  assert.equal(done.gpt.text, 'Retry 3 times for speed up the build.');
  assert.ok(Number.isInteger(done.gpt.ms) && done.gpt.ms >= 0);
  const failed = events.find((e) => e.type === 'seat.error');
  assert.equal(failed.seat, 'grok');
  assert.match(failed.error, /TOP DAWG isn't connected: hub is down/);
  assert.equal(failed.stopped, false);
  assert.ok(events.every((event) => event.runId === open.id));
  assert.ok(Array.isArray(events.at(-1).summary.lines));

  // The record and each seat's own chat hold the task and the answer. The chats start archived.
  const { json: list } = await room.json('/api/side-by-side');
  assert.equal(list.runs.length, 1);
  assert.deepEqual(list.limits, { min: 2, max: 8, text: 8000 });
  assert.deepEqual(list.runs[0].seats.map((s) => s.status), ['done', 'done', 'failed']);
  const { json: one } = await room.json(`/api/side-by-side?id=${open.id}`);
  assert.equal(one.running, false);
  assert.equal(one.run.summary.count, 2);
  const chats = JSON.parse(fs.readFileSync(path.join(room.dataDir, 'chats.json'), 'utf8'));
  const laneChats = chats.filter((chat) => chat.sideBySide?.runId === open.id);
  assert.equal(laneChats.length, 3);
  for (const chat of laneChats) {
    assert.ok(chat.archivedAt, 'a lane chat stays out of the sidebar until picked');
    assert.equal(chat.messages[0].role, 'user');
    assert.equal(chat.messages[0].text, 'speed up the build');
    assert.match(chat.project.name, /^Side by side: speed up the build$/);
  }
  assert.equal(laneChats.find((c) => c.agent === 'gpt').messages[1].text, 'Retry 3 times for speed up the build.');
  assert.equal(laneChats.find((c) => c.agent === 'grok').messages.length, 1, 'a failed seat saves no answer');
  const live = await (await fetch(`${room.base}/api/chats`)).json();
  assert.equal(live.some((chat) => chat.sideBySide), false, 'nothing new in the live chat list yet');
});

test('a pick is a local mark that restores the winner’s chat, and moving the pick re-archives the old one', async (t) => {
  const room = await startRoom(t);
  room.registry.setReply('claude', async () => 'A');
  room.registry.setReply('gpt', async () => 'B');
  room.registry.setReply('grok', async () => { throw new Error('nope'); });
  const { events } = await room.stream({ text: 'name the release', seats: ['claude', 'gpt', 'grok'] });
  const runId = events[0].run.id;
  const chatOf = (seat) => events[0].run.lanes.find((lane) => lane.seat === seat).chatId;

  assert.equal((await room.json('/api/side-by-side/pick', { run: runId, seat: 'grok' })).status, 409, 'a failed answer cannot be picked');
  assert.equal((await room.json('/api/side-by-side/pick', { run: runId, seat: 'scout' })).status, 400);
  assert.equal((await room.json('/api/side-by-side/pick', { run: 'nope', seat: 'gpt' })).status, 404);

  const first = await room.json('/api/side-by-side/pick', { run: runId, seat: 'gpt' });
  assert.equal(first.status, 200);
  assert.equal(first.json.run.pick.seat, 'gpt');
  let live = await (await fetch(`${room.base}/api/chats`)).json();
  assert.deepEqual(live.filter((chat) => chat.sideBySide).map((chat) => chat.id), [chatOf('gpt')]);
  assert.equal(live.find((chat) => chat.id === chatOf('gpt')).sideBySide.picked, true);

  await room.json('/api/side-by-side/pick', { run: runId, seat: 'claude' });
  live = await (await fetch(`${room.base}/api/chats`)).json();
  assert.deepEqual(live.filter((chat) => chat.sideBySide).map((chat) => chat.id), [chatOf('claude')]);

  const cleared = await room.json('/api/side-by-side/pick', { run: runId, seat: null });
  assert.equal(cleared.json.run.pick, null);
  live = await (await fetch(`${room.base}/api/chats`)).json();
  assert.equal(live.some((chat) => chat.sideBySide), false);

  // Nothing about a pick reaches a seat, an inbox or the Board: no new message anywhere.
  const chats = JSON.parse(fs.readFileSync(path.join(room.dataDir, 'chats.json'), 'utf8'));
  assert.deepEqual(chats.filter((c) => c.sideBySide).map((c) => c.messages.length).sort(), [1, 2, 2]);
});

test('stop ends the seats still answering; the finished ones keep their answers', async (t) => {
  const room = await startRoom(t);
  room.registry.setReply('claude', async () => 'quick');
  room.registry.setReply('gpt', ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { aborted: true })), { once: true });
  }));
  const res = await fetch(`${room.base}/api/side-by-side`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'slow one', seats: ['claude', 'gpt'] }),
  });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  let stopped = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const parsed = parseSse(buffer + decoder.decode(value, { stream: true }));
    buffer = parsed.rest;
    events.push(...parsed.events);
    if (!stopped && events.some((e) => e.type === 'seat.done')) {
      stopped = true;
      assert.equal((await room.json('/api/side-by-side/stop', { run: events[0].run.id })).status, 200);
    }
  }
  const error = events.find((e) => e.type === 'seat.error');
  assert.equal(error.seat, 'gpt');
  assert.equal(error.stopped, true);
  assert.equal(events.at(-1).type, 'done');
  assert.equal((await room.json('/api/side-by-side/stop', { run: events[0].run.id })).status, 409, 'a finished run has nothing to stop');
  const { json } = await room.json(`/api/side-by-side?id=${events[0].run.id}`);
  assert.deepEqual(json.run.lanes.map((lane) => [lane.seat, lane.status]), [['claude', 'done'], ['gpt', 'stopped']]);
});

test('bad requests answer with JSON errors and start nothing', async (t) => {
  const room = await startRoom(t);
  let called = 0;
  room.registry.setReply('claude', async () => { called += 1; return 'x'; });
  const one = await room.stream({ text: 'hi', seats: ['claude'] });
  assert.equal(one.status, 400);
  assert.match(one.json.error, /pick 2 to 8 seats/);
  const bad = await fetch(`${room.base}/api/side-by-side`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
  assert.equal(bad.status, 400);
  assert.equal((await room.json('/api/side-by-side?id=missing')).status, 404);
  const foreign = await fetch(`${room.base}/api/side-by-side`, { headers: { origin: 'http://evil.example' } });
  assert.equal(foreign.status, 403, 'another site cannot read the runs');
  assert.equal(called, 0);
  assert.equal(fs.existsSync(path.join(room.dataDir, 'side-by-side.json')), false);
});
