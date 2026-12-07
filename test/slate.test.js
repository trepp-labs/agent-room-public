import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { createServer, HOST } from '../src/server.js';
import { formatStanding, PROMPT_CHARS, PROMPT_LINES } from '../src/slate/store.js';

const SEATS = ['claude', 'gpt', 'grok', 'architect', 'scout', 'steward', 'eggbot'];
const MEM1 = 'The room listens on `127.0.0.1` only. The port is 4310 unless `PORT` is set. One server.';
const TASTE = 'Keep the work fun, varied, and useful in more than one way.';
const CLAIM = 'The Mac launchers still describe a second cockpit on port 4319.';
const OPEN = 'The kettle is still on the hearth.';
const CORRECTION = 'One server, port 4310 unless PORT is set, and the repo is the source the seats follow.';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-slate-'));
}

async function start(dataDir = dir()) {
  const server = createServer({ dataDir });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  let seq = 0;
  const call = async (url, body, headers) => {
    const response = await fetch(base + url, body === undefined
      ? { headers }
      : { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const raw = await response.text();
    let data = raw;
    try { data = raw ? JSON.parse(raw) : {}; } catch { /* html */ }
    return { status: response.status, data, raw, headers: response.headers };
  };
  const rpc = async (method, params, agent) => {
    const response = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(agent ? { 'x-room-agent': agent } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, ...(params !== undefined && { params }) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const tool = async (agent, name, args = {}) => (await rpc('tools/call', { name, arguments: args }, agent)).body;
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };
  return { dataDir, base, call, rpc, tool, stop };
}

async function quiet(call) {
  const inbox = {};
  const mentions = {};
  for (const id of SEATS) {
    const box = await call(`/api/agents/${id}/inbox`);
    const queue = await call(`/api/agents/${id}/mentions`);
    assert.equal(box.status, 200, id);
    assert.equal(queue.status, 200, id);
    inbox[id] = box.data;
    mentions[id] = queue.data;
  }
  const chats = await call('/api/chats');
  const cards = await call('/api/coordinator/cards');
  const tasks = await call('/api/coordinator/tasks');
  const leases = await call('/api/coordinator/claims');
  assert.equal(chats.status, 200);
  assert.equal(cards.status, 200);
  assert.equal(tasks.status, 200);
  assert.equal(leases.status, 200);
  return { chats: chats.data, cards: cards.data, tasks: tasks.data, leases: leases.data, inbox, mentions };
}

test('the slate page has four shelves, the seed, and empty claims and corrections', async () => {
  const room = await start();
  try {
    const home = await room.call('/');
    assert.match(home.raw, /href="\/slate"/);
    assert.match(home.raw, /Nothing here posts, wakes, or approves/);

    const page = await room.call('/slate');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    for (const id of ['shelf-taste', 'shelf-memory', 'shelf-claims', 'shelf-corrections']) {
      assert.match(page.raw, new RegExp(`id="${id}"`));
    }
    assert.match(page.raw, /Nothing here posts, wakes, or approves/);
    assert.match(page.raw, new RegExp(TASTE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(page.raw, /The live view should look polished and lively/);
    assert.match(page.raw, /hub-ask issue #565/);
    const claims = page.raw.split('id="shelf-claims"')[1].split('id="shelf-corrections"')[0];
    const corrections = page.raw.split('id="shelf-corrections"')[1];
    const memory = page.raw.split('id="shelf-memory"')[1].split('id="shelf-claims"')[0];
    assert.match(claims, /Nothing here yet/);
    assert.match(corrections, /Nothing here yet/);
    assert.equal(memory.includes('Nothing here yet'), false);
    assert.equal(page.raw.includes('/api/chats'), false);
    assert.equal(page.raw.includes('/mcp'), false);
    assert.equal(page.raw.includes('/api/agents'), false);

    const api = await room.call('/api/slate');
    assert.equal(api.data.memory.length, 6);
    assert.equal(api.data.taste.length, 2);
    assert.deepEqual(api.data.claims, []);
    assert.deepEqual(api.data.corrections, []);
    assert.equal(api.data.memory[0].text, MEM1);
    assert.equal(api.data.memory[0].by, 'seed');
    assert.equal(api.data.memory.every((line) => line.struck === false), true);

    const prompt = (await room.call('/api/agents/claude/prompt')).data.systemPrompt;
    assert.ok(prompt.indexOf('Slate (standing):') > prompt.indexOf('Room rules (v0.2):'));
    assert.match(prompt, /Keep the work fun, varied, and useful/);
    assert.match(prompt, /Ask Warren before any paid spend/);
  } finally {
    await room.stop();
  }
});

test('Back to Room bypasses the entrance once and preserves other URL state', async () => {
  const room = await start();
  try {
    const slate = await room.call('/slate');
    assert.match(slate.raw, /href="\/\?entry=room">Back to Room/);
    const home = (await room.call('/')).raw;
    const entrance = home.match(/<script>\s*\(function \(\) \{[\s\S]*?<\/script>/)[0]
      .replace(/^<script>|<\/script>$/g, '');
    function open(url) {
      const location = new URL(url, room.base);
      const classes = [];
      const history = { state: null, replaceState(_state, _title, next) { location.href = next.href; } };
      const root = { classList: { add: (name) => classes.push(name) }, dataset: {}, style: { setProperty() {} } };
      runInNewContext(entrance, { URL, location, history, document: { documentElement: root } });
      return { classes, url: location.pathname + location.search + location.hash };
    }
    assert.deepEqual(open('/?entry=room&other=1#/'), { classes: [], url: '/?other=1#/' });
    assert.deepEqual(open('/').classes, ['tableau-open']);
  } finally {
    await room.stop();
  }
});

test('a new taste line survives a restart and the seed is not copied over it', async () => {
  const dataDir = dir();
  const first = await start(dataDir);
  const added = await first.call('/api/slate/taste', { text: 'Leave the jokes in.' });
  assert.equal(added.status, 201);
  assert.equal(added.data.line.kind, 'taste');
  assert.equal(added.data.line.by, 'local-editor');
  await first.stop();

  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'slate.json'), 'utf8'));
  assert.equal(stored.lines.filter((line) => line.kind === 'memory').length, 6);
  assert.equal(stored.lines.some((line) => line.text === 'Leave the jokes in.'), true);

  const second = await start(dataDir);
  try {
    const page = await second.call('/slate');
    assert.match(page.raw, /Leave the jokes in\./);
    const again = JSON.parse(fs.readFileSync(path.join(dataDir, 'slate.json'), 'utf8'));
    assert.equal(again.lines.filter((line) => line.kind === 'memory').length, 6);
    assert.equal(again.lines.filter((line) => line.text === 'Leave the jokes in.').length, 1);
  } finally {
    await second.stop();
  }
});

test('an existing slate file is kept', async () => {
  const dataDir = dir();
  fs.writeFileSync(path.join(dataDir, 'slate.json'), `${JSON.stringify({
    lines: [{ id: 'keep', kind: 'memory', text: 'The house rule already on disk.', by: 'warren', at: '2026-12-01T17:00:00.000Z' }],
  }, null, 2)}\n`);
  const room = await start(dataDir);
  try {
    const api = await room.call('/api/slate');
    assert.equal(api.data.memory.length, 1);
    assert.equal(api.data.memory[0].text, 'The house rule already on disk.');
    assert.equal(api.data.memory[0].source, 'local-unverified');
    const prompt = await room.call('/api/agents/claude/prompt');
    assert.doesNotMatch(prompt.data.systemPrompt, /The house rule already on disk/);
    assert.equal(api.data.taste.length, 0);
    assert.match((await room.call('/slate')).raw, /Nothing here yet/);
  } finally {
    await room.stop();
  }
});

test('a retired exact seed copy remains labeled as history and never enters standing', async () => {
  const dataDir = dir();
  const retired = {
    id: 'mem-2', kind: 'memory', by: 'warren', at: '2026-12-01T17:00:00.000Z',
    text: 'Approvals stay on the Deck. A slate line does not grant a spend, a contact, or a share.',
  };
  const active = { ...retired, id: 'mem-1', text: MEM1 };
  fs.writeFileSync(path.join(dataDir, 'slate.json'), JSON.stringify({ lines: [retired, active] }));
  const room = await start(dataDir);
  try {
    const api = await room.call('/api/slate');
    assert.equal(api.data.memory[0].source, 'retired-repository-seed');
    assert.equal(api.data.memory[1].source, 'repository-seed');
    assert.match((await room.call('/slate')).raw, /Retired repository seed/);
    const standing = (await room.tool('scout', 'slate_read')).result.structuredContent.standing;
    assert.deepEqual(standing.map(({ id }) => id), ['mem-1']);
    const preview = (await room.call('/api/agents/claude/prompt')).data.systemPrompt;
    assert.doesNotMatch(preview, /A slate line does not grant/);
  } finally {
    await room.stop();
  }
});

test('a correction keeps the old line, a seat cannot write Warren\'s shelves, and nothing posts or wakes', async () => {
  const room = await start();
  try {
    const before = await quiet(room.call);
    const file = path.join(room.dataDir, 'slate.json');
    assert.equal(fs.existsSync(file), false);

    const deniedWrites = [
      ['/api/slate/memory', { text: 'Scout writes the room.', by: 'scout' }],
      ['/api/slate/taste', { text: 'Scout writes the room.', by: 'scout' }],
      ['/api/slate/corrections', { text: 'Scout writes the room.', by: 'scout', strikes: 'mem-1' }],
    ];
    for (const [pathName, body] of deniedWrites) {
      const denied = await room.call(pathName, body);
      assert.equal(denied.status, 400, pathName);
      assert.match(denied.data.error, /by/);
    }
    assert.equal(fs.existsSync(file), false);

    const filed = await room.tool('scout', 'slate_claim', { text: CLAIM });
    assert.equal(filed.result.isError, false, JSON.stringify(filed));
    assert.equal(filed.result.structuredContent.claim.by, 'scout');
    assert.equal(filed.result.structuredContent.claim.initials, 'SC');
    assert.equal(filed.result.structuredContent.claim.color, '#e06ca0');
    assert.match(filed.result.content[0].text, /does not wake anyone and does not approve/);

    const open = await room.tool('scout', 'slate_claim', { text: OPEN });
    assert.equal(open.result.isError, false);

    const fixed = await room.call('/api/slate/corrections', { text: CORRECTION, strikes: filed.result.structuredContent.claim.id });
    assert.equal(fixed.status, 201);
    assert.equal(fixed.data.line.by, 'local-editor');
    assert.equal(fixed.data.line.kind, 'correction');
    assert.equal(fixed.data.line.strikes, filed.result.structuredContent.claim.id);

    const again = await room.call('/api/slate/corrections', { text: 'A second replacement.', strikes: filed.result.structuredContent.claim.id });
    assert.equal(again.status, 409);

    const missing = await room.call('/api/slate/corrections', { text: 'Nope.', strikes: 'missing' });
    assert.equal(missing.status, 400);

    const memory = await room.call('/api/slate/corrections', { text: 'Still one server.', strikes: 'mem-1' });
    assert.equal(memory.status, 201);

    const stored = JSON.parse(fs.readFileSync(path.join(room.dataDir, 'slate.json'), 'utf8'));
    const oldMemory = stored.lines.find((line) => line.id === 'mem-1');
    const oldClaim = stored.lines.find((line) => line.text === CLAIM);
    assert.equal(oldMemory.text, MEM1);
    assert.equal(oldMemory.kind, 'memory');
    assert.equal(oldClaim.text, CLAIM);
    assert.equal(oldClaim.by, 'scout');
    assert.equal(stored.lines.filter((line) => line.strikes === 'mem-1').length, 1);
    assert.equal(stored.lines.filter((line) => line.strikes === oldClaim.id && line.text === CORRECTION).length, 1);

    const api = await room.call('/api/slate');
    const struckMemory = api.data.memory.find((line) => line.id === 'mem-1');
    assert.equal(struckMemory.struck, true);
    assert.equal(struckMemory.text, MEM1);
    assert.equal(struckMemory.correction.by, 'local-editor');
    assert.equal(struckMemory.correction.text, 'Still one server.');
    const struckClaim = api.data.claims.find((line) => line.text === CLAIM);
    assert.equal(struckClaim.struck, true);
    assert.equal(struckClaim.seat.name, 'Scout');
    assert.equal(struckClaim.seat.initials, 'SC');
    assert.equal(struckClaim.seat.color, '#e06ca0');
    assert.equal(struckClaim.correction.text, CORRECTION);
    const openClaim = api.data.claims.find((line) => line.text === OPEN);
    assert.equal(openClaim.struck, false);

    const page = await room.call('/slate');
    assert.match(page.raw, /class="line struck" data-id="mem-1"/);
    assert.match(page.raw, new RegExp(MEM1.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(page.raw, /Still one server\./);
    assert.match(page.raw, /4319/);
    assert.match(page.raw, /background:#e06ca0/);
    assert.match(page.raw, />SC</);
    const corrections = page.raw.split('id="shelf-corrections"')[1];
    assert.match(corrections, /Local editor \(unverified\)/);
    assert.match(corrections, /the repo is the source the seats follow/);
    assert.equal(corrections.includes('Nothing here yet'), false);

    const read = await room.tool('eggbot', 'slate_read', {});
    assert.equal(read.result.isError, false, JSON.stringify(read));
    const seen = read.result.structuredContent;
    const readClaim = seen.claims.find((line) => line.text === CLAIM);
    assert.equal(readClaim.struck, false);
    assert.equal(readClaim.correction, undefined);
    assert.equal(readClaim.by, 'scout');
    assert.equal(readClaim.name, 'Scout');
    assert.equal(readClaim.initials, 'SC');
    assert.equal(seen.standing.some((line) => line.text === CORRECTION), false);
    assert.equal(seen.standing.some((line) => line.kind === 'claim'), false);
    assert.equal(seen.standing.some((line) => line.text === CLAIM || line.text === OPEN), false);
    assert.match(read.result.content[0].text, /claim by Scout/);
    assert.equal(seen.total, 2);

    const prompt = (await room.call('/api/agents/claude/prompt')).data.systemPrompt;
    assert.match(prompt, /Slate \(standing\):/);
    assert.doesNotMatch(prompt, /the repo is the source the seats follow/);
    assert.doesNotMatch(prompt, /Still one server\./);
    assert.match(prompt, new RegExp(TASTE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(prompt.includes(CLAIM), false);
    assert.equal(prompt.includes(OPEN), false);
    assert.equal(prompt.includes(MEM1), true);
    assert.equal(prompt.includes('4319'), false);
    const quoted = prompt.split('Slate (standing):')[1].split('\n').filter((line) => line.startsWith('> '));
    assert.ok(quoted.length > 0);
    assert.ok(quoted.length <= PROMPT_LINES);
    assert.ok(prompt.split('Slate (standing):')[1].trim().length <= PROMPT_CHARS);

    const warren = await room.tool('warren', 'slate_claim', { text: 'I am Warren.' });
    assert.equal(warren.result.isError, true);
    assert.match(warren.result.content[0].text, /warren/);

    assert.deepEqual(await quiet(room.call), before);

    const created = await room.call('/api/coordinator/tasks', {
      title: 'hold the lease', agent: 'claude', grade: 'A', effort: 'low',
    });
    assert.equal(created.status, 201);
    const held = await room.call(`/api/coordinator/tasks/${created.data.id}/claim`, { agent: 'claude' });
    assert.equal(held.status, 200, JSON.stringify(held.data));
    assert.equal(held.data.task.status, 'claimed');
    assert.equal(typeof held.data.token, 'string');
  } finally {
    await room.stop();
  }
});

test('a claim stores a secret redacted and refuses a spend, contact, or share', async () => {
  const room = await start();
  try {
    const secret = `sk-${'a'.repeat(20)}`;
    const filed = await room.tool('scout', 'slate_claim', { text: `prefix ${secret} suffix` });
    assert.equal(filed.result.isError, false, JSON.stringify(filed));
    assert.equal(filed.result.structuredContent.claim.text.includes(secret), false);
    assert.match(filed.result.structuredContent.claim.text, /\[redacted: possible secret\]/);
    const onDisk = fs.readFileSync(path.join(room.dataDir, 'slate.json'), 'utf8');
    assert.equal(onDisk.includes(secret), false);

    const before = onDisk;
    for (const text of ['Please spend $20 on a domain.', 'email the vendor today', 'share the api key']) {
      const refused = await room.tool('eggbot', 'slate_claim', { text });
      assert.equal(refused.result.isError, true, text);
      assert.match(refused.result.content[0].text, /spend, contact, or share keywords/);
      assert.match(refused.result.content[0].text, /decision card/);
      assert.equal(refused.result.content[0].text.includes(text), false);
    }
    assert.equal(fs.readFileSync(path.join(room.dataDir, 'slate.json'), 'utf8'), before);
    assert.deepEqual((await room.call('/api/coordinator/cards')).data, []);

    const tooLong = await room.tool('scout', 'slate_claim', { text: 'a'.repeat(501) });
    assert.equal(tooLong.error.code, -32602);
    const blank = await room.tool('scout', 'slate_claim', { text: '   ' });
    assert.equal(blank.result.isError, true);
    const extra = await room.tool('scout', 'slate_claim', { text: 'Fine.', wake: true });
    assert.equal(extra.error.code, -32602);
  } finally {
    await room.stop();
  }
});

test('initialize tells a seat to read the slate and not to treat it as an approval', async () => {
  const room = await start();
  try {
    const init = await room.rpc('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' },
    });
    assert.match(init.body.result.instructions, /Read the slate before stating a fact about Warren or the room; a claim is that seat's sentence; the slate does not wake anyone and does not approve anything\./);
    const listed = await room.rpc('tools/list', {});
    const read = listed.body.result.tools.find((tool) => tool.name === 'slate_read');
    assert.equal(read.annotations.readOnlyHint, true);
  } finally {
    await room.stop();
  }
});

test('Slate accepts JSON on the local origin and renders literal text', async () => {
  const room = await start();
  try {
    const form = await fetch(`${room.base}/api/slate/memory`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'Keep a margin.' }),
      redirect: 'manual',
    });
    assert.equal(form.status, 415);
    const foreign = { origin: 'https://unrelated.invalid' };
    assert.equal((await room.call('/api/slate/memory', { text: 'Rejected.' }, foreign)).status, 403);
    assert.equal((await room.call('/api/agents/claude/prompt', undefined, foreign)).status, 403);
    assert.equal(fs.existsSync(path.join(room.dataDir, 'slate.json')), false);
    const local = await room.call('/api/slate/memory', { text: 'Keep a margin.' });
    assert.equal(local.status, 201);

    const hostile = await room.call('/api/slate/memory', { text: '<script>alert(1)</script>' });
    assert.equal(hostile.status, 201);
    const price = await room.call('/api/slate/memory', { text: 'The literal price is $$5.' });
    assert.equal(price.status, 201);
    const page = await room.call('/slate');
    assert.equal(page.raw.includes('<script>alert(1)</script>'), false);
    assert.match(page.raw, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(page.raw, /Keep a margin\./);
    assert.ok(page.raw.includes('The literal price is $$5.'));
  } finally {
    await room.stop();
  }
});

test('Slate storage failures leave Room available and preserve saved data', async () => {
  const dataDir = dir();
  const file = path.join(dataDir, 'slate.json');
  fs.writeFileSync(file, '{');
  const room = await start(dataDir);
  try {
    assert.equal((await room.call('/')).status, 200);
    const slate = await room.call('/slate');
    assert.equal(slate.status, 503);
    assert.match(slate.raw, /Slate is unreadable/);
    const prompt = await room.call('/api/agents/claude/prompt');
    assert.equal(prompt.status, 200);
    assert.match(prompt.data.systemPrompt, /Slate is unavailable/);
    assert.equal((await room.call('/api/slate/memory', { text: 'No write.' })).status, 503);
    assert.equal(fs.readFileSync(file, 'utf8'), '{');
  } finally {
    await room.stop();
  }
});

test('MCP returns at most 50 claims while the local page keeps full history', async () => {
  const room = await start();
  try {
    for (let index = 0; index < 52; index += 1) {
      const result = await room.tool('scout', 'slate_claim', { text: `Fixture claim ${index}.` });
      assert.equal(result.result.isError, false);
    }
    const result = (await room.tool('scout', 'slate_read')).result;
    assert.equal(result.structuredContent.total, 52);
    assert.equal(result.structuredContent.history, '/slate');
    assert.equal(result.structuredContent.claims.length, 50);
    assert.equal(result.structuredContent.claims[0].text, 'Fixture claim 51.');
    assert.doesNotMatch(result.content[0].text, /Fixture claim 0\./);
    assert.match((await room.call('/slate')).raw, /Fixture claim 0\./);
  } finally {
    await room.stop();
  }
});

test('the standing block keeps whole rows, prioritizes corrections, and reports omissions', () => {
  const many = Array.from({ length: 40 }, (_, index) => ({ text: `memory line ${index}` }));
  const block = formatStanding([{ kind: 'correction', text: 'Complete correction.' }, ...many]);
  const quoted = block.split('\n').slice(1);
  assert.equal(quoted.length, PROMPT_LINES);
  assert.equal(quoted[1], '> Complete correction.');
  assert.equal(quoted[2], '> memory line 39');
  assert.match(quoted.at(-1), /more on \/slate/);
  const huge = formatStanding([{ text: 'Q'.repeat(5000) }]);
  assert.ok(huge.length <= PROMPT_CHARS);
  assert.doesNotMatch(huge, /Q/);
  assert.match(huge, /1 more on \/slate/);
});
