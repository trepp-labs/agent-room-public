import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDayRetro, houseDay, receiptHref } from '../src/house/day-retro.js';
import { proofOf } from '../src/coordinator/proof.js';
import { lineFor } from '../src/thread/shared.js';
import dayRetro from '../src/api/extra/day-retro.js';

// 2026-12-05 17:30 PST
const NOW = Date.parse('2026-12-06T01:30:00Z');
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const AGENTS = [
  { id: 'gpt', name: 'ChatGPT Dot', color: '#3dbe86' },
  { id: 'scout', name: 'Scout', color: '#e06ca0' },
  { id: 'architect', name: 'Architect', color: '#6e8eae' },
  { id: 'claude', name: 'Claude Hub', color: '#d08a4c' },
  { id: 'visitor', name: 'Guest', kind: 'guest' },
];
const task = (id, extra) => ({ id, title: `Task ${id}`, agent: null, status: 'ready', claim: null, result: null,
  createdAt: ago(300), updatedAt: ago(30), ...extra });
const base = (extra = {}) => ({ agents: AGENTS, tasks: [], cards: [], chats: [], steer: [], words: {}, now: NOW, ...extra });

test('the house day runs 06:00 to 06:00 Pacific, across both DST changes', () => {
  assert.deepEqual(houseDay(NOW), { date: '2026-12-05', start: Date.parse('2026-12-05T14:00:00Z'), end: Date.parse('2026-12-06T14:00:00Z') });
  // 05:59 PST belongs to the day before; 06:00 starts a new day.
  assert.equal(houseDay(Date.parse('2026-12-06T13:59:00Z')).date, '2026-12-05');
  assert.equal(houseDay(Date.parse('2026-12-06T14:00:00Z')).date, '2026-12-06');
  // Spring forward: Mar 8 2026 06:00 is PDT (13:00Z); the day is 24 h from 06:00 to 06:00 PDT.
  const spring = houseDay(Date.parse('2026-03-08T13:00:00Z'));
  assert.equal(spring.date, '2026-03-08');
  assert.equal(spring.start, Date.parse('2026-03-08T13:00:00Z'));
  assert.equal(spring.end, Date.parse('2026-03-09T13:00:00Z'));
  // The day that holds the 02:00 jump starts at 06:00 PST and ends at 06:00 PDT: 23 hours.
  const before = houseDay(Date.parse('2026-03-07T20:00:00Z'));
  assert.equal(before.end - before.start, 23 * 3_600_000);
  // Fall back: Oct 31 06:00 PDT to Nov 1 06:00 PST is 25 hours.
  const fall = houseDay(Date.parse('2026-11-01T13:30:00Z'));
  assert.equal(fall.date, '2026-10-31');
  assert.equal(fall.end - fall.start, 25 * 3_600_000);
});

test('finished items are today’s done tasks, credited to the assignee or Unknown, with matched receipts', () => {
  const retro = buildDayRetro(base({ tasks: [
    task('a', { status: 'done', agent: 'gpt', result: 'Merged https://github.com/trepp-labs/agent-room/pull/251?x=1#frag tests 4 pass', createdAt: ago(500), updatedAt: ago(20) }),
    task('b', { status: 'done', agent: null, result: 'done', createdAt: ago(100), updatedAt: ago(10) }),
    task('c', { status: 'done', agent: 'scout', updatedAt: '2026-12-05T13:59:00Z' }),
    task('d', { status: 'done', agent: 'scout', updatedAt: new Date(NOW + 60_000).toISOString() }),
  ] }));
  assert.equal(retro.finishedCount, 2);
  assert.equal(retro.coins, 2);
  const [b, a] = retro.finished;
  assert.equal(b.id, 'b');
  assert.equal(b.seat, null);
  assert.equal(b.proof, null);
  assert.equal(a.href, 'https://github.com/trepp-labs/agent-room/pull/251');
  assert.deepEqual(a.proof, { kind: 'pr', text: 'PR #251' });
  assert.equal(retro.longest.id, 'a');
  const gpt = retro.seats.find((s) => s.id === 'gpt');
  assert.equal(gpt.assignedFinished, 1);
  assert.equal(gpt.contributed, true);
  assert.equal(retro.seats.some((s) => s.id === 'visitor'), false);
});

test('a receipt link only names the PR or commit the proof reader picked', () => {
  const pick = (result) => receiptHref(result, proofOf({ result }));
  // The proof is PR #12 but the only link is a different pull: no link.
  assert.equal(pick('PR #12, see https://github.com/o/r/pull/99'), null);
  // Two links for the same PR in different repos is ambiguous.
  assert.equal(pick('PR #7 https://github.com/a/r/pull/7 https://github.com/b/r/pull/7'), null);
  assert.equal(pick('https://github.com/o/r/pull/7'), 'https://github.com/o/r/pull/7');
  assert.equal(pick('commit abc1234 https://github.com/o/r/commit/ABC1234def'), 'https://github.com/o/r/commit/abc1234def');
  assert.equal(pick('tests 3 pass https://github.com/o/r/pull/7'), 'https://github.com/o/r/pull/7');
  assert.equal(pick('tests 3 pass'), null);
  assert.equal(pick('javascript:alert(1) PR #3'), null);
});

test('waiting on Warren holds only his open decisions, each once, with the tasks they hold', () => {
  const retro = buildDayRetro(base({
    tasks: [
      task('x', { status: 'blocked', blockedOn: 'c1' }),
      task('y', { status: 'blocked', blockedOn: 'c1' }),
      task('z', { status: 'blocked', blockedOn: 'c2' }),
      task('s', { status: 'blocked', blockedOn: null, slip: { reason: 'Needs a weather source', by: 'scout', at: ago(40) } }),
    ],
    cards: [
      { id: 'c1', status: 'open', addressedTo: 'warren', from: 'architect', prompt: 'Ship tonight?', createdAt: ago(50) },
      { id: 'c2', status: 'open', addressedTo: 'gpt', from: 'scout', prompt: 'Which file?', createdAt: ago(45) },
      { id: 'c3', status: 'answered', addressedTo: 'warren', prompt: 'Old', createdAt: ago(45) },
    ],
  }));
  assert.equal(retro.waitingCount, 1);
  assert.deepEqual(retro.waiting[0].holds.sort(), ['Task x', 'Task y']);
  assert.equal(retro.waiting[0].seat, 'architect');
  assert.equal(retro.waiting[0].holdsCount, 2);
  assert.equal(retro.blockedCount, 2);
  const slip = retro.blocked.find((item) => item.id === 'slip:s');
  assert.equal(slip.text, 'Needs a weather source');
  assert.equal(slip.seat, 'scout');
  const card = retro.blocked.find((item) => item.id === 'card:c2');
  assert.deepEqual([card.seat, card.text, card.holds], ['gpt', 'Which file?', ['Task z']]);
});

test('a standalone open card for another seat is one Blocked row; a long hold list keeps its total', () => {
  const tasks = Array.from({ length: 7 }, (_, i) => task(`h${i}`, { status: 'blocked', blockedOn: 'w1' }));
  const retro = buildDayRetro(base({ tasks, cards: [
    { id: 'w1', status: 'open', addressedTo: 'warren', from: 'gpt', prompt: 'Pick one', createdAt: ago(10) },
    { id: 'solo', status: 'open', addressedTo: 'scout', from: 'architect', prompt: 'Which source?', createdAt: ago(5) },
  ] }));
  assert.equal(retro.waiting[0].holds.length, 5);
  assert.equal(retro.waiting[0].holdsCount, 7);
  assert.deepEqual(retro.blocked.map((row) => [row.id, row.seat, row.text, row.holdsCount]), [['card:solo', 'scout', 'Which source?', 0]]);
});

test('tasks and cards fail separately; neither turns an unknown into a count', () => {
  const tasks = [task('a', { status: 'done', agent: 'gpt' })];
  const noCards = buildDayRetro(base({ tasks, cards: null }));
  assert.equal(noCards.finishedCount, 1);
  assert.equal(noCards.seats.find((s) => s.id === 'gpt').assignedFinished, 1);
  assert.equal(noCards.waiting, null);
  assert.equal(noCards.blocked, null);
  const noTasks = buildDayRetro(base({ tasks: null, cards: [{ id: 'c', status: 'open', addressedTo: 'warren', prompt: 'Go?', createdAt: ago(3) }] }));
  assert.equal(noTasks.finished, null);
  assert.equal(noTasks.seats.find((s) => s.id === 'gpt').assignedFinished, null);
  assert.equal(noTasks.waitingCount, 1);
  assert.equal(noTasks.waiting[0].holds, null, 'held tasks are unknown, not none');
  assert.equal(noTasks.blocked, null);
});

test('a link proof is named, never echoed', () => {
  const retro = buildDayRetro(base({ tasks: [task('a', { status: 'done', agent: 'gpt', result: 'Report at https://reports.example.net/r/1?sig=SECRETSIG123' })] }));
  assert.deepEqual(retro.finished[0].proof, { kind: 'link', text: 'proof link recorded' });
  assert.equal(retro.finished[0].href, null);
  assert.doesNotMatch(JSON.stringify(retro), /SECRETSIG123/);
});

test('posts count a seat’s own words today, not toy lines, errors, held lines or outsiders', () => {
  const held = lineFor({ id: 'scout' });
  const msg = (agent, text, at = ago(10), meta) => ({ role: 'agent', agent, text, at, ...(meta && { meta }) });
  const retro = buildDayRetro(base({ chats: [
    { id: 'one', shared: true, messages: [msg('gpt', 'real'), msg('gpt', 'again'), msg('scout', held), msg('scout', 'toy', ago(5), { toy: true }),
      msg('scout', 'error', ago(5), { error: true }), msg('architect', 'yesterday', '2026-12-04T20:00:00Z'), msg('visitor', 'guest')] },
    { id: 'room', room: 'r', seats: ['gpt'], messages: [msg('gpt', 'in room'), msg('architect', 'not a member')] },
    { id: 'solo', agent: 'claude', archivedAt: ago(1), messages: [msg('claude', 'archived still counts'), msg('gpt', 'not this seat’s thread')] },
  ] }));
  const seat = (id) => retro.seats.find((s) => s.id === id);
  assert.deepEqual([seat('gpt').posts, seat('gpt').threads], [3, 2]);
  assert.equal(seat('scout').posts, 0);
  assert.equal(seat('architect').posts, 0);
  assert.equal(seat('claude').posts, 1);
  assert.equal(seat('scout').contributed, false);
});

test('an unreadable source is Unknown, never zero', () => {
  const retro = buildDayRetro(base({ tasks: null, cards: null, chats: null, steer: null, words: null }));
  assert.deepEqual(retro.sources, { tasks: 'unknown', cards: 'unknown', threads: 'unknown', steer: 'unknown', words: 'unknown' });
  for (const key of ['finished', 'open', 'waiting', 'blocked', 'failed', 'finishedCount', 'openCount', 'coins', 'longest']) {
    assert.equal(retro[key], null, key);
  }
  const gpt = retro.seats.find((s) => s.id === 'gpt');
  assert.equal(gpt.posts, null);
  assert.equal(gpt.steerPickups, null);
  assert.equal(gpt.assignedFinished, null);
  assert.equal(gpt.contributed, false);
});

test('text is redacted, single-line and capped; lists are capped with totals kept', () => {
  const secret = 'sk-ant-api03-' + 'a'.repeat(90);
  const tasks = Array.from({ length: 55 }, (_, i) => task(`t${i}`, { status: 'done', agent: 'gpt', title: `Line\nwith ${secret} ${'x'.repeat(200)}`, updatedAt: ago(i + 1) }));
  const retro = buildDayRetro(base({ tasks }));
  assert.equal(retro.finishedCount, 55);
  assert.equal(retro.finished.length, 40);
  const title = retro.finished[0].title;
  assert.ok(!title.includes(secret) && !title.includes('\n') && title.length <= 120, title);
});

test('steer pickups and last words count only when they happened today', () => {
  const retro = buildDayRetro(base({
    steer: [{ agent: 'gpt', state: 'picked-up', pickedUpAt: ago(30) }, { agent: 'gpt', state: 'queued', queuedAt: ago(5) },
      { agent: 'scout', state: 'picked-up', pickedUpAt: '2026-12-04T10:00:00Z' }],
    words: { claude: { seat: 'claude', state: 'idle', note: '', at: ago(40) }, scout: { seat: 'scout', state: 'working', note: 'old', at: '2026-12-04T10:00:00Z' } },
  }));
  const seat = (id) => retro.seats.find((s) => s.id === id);
  assert.equal(seat('gpt').steerPickups, 1);
  assert.equal(seat('scout').steerPickups, 0);
  assert.deepEqual(seat('claude').word, { state: 'idle', text: null, at: ago(40) });
  assert.equal(seat('scout').word, null);
});

function routeFixture({ coord, chats = [], files = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'day-retro-'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dataDir, name), body);
  const sent = [];
  const route = dayRetro({ dataDir, registry: { list: () => AGENTS }, store: { chats }, coord,
    send: (res, code, body) => { sent.push({ code, body, headers: res.headers }); }, now: () => NOW });
  const call = ({ method = 'GET', remote = '127.0.0.1', host = '127.0.0.1:4310', origin } = {}) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; } };
    route.handle({ method, headers: { host, ...(origin && { origin }) }, socket: { localPort: 4310, remoteAddress: remote } }, res);
    return sent.at(-1);
  };
  return { route, call, dataDir };
}

test('GET /api/day-retro is loopback only, read only, and reports a broken source as unknown', () => {
  const coord = { state: { tasks: { a: task('a', { status: 'done', agent: 'gpt' }) }, cards: {} } };
  const { route, call, dataDir } = routeFixture({ coord, files: { 'seat-status.json': '{not json', 'steer.json': '{"seq":0,"notes":[]}' } });
  try {
    assert.equal(route.match({}, { pathname: '/api/day-retro' }), true);
    assert.equal(route.match({}, { pathname: '/api/day-retro/x' }), false);
    assert.equal(call({ host: 'evil.test:4310' }).code, 403);
    assert.equal(call({ origin: 'http://evil.test' }).code, 403);
    // Valid local headers from a non-loopback peer still read nothing.
    assert.equal(call({ remote: '10.0.0.8' }).code, 403);
    const post = call({ method: 'POST' });
    assert.equal(post.code, 405);
    assert.equal(post.headers.allow, 'GET');
    const ok = call();
    assert.equal(ok.code, 200);
    assert.equal(ok.body.finishedCount, 1);
    assert.equal(ok.body.sources.words, 'unknown');
    assert.equal(ok.body.sources.steer, 'ok');
    assert.equal(ok.body.sources.tasks, 'ok');
    assert.equal(ok.body.sources.cards, 'ok');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the route writes nothing to the data folder', () => {
  const { call, dataDir } = routeFixture({ coord: { state: { tasks: {}, cards: {} } } });
  try {
    const before = fs.readdirSync(dataDir);
    assert.equal(call().code, 200);
    assert.deepEqual(fs.readdirSync(dataDir), before);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a missing coordinator is unknown, not an empty day', () => {
  const { call, dataDir } = routeFixture({ coord: undefined });
  try {
    const { body } = call();
    assert.equal(body.sources.tasks, 'unknown');
    assert.equal(body.sources.cards, 'unknown');
    assert.equal(body.finished, null);
    assert.equal(body.coins, null);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
