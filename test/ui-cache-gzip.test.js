import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createLaneA } from '../src/api/routes.js';
import { HOST } from '../src/server.js';

async function start(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-ui-cache-'));
  const ui = path.join(root, 'src/ui');
  fs.mkdirSync(ui, { recursive: true });
  const file = path.join(ui, 'app.js');
  fs.writeFileSync(file, 'export const answer = 42;\n');
  const chat = { title: '', messages: [] };
  const lane = createLaneA({ root, dataDir: root, store: { chats: [chat] } });
  const server = http.createServer((req, res) => lane.handle(req, res, new URL(req.url, `http://${HOST}`)));
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const get = (pathname, headers) => new Promise((resolve, reject) => {
    http.get({ host: HOST, port: server.address().port, path: pathname, headers }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      } catch (error) {
        reject(error);
      }
    }).on('error', reject);
  });
  return { file, get, chat };
}

test('UI revalidates a strong ETag and invalidates it after a same-size edit', async (t) => {
  const { file, get } = await start(t);
  const first = await get('/ui/app.js');
  const { etag } = first.headers;
  assert.match(etag, /^"[a-f0-9]{64}"$/);
  assert.equal(first.headers['cache-control'], 'no-cache');
  assert.equal(first.headers['x-content-type-options'], 'nosniff');
  const cached = await get('/ui/app.js', { 'If-None-Match': `"unrelated", W/${etag}` });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.etag, etag);
  assert.equal(cached.headers['cache-control'], 'no-cache');
  assert.equal(cached.headers.vary, 'accept-encoding');
  assert.equal(cached.body.length, 0);
  assert.equal((await get('/ui/app.js', { 'If-None-Match': '*' })).status, 304);

  const changed = first.body.toString().replace('42', '43');
  fs.writeFileSync(file, changed);
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(file, future, future);
  const fresh = await get('/ui/app.js', { 'If-None-Match': etag });
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.headers.etag, etag);
  assert.equal(fresh.body.toString(), changed);
});

test('UI gzip negotiates its own ETag and decodes to the original bytes', async (t) => {
  const { file, get } = await start(t);
  const identity = await get('/ui/app.js', { 'Accept-Encoding': '*;q=1, gzip;q=0' });
  assert.equal(identity.headers['content-encoding'], undefined);
  assert.equal(identity.headers.vary, 'accept-encoding');
  assert.deepEqual(identity.body, fs.readFileSync(file));
  const compressed = await get('/ui/app.js', { 'Accept-Encoding': 'br, GZIP; q=0.5' });
  assert.equal(compressed.headers['content-encoding'], 'gzip');
  assert.deepEqual(gunzipSync(compressed.body), identity.body);
  assert.notEqual(compressed.headers.etag, identity.headers.etag);
  const headers = { 'Accept-Encoding': 'gzip', 'If-None-Match': compressed.headers.etag };
  assert.equal((await get('/ui/app.js', headers)).status, 304);
  assert.equal((await get('/ui/app.js', { 'If-None-Match': compressed.headers.etag })).status, 200);
});

test('JSON gzip starts above 1024 bytes and preserves the payload', async (t) => {
  const { chat, get } = await start(t);
  const headers = { 'Accept-Encoding': 'gzip' };
  const empty = await get('/api/chats');
  chat.title = 'x'.repeat(1024 - empty.body.length);
  const small = await get('/api/chats', headers);
  assert.equal(small.body.length, 1024);
  assert.equal(small.headers['content-encoding'], undefined);

  chat.title += 'x';
  const compressed = await get('/api/chats', headers);
  const identity = await get('/api/chats', { 'Accept-Encoding': 'br, gzip;q=0' });
  assert.equal(identity.body.length, 1025);
  assert.equal(identity.headers['content-encoding'], undefined);
  assert.equal(compressed.headers['content-encoding'], 'gzip');
  assert.equal(compressed.headers.vary, 'accept-encoding');
  assert.equal(identity.headers.vary, 'accept-encoding');
  assert.equal(compressed.headers['cache-control'], 'no-store');
  assert.deepEqual(gunzipSync(compressed.body), identity.body);
});
