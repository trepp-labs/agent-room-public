// Type filters for search-everything (`slate:`, `inbox:`, `shelf:`, `seat:`, `msg:`), redaction
// under a filter, and a 20,000-message speed check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { createBoardReader } from '../src/api/lane4-palette.js';
import { closeInbox } from '../src/inbox/inbox.js';
import { MATCH_CHARS, QUERY_MAX, RESULT_CAP, TYPES, collectDocs, searchEverything } from '../src/search/everything.js';
import { FILTER_PREFIXES, parseTypeFilter } from '../src/search/filters.js';
import { filterNote } from '../src/ui/search-everything.js';

const REDACTED = '[redacted: possible secret]';
// Built at runtime so no secret-shaped literal sits in the repository.
const FAKE_TOKEN = ['ghp', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6'].join('_');

const iso = (minutesAgo) => new Date(Date.parse('2026-12-05T12:00:00Z') - minutesAgo * 60_000).toISOString();

// One row of every type, each holding the word "heron".
function sample() {
  return {
    agents: [{ id: 'heron-seat', name: 'Heron Seat', role: 'heron watcher' }],
    threads: [{ title: 'birds', chat: { id: 'c1', agent: 'heron-seat', messages: [{ id: 'm1', role: 'user', text: 'the heron flew over', at: iso(1) }] } }],
    slate: { memory: [{ id: 's1', kind: 'memory', text: 'Warren likes the heron theme', at: iso(2) }] },
    cards: [{ id: 'k1', prompt: 'Paint the heron blue?', options: ['yes', 'no'], status: 'open', createdAt: iso(3) }],
    inbox: [{ id: 'message:heron-seat:i1', kind: 'message', agent: 'heron-seat', text: 'heron count is due', at: iso(4), threadId: 'c1' }],
    shelf: { products: [{ id: 'p1', name: 'Heron page', pitch: 'a small heron page', localUrl: 'http://127.0.0.1:4100/heron' }] },
  };
}

const run = (query, input = sample()) => searchEverything(collectDocs(input), query);
const typesOf = (found) => [...new Set(found.results.map((row) => row.type))].sort();

test('parseTypeFilter: known prefixes pick a type, case and spaces do not matter', () => {
  assert.deepEqual(parseTypeFilter('slate:heron'), { type: 'slate', text: 'heron' });
  assert.deepEqual(parseTypeFilter('Slate:  heron theme '), { type: 'slate', text: 'heron theme' });
  assert.deepEqual(parseTypeFilter('INBOX: due'), { type: 'inbox', text: 'due' });
  assert.deepEqual(parseTypeFilter('shelf:page'), { type: 'shelf', text: 'page' });
  assert.deepEqual(parseTypeFilter('seat:heron'), { type: 'seat', text: 'heron' });
  assert.deepEqual(parseTypeFilter('msg: flew'), { type: 'message', text: 'flew' });
  assert.deepEqual(parseTypeFilter('decision: paint'), { type: 'decision', text: 'paint' });
  assert.deepEqual(parseTypeFilter('slate:'), { type: 'slate', text: '' });
  for (const type of Object.values(FILTER_PREFIXES)) assert.ok(TYPES.includes(type), type);
});

test('parseTypeFilter: an unknown or misplaced prefix stays plain text', () => {
  for (const query of ['http://127.0.0.1', 'todo: heron', 'constructor: heron', 'toString:x', 'heron slate:x', ' slate', 'slate heron', '']) {
    assert.deepEqual(parseTypeFilter(query), { type: null, text: query }, query);
  }
  assert.deepEqual(parseTypeFilter(undefined), { type: null, text: '' });
});

test('filters: each prefix keeps only its type; no prefix searches every type', () => {
  assert.deepEqual(typesOf(run('heron')), ['decision', 'inbox', 'message', 'seat', 'shelf', 'slate']);
  const cases = { slate: 'slate', inbox: 'inbox', shelf: 'shelf', seat: 'seat', msg: 'message', decision: 'decision' };
  for (const [prefix, type] of Object.entries(cases)) {
    const found = run(`${prefix}: heron`);
    assert.deepEqual(typesOf(found), [type], prefix);
    assert.equal(found.filter, type, prefix);
    assert.equal(found.query, `${prefix}: heron`, 'the reply echoes the whole query');
    for (const other of TYPES) if (other !== type) assert.equal(found.counts[other], 0, `${prefix} counts no ${other}`);
    assert.equal(found.counts[type], 1);
  }
  assert.equal(run('heron').filter, undefined, 'no filter key without a prefix');
});

test('filters: a prefix alone finds nothing, an unknown prefix is searched as text', () => {
  const empty = run('slate:');
  assert.deepEqual(empty.results, []);
  assert.equal(empty.filter, 'slate');
  const input = sample();
  input.threads[0].chat.messages.push({ id: 'm2', role: 'user', text: 'todo: feed the heron', at: iso(0) });
  const found = run('todo: feed', input);
  assert.equal(found.filter, undefined);
  assert.deepEqual(found.results.map((row) => row.id), ['c1:m2']);
});

test('filters: the 200-character limit covers the whole string, prefix included', () => {
  const prefix = 'slate: ';
  const fits = prefix + 'h'.repeat(QUERY_MAX - prefix.length);
  assert.equal(fits.length, QUERY_MAX);
  assert.deepEqual(run(fits).results, []);
  assert.throws(() => run(`${fits}h`), (err) => err.statusCode === 400 && /200 characters/.test(err.message));
});

test('filters + redaction: a filtered search never matches or shows a secret', () => {
  const input = {
    threads: [{ title: 't', chat: { id: 'c', agent: 'x', messages: [{ id: 'm', role: 'user', text: `ibis deploy token ${FAKE_TOKEN} keep`, at: iso(0) }] } }],
    slate: { memory: [{ id: 's', kind: 'memory', text: `ibis slate ${FAKE_TOKEN}`, at: iso(0) }] },
    inbox: [{ id: 'i', kind: 'message', text: `ibis inbox ${FAKE_TOKEN}`, at: iso(0) }],
    shelf: { products: [{ id: 'p', name: `ibis ${FAKE_TOKEN}`, pitch: 'x' }] },
  };
  for (const prefix of ['msg', 'slate', 'inbox', 'shelf']) {
    assert.deepEqual(run(`${prefix}: ${FAKE_TOKEN}`, input).results, [], `${prefix}: the token finds nothing`);
    assert.deepEqual(run(`${prefix}:${FAKE_TOKEN.slice(4, 20)}`, input).results, [], `${prefix}: part of it finds nothing`);
    const found = run(`${prefix}: ibis`, input).results;
    assert.equal(found.length, 1, prefix);
    const shown = `${found[0].title} ${found[0].snippet}`;
    assert.equal(shown.includes(FAKE_TOKEN), false, shown);
    assert.ok(shown.includes(REDACTED), shown);
  }

  // A token that straddles the match cut is redacted before the cut, under a filter too.
  const token = ['ghp', 'FAKEfilter0000straddle1111cut2222'].join('_');
  const leaked = token.slice(0, 8);
  const head = `${'heron '.repeat(Math.ceil(MATCH_CHARS / 6)).slice(0, MATCH_CHARS - 14)} tern `;
  const body = `${head}${token} after the cut`;
  assert.equal(body.indexOf(token), MATCH_CHARS - 8, 'the token straddles MATCH_CHARS');
  const long = { threads: [{ title: 't', chat: { id: 'c', agent: 'x', messages: [{ id: 'm', role: 'user', text: body, at: iso(0) }] } }] };
  assert.deepEqual(run(`msg: ${leaked}`, long).results, [], 'the prefix of the token finds nothing');
  const [row] = run('msg: tern', long).results;
  assert.equal(row.type, 'message');
  assert.equal(`${row.title} ${row.snippet}`.includes('ghp_'), false);
});

test('filterNote names the filter for the palette status line', () => {
  assert.equal(filterNote({ filter: 'slate' }), ' · Slate only');
  assert.equal(filterNote({ filter: 'message' }), ' · Messages only');
  assert.equal(filterNote({ filter: 'seat' }), ' · Seats only');
  for (const value of [{}, null, undefined, { filter: 'toString' }, { filter: 'nope' }, { filter: 7 }]) {
    assert.equal(filterNote(value), '', JSON.stringify(value));
  }
});

// 20,000 messages and 1,000 each of seats, Slate lines, decisions, inbox rows and Shelf rows.
// A salt makes every text unique, so a cold build cannot reuse docs another build cached.
function bigRoom(salt = '') {
  const words = ['amber', 'basalt', 'cedar', 'delta', 'ember', 'fjord', 'garnet', 'harbor', 'indigo', 'juniper'];
  const text = (i) => `${words[i % 10]} update ${i}: ${'the room keeps a short shared record of decisions and claims '.repeat(3)}${words[(i * 7) % 10]}${salt}`;
  return {
    agents: Array.from({ length: 1000 }, (_, i) => ({ id: `seat-${i}`, name: `Seat ${words[i % 10]} ${i}`, role: `helper${salt}` })),
    threads: Array.from({ length: 200 }, (_, c) => ({
      title: `project ${c}`,
      chat: {
        id: `chat-${c}`, agent: 'claude',
        messages: Array.from({ length: 100 }, (_, m) => ({ id: `m${m}`, role: m % 2 ? 'agent' : 'user', agent: 'claude', text: text(c * 100 + m), at: iso(c * 100 + m) })),
      },
    })),
    slate: { memory: Array.from({ length: 1000 }, (_, i) => ({ id: `s${i}`, kind: 'memory', text: text(i), at: iso(i) })) },
    cards: Array.from({ length: 1000 }, (_, i) => ({ id: `k${i}`, prompt: text(i), options: ['yes', 'no'], createdAt: iso(i) })),
    inbox: Array.from({ length: 1000 }, (_, i) => ({ id: `message:a:${i}`, kind: 'message', agent: 'claude', text: text(i), at: iso(i) })),
    shelf: { products: Array.from({ length: 1000 }, (_, i) => ({ id: `p${i}`, name: `Product ${i}`, pitch: text(i) })) },
  };
}

const ms = (values) => values.map((value) => value.toFixed(1)).join(', ');
function timed(fn) {
  const started = performance.now();
  const result = fn();
  return [performance.now() - started, result];
}
// Best of five: one GC pause or a neighbour's CPU burst on a shared 2-vCPU runner (four test
// files at once) does not decide the number.
function best(fn, rounds = 5) {
  let fastest = Infinity;
  for (let round = 0; round < rounds; round += 1) fastest = Math.min(fastest, timed(fn)[0]);
  return fastest;
}

// Fixed bounds, no runner multiplier. Each phase prints its timings (as ℹ lines) so a CI log
// shows the runner's real numbers. On hp-spare (Dec 5 2026): cold build 80-120 ms, warm search
// 1-8 ms, warm request 8-20 ms; with four busy loops pinned to the same two CPUs, cold build
// 170-340 ms and warm request 15-38 ms.
test('performance: 20,000 messages and 1,000 of each other type, cold build and warm search timed apart', (t) => {
  const queries = ['juniper', 'shared record', 'update 19999', 'zzz-no-match', 'claims fjord', 'slate: cedar', 'msg: update 19999', 'seat: harbor', 'inbox:zzz'];

  // (a) Cold build: fresh objects and unique text, so nothing is cached. This is the first search
  // after the room starts.
  const colds = [0, 1, 2].map((round) => {
    const room = bigRoom(` cold${round}${process.hrtime.bigint()}`);
    const [took, docs] = timed(() => collectDocs(room));
    assert.equal(docs.length, 25_000);
    return took;
  });
  t.diagnostic(`cold build of 25,000 docs (ms): ${ms(colds)}`);
  assert.ok(Math.min(...colds) < 2000, `cold build took ${ms(colds)} ms`);

  const room = bigRoom();
  assert.equal(room.threads.reduce((sum, { chat }) => sum + chat.messages.length, 0), 20_000);
  for (let pass = 0; pass < 2; pass += 1) for (const query of queries) searchEverything(collectDocs(room), query); // warmup

  // (b) Warm search over docs already built.
  const docs = collectDocs(room);
  const searches = queries.map((query) => best(() => {
    assert.ok(searchEverything(docs, query).results.length <= RESULT_CAP);
  }));
  t.diagnostic(`warm search over built docs (ms, best of 5 per query): ${ms(searches)}`);
  assert.ok(Math.max(...searches) < 200, `slowest warm search took ${ms(searches)} ms`);

  // (c) Warm request: collect + search, as each GET /api/search does once messages are cached.
  const requests = queries.map((query) => best(() => searchEverything(collectDocs(room), query)));
  t.diagnostic(`warm request, collect + search (ms, best of 5 per query): ${ms(requests)}`);
  assert.ok(Math.max(...requests) < 200, `slowest warm request took ${ms(requests)} ms`);

  const found = searchEverything(collectDocs(room), 'msg: update 19999');
  assert.equal(found.results[0].id, 'chat-199:m99');
  assert.deepEqual(typesOf(found), ['message']);
});

test('message cache: an edited message is searched by its new text, never its old one', () => {
  const message = { id: 'm', role: 'user', text: 'the plover landed', at: iso(0) };
  const room = { threads: [{ title: 't', chat: { id: 'c', agent: 'x', messages: [message] } }] };
  assert.equal(run('plover', room).results.length, 1);
  message.text = `the avocet landed ${FAKE_TOKEN}`;
  assert.deepEqual(run('plover', room).results, [], 'the old text is gone');
  const [row] = run('avocet', room).results;
  assert.equal(row.snippet.includes(FAKE_TOKEN), false);
  assert.ok(row.snippet.includes(REDACTED));
  room.threads[0].title = 'renamed';
  assert.equal(run('avocet', room).results[0].title, 'You · renamed', 'a new thread title is picked up');
});

test('doc cache: a warm build equals a cold build on a mixed corpus, secrets included', () => {
  // A unique marker keeps this corpus out of anything another test cached, so the first build is cold.
  const tag = `cache${process.hrtime.bigint()}`;
  const straddle = ['ghp', 'FAKEcache0000straddle1111cut2222'].join('_');
  const longBody = `${'heron '.repeat(Math.ceil(MATCH_CHARS / 6)).slice(0, MATCH_CHARS - 14)} tern ${straddle} after`;
  const corpus = () => ({
    agents: [{ id: `seat-${tag}`, name: `Seat ${tag} ${FAKE_TOKEN}`, role: 'r​ole' }],
    threads: [{ title: `t ${tag}`, chat: { id: 'c', agent: 'x', messages: [
      { id: 'm1', role: 'user', text: `${tag} plain`, at: iso(1) },
      { id: 'm2', role: 'user', text: `${tag} ${FAKE_TOKEN} in a message`, at: iso(2) },
      { id: 'm3', role: 'user', text: longBody, at: iso(3) },
    ] } }],
    slate: { memory: [{ id: 's', kind: 'memory', text: `${tag}\n\n-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----`, at: iso(4) }] },
    cards: [{ id: 'k', prompt: `${tag} card`, options: ['a'], createdAt: iso(5) }],
    inbox: [{ id: 'i', kind: 'message', text: `${tag} x​sk-${'a'.repeat(24)}`, at: iso(6) }],
    shelf: { products: [{ id: 'p', name: `${tag} page`, pitch: longBody }] },
  });
  const cold = JSON.parse(JSON.stringify(collectDocs(corpus())));
  const room = corpus();
  collectDocs(room);
  const warm = collectDocs(room);
  assert.deepEqual(JSON.parse(JSON.stringify(warm)), cold);
  assert.deepEqual(JSON.parse(JSON.stringify(collectDocs(corpus()))), cold, 'fresh objects with the same content');
  const all = JSON.stringify(warm);
  assert.equal(all.includes(FAKE_TOKEN), false);
  assert.equal(all.includes('ghp_FAKE'), false);
  assert.equal(all.includes('PRIVATE KEY-----\\nabc'), false);
  assert.equal(/sk-a{20}/.test(all), false);
});

test('doc cache: an edited row is never served stale, and fields cannot run together in the key', () => {
  const tag = `stale${process.hrtime.bigint()}`;
  const room = {
    slate: { memory: [{ id: 's', kind: 'memory', text: `${tag} the snipe`, at: iso(0) }] },
    shelf: { products: [{ id: 'p', name: `${tag} page`, pitch: 'one' }] },
  };
  assert.equal(run(`slate: ${tag} the snipe`, room).results.length, 1);
  room.slate = { memory: [{ id: 's', kind: 'memory', text: `${tag} the curlew ${FAKE_TOKEN}`, at: iso(0) }] };
  assert.deepEqual(run('slate: snipe', room).results, [], 'the old Slate text is gone');
  const [line] = run('slate: curlew', room).results;
  assert.equal(line.snippet.includes(FAKE_TOKEN), false);
  room.shelf = { products: [{ id: 'p', name: `${tag} page`, pitch: 'two', archivedAt: iso(1) }] };
  assert.equal(run(`shelf: ${tag}`, room).results[0].title, `${tag} page (archived)`);

  // Same characters, different split between id and text: two different docs.
  const a = collectDocs({ inbox: [{ id: `${tag}ab`, kind: 'message', text: 'c' }] })[0];
  const b = collectDocs({ inbox: [{ id: `${tag}a`, kind: 'message', text: 'bc' }] })[0];
  assert.notEqual(a.id, b.id);
  assert.equal(a.body, 'c');
  assert.equal(b.body, 'bc');
});

test('GET /api/search?view=palette&with=everything honours a type filter end to end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-filters-'));
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{
    id: 'chat-egret', agent: 'claude', project: { kind: 'new', name: 'egret-project' }, createdAt: iso(60),
    messages: [{ id: 'e1', role: 'user', text: `the egret survey, token ${FAKE_TOKEN}`, at: iso(40) }],
  }]));
  fs.writeFileSync(path.join(dir, 'slate.json'), JSON.stringify({
    lines: [{ id: 'line-1', kind: 'memory', text: 'egret notes live in the slate', by: 'local-editor', at: iso(20) }],
  }));
  const fetchStub = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  const board = createBoardReader({ boardUrl: 'https://board.test:8446', deckUrl: 'https://deck.test:8447', fetch: fetchStub });
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }), board });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const get = async (q) => (await fetch(`${base}/api/search?view=palette&with=everything&q=${encodeURIComponent(q)}`)).json();
  try {
    assert.deepEqual(typesOf((await get('egret')).everything), ['message', 'slate']);
    const slate = (await get('slate: egret')).everything;
    assert.equal(slate.filter, 'slate');
    assert.deepEqual(typesOf(slate), ['slate']);
    const msg = (await get('msg: egret')).everything;
    assert.deepEqual(typesOf(msg), ['message']);
    assert.equal(JSON.stringify(msg).includes(FAKE_TOKEN), false, 'stored secrets stay redacted');
    assert.ok(JSON.stringify(msg).includes(REDACTED));
    const tooLong = await fetch(`${base}/api/search?q=${encodeURIComponent(`slate: ${'e'.repeat(QUERY_MAX)}`)}`);
    assert.equal(tooLong.status, 400);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
