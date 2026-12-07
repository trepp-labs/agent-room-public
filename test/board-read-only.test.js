import assert from 'node:assert/strict';
import { readdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createReadClient } from '../src/board/read-client.js';
import { createServer, HOST } from '../src/server.js';

const now = new Date().toISOString();
// One body that satisfies every lane's Board parser, so each lane walks its full read path.
const BOARD_BODY = {
  live: true, updated_at: now, agents: [], asks: [], health: { status: 'ok' },
  needs_you: { count: 0 }, top_ask: null, now: { stuck: [], stale: [], build: { rows: [] } },
  runs: { runs: [] }, events: [], next: 0, seq: 0,
};

function upstream(name, seen) {
  const server = httpServer((req, res) => {
    seen.push({ host: name, method: req.method, path: new URL(req.url, 'http://x').pathname });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url.startsWith('/api/board/') ? { runs: [] } : BOARD_BODY));
  });
  return new Promise((resolve) => server.listen(0, HOST, () => resolve(server)));
}

test('every lane sends only GET requests to the Board and Deck', async (t) => {
  const seen = [];
  const board = await upstream('board', seen);
  const deck = await upstream('deck', seen);
  const saved = { ...process.env };
  process.env.ROOM_BOARD_URL = `http://${HOST}:${board.address().port}`;
  process.env.ROOM_DECK_URL = `http://${HOST}:${deck.address().port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-room-readonly-'));
  const room = createServer({ dataDir });
  await new Promise((resolve) => room.listen(0, HOST, resolve));
  t.after(async () => {
    process.env = saved;
    await Promise.all([room, board, deck].map((s) => new Promise((resolve) => s.close(resolve))));
    rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://${HOST}:${room.address().port}`;
  const call = async (path, method = 'GET', body) => {
    const response = await fetch(base + path, {
      method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    });
    await response.arrayBuffer();
    return response.status;
  };

  const reads = [
    '/api/now-strip', '/api/now-strip/inbox', // lane 1
    '/api/coordinator/cards', // lane 2
    '/api/agent-live-status', // lane 3
    '/api/search?q=claude', // lane 4
    '/api/asks-health', // lane 5
    '/api/agents/claude/mentions', // lane 6
    '/api/agents/claude/replay', // lane 7
    '/api/morning-brief', // lane 8
  ];
  for (const path of reads) assert.equal(await call(path), 200, path);
  // Writes to the room's own lane routes must never turn into writes upstream.
  for (const path of reads) {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) await call(path, method, {});
  }
  assert.equal(await call('/api/coordinator/cards', 'POST', { kind: 'yesno', prompt: 'Ship the merge?' }), 201);

  const paths = new Set(seen.map((s) => s.path));
  for (const path of ['/api/status', '/api/glance', '/api/ledger', '/api/handoff', '/api/board/runs', '/api/board/replay']) {
    assert.ok(paths.has(path), `no lane read ${path}`);
  }
  assert.deepEqual(seen.filter((s) => s.method !== 'GET'), []);
});

test('the shared read client has no write methods and stays on its origin', async () => {
  const calls = [];
  const client = createReadClient({
    base: 'https://board.example/some/path',
    fetcher: async (url, init) => { calls.push([url, init.method, init.redirect]); return Response.json({ ok: 1 }); },
  });
  assert.ok(Object.isFrozen(client));
  assert.deepEqual(Object.keys(client).sort(), ['getJson', 'origin']);
  assert.deepEqual(await client.getJson('/api/status'), { ok: 1 });
  await assert.rejects(client.getJson('https://evil.example/api/status'), /origin/);
  await assert.rejects(createReadClient({ base: 'https://user:pw@board.example' }).getJson('/x'), /http/);
  assert.deepEqual(calls, [['https://board.example/api/status', 'GET', 'error']]);
});

test('no server module calls fetch except the shared read client', () => {
  const files = readdirSync('src', { recursive: true })
    .filter((file) => file.endsWith('.js') && !file.startsWith('ui/') && file !== join('board', 'read-client.js'));
  const offenders = files.filter((file) => /\bfetch\s*\(|\bhttps?\.(request|get)\s*\(/.test(readFileSync(join('src', file), 'utf8')));
  assert.deepEqual(offenders, []);
});
