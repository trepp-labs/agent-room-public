import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { loadRegistry } from '../src/agents/registry.js';
import { createInboxHub } from '../src/inbox/hub.js';
import { SOURCES } from '../src/inbox/sources/index.js';
import { createServer, HOST } from '../src/server.js';

const root = new URL('../', import.meta.url);

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-slots-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startRoom(t, create, dataDir) {
  const server = create({ dataDir, registry: loadRegistry({ dataDir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return (pathname, { method = 'GET', headers, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, path: pathname, method, headers, agent: false }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error(`Timed out: ${method} ${pathname}`)));
    req.end(body);
  });
}

function copyRoom(t) {
  const dir = scratch(t);
  for (const name of ['src', 'config', 'public']) {
    fs.cpSync(new URL(name, root), path.join(dir, name), {
      recursive: true,
      filter: (file) => path.basename(path.dirname(file)) !== 'extra' || path.basename(file) === '_example.js',
    });
  }
  fs.copyFileSync(new URL('package.json', root), path.join(dir, 'package.json'));
  return dir;
}

test('underscore examples are skipped when no active extras are present', async (t) => {
  const dir = copyRoom(t);
  const { loadExtraRoutes } = await import(pathToFileURL(path.join(dir, 'src/api/extra-routes.js')));
  const { loadExtraTools } = await import(pathToFileURL(path.join(dir, 'src/mcp/extra-tools.js')));
  assert.deepEqual(loadExtraRoutes({}), []);
  assert.deepEqual(loadExtraTools({}), []);
});

test('the room discovers dropped route and MCP files at startup', async (t) => {
  const dir = copyRoom(t);
  const drop = (file, source) => fs.writeFileSync(path.join(dir, file), source);
  drop('src/api/extra/_ignored.js', 'throw new Error("ignored route was imported");');
  drop('src/mcp/extra/_ignored.js', 'throw new Error("ignored tool was imported");');
  drop('src/api/extra/z-last.js', `
    export default ({ send }) => ({
      name: 'last',
      match(_req, { pathname }) { return pathname === '/api/steering-slot'; },
      handle(_req, res) { send(res, 200, { slot: 'last' }); },
    });
  `);
  drop('src/api/extra/0-disabled.js', 'export default () => null;');
  drop('src/api/extra/a-first.js', `
    export default ({ send }) => ({
      name: 'first',
      match(_req, { pathname }) {
        return pathname === '/api/steering-slot' || pathname === '/api/agents';
      },
      async handle(req, res) { send(res, 200, { slot: 'first', method: req.method }); },
    });
  `);
  drop('src/mcp/extra/steering.js', `
    export default ({ lane }) => [{
      name: 'room_steering_slot',
      description: 'Report the calling seat.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler(_args, agent) {
        return { text: agent, out: { agent, registered: Boolean(lane.registry.get(agent)) } };
      },
    }];
  `);
  const { createServer: create } = await import(pathToFileURL(path.join(dir, 'src/server.js')));
  const call = await startRoom(t, create, path.join(dir, 'data'));
  const route = '/api/steering-slot';
  const assertJson = (response, status, body) => {
    assert.equal(response.status, status);
    assert.deepEqual(JSON.parse(response.text), body);
  };
  assertJson(await call(route), 200, { slot: 'first', method: 'GET' });
  assertJson(await call(route, { method: 'POST' }), 200, { slot: 'first', method: 'POST' });
  assertJson(await call(route, { headers: { host: 'foreign.example' } }), 403, { error: 'host not allowed' });
  assertJson(await call(route, {
    method: 'POST', headers: { origin: 'http://foreign.example' },
  }), 403, { error: 'cross-origin request refused' });
  const builtIn = await call('/api/agents');
  assert.equal(builtIn.status, 200);
  assert.equal(JSON.parse(builtIn.text).slot, undefined);

  async function rpc(method, params) {
    const response = await call('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-room-agent': 'claude' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    return JSON.parse(response.text).result;
  }
  const { tools } = await rpc('tools/list');
  const name = 'room_steering_slot';
  assert.deepEqual(tools.find((tool) => tool.name === name), {
    name,
    description: 'Report the calling seat.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  });
  const reply = await rpc('tools/call', { name, arguments: {} });
  assert.equal(reply.isError, false);
  assert.deepEqual(reply.structuredContent, { agent: 'claude', registered: true });
});

test('each UI stub is linked once and served with its asset content type', async (t) => {
  const html = fs.readFileSync(new URL('src/ui/index.html', root), 'utf8');
  const call = await startRoom(t, createServer, scratch(t));
  for (const name of ['seat-status', 'proof-chip', 'park']) {
    for (const [extension, type] of [['css', 'text/css'], ['js', 'text/javascript']]) {
      const url = `/ui/${name}.${extension}`;
      const tag = extension === 'css'
        ? `<link rel="stylesheet" href="${url}">`
        : `<script src="${url}" type="module"></script>`;
      assert.equal(html.split(url).length - 1, 1, url);
      assert.ok(html.includes(tag), tag);
      const response = await call(url);
      assert.equal(response.status, 200, url);
      assert.equal(response.headers['content-type'], `${type}; charset=utf-8`, url);
    }
  }
});

test('registered inbox stubs collect no items', async () => {
  for (const kind of ['unproven', 'parked', 'stale-stamp']) {
    const source = await import(`../src/inbox/sources/${kind}.js`);
    assert.equal(source.kind, kind);
    assert.equal(source.quietHealth, true);
    if (source.enabled === false) {
      assert.deepEqual(await source.collect({}), [], kind);
      assert.ok(!SOURCES.includes(source), kind);
    } else {
      assert.ok(SOURCES.includes(source), kind);
    }
  }
});

test('quiet inbox sources report errors and still participate in skip bookkeeping', async (t) => {
  const item = { id: 'unproven:1', kind: 'unproven', text: 'Add proof', at: '2026-12-05T00:00:00Z' };
  const existing = { message: 'ok', delivery: 'ok', decision: 'ok', 'board-ask': 'ok', blocked: 'ok', stuck: 'ok', mismatch: 'ok' };
  let broken = false;
  const hub = createInboxHub({
    roomInbox: {
      rows: () => [],
      list: (items) => ({ items, undoToken: null }),
      done({ id }, { kinds }) {
        assert.equal(id, item.id);
        assert.ok(kinds.includes('unproven'));
        assert.ok(!kinds.includes('parked'));
      },
    },
    sources: [
      ...['board-ask', 'blocked', 'stuck', 'mismatch'].map((kind) => ({ kind, collect: () => [] })),
      { kind: 'unproven', quietHealth: true, collect: () => [item] },
      {
        kind: 'parked',
        quietHealth: true,
        collect() {
          if (broken) throw new Error('source unavailable');
          return [];
        },
      },
    ],
    dataDir: scratch(t),
  });
  const healthy = await hub.list();
  assert.deepEqual(healthy.sources, existing);
  assert.deepEqual(healthy.items.map(({ id }) => id), [item.id]);

  broken = true;
  const afterSkip = await hub.act({ id: item.id, action: 'skip' });
  assert.deepEqual(afterSkip.sources, { ...existing, parked: 'error' });
});
