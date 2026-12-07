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
import {
  PER_TYPE_CAP, QUERY_MAX, RESULT_CAP, SNIPPET_MAX, TYPES, collectDocs, matchTier, readQuery, searchEverything,
} from '../src/search/everything.js';
import { everythingGroups, openLink, resultRow, safeLink, unavailableNote } from '../src/ui/search-everything.js';
import { MATCH_CHARS, cleanText } from '../src/search/everything.js';

const REDACTED = '[redacted: possible secret]';
// Built at runtime so no secret-shaped literal sits in the repository.
const FAKE_TOKEN = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('_');

const iso = (minutesAgo) => new Date(Date.parse('2026-12-04T12:00:00Z') - minutesAgo * 60_000).toISOString();

function sample() {
  return {
    agents: [
      { id: 'claude', name: 'Claude Hub', role: 'Reviewer of plans', tag: '@claude' },
      { id: 'grok', name: 'TOP DAWG', role: 'Lead', tag: '@grok' },
    ],
    threads: [{
      title: 'otter-project',
      chat: {
        id: 'chat-1', agent: 'claude', project: { kind: 'new', name: 'otter-project' },
        messages: [
          { id: 'm1', role: 'user', text: 'Please look at the walrus migration plan.', at: iso(30) },
          { id: 'm2', role: 'agent', agent: 'claude', text: 'The walrus plan looks fine to me.', at: iso(20) },
        ],
      },
    }],
    slate: {
      memory: [{ id: 's1', kind: 'memory', text: 'Warren prefers a quiet heron theme.', at: iso(50) }],
      taste: [], claims: [], corrections: [],
    },
    cards: [{ id: 'card-1', kind: 'choice', prompt: 'Ship the pelican release?', options: ['now', 'later'], status: 'open', createdAt: iso(10) }],
    inbox: [{ id: 'message:grok:i1', kind: 'message', agent: 'grok', text: 'Mention about the badger rollout', at: iso(5), threadId: 'chat-1' }],
    shelf: {
      products: [{ id: 'p1', name: 'Lynx tracker', pitch: 'A small page for lynx sightings', localUrl: 'http://127.0.0.1:4100/lynx' }],
      archived: [{ id: 'p2', name: 'Old page', pitch: 'Points somewhere odd', localUrl: 'javascript:alert(1)', archivedAt: iso(100) }],
    },
  };
}

const run = (query, input = sample(), opts) => searchEverything(collectDocs(input), query, opts);

test('each type is found, typed, with an open link', () => {
  const cases = [
    ['Claude Hub', 'seat', '#/agents/claude'],
    ['walrus migration', 'message', '#/threads/chat-1'],
    ['heron', 'slate', '/slate'],
    ['pelican', 'decision', '#/inbox'],
    ['badger', 'inbox', '#/threads/chat-1'],
    ['lynx', 'shelf', 'http://127.0.0.1:4100/lynx'],
  ];
  for (const [query, type, link] of cases) {
    const { results } = run(query);
    assert.ok(results.length > 0, `${query} finds something`);
    assert.equal(results[0].type, type, query);
    assert.equal(results[0].link, link, query);
    assert.deepEqual(Object.keys(results[0]).sort(), ['id', 'link', 'score', 'snippet', 'title', 'type']);
  }
  assert.deepEqual(TYPES.slice().sort(), ['decision', 'inbox', 'message', 'seat', 'shelf', 'slate']);
  const message = run('walrus plan looks').results[0];
  assert.equal(message.title, 'Claude Hub · otter-project');
  assert.equal(message.id, 'chat-1:m2');
  assert.equal(run('walrus migration').results[0].title, 'You · otter-project');
});

test('ranking: exact beats prefix beats word beats substring, and the newer row wins a tie', () => {
  assert.equal(matchTier('fox', 'fox').tier, 4);
  assert.equal(matchTier('foxglove', 'fox').tier, 3);
  assert.equal(matchTier('a red fox', 'fox').tier, 2);
  assert.equal(matchTier('firefox', 'fox').tier, 1);
  assert.equal(matchTier('cat', 'fox'), null);

  const messages = [
    ['sub', 'firefox runs here', 4],
    ['word', 'a red fox ran', 3],
    ['prefix', 'foxglove grows', 2],
    ['exact', 'fox', 1],
    ['word-newer', 'the fox again', 0],
  ].map(([id, text, ago]) => ({ id, role: 'user', text, at: iso(ago) }));
  const input = { threads: [{ title: 'zoo', chat: { id: 'c', agent: 'claude', messages } }] };
  const ids = run('fox', input).results.map((row) => row.id.split(':')[1]);
  assert.deepEqual(ids, ['exact', 'prefix', 'word-newer', 'word', 'sub']);

  // A title hit outranks a body hit of the same tier.
  const titled = run('fox', {
    agents: [{ id: 'fox', name: 'fox', role: '' }],
    threads: [{ title: 'zoo', chat: { id: 'c', agent: 'claude', messages: [{ id: 'm', role: 'user', text: 'fox', at: iso(0) }] } }],
  }).results;
  assert.deepEqual(titled.map((row) => row.type), ['seat', 'message']);

  // Several words that are not one phrase still match when each word appears.
  const scattered = run('walrus fine').results;
  assert.equal(scattered[0].id, 'chat-1:m2');
});

test('snippet: a short window around the match, cut with ellipses', () => {
  const long = `${'lorem ipsum '.repeat(60)}the golden narwhal surfaced ${'dolor sit '.repeat(60)}`;
  const input = { threads: [{ title: 't', chat: { id: 'c', agent: 'claude', messages: [{ id: 'm', role: 'user', text: long, at: iso(0) }] } }] };
  const [row] = run('narwhal', input).results;
  assert.ok(row.snippet.includes('golden narwhal surfaced'), row.snippet);
  assert.ok(row.snippet.startsWith('…') && row.snippet.endsWith('…'), row.snippet);
  assert.ok(row.snippet.length <= SNIPPET_MAX + 2, `${row.snippet.length}`);
  const short = run('walrus migration').results[0];
  assert.equal(short.snippet, 'Please look at the walrus migration plan.');
});

test('query: trimmed, empty finds nothing, and longer than 200 characters is a 400', () => {
  assert.equal(readQuery('  heron  '), 'heron');
  assert.equal(readQuery(undefined), '');
  assert.equal(readQuery('x'.repeat(QUERY_MAX)).length, QUERY_MAX);
  assert.throws(() => readQuery('x'.repeat(QUERY_MAX + 1)), (err) => err.statusCode === 400);
  assert.equal(readQuery(`  ${'x'.repeat(QUERY_MAX)}  `).length, QUERY_MAX, 'the limit counts after trimming');
  assert.deepEqual(run('   ').results, []);
  assert.throws(() => run('y'.repeat(QUERY_MAX + 1)), (err) => err.statusCode === 400);
});

test('caps: 50 results at most, 15 per type, with full counts and a truncated flag', () => {
  const messages = Array.from({ length: 120 }, (_, i) => ({ id: `m${i}`, role: 'user', text: `kestrel note ${i}`, at: iso(i) }));
  const input = {
    threads: [{ title: 't', chat: { id: 'c', agent: 'claude', messages } }],
    cards: Array.from({ length: 40 }, (_, i) => ({ id: `k${i}`, prompt: `kestrel card ${i}`, createdAt: iso(i) })),
    inbox: Array.from({ length: 40 }, (_, i) => ({ id: `message:a:${i}`, kind: 'message', text: `kestrel row ${i}`, at: iso(i) })),
    slate: { memory: Array.from({ length: 40 }, (_, i) => ({ id: `l${i}`, kind: 'memory', text: `kestrel line ${i}`, at: iso(i) })) },
  };
  const found = run('kestrel', input);
  assert.equal(found.results.length, RESULT_CAP, 'four full types overflow the overall cap');
  for (const type of ['message', 'decision', 'inbox', 'slate']) {
    assert.ok(found.results.filter((row) => row.type === type).length <= PER_TYPE_CAP, type);
  }
  const three = run('kestrel', { ...input, slate: null });
  assert.equal(three.results.length, PER_TYPE_CAP * 3);
  for (const type of ['message', 'decision', 'inbox']) {
    assert.equal(three.results.filter((row) => row.type === type).length, PER_TYPE_CAP, type);
  }
  assert.equal(found.counts.message, 120);
  assert.equal(found.truncated, true);
  assert.equal(found.results.find((row) => row.type === 'message').id, 'c:m0', 'newest first inside a tie');
  const tight = run('kestrel', input, { limit: 50, perType: 50 });
  assert.equal(tight.results.length, RESULT_CAP);
});

test('escaping: room text comes back as plain text and the palette writes it with textContent only', () => {
  const evil = '<img src=x onerror=alert(1)> "quoted" & <b>bold</b>';
  const input = {
    threads: [{ title: '<script>alert(2)</script>', chat: { id: 'c"><x', agent: 'claude', messages: [{ id: 'm', role: 'user', text: `osprey ${evil}\u202e\u0007`, at: iso(0) }] } }],
  };
  const [row] = run('osprey', input).results;
  assert.equal(row.snippet, `osprey ${evil}`, 'control and bidi characters are dropped; markup stays literal text');
  assert.equal(row.title, 'You · <script>alert(2)</script>');
  assert.equal(row.link, `#/threads/${encodeURIComponent('c"><x')}`, 'ids are encoded into links');

  // A stand-in document: setting innerHTML anywhere fails the test.
  class El {
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attrs = {}; this.textContent = ''; }
    set innerHTML(_) { throw new Error('innerHTML used with room text'); }
    get innerHTML() { return ''; }
    setAttribute(k, v) { this.attrs[k] = v; }
    append(...kids) { this.children.push(...kids); }
  }
  const doc = { createElement: (tag) => new El(tag) };
  const li = resultRow(doc, row);
  const [, text] = li.children;
  assert.equal(text.children[0].textContent, row.title);
  assert.equal(text.children[1].textContent, row.snippet);
  assert.equal(li.attrs.role, 'option');

  // Links: only room routes, room pages and local Shelf pages open.
  assert.equal(safeLink('javascript:alert(1)'), null);
  assert.equal(safeLink('https://evil.test/'), null);
  assert.equal(safeLink('//evil.test'), null);
  assert.equal(safeLink('http://127.0.0.1.evil.test/'), null);
  assert.equal(safeLink('#/threads/abc-1').kind, 'hash');
  assert.equal(safeLink('/slate').kind, 'path');
  assert.equal(safeLink('http://localhost:4100/x?y=1').kind, 'local');
  const odd = run('odd', sample()).results.find((r) => r.id === 'p2');
  assert.equal(odd.link, '#/', 'a non-local Shelf page never becomes a link');
  assert.equal(odd.title, 'Old page (archived)');

  const opened = [];
  const win = { location: { hash: '', assign: (href) => opened.push(['assign', href]) }, open: (...args) => opened.push(['open', ...args]) };
  assert.equal(openLink('javascript:alert(1)', win), false);
  openLink('#/inbox', win);
  openLink('/slate', win);
  openLink('http://127.0.0.1:4100/lynx', win);
  assert.equal(win.location.hash, '#/inbox');
  assert.deepEqual(opened, [['assign', '/slate'], ['open', 'http://127.0.0.1:4100/lynx', '_blank', 'noopener,noreferrer']]);

  // The palette module itself only uses innerHTML for its static template.
  const palette = fs.readFileSync(new URL('../src/ui/lane4-palette.js', import.meta.url), 'utf8');
  assert.equal(palette.match(/innerHTML/g).length, 1);
  const ui = fs.readFileSync(new URL('../src/ui/search-everything.js', import.meta.url), 'utf8');
  assert.equal(/\.innerHTML\s*=|insertAdjacentHTML|outerHTML/.test(ui), false);
});

test('groups: rank order inside each group, seats already listed as bots are not repeated', () => {
  const everything = run('claude', {
    agents: [{ id: 'claude', name: 'Claude Hub', role: 'Reviewer' }],
    threads: [{ title: 't', chat: { id: 'c', agent: 'claude', messages: [{ id: 'm', role: 'user', text: 'ask claude later', at: iso(0) }] } }],
  });
  const all = everythingGroups(everything);
  assert.deepEqual(all.map((group) => group.type), ['message', 'seat']);
  const deduped = everythingGroups(everything, new Set(['#/agents/claude']));
  assert.deepEqual(deduped.map((group) => group.type), ['message']);
  assert.deepEqual(everythingGroups({ results: [{ type: 'message', link: 'javascript:x', title: 'x' }] }), []);
  assert.equal(unavailableNote({ unavailable: ['slate', 'nope'] }), ' · could not read Slate');
  assert.equal(unavailableNote(undefined), '');
});

test('redaction: a secret in stored text is never matched and never shown', () => {
  const input = {
    threads: [{ title: 't', chat: { id: 'c', agent: 'claude', messages: [{ id: 'm', role: 'user', text: `token for the ibis deploy is ${FAKE_TOKEN} keep it`, at: iso(0) }] } }],
    slate: { memory: [{ id: 's', kind: 'memory', text: `ibis slate ${FAKE_TOKEN}`, at: iso(0) }] },
    shelf: { products: [{ id: 'p', name: `ibis ${FAKE_TOKEN}`, pitch: 'x' }] },
  };
  assert.deepEqual(run(FAKE_TOKEN, input).results, [], 'the token itself finds nothing');
  assert.deepEqual(run(FAKE_TOKEN.slice(4, 20), input).results, [], 'nor does part of it');
  const found = run('ibis', input).results;
  assert.equal(found.length, 3);
  for (const row of found) {
    const shown = `${row.title} ${row.snippet}`;
    assert.equal(shown.includes(FAKE_TOKEN), false, shown);
    assert.ok(shown.includes(REDACTED), shown);
  }
});

test('performance: 5,000 messages and 500 of each other type search in under 200 ms', () => {
  const words = ['amber', 'basalt', 'cedar', 'delta', 'ember', 'fjord', 'garnet', 'harbor', 'indigo', 'juniper'];
  const text = (i) => `${words[i % 10]} update ${i}: ${'the room keeps a short shared record of decisions and claims '.repeat(3)}${words[(i * 7) % 10]}`;
  const chats = Array.from({ length: 50 }, (_, c) => ({
    title: `project ${c}`,
    chat: {
      id: `chat-${c}`, agent: 'claude',
      messages: Array.from({ length: 100 }, (_, m) => ({ id: `m${m}`, role: m % 2 ? 'agent' : 'user', agent: 'claude', text: text(c * 100 + m), at: iso(c * 100 + m) })),
    },
  }));
  const input = {
    agents: Array.from({ length: 500 }, (_, i) => ({ id: `seat-${i}`, name: `Seat ${words[i % 10]} ${i}`, role: 'helper' })),
    threads: chats,
    slate: { memory: Array.from({ length: 500 }, (_, i) => ({ id: `s${i}`, kind: 'memory', text: text(i), at: iso(i) })) },
    cards: Array.from({ length: 500 }, (_, i) => ({ id: `k${i}`, prompt: text(i), options: ['yes', 'no'], createdAt: iso(i) })),
    inbox: Array.from({ length: 500 }, (_, i) => ({ id: `message:a:${i}`, kind: 'message', agent: 'claude', text: text(i), at: iso(i) })),
    shelf: { products: Array.from({ length: 500 }, (_, i) => ({ id: `p${i}`, name: `Product ${i}`, pitch: text(i) })) },
  };
  assert.equal(chats.reduce((sum, { chat }) => sum + chat.messages.length, 0), 5000);
  const queries = ['juniper', 'shared record', 'update 4999', 'zzz-no-match', 'claims fjord'];
  for (const query of queries) searchEverything(collectDocs(input), query); // warmup
  const timings = [];
  for (const query of queries) {
    const started = performance.now();
    const found = searchEverything(collectDocs(input), query);
    timings.push(performance.now() - started);
    assert.ok(found.results.length <= RESULT_CAP);
  }
  const slowest = Math.max(...timings);
  assert.ok(slowest < 200, `slowest search took ${slowest.toFixed(1)} ms (${timings.map((t) => t.toFixed(1)).join(', ')})`);
});

async function startRoom() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-everything-'));
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{
    id: 'chat-quokka', agent: 'claude', project: { kind: 'new', name: 'quokka-project' }, createdAt: iso(60),
    messages: [
      { id: 'q1', role: 'user', text: `the quokka survey is due, token ${FAKE_TOKEN}`, at: iso(40) },
      { id: 'q2', role: 'agent', agent: 'claude', text: 'Quokka survey <b>noted</b>.', at: iso(30) },
    ],
  }]));
  fs.writeFileSync(path.join(dir, 'slate.json'), JSON.stringify({
    lines: [{ id: 'line-1', kind: 'memory', text: 'quokka habitat notes live in the slate', by: 'local-editor', at: iso(20) }],
  }));
  fs.writeFileSync(path.join(dir, 'shelf.json'), JSON.stringify([
    { id: 'shelf-1', name: 'Quokka board', pitch: 'local quokka page', localUrl: 'http://127.0.0.1:4555/' },
  ]));
  fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({
    grok: [{ id: 'in-1', threadId: 'chat-quokka', from: 'warren', text: '@grok check the quokka count', reason: 'mention', unread: true, at: iso(10) }],
  }));
  const fetchStub = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  const board = createBoardReader({ boardUrl: 'https://board.test:8446', deckUrl: 'https://deck.test:8447', fetch: fetchStub });
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }), board });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { base, dir, stop };
}

test('GET /api/search adds `everything` and keeps the old keys; ?view=palette adds it only on ?with=everything', async () => {
  const room = await startRoom();
  try {
    const card = await fetch(`${room.base}/api/coordinator/cards`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'yesno', prompt: 'Count the quokkas again?' }),
    });
    assert.equal(card.status, 201);
    const before = fs.readFileSync(path.join(room.dir, 'coordinator.json'), 'utf8');

    const res = await fetch(`${room.base}/api/search?q=${encodeURIComponent('  quokka ')}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    for (const key of ['agents', 'projects', 'threads', 'results', 'board']) assert.ok(key in body, key);
    assert.equal(body.threads[0].id, 'chat-quokka', 'the old thread search still answers');
    const { everything } = body;
    assert.equal(everything.query, 'quokka');
    const types = new Set(everything.results.map((row) => row.type));
    for (const type of ['message', 'slate', 'decision', 'inbox', 'shelf']) assert.ok(types.has(type), type);
    assert.equal(everything.unavailable, undefined);
    const text = JSON.stringify(everything);
    assert.equal(text.includes(FAKE_TOKEN), false, 'stored secrets stay redacted');
    assert.ok(text.includes(REDACTED));
    assert.ok(everything.results.some((row) => row.snippet === 'Quokka survey <b>noted</b>.'), 'markup is returned as plain text');
    assert.equal(fs.readFileSync(path.join(room.dir, 'coordinator.json'), 'utf8'), before, 'searching writes nothing');

    const compact = await (await fetch(`${room.base}/api/search?view=palette&q=quokka`)).json();
    assert.deepEqual(Object.keys(compact).sort(), ['board', 'results']);
    const withAll = await (await fetch(`${room.base}/api/search?view=palette&with=everything&q=quokka`)).json();
    assert.deepEqual(withAll.everything, everything);
    assert.deepEqual(withAll.results, compact.results);

    const tooLong = await fetch(`${room.base}/api/search?q=${'a'.repeat(QUERY_MAX + 1)}`);
    assert.equal(tooLong.status, 400);
    assert.match((await tooLong.json()).error, /200 characters/);
    assert.equal((await fetch(`${room.base}/api/search?q=${'a'.repeat(QUERY_MAX)}`)).status, 200);

    const empty = await (await fetch(`${room.base}/api/search?q=`)).json();
    assert.deepEqual(empty.everything.results, []);

    const script = await fetch(`${room.base}/ui/search-everything.js`);
    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type'), /javascript/);
  } finally {
    await room.stop();
  }
});

test('a broken Slate file leaves the rest searchable and is named', async () => {
  const room = await startRoom();
  try {
    fs.writeFileSync(path.join(room.dir, 'slate.json'), '{ not json');
    const { everything } = await (await fetch(`${room.base}/api/search?q=quokka`)).json();
    assert.deepEqual(everything.unavailable, ['slate']);
    assert.ok(everything.results.some((row) => row.type === 'message'));
    assert.equal(fs.readFileSync(path.join(room.dir, 'slate.json'), 'utf8'), '{ not json', 'the file is kept');
  } finally {
    await room.stop();
  }
});

test('redaction: a secret that straddles a cut point is redacted before the cut, never leaked as a prefix', () => {
  // Built at runtime, clearly fake. The token starts 8 characters before the cut and runs past it.
  const token = ['ghp', 'FAKEtoken0000straddle1111cut2222'].join('_');
  const leaked = token.slice(0, 8); // what an early slice would leave behind: "ghp_FAKE"
  const pad = (length, tail) => `${'heron '.repeat(Math.ceil(length / 6)).slice(0, length - tail.length)}${tail}`;
  const body = `${pad(MATCH_CHARS - 8, ' tern ')}${token} after the cut`;
  assert.equal(body.indexOf(token), MATCH_CHARS - 8, 'the token straddles MATCH_CHARS');

  const kept = cleanText(body, MATCH_CHARS);
  assert.equal(kept.includes(leaked), false, 'cleanText never keeps the sliced token prefix');
  assert.equal(kept.includes('ghp_'), false);

  const name = `${pad(300 - 8, ' ')}${token}`;
  assert.equal(name.indexOf(token), 300 - 8, 'the token straddles the 300-character title cut');
  const input = {
    agents: [{ id: 'long-seat', name, role: 'tern keeper' }],
    threads: [{ title: 't', chat: { id: 'c', agent: 'claude', messages: [{ id: 'm', role: 'user', text: body, at: iso(0) }] } }],
  };
  const docs = collectDocs(input);
  for (const doc of docs) {
    for (const field of [doc.title, doc.titleLower, doc.body, doc.bodyLower]) {
      assert.equal(field.toLowerCase().includes(leaked.toLowerCase()), false, 'the searchable text holds no token prefix');
    }
  }
  assert.deepEqual(searchEverything(docs, leaked).results, [], 'the prefix itself finds nothing');
  const found = searchEverything(docs, 'tern').results;
  assert.deepEqual(found.map((row) => row.type).sort(), ['message', 'seat']);
  for (const row of found) {
    assert.equal(`${row.title} ${row.snippet}`.includes(leaked), false, `${row.type} shows no token prefix`);
    assert.equal(`${row.title} ${row.snippet}`.includes('ghp_'), false, row.type);
  }
});
