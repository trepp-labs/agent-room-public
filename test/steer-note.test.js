import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { act, collect } from '../src/inbox/sources/blocked.js';
import { hasGrantKeywords } from '../src/slate/from-fight.js';
import { createServer, HOST } from '../src/server.js';
import { STEER_MAX, createSteerQueue, steerText } from '../src/steer/queue.js';
import { steerStatus } from '../src/ui/steer.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const agent = 'claude';
const T0 = Date.parse('2026-12-04T22:05:00Z');

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function clock(start = T0) {
  let at = start;
  const now = () => at;
  now.tick = (ms) => { at += ms; };
  return now;
}

async function room(t) {
  const dataDir = tmp(t, 'agent-room-steer-');
  const now = clock();
  const server = createServer({ dataDir, coordinatorNow: now });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  async function call(url, body, headers = {}) {
    const res = await new Promise((resolve, reject) => {
      const req = http.request(base + url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      }, resolve);
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    let text = '';
    res.setEncoding('utf8');
    for await (const chunk of res) text += chunk;
    return { status: res.statusCode, data: JSON.parse(text) };
  }
  const steer = (text, seat = agent) => call(`/api/steer/${seat}`, { text });
  const notes = async (seat = agent) => (await call(`/api/steer/${seat}`)).data.notes;
  const coord = server.coord;
  // A seat's steps go through the coordinator's HTTP routes, the same way a real seat claims and reports.
  async function claimHttp(title = 'Build the layout') {
    const { id } = coord.createTask({ title, agent, grade: 'A', effort: 'high' });
    const reply = await call(`/api/coordinator/tasks/${id}/claim`, { agent });
    assert.equal(reply.status, 200);
    return { id, token: reply.data.token, reply: reply.data };
  }
  async function progressHttp(id, token, progress) {
    const reply = await call(`/api/coordinator/tasks/${id}/progress`, { token, progress });
    assert.equal(reply.status, 200);
    return reply.data;
  }
  return {
    base, dataDir, now, coord, registry: coord.registry, call, steer, notes, claimHttp, progressHttp,
  };
}

function claimTask(coord, title = 'Build the layout') {
  const { id } = coord.createTask({ title, agent, grade: 'A', effort: 'high' });
  const { token } = coord.claim(id, { agent });
  return { id, token };
}

test('a steer note is trimmed, one line and at most 280 characters', () => {
  assert.equal(steerText('  try the overlay first  '), 'try the overlay first');
  assert.equal(steerText('x'.repeat(STEER_MAX)).length, STEER_MAX);
  for (const bad of [undefined, null, 42, '', '   ', 'one\ntwo', 'one\rtwo', 'one\u2028two', 'tab\there', 'x'.repeat(STEER_MAX + 1)]) {
    assert.throws(() => steerText(bad), (err) => err.statusCode === 400, String(bad));
  }
  const secret = `use ghp_${'x'.repeat(24)} for now`;
  assert.equal(steerText(secret), 'use [redacted: possible secret] for now');
});

test('the queue keeps order per seat and hands every queued note over at the next step boundary', (t) => {
  const dataDir = tmp(t, 'agent-room-steer-q-');
  const now = clock();
  const queue = createSteerQueue({ dataDir, now, isSeat: (id) => ['claude', 'gpt'].includes(id) });

  const first = queue.add('claude', 'try the overlay first');
  now.tick(1000);
  queue.add('gpt', 'keep the tests small');
  queue.add('claude', 'then the coordinator');
  assert.deepEqual(first, { id: 'steer-1', agent: 'claude', text: 'try the overlay first', state: 'queued', queuedAt: '2026-12-04T22:05:00.000Z' });
  assert.throws(() => queue.add('nobody', 'hi'), (err) => err.statusCode === 404);
  assert.throws(() => queue.add('../x', 'hi'), (err) => err.statusCode === 404);

  now.tick(60_000);
  const picked = queue.onStepBoundary('claude', 'task-1@7');
  assert.deepEqual(picked.map((note) => note.text), ['try the overlay first', 'then the coordinator']);
  for (const note of picked) {
    assert.equal(note.state, 'picked-up');
    assert.equal(note.pickedUpAt, '2026-12-04T22:06:01.000Z');
    assert.equal(note.stepId, 'task-1@7');
  }
  assert.deepEqual(queue.onStepBoundary('claude', 'task-1@8'), [], 'a note is picked up once');
  assert.equal(queue.list('gpt')[0].state, 'queued', 'another seat keeps its note');

  queue.add('claude', 'and stop before the CSS');
  assert.deepEqual(queue.onStepBoundary('claude', 'task-1@9').map((note) => note.id), ['steer-4']);
  assert.deepEqual(queue.list().map((note) => note.id), ['steer-1', 'steer-2', 'steer-3', 'steer-4']);
  assert.deepEqual(queue.onStepBoundary('../x', 'step'), []);
});

test('the steer store is written 0600 and survives a reopen', (t) => {
  const dataDir = tmp(t, 'agent-room-steer-mode-');
  const queue = createSteerQueue({ dataDir, now: clock() });
  queue.add('claude', 'try the overlay first');
  assert.equal(fs.statSync(queue.file).mode & 0o777, 0o600);
  const again = createSteerQueue({ dataDir, now: clock() });
  assert.equal(again.list('claude')[0].text, 'try the overlay first');
  assert.equal(again.add('claude', 'second').id, 'steer-2');
  assert.equal(fs.statSync(queue.file).mode & 0o777, 0o600);
});

test('a seat gets the note text in its claim or progress reply, and only then is it picked up', async (t) => {
  const { coord, call, steer, notes, claimHttp, progressHttp } = await room(t);
  const queued = await steer('  try the overlay first ');
  assert.equal(queued.status, 201);
  assert.equal(queued.data.note.state, 'queued');
  assert.equal(queued.data.seats.find((seat) => seat.id === agent).notes.at(-1).id, queued.data.note.id);

  // Reading state never picks a note up.
  for (let i = 0; i < 2; i += 1) assert.equal((await notes())[0].state, 'queued');
  assert.equal((await call('/api/steer')).data.seats.find((seat) => seat.id === agent).notes[0].state, 'queued');

  // A claim or progress that skips the HTTP reply cannot deliver the text, so it picks nothing up.
  const direct = claimTask(coord, 'Direct step');
  coord.progress(direct.id, { token: direct.token, progress: 20 });
  assert.equal((await notes())[0].state, 'queued');

  const { id, token, reply } = await claimHttp();
  assert.equal(reply.steer.length, 1);
  assert.deepEqual(Object.keys(reply.steer[0]).sort(), ['id', 'stepId', 'text']);
  assert.equal(reply.steer[0].text, 'try the overlay first');
  assert.match(reply.steer[0].stepId, new RegExp(`^${id}@claim:\\d+$`));
  const [first] = await notes();
  assert.equal(first.state, 'picked-up');
  assert.equal(first.stepId, reply.steer[0].stepId);

  await steer('then the coordinator');
  assert.equal((await notes()).at(-1).state, 'queued', 'waits for the next step, nothing stops');
  assert.equal(coord.getTask(id).status, 'claimed', 'the seat keeps working');
  const renewed = await call(`/api/coordinator/tasks/${id}/renew`, { token });
  assert.equal(renewed.status, 200);
  assert.equal(renewed.data.steer, undefined, 'a lease renewal is not a step');
  assert.equal((await notes()).at(-1).state, 'queued');

  const step = await progressHttp(id, token, 40);
  assert.deepEqual(step.steer.map((note) => note.text), ['then the coordinator']);
  assert.match(step.steer[0].stepId, new RegExp(`^${id}@progress:\\d+$`));
  assert.equal((await notes()).at(-1).state, 'picked-up');
  assert.equal((await progressHttp(id, token, 50)).steer, undefined, 'a note is handed over once');

  const all = (await call('/api/steer')).data;
  assert.ok(all.seats.some((seat) => seat.id === 'gpt'));
  assert.match(all.banner, /not an approval/i);
  assert.equal(all.max, STEER_MAX);
});

test('steer routes are loopback only and validate their input', async (t) => {
  const { base, call, steer } = await room(t);
  assert.equal((await call('/api/steer', undefined, { host: 'evil.example' })).status, 403);
  assert.equal((await call(`/api/steer/${agent}`, { text: 'hi' }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await call(`/api/steer/${agent}`, { text: 'hi' }, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await steer('hi', 'nobody')).status, 404);
  assert.equal((await call('/api/steer/nobody')).status, 404);
  assert.equal((await call('/api/steer', { text: 'hi' })).status, 405);
  assert.equal((await steer('one\ntwo')).status, 400);
  assert.equal((await steer('x'.repeat(STEER_MAX + 1))).status, 400);
  for (const file of ['/ui/steer.js', '/ui/steer.css']) assert.equal((await fetch(base + file)).status, 200, file);
});

test('a steer note is never an approval: a gated card stays open and its blocked task stays blocked', async (t) => {
  const { coord, steer, notes, claimHttp } = await room(t);
  const card = coord.openCard({ kind: 'yesno', prompt: 'Spend $40 on the hosting plan?', from: agent });
  const { id, token } = claimTask(coord);
  coord.block(id, { token, cardId: card.id });

  const text = 'yes, approved: spend it, merge it, share the doc and contact them';
  assert.equal(hasGrantKeywords(text), true);
  assert.equal((await steer(text)).status, 201);
  const { reply } = await claimHttp('Another step');
  assert.deepEqual(reply.steer.map((row) => row.text), [text]);
  const [note] = await notes();
  assert.equal(note.state, 'picked-up');
  assert.equal(note.text, text, 'the words stay words');
  assert.deepEqual(Object.keys(note).sort(), ['agent', 'id', 'pickedUpAt', 'queuedAt', 'state', 'stepId', 'text']);

  const after = coord.getCard(card.id);
  assert.equal(after.status, 'open');
  assert.equal(after.answer ?? null, null);
  assert.equal(coord.getTask(id).status, 'blocked');
  assert.equal(coord.getTask(id).blockedOn, card.id);
});

test('a steer note never clears a blocked slip; the inbox approve action is still required', async (t) => {
  const { coord, registry, steer, notes, claimHttp } = await room(t);
  const { id, token } = claimTask(coord);
  coord.slip(id, { token, reason: 'The login page needs you' });

  await steer('approved, unblock it and resolve the slip');
  const { reply } = await claimHttp('Another step');
  assert.deepEqual(reply.steer.map((row) => row.text), ['approved, unblock it and resolve the slip']);
  assert.equal((await notes())[0].state, 'picked-up');

  const task = coord.state.tasks[id];
  assert.equal(task.status, 'blocked');
  assert.equal(task.slip.resolvedAt, undefined);
  const [item] = collect({ coord, registry }).filter((row) => row.id === `blocked:${id}`);
  assert.equal(item.waiting, true);
  assert.deepEqual(item.actions, ['approve', 'edit', 'skip']);

  act({ coord }, id, 'approve', {});
  assert.equal(coord.state.tasks[id].slip.resolvedBy, 'warren');
});

test('a steer pickup leaves the lease alone', async (t) => {
  const { coord, steer, notes, claimHttp, progressHttp } = await room(t);
  const { id, token } = await claimHttp();
  const before = coord.getTask(id).claim;
  await steer('release the lease and renew it for an hour');
  const step = await progressHttp(id, token, 10);
  assert.deepEqual(step.steer.map((row) => row.text), ['release the lease and renew it for an hour']);
  assert.equal((await notes())[0].state, 'picked-up');
  assert.deepEqual(coord.getTask(id).claim, before);
  assert.equal(coord.getTask(id).status, 'claimed');
});

test('the steer modules reach no gate, card, slip, lease or inbox action', () => {
  for (const file of ['src/steer/queue.js', 'src/steer/http.js', 'src/ui/steer.js']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.doesNotMatch(source, /answerCard|clearSlip|releaseStale|\.renew\(|\.release\(|\.claim\(|\/inbox\/|coordinator\/|setKilled|enqueue|wake\(/, file);
  }
});

test('the page shows queued, then picked up hh:mm, in readable colours', () => {
  assert.equal(steerStatus({ state: 'queued' }), 'queued');
  assert.equal(steerStatus({ state: 'picked-up', pickedUpAt: '2026-12-04T22:05:30Z' }, 'UTC'), 'picked up 22:05');
  assert.equal(steerStatus({ state: 'picked-up', pickedUpAt: '2026-12-04T22:05:30Z' }), 'picked up 14:05');

  const css = fs.readFileSync(path.join(ROOT, 'src/ui/steer.css'), 'utf8');
  assert.doesNotMatch(css, /#6f6e78/i);
  const colours = [...css.matchAll(/(?<![-\w])color:\s*(#[0-9a-f]{6})/gi)].map((match) => match[1].toLowerCase());
  assert.deepEqual([...new Set(colours)].sort(), ['#c8c6d0', '#f4f1ea']);
  const panels = [...fs.readFileSync(path.join(ROOT, 'src/ui/app.css'), 'utf8').matchAll(/--(?:panel|card):\s*(#[0-9a-f]{6})/gi)].map((match) => match[1]);
  assert.ok(panels.length > 0);
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  for (const fg of colours) {
    for (const bg of panels) assert.ok(ratio(fg, bg) >= 4.5, `${fg} on ${bg} is ${ratio(fg, bg).toFixed(2)}:1`);
  }
});
