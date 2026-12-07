import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createSlateHttp, requireSlateLoopback } from '../src/slate/http.js';
import { LOCAL_EDITOR, openSlate } from '../src/slate/store.js';

function slateFixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-slate-hardening-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return openSlate({ dataDir });
}

test('Slate requires a loopback Host and a matching Origin when provided', () => {
  const check = (headers) => requireSlateLoopback({ headers, socket: { localPort: 4310 } });
  assert.doesNotThrow(() => check({ host: '127.0.0.1:4310' }));
  assert.doesNotThrow(() => check({ host: 'localhost:4310', origin: 'http://localhost:4310' }));
  assert.throws(() => check({}), { status: 403, message: 'host not allowed' });
  assert.throws(() => check({ host: 'localhost:4311' }), { status: 403, message: 'host not allowed' });
  assert.throws(() => check({ host: 'localhost:4310', origin: 'http://127.0.0.1:4310' }), {
    status: 403, message: 'cross-origin request refused',
  });
});

async function slateRequest(handle, { url = '/api/slate/memory', method = 'POST', body = '' } = {}) {
  const req = Object.assign(new PassThrough(), {
    url,
    method,
    headers: { host: 'localhost:4310', 'content-type': 'application/json; charset=utf-8' },
    socket: { localPort: 4310 },
  });
  const result = {};
  const response = handle(req, {
    writeHead(status, headers) { Object.assign(result, { status, headers }); },
    end(text) { result.body = text; },
  });
  req.end(body);
  assert.equal(await response, true);
  return result;
}

test('Slate writes only valid object bodies within its byte limit', async (t) => {
  const slate = slateFixture(t);
  const { handle } = createSlateHttp({ slate, registry: new Map() });
  const valid = '{"text":"Within the limit."}';
  const atLimit = valid.padEnd(1_000_000);

  for (const [body, status, error] of [
    [atLimit + ' ', 413, 'body too large'],
    ['{"text":', 400, 'invalid JSON'],
    ['[]', 400, 'body must be an object'],
    ['', 400, 'text required'],
  ]) {
    const res = await slateRequest(handle, { body });
    assert.equal(res.status, status);
    assert.deepEqual(JSON.parse(res.body), { error });
    assert.equal(fs.existsSync(slate.file), false);
  }

  const res = await slateRequest(handle, { body: atLimit });
  assert.equal(res.status, 201);
  assert.equal(JSON.parse(res.body).line.text, 'Within the limit.');
  assert.ok(slate.shelves().memory.some((line) => line.text === 'Within the limit.'));
});

test('Slate preserves invalid snapshots and serves a readable error page', async (t) => {
  const slate = slateFixture(t);
  const { handle } = createSlateHttp({ slate, registry: new Map() });
  const memory = { id: 'memory', kind: 'memory', text: 'Old text', by: LOCAL_EDITOR, at: '2026-12-04' };
  const correction = { ...memory, id: 'correction', kind: 'correction', strikes: memory.id };

  for (const lines of [
    [memory, memory],
    [{ ...memory, kind: 'unrecognized' }],
    [{ ...memory, strikes: correction.id }],
    [memory, { ...correction, strikes: 'missing' }],
    [memory, correction, { ...correction, id: 'another-correction' }],
  ]) {
    const saved = JSON.stringify({ lines });
    fs.writeFileSync(slate.file, saved);
    assert.throws(() => slate.shelves(), { status: 503 });
    assert.throws(() => slate.add({ kind: 'memory', text: 'New text', by: LOCAL_EDITOR }), { status: 503 });
    assert.equal(fs.readFileSync(slate.file, 'utf8'), saved);
  }

  const res = await slateRequest(handle, { url: '/slate', method: 'GET' });
  assert.equal(res.status, 503);
  assert.match(res.headers['content-type'], /^text\/html/);
  assert.match(res.body, /Slate is unreadable\. Its saved file has been kept\./);
});

test('a failed atomic Slate replace leaves the previous version readable', (t) => {
  const slate = slateFixture(t);
  const original = slate.add({ kind: 'memory', text: 'Previous version', by: LOCAL_EDITOR });
  const before = fs.readFileSync(slate.file, 'utf8');
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('fixture write failure'); });

  assert.throws(() => slate.add({ kind: 'correction', text: 'New version', by: LOCAL_EDITOR, strikes: original.id }), {
    status: 503, message: 'Slate could not save that line.',
  });
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(fs.readFileSync(slate.file, 'utf8'), before);
  assert.equal(slate.shelves().memory.find((line) => line.id === original.id).struck, false);
});
