// ACP and MCP guards (audit follow-ups L1 and M2: docs/audits/security-localhost-2026-12-04.md).
// Each request is sent raw with node:http so the test controls Host and Origin; the reply is judged on its
// status line alone, so an SSE stream that stays open does not hang the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { HOST, createServer } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

async function room(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-mcp-origin-'));
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  return server.address().port;
}

function status(port, { method = 'GET', path: target, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, method, path: target, headers, setHost: false }, (res) => {
      resolve(res.statusCode);
      res.destroy();
    });
    req.on('error', reject);
    req.end(body);
  });
}

const ACP_ROUTES = [
  ['GET', '/api/acp/events'],
  ['GET', '/api/acp/agents'],
  ['GET', '/api/acp/features'],
  ['GET', '/api/acp/sessions'],
  ['POST', '/api/acp/sessions'],
  ['POST', '/api/acp/sessions/x/prompt'],
];

test('every ACP route, the SSE stream included, refuses a foreign or other-port Origin', async (t) => {
  const port = await room(t);
  const own = `127.0.0.1:${port}`;
  for (const [method, route] of ACP_ROUTES) {
    for (const origin of ['http://evil.example', `http://127.0.0.1:${port + 1}`, `http://localhost:${port}`, 'null']) {
      const headers = { host: own, origin, 'content-type': 'application/json' };
      assert.equal(await status(port, { method, path: route, headers, body: method === 'POST' ? '{}' : undefined }), 403, `${method} ${route} from ${origin}`);
    }
  }
});

test('ACP still answers with no Origin (CLI) and with the room’s own Origin', async (t) => {
  const port = await room(t);
  const host = `127.0.0.1:${port}`;
  assert.equal(await status(port, { path: '/api/acp/events', headers: { host } }), 200);
  assert.equal(await status(port, { path: '/api/acp/events', headers: { host, origin: `http://${host}` } }), 200);
  assert.equal(await status(port, { path: '/api/acp/features', headers: { host: `localhost:${port}`, origin: `http://localhost:${port}` } }), 200);
});

test('ACP and MCP refuse a loopback Host on another port', async (t) => {
  const port = await room(t);
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const mcp = (host) => status(port, { method: 'POST', path: '/mcp', headers: { host, 'content-type': 'application/json' }, body: ping });
  for (const name of ['127.0.0.1', 'localhost', '[::1]']) {
    assert.equal(await status(port, { path: '/api/acp/events', headers: { host: `${name}:${port + 1}` } }), 403, `ACP ${name}`);
    assert.equal(await status(port, { path: '/api/acp/agents', headers: { host: name } }), 403, `ACP ${name} without a port`);
    assert.equal(await mcp(`${name}:${port + 1}`), 403, `MCP ${name}`);
    assert.equal(await mcp(name), 403, `MCP ${name} without a port`);
    assert.equal(await mcp(`${name}:${port}`), 200, `MCP ${name} on the room’s own port`);
  }
  assert.equal(await status(port, { path: '/api/acp/agents', headers: { host: `127.0.0.1:${port}` } }), 200);
});
