import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadRegistry } from '../src/agents/registry.js';
import { cleanNote, createSeatStatus, NOTE_MAX, STALE_MS } from '../src/house/seat-status.js';
import seatStatusTools, { enabled, roomStatusTool } from '../src/mcp/extra/seat-status.js';
import { checkArgs, ToolError } from '../src/mcp/tools.js';
import { createServer, HOST } from '../src/server.js';
import { seatStatusText } from '../src/ui/seat-status.js';

// 9:10 AM in the house time zone (Pacific, standard time).
const AT = Date.parse('2026-12-05T17:10:00Z');

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-seat-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function snapshot(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort().map((name) => {
    const file = path.join(dir, name);
    return [name, fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : 'dir'];
  }));
}

test('the store keeps the latest word per seat in one small file', (t) => {
  const dataDir = scratch(t);
  let now = AT;
  const status = createSeatStatus({ dataDir, isSeat: (id) => id === 'claude' || id === 'gpt', now: () => now });
  assert.deepEqual(status.view(), []);
  status.record({ seat: 'claude', state: 'working', note: 'first' });
  now += 1000;
  const row = status.record({ seat: 'claude', state: 'blocked', note: 'waiting on CI' });
  assert.deepEqual(row, { seat: 'claude', state: 'blocked', note: 'waiting on CI', at: new Date(now).toISOString() });
  status.record({ seat: 'gpt', state: 'idle' });
  const stored = JSON.parse(fs.readFileSync(status.file, 'utf8'));
  assert.deepEqual(Object.keys(stored.seats), ['claude', 'gpt']);
  assert.equal(stored.seats.claude.note, 'waiting on CI');
  assert.deepEqual(fs.readdirSync(dataDir), ['seat-status.json'], 'no temp file left behind');
  assert.deepEqual(status.view().map((r) => [r.seat, r.label, r.stale]), [['claude', 'waiting on CI', false], ['gpt', 'idle', false]]);
});

test('a report reads fresh at 29 minutes and "no word since" at 31, on read', (t) => {
  const status = createSeatStatus({ dataDir: scratch(t), now: () => AT });
  status.record({ seat: 'claude', state: 'working', note: 'merging #221' });
  const fresh = status.view(AT + 29 * 60_000)[0];
  assert.equal(fresh.stale, false);
  assert.equal(fresh.age, 29 * 60_000);
  assert.equal(fresh.label, 'merging #221');
  assert.equal(seatStatusText(fresh), 'working · merging #221');
  const stale = status.view(AT + 31 * 60_000)[0];
  assert.equal(stale.stale, true);
  assert.equal(stale.label, 'no word since 9:10 AM');
  assert.equal(seatStatusText(stale), 'no word since 9:10 AM');
  assert.equal(status.view(AT + STALE_MS)[0].stale, false, 'exactly 30 minutes is not yet stale');
  assert.equal(status.view(AT + 24 * 60 * 60_000)[0].label, 'no word since Dec 5, 9:10 AM', 'another day names the day');
});

test('notes are one plain line, capped, and secrets are redacted', () => {
  assert.equal(cleanNote('  rebasing\nlane\tc2 \u0007‮ok\u0000  '), 'rebasing lane c2 ok');
  assert.equal(cleanNote(undefined), '');
  assert.equal(cleanNote('x'.repeat(NOTE_MAX)).length, NOTE_MAX);
  assert.throws(() => cleanNote('x'.repeat(NOTE_MAX + 1)), { statusCode: 400 });
  assert.throws(() => cleanNote(42), { statusCode: 400 });
  assert.doesNotMatch(cleanNote('token ghp_' + 'a'.repeat(36)), /ghp_a{36}/);
});

test('unknown seats and states are refused and nothing is written', (t) => {
  const status = createSeatStatus({ dataDir: scratch(t), isSeat: (id) => id === 'claude' });
  for (const seat of ['nobody', '', '../claude', 7, undefined]) {
    assert.throws(() => status.record({ seat, state: 'working' }), { statusCode: 404 }, String(seat));
  }
  assert.throws(() => status.record({ seat: 'claude', state: 'asleep' }), { statusCode: 400 });
  assert.throws(() => status.record(null), { statusCode: 404 });
  assert.equal(fs.existsSync(status.file), false);
});

async function startRoom(t) {
  const dataDir = scratch(t);
  const leaseTimers = { setInterval: () => ({ unref() {} }), clearInterval() {} };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }), leaseTimers });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const { port } = server.address();
  const call = (pathname, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, path: pathname, method, headers, agent: false }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const json = { 'content-type': 'application/json' };
  return { dataDir, port, call, json, server };
}

test('room_status records the caller\'s own row and touches nothing else', async (t) => {
  const { dataDir, call, server } = await startRoom(t);
  // Switched off until the pinned MCP tool list may change; the factory then registers nothing.
  assert.equal(enabled, false);
  assert.deepEqual(seatStatusTools({ lane: { registry: server.registry }, slate: { file: path.join(dataDir, 'slate.json') }, ToolError }), []);
  const tool = roomStatusTool({ lane: { registry: server.registry }, slate: { file: path.join(dataDir, 'slate.json') }, ToolError });
  assert.equal(tool.name, 'room_status');
  assert.equal(checkArgs(tool.inputSchema, { state: 'working', note: 'x' }), null);
  assert.match(checkArgs(tool.inputSchema, { state: 'working', wake: true }), /unknown argument/);

  await call('/api/seat-status');
  const before = snapshot(dataDir);
  const reply = tool.handler({ state: 'working', note: 'reading the brief' }, 'claude');
  assert.deepEqual(Object.keys(reply.out.status), ['seat', 'state', 'note', 'at']);
  assert.equal(reply.out.status.seat, 'claude');
  assert.equal(reply.out.status.note, 'reading the brief');
  const after = snapshot(dataDir);
  const changed = Object.keys(after).filter((name) => after[name] !== before[name]);
  assert.deepEqual(changed, ['seat-status.json'], 'no wake, post or inbox write');

  assert.throws(() => tool.handler({ seat: 'gpt', state: 'done' }, 'claude'), ToolError, 'no reporting for another seat');
  assert.throws(() => tool.handler({ state: 'asleep' }, 'claude'), ToolError);
  assert.throws(() => tool.handler({ state: 'idle' }, 'nobody'), ToolError);
  const { json } = await call('/api/seat-status');
  assert.deepEqual(json.seats.map((row) => [row.seat, row.state, row.stale]), [['claude', 'working', false]]);
});

test('GET /api/seat-status never writes; POST records and refuses unknown seats', async (t) => {
  const { dataDir, call, json } = await startRoom(t);
  const posted = await call('/api/seat-status', { method: 'POST', headers: json, body: { seat: 'gpt', state: 'blocked', note: 'needs a key' } });
  assert.equal(posted.status, 200);
  assert.equal(posted.json.status.seat, 'gpt');
  assert.equal((await call('/api/seat-status', { method: 'POST', headers: json, body: { seat: 'nobody', state: 'idle' } })).status, 404);
  assert.equal((await call('/api/seat-status', { method: 'PUT', headers: json, body: {} })).status, 405);

  const before = snapshot(dataDir);
  for (let i = 0; i < 3; i += 1) {
    const read = await call('/api/seat-status');
    assert.equal(read.status, 200);
    assert.equal(read.json.seats[0].label, 'needs a key');
  }
  assert.deepEqual(snapshot(dataDir), before);
});

test('seat status refuses foreign hosts and origins', async (t) => {
  const { port, call, json } = await startRoom(t);
  const foreign = [{ host: `evil.example:${port}` }, { origin: 'http://evil.example' }];
  for (const headers of foreign) {
    assert.equal((await call('/api/seat-status', { headers })).status, 403, JSON.stringify(headers));
    const write = await call('/api/seat-status', { method: 'POST', headers: { ...json, ...headers }, body: { seat: 'claude', state: 'idle' } });
    assert.equal(write.status, 403, JSON.stringify(headers));
  }
  assert.deepEqual((await call('/api/seat-status')).json.seats, []);
});
