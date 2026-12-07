import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { closeInbox } from '../src/inbox/inbox.js';
import { PARSE_ERROR } from '../src/mcp/jsonrpc.js';

process.env.ROOM_PACE_MS = '0';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(root, 'bin', 'room-mcp');
const listen = (server) => new Promise((resolve) => server.listen(0, HOST, () => resolve(`http://${HOST}:${server.address().port}`)));
const close = (server) => new Promise((resolve) => server.close(resolve));
const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } };

// Drives the shim like an MCP client: send() a message, await next() reply line, end() closes stdin.
function shim(args, env = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    env: { ...process.env, ROOM_URL: '', ROOM_AGENT: '', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = [];
  const waiters = [];
  let buffer = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      if (waiters.length) waiters.shift()(line);
      else lines.push(line);
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.on('error', () => {}); // the bin may exit before reading (loopback refusal)
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  const timer = setTimeout(() => child.kill(), 15_000);
  return {
    send: (msg) => child.stdin.write(`${typeof msg === 'string' ? msg : JSON.stringify(msg)}\n`),
    next: () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((resolve) => waiters.push(resolve))),
    async end() {
      child.stdin.end();
      const code = await exited;
      clearTimeout(timer);
      return { code, stderr, rest: lines.splice(0), stdout: buffer };
    },
  };
}

async function startRoom(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-mcp-stdio-'));
  const room = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  const base = await listen(room);
  t.after(async () => {
    await close(room);
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return base;
}

// Pass-through proxy in front of the room that records the MCP headers of every request and reply.
function recordingProxy(target) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const headers = {};
    for (const name of ['content-type', 'accept', 'x-room-agent', 'mcp-session-id', 'mcp-protocol-version']) {
      if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    }
    const hop = { method: JSON.parse(body).method, headers };
    seen.push(hop);
    const upstream = await fetch(target + req.url, { method: req.method, headers, body });
    const text = await upstream.text();
    hop.status = upstream.status;
    hop.session = upstream.headers.get('mcp-session-id');
    res.writeHead(upstream.status, {
      ...(text && { 'content-type': 'application/json' }),
      ...(hop.session && { 'mcp-session-id': hop.session }),
    });
    res.end(text);
  });
  return { server, seen };
}

test('room-mcp forwards stdio JSON-RPC to /mcp, reuses the session and posts as the --as agent', async (t) => {
  const base = await startRoom(t);
  const { server: proxy, seen } = recordingProxy(base);
  const proxyUrl = await listen(proxy);
  t.after(() => close(proxy));

  const created = await fetch(`${base}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'claude', project: { kind: 'new', name: 'stdio' } }),
  }).then((r) => r.json());

  const s = shim(['--as', 'claude', '--url', proxyUrl]);
  s.send(INIT);
  const init = await s.next();
  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, '2025-06-18');
  s.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  s.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  s.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inbox', arguments: {} } });
  s.send({ jsonrpc: '2.0', id: 'post-1', method: 'tools/call', params: { name: 'post', arguments: { chatId: created.id, text: 'hello from stdio' } } });
  const replies = new Map();
  for (let i = 0; i < 3; i += 1) {
    const line = await s.next();
    replies.set(line.id, line);
  }
  const { code, rest, stderr } = await s.end();
  assert.equal(code, 0, stderr);
  assert.deepEqual(rest, []); // the notification wrote nothing
  assert.deepEqual([...replies.keys()].sort(), [2, 3, 'post-1'].sort());
  assert.ok(replies.get(2).result.tools.some((tool) => tool.name === 'post'));
  assert.ok(!replies.get(3).result.isError);
  assert.equal(replies.get('post-1').result.structuredContent.via, 'mcp');

  // Session reuse: the id the room handed out on initialize rides on every later request; no 404 forced a re-init.
  const [first, ...later] = seen;
  assert.equal(first.method, 'initialize');
  assert.ok(first.session);
  assert.equal(first.headers['mcp-session-id'], undefined);
  assert.equal(seen.filter((hop) => hop.method === 'initialize').length, 1);
  assert.doesNotMatch(stderr, /reinitializing/);
  assert.ok(later.length >= 3);
  for (const hop of later) {
    assert.equal(hop.headers['mcp-session-id'], first.session, hop.method);
    assert.equal(hop.headers['mcp-protocol-version'], '2025-06-18', hop.method);
  }
  assert.ok(seen.every((hop) => hop.headers['x-room-agent'] === 'claude'));

  const chat = await fetch(`${base}/api/chats/${created.id}`).then((r) => r.json());
  const posted = chat.messages.at(-1);
  assert.equal(posted.text, 'hello from stdio');
  assert.equal(posted.agent, 'claude');
  assert.equal(posted.meta.via, 'mcp');
});

test('a long card_wait does not block a ping, and a cancelled card_wait writes no reply', async (t) => {
  const base = await startRoom(t);
  const s = shim(['--as', 'claude', '--url', base]);
  s.send(INIT);
  await s.next();
  s.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'card_create', arguments: { kind: 'yesno', prompt: 'Ship it?' } } });
  const created = await s.next();
  const cardId = created.result.structuredContent.card.id;
  assert.ok(cardId);
  const wait = (id, timeoutMs) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'card_wait', arguments: { id: cardId, timeoutMs } } });

  s.send(wait(3, 1500));
  s.send({ jsonrpc: '2.0', id: 4, method: 'ping' });
  assert.equal((await s.next()).id, 4); // the ping overtakes the open card_wait
  const waited = await s.next();
  assert.equal(waited.id, 3);
  assert.equal(waited.result.structuredContent.timedOut, true);

  // Request 5 would time out (and reply) well before request 6 does, so 6 arriving first proves 5 stayed silent.
  s.send(wait(5, 500));
  s.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5, reason: 'test' } });
  s.send(wait(6, 1500));
  assert.equal((await s.next()).id, 6);
  const { code, rest } = await s.end();
  assert.equal(code, 0);
  assert.deepEqual(rest, []);
});

test('room-mcp refuses a room that is not plain http on loopback, before reading stdin', async () => {
  const cases = [
    [[], { ROOM_URL: 'http://example.com:4310' }],
    [['--url', 'http://10.0.0.5:4310'], {}],
    [['--url', 'http://127.0.0.1.evil.com:4310'], {}],
    [['--url', 'http://127.0.0.1@evil.com:4310'], {}],
    [['--url', 'https://127.0.0.1:4310'], {}],
  ];
  for (const [args, env] of cases) {
    const s = shim(args, env);
    s.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const { code, rest, stdout, stderr } = await s.end();
    assert.notEqual(code, 0, args.join(' '));
    assert.deepEqual(rest, []);
    assert.equal(stdout, '');
    assert.match(stderr, /localhost/);
  }
});

test('room-mcp answers a bad JSON line with one PARSE_ERROR', async () => {
  const s = shim(['--url', 'http://127.0.0.1:9']);
  s.send('not json');
  const line = await s.next();
  assert.equal(line.id, null);
  assert.equal(line.error.code, PARSE_ERROR);
  const { code, rest } = await s.end();
  assert.equal(code, 0);
  assert.deepEqual(rest, []);
});
