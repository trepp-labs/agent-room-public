// Proof of the room's localhost defenses (audit: docs/audits/security-localhost-2026-12-04.md).
// Each request is sent raw with node:http, so the test controls Host, Origin and the body exactly.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { HOST, createServer } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

const REPO = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const REBOUND = 'evil.example';
const FOREIGN = 'http://evil.example';

async function room(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localhost-security-'));
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  return { server, port: server.address().port, dataDir };
}

function send(port, { method = 'GET', path: target = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, method, path: target, headers, setHost: !('host' in headers) }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const json = (port, extra = {}) => ({ host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...extra });

test('the room listens on 127.0.0.1 and every start path passes HOST', async (t) => {
  assert.equal(HOST, '127.0.0.1');
  const { server } = await room(t);
  assert.equal(server.address().address, '127.0.0.1');
  // Any .listen( in shipped code must name HOST; a bare port would bind every interface.
  for (const dir of ['src', 'bin', 'scripts']) {
    for (const file of fs.readdirSync(path.join(REPO, dir), { recursive: true })) {
      const full = path.join(REPO, dir, file);
      if (!fs.statSync(full).isFile()) continue;
      for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
        if (/\.listen\(/.test(line)) assert.match(line, /\bHOST\b/, `${dir}/${file}: ${line.trim()}`);
        assert.doesNotMatch(line, /listen\([^)]*['"](0\.0\.0\.0|::)['"]/, `${dir}/${file}`);
      }
    }
  }
});

test('MCP refuses a rebound Host, a foreign Origin, a non-JSON body and an oversized body', async (t) => {
  const { port } = await room(t);
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const post = (headers, body = init) => send(port, { method: 'POST', path: '/mcp', headers, body });
  assert.equal((await post(json(port, { host: `${REBOUND}:${port}` }))).status, 403);
  assert.equal((await post(json(port, { origin: FOREIGN }))).status, 403);
  assert.equal((await post(json(port, { origin: `http://127.0.0.1:${port + 1}` }))).status, 403, 'another local port is another site');
  assert.equal((await post(json(port, { 'content-type': 'text/plain' }))).status, 415);
  assert.equal((await post(json(port), 'x'.repeat(1_000_001))).status, 413);
  assert.equal((await post(json(port))).status, 200, 'the room’s own tools still get in');
});

test('ACP refuses a rebound Host and a CORS-simple body before any agent can start', async (t) => {
  const { port } = await room(t);
  const body = JSON.stringify({ agent: 'nope' });
  assert.equal((await send(port, { path: '/api/acp/agents', headers: { host: `${REBOUND}:${port}` } })).status, 403);
  const plain = await send(port, { method: 'POST', path: '/api/acp/sessions', headers: { host: `127.0.0.1:${port}`, 'content-type': 'text/plain' }, body });
  assert.equal(plain.status, 415);
});

test('Slate, the Shelf and the notice line refuse a rebound Host and a foreign Origin', async (t) => {
  const { port } = await room(t);
  for (const route of ['/api/slate', '/api/shelf', '/api/notice']) {
    assert.equal((await send(port, { path: route, headers: { host: `${REBOUND}:${port}` } })).status, 403, route);
    assert.equal((await send(port, { path: route, headers: { host: `127.0.0.1:${port}`, origin: FOREIGN } })).status, 403, route);
    assert.equal((await send(port, { path: route, headers: { host: `127.0.0.1:${port}` } })).status, 200, route);
  }
});

test('a dot-dot path never reads a file outside the UI allowlist', async (t) => {
  const { port } = await room(t);
  for (const target of ['/ui/../package.json', '/ui/%2e%2e/package.json', '/ui/..%2f..%2fpackage.json', '/api/chats/..%2f..%2fpackage.json', '/api/shelf/..%2fx/archive']) {
    const res = await send(port, { path: target });
    assert.ok(res.status >= 400, `${target} -> ${res.status}`);
    assert.doesNotMatch(res.text, /"name":\s*"agent-room"/, target);
  }
});

test('the coordinator answers an oversized body with 400 and keeps serving', async (t) => {
  const { port } = await room(t);
  const big = await send(port, { method: 'POST', path: '/api/coordinator/tasks', headers: json(port), body: `{"x":"${'a'.repeat(1_100_000)}"}` });
  assert.equal(big.status, 400);
  assert.match(big.text, /too large/);
  assert.equal((await send(port, { path: '/api/coordinator/state' })).status, 200);
});

test('another site cannot flip the kill switch with a text/plain POST', async (t) => {
  const { port } = await room(t);
  const res = await send(port, {
    method: 'POST', path: '/api/coordinator/kill',
    headers: { host: `127.0.0.1:${port}`, origin: FOREIGN, 'content-type': 'text/plain' },
    body: JSON.stringify({ on: true }),
  });
  assert.equal(res.status, 403);
});

test('a DNS-rebound Host cannot read the chat list', async (t) => {
  const { port } = await room(t);
  assert.equal((await send(port, { path: '/api/chats', headers: { host: `${REBOUND}:${port}` } })).status, 403);
});

test('a request target of // does not take the room down', async (t) => {
  const { port } = await room(t);
  const res = await send(port, { path: '//' }).catch((err) => ({ status: 0, err }));
  assert.equal(res.status, 400);
});
