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
const EXPECTED_AWAY = ['/api/house/while-away', '/api/house/while-away/dismiss'];
const MUTATIONS = ['POST', 'PUT', 'PATCH', 'DELETE'];
const HOST_ERROR = 'host not allowed';
const ORIGIN_ERROR = 'cross-origin request refused';
const IDENTIFIER = '[$A-Z_a-z][$\\w]*';
const PATHNAME = '(?:url\\.)?pathname';

function samplePath(route) {
  return route.replace(/:[\w-]+/g, 'guard-id');
}

function readArray(source, start) {
  const entries = [];
  let entryStart = start;
  let depth = 0;
  // Skip strings while tracking delimiters, so nested Map values stay in their row.
  const tokens = /(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1|[()[\]{},]/g;
  tokens.lastIndex = start;
  for (let match; (match = tokens.exec(source)); ) {
    const [token] = match;
    if (depth === 0 && (token === ',' || token === ']')) {
      entries.push(source.slice(entryStart, match.index).trim());
      entryStart = tokens.lastIndex;
      if (token === ']') return { entries, end: tokens.lastIndex };
    } else if ('([{'.includes(token)) {
      depth++;
    } else if (')]}'.includes(token)) {
      depth--;
    }
  }
}

function pathnameConstants(source) {
  source = source.replace(/(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (token, quote) => quote ? token : ' ');
  const constants = new Map();
  const declarations = new RegExp(
    `\\bconst\\s+(${IDENTIFIER})\\s*=\\s*(?:(['"\x60])(/[\\w./:-]*)\\2|\x60\\$\\{(${IDENTIFIER})\\}(/[\\w./:-]*)\x60)(?![ \\t]*\\+)`, 'g',
  );
  for (const [, name, , literal, base, suffix] of source.matchAll(declarations)) {
    if (literal) constants.set(name, literal);
    else if (constants.has(base)) constants.set(name, constants.get(base) + suffix);
  }
  if (constants.size === 0) return [];

  const references = new Set();
  for (const [, name] of source.matchAll(new RegExp(`\\bpathname\\s*(?:===|!==)\\s*(${IDENTIFIER})`, 'g'))) {
    references.add(name);
  }

  const membership = new RegExp(`\\.\\s*(has|includes)\\s*\\(\\s*${PATHNAME}\\s*\\)`, 'g');
  // Named collections may be used elsewhere, so only read collections tested against pathname.
  const named = new RegExp(`\\b(${IDENTIFIER})\\s*${membership.source}`, 'g');
  const uses = new Set([...source.matchAll(named)].map(([, name, method]) => `${name}.${method}`));
  const arrays = new RegExp(`(?:\\bconst\\s+(${IDENTIFIER})\\s*=\\s*)?(?:\\bnew\\s+(Set|Map)\\s*\\(\\s*)?\\[`, 'g');
  const inline = new RegExp(`^\\s*(\\))?\\s*${membership.source}`);
  const mapKey = new RegExp(`^\\[\\s*(${IDENTIFIER})\\s*,`);
  if (membership.test(source)) {
    for (const { 0: opening, 1: name, 2: kind, index } of source.matchAll(arrays)) {
      const method = kind ? 'has' : 'includes';
      if (name && !uses.has(`${name}.${method}`)) continue;
      const array = readArray(source, index + opening.length);
      if (!array) continue;
      if (!name) {
        const match = inline.exec(source.slice(array.end));
        if (!match || Boolean(match[1]) !== Boolean(kind) || match[2] !== method) continue;
      }
      for (const entry of array.entries) {
        references.add(kind === 'Map' ? mapKey.exec(entry)?.[1] : entry);
      }
    }
  }

  return [...references].filter((name) => constants.has(name)).map((name) => samplePath(constants.get(name)));
}

test('pathname discovery resolves path constants and collection keys', () => {
  const source = [
    "const PAPER = '/api/house/while-away';",
    'const DISMISS = `${PAPER}/dismiss`;',
    "const SLATE = '/slate', ignored = 1;",
    "const MCP = '/mcp';",
    "const ITEM = '/api/items/:id';",
    "const ARRAY_PATH = '/api/array';",
    "const SET_PATH = '/api/set';",
    "const MAP_PATH = '/api/map';",
    "const MAP_VALUE = '/api/value';",
    "const UNUSED = '/api/unused'; // pathname === UNUSED",
    'const pages = new Set([SLATE]);',
    'const actions = [MCP];',
    'const routes = new Map([["/literal", [{ nested: true }]], [ITEM, MAP_VALUE]]);',
    'if (url.pathname === DISMISS || pathname !== PAPER) return;',
    'pages.has(pathname); actions.includes(pathname); routes.has(pathname);',
    '[ ARRAY_PATH ].includes(pathname); new Set([SET_PATH]).has(url.pathname);',
    'new Map([[MAP_PATH, []]]).has(pathname);',
  ].join('\n');
  const paths = pathnameConstants(source).sort();
  // The current server has zero pathname constants. Pin a nonzero fixture count.
  assert.ok(paths.length >= 8, `only ${paths.length} fixture paths discovered`);
  assert.deepEqual(paths, [
    ...EXPECTED_AWAY, '/api/array', '/api/items/guard-id', '/api/map', '/api/set', '/mcp', '/slate',
  ].sort());
});

test('the dispatch guard refuses foreign requests at routes written as path constants', async (t) => {
  const paths = new Set();
  const awayLiterals = [];
  for (const name of fs.readdirSync(SOURCE, { recursive: true })) {
    if (!name.endsWith('.js')) continue;
    const source = fs.readFileSync(path.join(SOURCE, name), 'utf8');
    for (const route of pathnameConstants(source)) paths.add(route);
    // a15ed15 inlined the two while-away constants. Keep probing the live routes.
    if (name === path.join('house', 'while-away-route.js')) {
      for (const [, , route] of source.matchAll(/\bpathname\s*(?:===|!==)\s*(['"])([^'"]+)\1/g)) {
        if (EXPECTED_AWAY.includes(route)) awayLiterals.push(route);
      }
    }
  }
  t.diagnostic(`${paths.size} live paths discovered from constants`);
  for (const route of awayLiterals) paths.add(route);
  for (const route of EXPECTED_AWAY) assert.ok(paths.has(route), `missing route: ${route}`);
  t.diagnostic(`${paths.size} paths to probe`);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-guard-constants-'));
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }) });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, resolve);
  });
  const { port } = server.address();
  const foreignHost = { host: `evil.example:${port}` };
  const foreignOrigin = { origin: 'http://evil.example' };

  async function refuse(method, route, headers, body, error) {
    const response = await new Promise((resolve, reject) => {
      const req = http.request({ host: HOST, port, method, path: route, headers }, (res) => {
        res.setEncoding('utf8');
        res.on('error', reject);
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.setTimeout(3000, () => req.destroy(new Error(`timed out: ${method} ${route}`)));
      req.on('error', reject);
      req.end(body);
    });
    const message = `${method} ${route}: ${error}`;
    assert.equal(response.status, 403, message);
    assert.deepEqual(JSON.parse(response.text), { error }, message);
  }

  // The dispatch guard checks Host and Origin before the handler selects a method.
  for (const route of [...paths].sort()) {
    await refuse('GET', route, foreignHost, undefined, HOST_ERROR);
    for (const method of MUTATIONS) {
      await refuse(method, route, foreignHost, undefined, HOST_ERROR);
      await refuse(method, route, foreignOrigin, undefined, ORIGIN_ERROR);
    }
    await refuse('POST', route, { ...foreignOrigin, 'content-type': 'text/plain' }, '{}', ORIGIN_ERROR);
  }
});
