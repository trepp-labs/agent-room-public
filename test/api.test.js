import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { createBus } from '../src/api/events.js';
import { attachTransports } from '../src/transports/attach.js';
import { closeInbox } from '../src/inbox/inbox.js';

process.env.ROOM_PACE_MS = '0';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function dataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'));
}

async function start(registry, dir = dataDir()) {
  const server = createServer({ dataDir: dir, registry });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const call = async (url, body) => {
    const response = await fetch(base + url, body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {});
    const raw = await response.text();
    let parsed = raw;
    try { parsed = raw ? JSON.parse(raw) : {}; } catch { /* html */ }
    return { status: response.status, data: parsed, raw };
  };
  return { server, base, call, dir };
}

function models(registry) {
  return registry.gradesPublic().grades.map((grade) => registry.resolveGrade(grade).model);
}

test('a room change keeps status and posts nothing', async () => {
  const dir = dataDir();
  const registry = loadRegistry({ dataDir: dir });
  const { server, call } = await start(registry, dir);
  const home = await call('/api/home');
  const seats = Object.fromEntries(home.data.agents.map((agent) => [agent.id, agent]));
  assert.equal(seats.claude.whereabouts, 'porch');
  assert.equal(seats.gpt.whereabouts, 'table');
  assert.equal(seats.architect.whereabouts, 'porch');
  const html = (await call('/')).raw;
  assert.match(html, /id="room-porch"/);
  assert.match(html, /id="room-table"/);
  assert.match(html, /data-room-body="porch"/);
  assert.match(html, /data-room-body="table"/);
  assert.match(html, /data-dim="true"/);
  assert.match(html, /Arrival and rest/);
  assert.match(html, /The day's work/);
  assert.match(html, /Open the house/);
  assert.match(html, /Last light/);

  const before = {
    chats: (await call('/api/chats')).data,
    inbox: (await call('/api/agents/gpt/inbox')).data,
    mentions: (await call('/api/agents/gpt/mentions')).data,
  };
  const moved = await call('/api/agents/gpt/presence', { whereabouts: 'porch' });
  assert.equal(moved.status, 200);
  assert.equal(moved.data.presence.status, 'online');
  assert.equal(moved.data.presence.detail, 'in the room');
  assert.equal(moved.data.whereabouts, 'porch');
  assert.deepEqual((await call('/api/chats')).data, before.chats);
  assert.deepEqual((await call('/api/agents/gpt/inbox')).data, before.inbox);
  assert.deepEqual((await call('/api/agents/gpt/mentions')).data, before.mentions);
  const listed = await call('/api/presence');
  const gpt = listed.data.find((agent) => agent.id === 'gpt');
  assert.equal(gpt.presence.status, 'online');
  assert.equal(gpt.whereabouts, 'porch');

  const sat = await call('/api/agents/gpt/presence', { whereabouts: 'hearth' });
  assert.equal(sat.status, 200);
  assert.equal(sat.data.presence.status, 'online');
  assert.equal(sat.data.whereabouts, 'hearth');
  assert.deepEqual((await call('/api/chats')).data, before.chats);
  assert.deepEqual((await call('/api/agents/gpt/inbox')).data, before.inbox);
  assert.deepEqual((await call('/api/agents/gpt/mentions')).data, before.mentions);
  const desk = await call('/api/agents/gpt/presence', { whereabouts: 'night-desk' });
  assert.equal(desk.status, 200);
  assert.equal(desk.data.presence.status, 'online');
  assert.equal(desk.data.whereabouts, 'night-desk');
  const refused = await call('/api/agents/gpt/presence', { whereabouts: 'kitchen' });
  assert.equal(refused.status, 400);
  assert.equal((await call('/api/agents/gpt')).data.whereabouts, 'night-desk');
  assert.equal((await call('/api/agents/gpt')).data.presence.status, 'online');
  server.close();
});

test('server listens on loopback only', async () => {
  assert.equal(HOST, '127.0.0.1');
  const { server } = await start();
  assert.equal(server.address().address, '127.0.0.1');
  server.close();
});

test('the server serves every module app.js imports', async () => {
  const { server, base } = await start();
  const source = fs.readFileSync(path.join(root, 'src/ui/app.js'), 'utf8');
  const files = [...source.matchAll(/from '\.\/([\w-]+\.js)'/g)].map((match) => match[1]);
  assert.ok(files.includes('app-core.js'));
  for (const file of files) {
    const response = await fetch(`${base}/ui/${file}`);
    assert.equal(response.status, 200, file);
    await response.body.cancel();
  }
  server.close();
});

test('entrance, profiles, and panels hide model names', async () => {
  const dir = dataDir();
  const registry = loadRegistry({ dataDir: dir });
  const hidden = models(registry);
  const { server, call } = await start(registry, dir);
  const html = (await call('/')).raw;
  assert.match(html, /Agent Room/);
  assert.match(html, /id="panel-room"/);
  assert.match(html, /id="panel-coordinator"/);
  assert.doesNotMatch(html, /coming soon|week [0-9]|preview/i);
  const home = await call('/api/home');
  assert.equal(home.status, 200);
  assert.deepEqual(home.data.panels.map((panel) => panel.status), ['live', 'live']);
  const blob = JSON.stringify(home.data) + (await call('/api/agents/claude/prompt')).raw + html;
  for (const model of hidden) assert.equal(blob.includes(model), false, model);
  assert.match((await call('/api/agents/claude/prompt')).data.systemPrompt, /Room rules \(v0\.2\)/);
  server.close();
});

test('one added bot shows up on the API with a profile, inbox, and threads', async () => {
  const dir = dataDir();
  const registry = loadRegistry({ dataDir: dir });
  const { server, call } = await start(registry, dir);
  const created = await call('/api/agents', {
    id: 'scribe',
    name: 'Scribe',
    role: 'Writes the notes',
    grades: ['C'],
    defaultGrade: 'C',
    defaultEffort: 'low',
    presence: 'online',
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.space, '/#/agents/scribe');
  assert.equal((await call('/api/agents')).data.some((agent) => agent.id === 'scribe'), true);
  const chat = await call('/api/chats', { agent: 'scribe', project: { kind: 'new', name: 'notes' } });
  assert.equal(chat.status, 201);
  const talked = await call(`/api/chats/${chat.data.id}/messages`, { text: 'take notes' });
  assert.equal(talked.status, 200);
  assert.match(talked.data.messages[1].text, /take notes/);
  const inbox = await call('/api/agents/scribe/inbox');
  // The reply finished the turn, so the assigned row is kept but read (lane F2).
  assert.equal(inbox.data.unread, 0);
  assert.equal(inbox.data.items.length, 1);
  assert.equal(inbox.data.items[0].reason, 'assigned');
  const threads = await call('/api/agents/scribe/threads');
  assert.equal(threads.data.length, 1);
  server.close();

  const restarted = loadRegistry({ dataDir: dir });
  assert.equal(restarted.get('scribe').name, 'Scribe');
});

test('one new seat from a name, a color, and a grade does not wake anyone', async () => {
  const dir = dataDir();
  const registry = loadRegistry({ dataDir: dir });
  const { server, call } = await start(registry, dir);
  const before = {};
  for (const agent of registry.list()) {
    before[agent.id] = (await call(`/api/agents/${agent.id}/mentions`)).data;
  }
  const created = await call('/api/agents', { name: 'Scribe', color: '#7aa2f7', grade: 'C' });
  assert.equal(created.status, 201);
  assert.equal(created.data.id, 'scribe');
  assert.equal(created.data.name, 'Scribe');
  assert.equal(created.data.color, '#7aa2f7');
  assert.deepEqual(created.data.grades, ['C']);
  assert.equal(created.data.defaultGrade, 'C');
  assert.equal(created.data.space, '/#/agents/scribe');
  assert.equal((await call('/api/agents')).data.some((agent) => agent.id === 'scribe'), true);
  assert.equal((await call('/api/agents/scribe/mentions')).data.open, 0);
  assert.equal((await call('/api/agents/scribe/inbox')).data.unread, 0);
  assert.equal((await call('/api/chats')).data.filter((chat) => !chat.room).length, 0);
  for (const [id, queue] of Object.entries(before)) {
    assert.deepEqual((await call(`/api/agents/${id}/mentions`)).data, queue);
  }
  const refused = await call('/api/agents', { name: 'Nope', color: '#7aa2f7', grade: 'Z' });
  assert.equal(refused.status, 400);
  assert.equal((await call('/api/agents')).data.some((agent) => agent.name === 'Nope'), false);
  server.close();
});

test('a mention queues the other bot, and ack clears it', async () => {
  const dir = dataDir();
  const registry = loadRegistry({ dataDir: dir });
  const { server, call } = await start(registry, dir);
  const chat = await call('/api/chats', { agent: 'claude', project: { kind: 'new', name: 'wake' } });
  await call(`/api/chats/${chat.data.id}/messages`, { text: '@TOP DAWG the wake is yours' });
  const claude = await call('/api/agents/claude/inbox');
  const grok = await call('/api/agents/grok/inbox');
  assert.equal(claude.data.items[0].reason, 'assigned');
  assert.equal(grok.data.items[0].reason, 'mention');
  const acked = await call(`/api/agents/grok/inbox/${grok.data.items[0].id}/ack`, {});
  assert.equal(acked.status, 200);
  assert.equal(acked.data.unread, false);
  assert.equal((await call('/api/agents/grok/inbox')).data.unread, 0);
  server.close();
});

test('unconfigured transports report chat errors and leave the server running', async (t) => {
  const dir = dataDir();
  const registry = attachTransports(loadRegistry({ dataDir: dir }), {
    dataDir: dir, env: { AGENT_ROOM_DOT_TRANSPORT: 'mcp-events' },
  });
  const { server, base, call } = await start(registry, dir);
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    closeInbox(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const project = { kind: 'new', name: 'transport errors' };
  const claude = (await call('/api/chats', { agent: 'claude', project })).data;
  const post = (chat, endpoint) => fetch(`${base}/api/chats/${chat.id}/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
    signal: AbortSignal.timeout(2_000),
  });
  const error = "Claude isn't connected: signing key is not configured";

  // node:test fails this test if the request causes an unhandled rejection.
  const json = await post(claude, 'messages');
  assert.equal(json.status, 400);
  assert.deepEqual(await json.json(), { error });
  const stream = await post(claude, 'stream');
  assert.equal(stream.status, 200);
  const events = await stream.text();
  assert.ok(events.includes(`event: error\ndata: ${JSON.stringify({ type: 'error', error })}\n\n`));
  assert.doesNotMatch(events, /event: done/);

  const dot = (await call('/api/chats', { agent: 'gpt', project })).data;
  const dotReply = await post(dot, 'messages');
  assert.equal(dotReply.status, 200);
  assert.match((await dotReply.json()).messages[1].text, /AGENT_ROOM_DOT_MCP_URL is not configured/);

  const other = await call('/api/chats', { agent: 'grok', project });
  assert.equal(other.status, 201);
  const reply = await call(`/api/chats/${other.data.id}/messages`, { text: 'still here' });
  assert.equal(reply.status, 200);
  assert.match(reply.data.messages[1].text, /TOP DAWG isn't connected: signing key is not configured/);
});

test('stream headers arrive before a slow reply, and the bus does not poll', async () => {
  const dir = dataDir();
  const registry = loadRegistry({ dataDir: dir });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  registry.setReply('claude', async function* () {
    yield 'early';
    await gate;
    yield ' late';
  });
  const { server, base, call } = await start(registry, dir);
  const chat = await call('/api/chats', { agent: 'claude', project: { kind: 'new', name: 'stream' } });
  const started = performance.now();
  const response = await fetch(`${base}/api/chats/${chat.data.id}/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ text: 'go' }),
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let sawEarly = false;
  while (!sawEarly) {
    const piece = await reader.read();
    if (piece.done) break;
    buffer += decoder.decode(piece.value || new Uint8Array(), { stream: true });
    sawEarly = buffer.includes('"text":"early"');
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `first token took ${elapsed}ms`);
  release();
  while (!buffer.includes('"type":"done"')) {
    const piece = await reader.read();
    if (piece.done) break;
    buffer += decoder.decode(piece.value || new Uint8Array(), { stream: true });
  }
  assert.match(buffer, /"text":"early late"/);
  await reader.cancel().catch(() => {});
  await new Promise((resolve) => server.close(resolve));

  const bus = createBus();
  let written = '';
  bus.subscribe({ write: (chunk) => { written += chunk; }, on() {} });
  assert.equal(bus.size, 1);
  bus.publish({ type: 'presence', agent: 'claude' });
  assert.match(written, /event: presence/);
  for (const file of ['src/api/events.js', 'src/server.js', 'src/ui/app.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /setInterval/);
  }
});

test('a guest is named on the roster and cannot take a chat', async () => {
  const dir = dataDir();
  const registry = loadRegistry({ dataDir: dir });
  const { server, call } = await start(registry, dir);
  const created = await call('/api/agents', { kind: 'guest', id: 'ada', name: 'Ada' });
  assert.equal(created.status, 201);
  assert.equal(created.data.kind, 'guest');
  assert.equal(created.data.name, 'Ada');
  assert.equal(created.data.role, 'Guest');
  assert.equal(created.data.login, null);
  assert.equal(created.data.transport, '');
  const listed = (await call('/api/agents')).data;
  assert.equal(listed.find((agent) => agent.id === 'ada').name, 'Ada');
  assert.equal(listed.filter((agent) => agent.kind === 'agent').map((agent) => agent.id).includes('claude'), true);

  const chat = await call('/api/chats', { agent: 'ada', project: { kind: 'new', name: 'visit' } });
  assert.equal(chat.status, 400);
  assert.match(chat.data.error, /no login/);
  assert.equal((await call('/api/agents/ada/prompt')).status, 400);
  assert.equal((await call('/api/agents/ada/join', {})).status, 400);

  const thread = await call('/api/chats', { agent: 'claude', project: { kind: 'new', name: 'visit' } });
  await call(`/api/chats/${thread.data.id}/messages`, { text: '@Ada look at this' });
  const inbox = await call('/api/agents/ada/inbox');
  assert.equal(inbox.data.items.length, 0);
  server.close();

  const restarted = loadRegistry({ dataDir: dir });
  assert.equal(restarted.get('ada').kind, 'guest');
  assert.equal(restarted.get('ada').login, null);
});
