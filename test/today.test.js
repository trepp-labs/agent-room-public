import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import todayRoute from '../src/api/extra/today.js';
import { projectToday } from '../src/house/today.js';
import { createServer } from '../src/server.js';

const now = new Date('2026-12-06T06:00:00Z');
const at = '2026-12-05T22:00:00Z';

test('Today joins Pacific-day fixtures with receipts, hearth passes, and proof', () => {
  const day = projectToday({ now, brief: { window: { end: '2026-12-05T15:00:00Z' }, board: { live: true } },
    slips: [{ day: '2026-12-05', seat: 'gpt', name: 'Dot', toy: 'The stamp', stopped: true, receipt: 'touched' }],
    paper: { idea: 'Choose a base', outcome: 'Use main', stopped: true, stoppedAt: at },
    inbox: [{ id: 'i', text: 'Check the base', at, unread: true }, { id: 'old', text: 'Yesterday', at: '2026-12-05T07:59:59Z' }],
    cards: [{ id: 'c', status: 'open', addressedTo: 'warren', prompt: 'Choose a base', createdAt: at }],
    tasks: [{ id: 't', updatedAt: at, title: 'Run tests', status: 'done', result: '2 tests passed' },
      { id: 'f', updatedAt: at, title: 'Open build', status: 'failed' }],
  });
  assert.equal(day.date, '2026-12-05');
  assert.deepEqual(day.beats.map(({ status }) => status), ['done', 'done', 'done', 'unknown', 'unknown']);
  assert.equal(day.beats[1].detail, 'Dot · The stamp · touched');
  assert.match(day.beats[2].detail, /2 passes/);
  assert.deepEqual(day.events.map(({ status }) => status).sort(), ['done', 'failed', 'open', 'waiting']);
  assert.equal(day.events.find(({ id }) => id === 'task:t').detail, 'tests 2 pass');
});

test('a known empty day differs from missing sources and never dates an undated paper', () => {
  const empty = projectToday({ now, tasks: [], cards: [], inbox: [], slips: [], paper: {} });
  assert.equal(empty.events.length, 0);
  assert.deepEqual(empty.sources, { tasks: true, cards: true, inbox: true });
  assert.equal(empty.beats[1].status, 'open');
  const missing = projectToday({ now, paper: { idea: 'Old paper', outcome: 'Old outcome', stopped: true } });
  assert.equal(missing.beats[2].status, 'unknown');
  assert.ok(Object.values(missing.sources).every((value) => !value));
});

test('Today route does no work for foreign requests and returns Allow for other methods', async () => {
  const response = { headers: {}, setHeader(k, v) { this.headers[k] = v; } };
  const request = { url: '/api/today', method: 'GET', headers: { host: 'evil.invalid:4000' }, socket: { localPort: 4000 } };
  let replies = 0;
  const route = todayRoute({ send: (_, status, body) => Object.assign(response, { status, body }),
    readToday: () => { replies += 1; return { now, inbox: [], slips: [] }; } });
  await route.handle(request, response);
  assert.equal(response.status, 403);
  request.headers.host = '127.0.0.1:4000';
  request.headers.origin = 'https://elsewhere.invalid';
  await route.handle(request, response);
  assert.equal(response.status, 403);
  delete request.headers.origin;
  request.method = 'POST';
  await route.handle(request, response);
  assert.equal(response.status, 405);
  assert.equal(response.headers.allow, 'GET');
  assert.equal(replies, 0);
  request.method = 'GET';
  await route.handle(request, response);
  assert.equal(response.status, 200);
  assert.equal(response.body.date, '2026-12-05');
  assert.equal(replies, 1);
});

test('the room serves Today and the banner mount without touching the stored papers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'today-'));
  const now = new Date().toISOString();
  const path = join(dir, 'house.json');
  writeFileSync(path, JSON.stringify({ paper: { idea: 'Check', outcome: 'Keep', stopped: true, stoppedAt: now } }));
  const server = createServer({ dataDir: dir });
  writeFileSync(join(dir, 'toy-slips.json'), 'unreadable');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const before = Object.fromEntries(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name))]));
  const response = await fetch(`${base}/api/today`);
  assert.equal(response.status, 200);
  const day = await response.json();
  assert.equal(day.beats.find(({ id }) => id === 'hearth').status, 'done');
  assert.equal(day.beats.find(({ id }) => id === 'toy').status, 'unknown');
  const assets = ['index.js', 'toast.js', 'scene.js', 'timeline.js', 'index.css'];
  for (const asset of assets) assert.equal((await fetch(`${base}/ui/wave/banners/${asset}`)).status, 200, asset);
  const after = Object.fromEntries(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name))]));
  assert.deepEqual(after, before);
});

test('native adapter is off by default, validates opt-in transport, and coalesces duplicate IDs', async () => {
  const req = { url: '/api/today/native-notice', method: 'POST', headers: { host: '127.0.0.1:4000' }, socket: { localPort: 4000 } };
  const notices = [];
  const env = {};
  let id = 'merge:agent-room#19';
  const route = todayRoute({ send: (res, status, body) => Object.assign(res, { status, body }),
    readJson: async () => ({ id, kind: 'merge', text: 'Ignored browser text' }),
    env, platform: 'darwin', showNotice: async (line) => { notices.push(line); return { shown: true }; } });
  const res = {};
  await route.handle(req, res);
  assert.equal(res.status, 403);
  env.AGENT_ROOM_OS_NOTICE = '1';
  await route.handle(req, res);
  assert.equal(res.status, 415);
  req.headers['x-room-os-notice'] = '1';
  req.headers['content-type'] = 'application/json';
  req.headers.origin = 'https://foreign.example';
  await route.handle(req, res);
  assert.equal(res.status, 403);
  delete req.headers.origin;
  id = 'merge:line\nbreak';
  await route.handle(req, res);
  assert.equal(res.status, 400);
  id = 'merge:board-ledger:merge:' + 'x'.repeat(240);
  const first = {};
  await Promise.all([route.handle(req, first), route.handle(req, res)]);
  assert.deepEqual(notices, ['PR merged.']);
  assert.deepEqual(first.body, { shown: true });
  assert.deepEqual(res.body, { shown: false });
});
