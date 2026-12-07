import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';

const SOURCE = fileURLToPath(new URL('../src/', import.meta.url));
const MUTATIONS = ['POST', 'PUT', 'PATCH', 'DELETE'];
const HOST_ONLY_METHODS = ['HEAD', 'OPTIONS'];
const SAMPLE_ID = 'guard-id';
const originError = { error: 'cross-origin request refused' };
const hostError = { error: 'host not allowed' };

function regexPaths(pattern) {
  const regex = new RegExp(pattern);
  const route = pattern.slice(1, -1).replaceAll('\\/', '/')
    .replace(/\(\[[^()]+\)/g, SAMPLE_ID);
  // Expand the innermost alternatives and optional suffixes first.
  const expand = (value) => {
    const group = /\((?:\?:)?([^()]*)\)(\?)?/.exec(value);
    if (!group) return [value];
    const choices = group[1].split('|');
    if (group[2]) choices.push('');
    return choices.flatMap((choice) => expand(
      value.slice(0, group.index) + choice + value.slice(group.index + group[0].length),
    ));
  };
  const samples = expand(route);
  for (const sample of samples) {
    assert.match(sample, /^\/[\w./-]*$/, `unsupported route regex ${pattern}`);
    assert.match(sample, regex);
  }
  return samples;
}

function registeredPaths() {
  const routes = new Set();
  const add = (route) => routes.add(route.replace(/:[\w-]+/g, SAMPLE_ID));
  for (const name of fs.readdirSync(SOURCE, { recursive: true })) {
    if (!name.endsWith('.js')) continue;
    const source = fs.readFileSync(path.join(SOURCE, name), 'utf8');
    for (const [, route] of source.matchAll(/\bpathname\s*(?:===|!==)\s*['"]([^'"]+)['"]/g)) {
      add(route);
    }
    for (const [, list] of source.matchAll(/\[([^\]\n]+)\]\.includes\(pathname\)/g)) {
      for (const [, route] of list.matchAll(/['"](\/[^'"]*)['"]/g)) add(route);
    }
    for (const [, matchPattern, testPattern] of source.matchAll(
      /\bpathname\.match\(\/(\^.*?\$)\/\)|\/(\^.*?\$)\/\.test\(pathname\)/g,
    )) {
      for (const route of regexPaths(matchPattern ?? testPattern)) add(route);
    }
    for (const [, table] of source.matchAll(/\b(\w+)\.has\(pathname\)/g)) {
      const rows = new RegExp(`\\b${table}\\s*=\\s*new Map\\(\\[([\\s\\S]*?)\\n\\]\\)`).exec(source);
      assert.ok(rows, `could not find pathname table ${table} in ${name}`);
      for (const [, route] of rows[1].matchAll(/^\s*\[['"](\/[^'"]*)['"]/gm)) add(route);
    }
    const prefixes = [...source.matchAll(/\bpathname\.startsWith\(\s*(['"`])(\/[\w./-]*)\1\s*\)/g)]
      .map(([, , prefix]) => prefix);
    for (const prefix of prefixes) {
      add(prefix);
      if (prefix.endsWith('/')) add(prefix + SAMPLE_ID);
    }
    const cases = [...source.matchAll(/\bcase ['"](?:GET|POST|PUT|PATCH|DELETE) ([^'"]+)['"]/g)];
    if (cases.length > 0) {
      const prefix = prefixes.find((value) => value.endsWith('/'));
      assert.ok(prefix, `could not find route table prefix in ${name}`);
      for (const [, route] of cases) add(prefix + route);
    }
  }
  return [...routes].sort();
}

async function startRoom(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-guard-'));
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true });
  });
  const { port } = server.address();
  const host = `${HOST}:${port}`;
  const call = (method, pathname, { headers, body, setHost = true } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, path: pathname, method, headers, setHost }, (res) => {
      res.setEncoding('utf8');
      res.on('error', reject);
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.setTimeout(3000, () => req.destroy(new Error(`timed out: ${method} ${pathname}`)));
    req.on('error', reject);
    req.end(body);
  });
  return { call, port, host, server };
}

function assertJson(response, status, body, message) {
  assert.equal(response.status, status, message);
  assert.deepEqual(JSON.parse(response.body), body, message);
}

test('the dispatch guard rejects foreign requests at every discovered route path', async (t) => {
  const routes = registeredPaths();
  assert.ok(routes.length >= 40, `only ${routes.length} route paths discovered`);
  // Sanity checks for each route family and each discovery syntax.
  const expected = [
    '/', '/coordinator', '/mcp', '/slate', '/ui/app.css', '/ui/acp.js', '/ui/morning-brief.js',
    '/api/agents', '/api/agents/guard-id/join', '/api/agents/guard-id/presence',
    '/api/agents/guard-id/inbox/guard-id/ack', '/api/agents/guard-id/mentions/wait',
    '/api/agents/guard-id/mentions/guard-id/ack', '/api/acp/sessions/guard-id/permissions/guard-id',
    '/api/chats', '/api/chats/guard-id', '/api/chats/guard-id/messages', '/api/chats/guard-id/read',
    '/api/chats/guard-id/stream', '/api/chats/guard-id/cards', '/api/chats/guard-id/cards/guard-id/answer',
    '/api/chats/guard-id/archive', '/api/chats/guard-id/restore',
    '/api/coordinator', '/api/slate/', '/api/slate/guard-id', '/api/acp/', '/api/acp/guard-id',
    '/api/voice/', '/api/voice/guard-id',
    '/api/coordinator/kill', '/api/coordinator/room/everyone-responds', '/api/coordinator/room/join',
    '/api/coordinator/cards', '/api/coordinator/cards/guard-id/answer', '/api/coordinator/tasks',
    '/api/coordinator/tasks/guard-id/claim', '/api/coordinator/route', '/api/coordinator/budget',
    '/api/coordinator/budget/summary', '/api/coordinator/state', '/api/coordinator/events', '/api/events',
    '/api/room-inbox', '/api/room-inbox/done', '/api/room-inbox/undo',
    '/api/house', '/api/house/note', '/api/house/open', '/api/house/last-light', '/api/house/paper',
    '/api/circle', '/api/circle/join', '/api/toy-slip', '/api/home', '/api/search',
    '/api/notice', '/api/shelf', '/api/shelf/guard-id/archive', '/api/slate/memory', '/api/voice/speak',
  ];
  for (const route of expected) assert.ok(routes.includes(route), `missing route: ${route}`);
  t.diagnostic(`${routes.length} discovered paths`);

  const { call, port, server } = await startRoom(t);
  for (const event of ['upgrade', 'connect', 'checkContinue']) {
    assert.equal(server.listenerCount(event), 0, `unexpected server listener for ${event}`);
  }
  const state = async () => {
    const read = async (route) => {
      const response = await call('GET', route);
      assert.equal(response.status, 200);
      return JSON.parse(response.body);
    };
    return {
      killed: (await read('/api/coordinator/state')).room.killed,
      note: (await read('/api/house')).note.value,
      chats: await read('/api/chats'),
    };
  };
  const before = await state();
  assert.equal(before.killed, false);
  const rebound = { host: `evil.example:${port}`, origin: `http://evil.example:${port}` };
  const foreign = { origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' };
  const shapes = [
    ['cross-origin text', { ...foreign, 'content-type': 'text/plain' }, originError],
    ['cross-origin form', { ...foreign, 'content-type': 'application/x-www-form-urlencoded' }, originError],
    ['opaque origin', { origin: 'null', 'content-type': 'text/plain' }, originError],
    ['rebound Host', rebound, hostError],
  ];
  const probeReboundGet = async (route) => {
    assertJson(await call('GET', route, { headers: rebound }), 403, hostError, `GET ${route}: rebound Host`);
  };
  const probe = async (route, methods) => {
    for (const method of methods) {
      for (const [shape, headers, error] of shapes) {
        const response = await call(method, route, { headers });
        const message = `${method} ${route}: ${shape}`;
        if (HOST_ONLY_METHODS.includes(method) && error === originError) {
          assert.ok(response.status < 500, `${message} returned ${response.status}`);
        } else if (method === 'HEAD') {
          // HTTP HEAD responses omit the body, including on refusals.
          assert.equal(response.status, 403, message);
        } else {
          assertJson(response, 403, error, message);
        }
      }
    }
  };

  // Several handlers select methods after matching the path.
  const methods = [...MUTATIONS, ...HOST_ONLY_METHODS];
  t.diagnostic(`matrix: ${methods.length} methods x ${routes.length} paths x ${shapes.length} shapes = ${methods.length * routes.length * shapes.length} probes, plus ${routes.length} rebound GET probes`);
  for (const route of routes) {
    await probeReboundGet(route);
    await probe(route, methods);
  }

  const unknownPaths = [
    '/zz', '/api/__unknown__', '/api/__unknown__/x', '/api/a/b/c/d',
    '/api/chats/guard-id/__nope__', '/ui/__nope__.js', '/mcp/__nope__',
  ];
  t.diagnostic(`${unknownPaths.length} unknown paths, ${unknownPaths.length * (MUTATIONS.length * shapes.length + 1)} probes`);
  for (const route of unknownPaths) {
    assert.ok(!routes.includes(route), `unknown path is now registered: ${route}`);
    await probeReboundGet(route);
    await probe(route, MUTATIONS);
  }
  assert.deepEqual(await state(), before);
});

test('loopback traffic, event streams and malformed request targets', async (t) => {
  const { call, port, host } = await startRoom(t);
  const origin = `http://${host}`;
  const sameOrigin = { host, origin, 'sec-fetch-site': 'same-origin' };
  assert.equal((await call('GET', '/', { headers: sameOrigin })).status, 200);
  assert.equal((await call('GET', '/api/agents')).status, 200);
  for (const localHost of [`localhost:${port}`, `[::1]:${port}`]) {
    assert.equal((await call('GET', '/api/agents', { headers: { host: localHost } })).status, 200);
  }
  for (const headers of [
    { host: `${HOST}:${port + 1}` }, { host: 'localhost' }, { host: `localhost.:${port}` },
  ]) {
    assertJson(await call('GET', '/', { headers }), 403, hostError);
  }
  assertJson(await call('GET', '/', { setHost: false }), 403, hostError);
  for (const headers of [
    { origin: `http://localhost:${port}` }, { origin: `http://${HOST}:${port + 1}` },
    { origin: `https://${host}` },
  ]) {
    assertJson(await call('POST', '/api/chats', { headers }), 403, originError);
  }
  for (const headers of [
    { 'sec-fetch-site': 'cross-site' }, { ...sameOrigin, 'sec-fetch-site': 'same-site' },
  ]) {
    assertJson(await call('POST', '/api/chats', { headers }), 403, { error: 'cross-site request refused' });
  }
  const json = { 'content-type': 'application/json' };
  const chat = await call('POST', '/api/chats', {
    headers: { ...sameOrigin, ...json },
    body: JSON.stringify({ agent: 'claude', project: { kind: 'new', name: 'Guard test' } }),
  });
  assert.equal(chat.status, 201);
  assert.equal(JSON.parse(chat.body).project.name, 'Guard test');

  const note = await call('PUT', '/api/house/note', { headers: json, body: '{"value":"Guard test"}' });
  assert.equal(note.status, 200);
  assert.equal(JSON.parse(note.body).note.value, 'Guard test');
  for (const on of [true, false]) {
    const kill = await call('POST', '/api/coordinator/kill', {
      headers: { ...json, 'sec-fetch-site': 'none' }, body: JSON.stringify({ on }),
    });
    assert.equal(kill.status, 200);
    assert.equal(JSON.parse(kill.body).killed, on);
  }
  for (const route of ['/api/events', '/api/coordinator/events']) {
    const response = await fetch(origin + route, { headers: sameOrigin, signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream\b/);
    await response.body.cancel();
  }
  for (const route of ['//', 'http://[']) {
    assertJson(await call('GET', route), 400, { error: 'invalid request URL' });
    assert.equal((await call('GET', '/')).status, 200);
  }
});
