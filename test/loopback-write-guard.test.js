// Localhost safety, part two. loopback-guard.test.js and localhost-security.test.js probe the
// running server route by route. This file pins the things those probes take for granted:
// the guard itself across every write method and header shape, that it runs before any route,
// that no second server can skip it, and that the room only ever binds 127.0.0.1.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireLoopback } from '../src/loopback.js';
import { HOST } from '../src/server.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const SRC = path.join(REPO, 'src');
const PORT = 4310;
const WRITES = ['POST', 'PUT', 'PATCH', 'DELETE'];
const READS = ['GET', 'HEAD', 'OPTIONS'];
const LOCAL_HOSTS = [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`];
const BAD_HOSTS = [
  undefined, '', '127.0.0.1', 'localhost', `127.0.0.1:${PORT + 1}`, `evil.example:${PORT}`,
  `localhost.:${PORT}`, `127.0.0.1.nip.io:${PORT}`, `0.0.0.0:${PORT}`, `127.0.0.2:${PORT}`,
  `LOCALHOST:${PORT}`, ` 127.0.0.1:${PORT}`, `127.0.0.1:${PORT} `, `127.0.0.1:0${PORT}`,
];

function fakeReq(method, headers) {
  const clean = Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined));
  return { method, headers: clean, socket: { localPort: PORT } };
}

function verdict(method, headers) {
  try {
    requireLoopback(fakeReq(method, headers));
    return 'ok';
  } catch (err) {
    assert.equal(err.status, 403, `${method} ${JSON.stringify(headers)} threw ${err.message}`);
    return err.message;
  }
}

function sourceFiles(dir) {
  return fs.readdirSync(dir, { recursive: true })
    .filter((name) => /\.(c|m)?js$/.test(name))
    .map((name) => path.join(dir, name))
    .filter((full) => fs.statSync(full).isFile());
}

const rel = (full) => path.relative(REPO, full);

// The top-level arguments of a call, starting just after its opening paren.
function listenArgs(source, from) {
  const args = [];
  let depth = 0;
  let current = '';
  for (let i = from; i < source.length; i += 1) {
    const ch = source[i];
    if ('([{'.includes(ch)) depth += 1;
    if (')]}'.includes(ch)) {
      if (depth === 0) break;
      depth -= 1;
    }
    if (ch === ',' && depth === 0) {
      args.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  args.push(current.trim());
  return args;
}

test('every write method from a foreign or rebound Host is refused, whatever else it sends', () => {
  const origins = [undefined, 'null', 'http://evil.example', `http://127.0.0.1:${PORT}`];
  for (const method of [...WRITES, ...READS]) {
    for (const host of BAD_HOSTS) {
      for (const origin of origins) {
        for (const site of [undefined, 'none', 'same-origin']) {
          // Proxies and tunnels add these; the guard must never trust them.
          const headers = {
            host, origin, 'sec-fetch-site': site,
            'x-forwarded-host': `127.0.0.1:${PORT}`, 'x-forwarded-for': '127.0.0.1', forwarded: 'for=127.0.0.1',
          };
          assert.equal(verdict(method, headers), 'host not allowed', `${method} host=${host} origin=${origin}`);
        }
      }
    }
  }
});

test('every write method needs its Origin to match its own Host exactly', () => {
  for (const method of WRITES) {
    for (const host of LOCAL_HOSTS) {
      assert.equal(verdict(method, { host }), 'ok', `${method} ${host}: no Origin is a local tool, not a browser`);
      assert.equal(verdict(method, { host, origin: `http://${host}` }), 'ok', `${method} ${host}: same origin`);
      const foreign = [
        'null', 'http://evil.example', `https://${host}`, `http://${host}/`, `http://${host}.evil.example`,
        `HTTP://${host}`, '', ...LOCAL_HOSTS.filter((other) => other !== host).map((other) => `http://${other}`),
      ];
      for (const origin of foreign) {
        assert.equal(verdict(method, { host, origin }), 'cross-origin request refused', `${method} ${host} origin=${origin}`);
      }
    }
  }
});

test('every write method refuses a cross-site or same-site fetch even with a matching Origin', () => {
  for (const method of WRITES) {
    for (const host of LOCAL_HOSTS) {
      const origin = `http://${host}`;
      for (const site of ['none', 'same-origin']) {
        assert.equal(verdict(method, { host, origin, 'sec-fetch-site': site }), 'ok', `${method} ${site}`);
      }
      for (const site of ['cross-site', 'same-site', '', 'SAME-ORIGIN']) {
        assert.equal(
          verdict(method, { host, origin, 'sec-fetch-site': site }), 'cross-site request refused', `${method} ${site}`,
        );
      }
    }
  }
});

test('reads skip the Origin check only when the route did not ask for it', () => {
  for (const method of READS) {
    const host = LOCAL_HOSTS[0];
    assert.equal(verdict(method, { host, origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' }), 'ok');
    assert.throws(
      () => requireLoopback(fakeReq(method, { host, origin: 'http://evil.example' }), { checkOriginOnRead: true }),
      /cross-origin request refused/,
    );
  }
  // An unknown method is never treated as a read.
  for (const method of ['PROPFIND', 'TRACE', 'CONNECT', 'get', 'post']) {
    assert.equal(verdict(method, { host: LOCAL_HOSTS[0], origin: 'http://evil.example' }), 'cross-origin request refused', method);
  }
});

test('the server runs the guard before it routes anything', () => {
  const source = fs.readFileSync(path.join(SRC, 'server.js'), 'utf8');
  const start = source.indexOf('http.createServer(');
  assert.ok(start > 0, 'src/server.js no longer calls http.createServer(');
  const handler = source.slice(start);
  const guard = handler.indexOf('requireLoopback(req)');
  assert.ok(guard > 0, 'the request handler no longer calls requireLoopback(req)');
  // Nothing that reads the path, answers, or hands off may come before the guard.
  for (const marker of ['pathname', 'send(', 'res.write', 'res.end', 'awayPaper(', 'await ', 'return ']) {
    const at = handler.indexOf(marker);
    assert.ok(at === -1 || at > guard, `"${marker}" appears before requireLoopback(req) in the request handler`);
  }
  assert.doesNotMatch(source, /checkOriginOnRead:\s*false/, 'do not switch the read Origin check off explicitly');
});

test('src/server.js is the only network server in src, and nothing upgrades around the guard', () => {
  const servers = [];
  for (const full of sourceFiles(SRC)) {
    const source = fs.readFileSync(full, 'utf8');
    if (/\b(?:http|https|http2|net|tls|dgram)\.create(?:Secure)?(?:Server|Socket)\(/.test(source)) servers.push(rel(full));
    assert.doesNotMatch(source, /\.on\(\s*['"](?:upgrade|connect)['"]/, `${rel(full)}: upgrade/connect handlers bypass the request guard`);
    assert.doesNotMatch(source, /\bfrom\s+['"](?:ws|socket\.io|express|fastify|koa)['"]/, `${rel(full)}: a second web stack would need its own guard`);
  }
  assert.deepEqual(servers, ['src/server.js']);
});

test('the room binds 127.0.0.1 only, and nothing can override it', () => {
  assert.equal(HOST, '127.0.0.1');
  const server = fs.readFileSync(path.join(SRC, 'server.js'), 'utf8');
  assert.match(server, /^export const HOST = '127\.0\.0\.1';$/m);
  assert.doesNotMatch(server, /process\.env\.(?:HOST|BIND|LISTEN|ADDRESS)\b/);
  for (const dir of ['src', 'bin', 'scripts']) {
    for (const full of sourceFiles(path.join(REPO, dir))) {
      const source = fs.readFileSync(full, 'utf8');
      // Read each .listen( call's own arguments, across lines; a callback that merely logs HOST does not count.
      for (const match of source.matchAll(/\.listen\(/g)) {
        const args = listenArgs(source, match.index + match[0].length);
        assert.ok(args.includes('HOST'), `${rel(full)}: .listen(${args.join(', ')}) does not bind HOST`);
      }
      assert.doesNotMatch(source, /['"](?:0\.0\.0\.0|::|\[::\])['"]/, `${rel(full)} names an every-interface address`);
      assert.doesNotMatch(source, /\bHOST\s*=(?!=)(?!\s*'127\.0\.0\.1')/, `${rel(full)} reassigns HOST`);
    }
  }
});
