import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createAcpSeat, createSeatAcpHost, firstPrompt, seatTransportConfig } from '../src/transports/acp-seat.js';
import { attachTransports } from '../src/transports/attach.js';
import { createAcpRoutes } from '../src/acp/routes.js';
import { loadRegistry } from '../src/agents/registry.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-acp-seat-agent.js', import.meta.url));
const TIMEOUT = { timeout: 20000 };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-acp-seat-'));
const entry = (id = 'claude', installed = true) => ({
  id, name: 'Claude Code', command: [process.execPath, FAKE], installed, install: 'npm install -g fake-acp', note: '', auth: null, mode: 'default',
});

function setup({ model = 0, chunks = 1, startup = 0, installed = true, ...options } = {}) {
  const env = { ...process.env, FAKE_ACP_MODEL_MS: String(model), FAKE_ACP_CHUNKS: String(chunks), FAKE_ACP_STARTUP_MS: String(startup) };
  const host = createSeatAcpHost({ dataDir: tmp(), env, catalog: () => [entry('claude', installed)], ...options });
  return host;
}

const chatOf = (id, ...texts) => ({
  id,
  project: { name: `project ${id}` },
  messages: texts.map((text, i) => ({ id: `${id}-m${i}`, role: i % 2 ? 'agent' : 'user', agent: i % 2 ? 'claude' : undefined, text })),
});

async function turn(seat, chat, text, extra = {}) {
  const messageId = chat.messages.at(-1)?.id;
  const chunks = [];
  for await (const chunk of await seat.reply({ chat, text, agent: { id: 'claude', name: 'Claude' }, messageId, ...extra })) chunks.push(chunk);
  return chunks;
}

test('seat transport config is opt-in per seat and reads its ACP agent, idle time and spare', () => {
  assert.equal(seatTransportConfig('claude', {}), null);
  assert.equal(seatTransportConfig('claude', { AGENT_ROOM_SEAT_TRANSPORT_claude: 'hub' }), null);
  assert.equal(seatTransportConfig('grok', { AGENT_ROOM_SEAT_TRANSPORT_claude: 'acp' }), null);
  assert.deepEqual(seatTransportConfig('claude', { AGENT_ROOM_SEAT_TRANSPORT_claude: 'acp' }),
    { kind: 'acp', acpAgent: 'claude', idleMs: 600_000, spare: true });
  assert.deepEqual(seatTransportConfig('scout', {
    AGENT_ROOM_SEAT_TRANSPORT_SCOUT: 'ACP', AGENT_ROOM_SEAT_ACP_AGENT_SCOUT: 'codex', AGENT_ROOM_SEAT_ACP_IDLE_MS: '0', AGENT_ROOM_SEAT_ACP_SPARE: '0',
  }), { kind: 'acp', acpAgent: 'codex', idleMs: 0, spare: false });
  assert.equal(seatTransportConfig('claude', { AGENT_ROOM_SEAT_TRANSPORT_claude: 'acp', AGENT_ROOM_SEAT_ACP_IDLE_MS: 'soon' }).idleMs, 600_000);
});

test('one warm session per chat: later turns reuse it, other chats get their own, only the root reply streams', TIMEOUT, async () => {
  const host = setup();
  const seat = createAcpSeat({ seatId: 'claude', host, log: () => {} });
  try {
    const a = chatOf('a', 'chat-reply');
    assert.equal((await turn(seat, a, 'chat-reply')).join(''), 'turn 1 history:no.');
    const first = seat.sessionOf('a');
    assert.ok(first);
    a.messages.push({ id: 'a-m1', role: 'agent', text: 'turn 1 history:no.' }, { id: 'a-m2', role: 'user', text: 'chat-reply' });
    assert.equal((await turn(seat, a, 'chat-reply')).join(''), 'turn 2 history:no.', 'warm: the same agent session answers');
    assert.equal(seat.sessionOf('a'), first);
    assert.equal((await turn(seat, chatOf('b', 'chat-reply'), 'chat-reply')).join(''), 'turn 1 history:no.');
    assert.notEqual(seat.sessionOf('b'), first);
    const listed = host.sessions.list();
    assert.equal(listed.length, 2);
    assert.deepEqual(listed.map((s) => s.title).sort(), ['Seat claude · project a', 'Seat claude · project b']);
  } finally {
    await seat.close();
    await host.close();
  }
});

test('reply text streams chunk by chunk while the agent is still writing', TIMEOUT, async () => {
  const host = setup({ model: 600, chunks: 6 });
  const seat = createAcpSeat({ seatId: 'claude', host, log: () => {} });
  try {
    const chat = chatOf('s', 'chat-reply');
    const stamps = [];
    const started = Date.now();
    for await (const chunk of await seat.reply({ chat, text: 'chat-reply', messageId: 's-m0' })) stamps.push([Date.now() - started, chunk]);
    assert.equal(stamps.map(([, chunk]) => chunk).join(''), 'turn 1 history:no w2 w3 w4 w5.');
    assert.ok(stamps.length >= 4, `expected several chunks, got ${stamps.length}`);
    assert.ok(stamps.at(-1)[0] - stamps[0][0] >= 250, `first chunk should land well before the last: ${JSON.stringify(stamps)}`);
  } finally {
    await host.close();
  }
});

test('a new session gets the chat so far once; warm turns send only the new text', () => {
  const chat = chatOf('h', 'first question', 'first answer', 'chat-reply now');
  const prompt = firstPrompt({ chat, messageId: 'h-m2', text: 'chat-reply now', name: 'Claude' });
  assert.match(prompt, /^You are Claude, a seat in Warren's Agent Room chat\./);
  assert.match(prompt, /Earlier in this chat:\nWarren: first question\nclaude: first answer\n\nWarren:\nchat-reply now$/);
  const token = 'ghp_' + '0123456789abcdefghijklmnopqrstuvwxyz';
  assert.doesNotMatch(firstPrompt({ chat: chatOf('k', `key ${token}`, 'x'), messageId: 'k-m1', text: token, name: 'C' }), /ghp_/);
  assert.doesNotMatch(firstPrompt({ chat: chatOf('n', 'only'), messageId: 'n-m0', text: 'only', name: 'C' }), /Earlier/);
});

test('a cold session after an idle close carries the history; the idle close ends the process', TIMEOUT, async () => {
  const host = setup();
  const seat = createAcpSeat({ seatId: 'claude', host, idleMs: 150, log: () => {} });
  try {
    const chat = chatOf('i', 'chat-reply');
    await turn(seat, chat, 'chat-reply');
    const first = seat.sessionOf('i');
    await delay(500);
    assert.equal(host.sessions.state(first), 'closed', 'idle timeout closed the session');
    assert.equal(seat.sessionOf('i'), null);
    chat.messages.push({ id: 'i-m1', role: 'agent', text: 'turn 1' }, { id: 'i-m2', role: 'user', text: 'chat-reply' });
    assert.equal((await turn(seat, chat, 'chat-reply')).join(''), 'turn 1 history:yes.');
    assert.notEqual(seat.sessionOf('i'), first);
  } finally {
    await seat.close();
    await host.close();
  }
});

test('an abort cancels the agent turn and the warm session takes the next one', TIMEOUT, async () => {
  const host = setup();
  const seat = createAcpSeat({ seatId: 'claude', host, log: () => {} });
  try {
    const chat = chatOf('x', 'hang');
    const controller = new AbortController();
    const chunks = [];
    for await (const chunk of await seat.reply({ chat, text: 'hang', messageId: 'x-m0', signal: controller.signal })) {
      chunks.push(chunk);
      controller.abort();
    }
    assert.deepEqual(chunks, ['waiting ']);
    const id = seat.sessionOf('x');
    chat.messages.push({ id: 'x-m1', role: 'user', text: 'chat-reply' });
    assert.equal((await turn(seat, chat, 'chat-reply')).join(''), 'turn 1 history:no.');
    assert.equal(seat.sessionOf('x'), id);
    assert.equal(host.sessions.get(id).events.find((e) => e.kind === 'state' && e.state === 'cancelled')?.state, 'cancelled');
  } finally {
    await host.close();
  }
});

test('a reader that stops early also ends the agent turn', TIMEOUT, async () => {
  const host = setup();
  const seat = createAcpSeat({ seatId: 'claude', host, log: () => {} });
  try {
    const chat = chatOf('e', 'hang');
    for await (const chunk of await seat.reply({ chat, text: 'hang', messageId: 'e-m0' })) {
      assert.equal(chunk, 'waiting ');
      break;
    }
    const id = seat.sessionOf('e');
    for (let i = 0; i < 100 && host.sessions.state(id) === 'working'; i++) await delay(20);
    assert.equal(host.sessions.state(id), 'cancelled');
  } finally {
    await host.close();
  }
});

test('a permission request is the ACP page card: the chat says where, and only Warren answers it', TIMEOUT, async () => {
  const host = setup();
  const seat = createAcpSeat({ seatId: 'claude', host, log: () => {} });
  const seen = [];
  const off = host.subscribe((event) => { if (event.kind === 'permission') seen.push(event.card.status); });
  try {
    const chat = chatOf('p', 'ask');
    const chunks = [];
    for await (const chunk of await seat.reply({ chat, text: 'ask', messageId: 'p-m0', agent: { id: 'claude', name: 'Claude' } })) {
      chunks.push(chunk);
      if (chunks.length === 1) {
        const id = seat.sessionOf('p');
        assert.match(chunk, /Claude is asking to "Edit notes\.txt"\. Answer on the ACP agents page \(#\/acp\/[\w-]+\)/);
        assert.ok(chunk.includes(`#/acp/${id}`));
        assert.equal(host.sessions.list().find((s) => s.id === id).openPermissions, 1, 'the card waits on the ACP page');
        await delay(100);
        assert.deepEqual(seen, ['open'], 'nothing answered it in the meantime');
        host.sessions.answer(id, '1', 'allow_once');
      }
    }
    assert.equal(chunks.slice(1).join(''), 'outcome:selected:allow_once');
  } finally {
    off();
    await host.close();
  }
});

test('an unanswered permission card times out as a reject, as on the ACP page', TIMEOUT, async () => {
  const host = setup({ permissionTimeoutMs: 150 });
  const seat = createAcpSeat({ seatId: 'claude', host, log: () => {} });
  try {
    const chunks = await turn(seat, chatOf('t', 'ask'), 'ask');
    assert.match(chunks.join(''), /\]\n\noutcome:selected:reject_once$/);
  } finally {
    await host.close();
  }
});

test('a warm spare serves the first turn of a new chat and is replaced', TIMEOUT, async () => {
  const host = setup();
  const seat = createAcpSeat({ seatId: 'claude', host, spare: true, log: () => {} });
  try {
    seat.warm();
    seat.warm(); // one spare at a time
    for (let i = 0; i < 200 && host.sessions.list().every((s) => s.state !== 'ready'); i++) await delay(20);
    const [spare] = host.sessions.list();
    assert.equal(host.sessions.list().length, 1);
    assert.equal(spare.title, 'Seat spare · claude');
    assert.equal((await turn(seat, chatOf('w', 'chat-reply'), 'chat-reply')).join(''), 'turn 1 history:no.');
    assert.equal(seat.sessionOf('w'), spare.id);
    const listed = host.sessions.list();
    assert.equal(listed.find((s) => s.id === spare.id).title, 'Seat claude · project w');
    assert.equal(listed.length, 2, 'a new spare is starting');
    await seat.close();
    assert.ok(host.sessions.list().every((s) => s.state === 'closed'), 'close ends the chats and the spare');
  } finally {
    await host.close();
  }
});

test('seats on the same ACP agent share one warm spare', TIMEOUT, async () => {
  const host = setup();
  const seats = ['grok', 'scout', 'steward'].map((seatId) => createAcpSeat({ seatId, acpAgent: 'claude', host, spare: true, log: () => {} }));
  try {
    for (const seat of seats) seat.warm();
    for (let i = 0; i < 200 && host.sessions.list().every((s) => s.state !== 'ready'); i++) await delay(20);
    assert.equal(host.sessions.list().length, 1, 'one idle process for three seats');
    const spareId = host.sessions.list()[0].id;
    assert.equal((await turn(seats[1], chatOf('g', 'chat-reply'), 'chat-reply')).join(''), 'turn 1 history:no.');
    assert.equal(seats[1].sessionOf('g'), spareId);
    assert.equal(host.sessions.list().find((s) => s.id === spareId).title, 'Seat scout · project g');
  } finally {
    await host.close();
  }
});

test('a missing agent binary fails the turn with its install line', TIMEOUT, async () => {
  const host = setup({ installed: false });
  const seat = createAcpSeat({ seatId: 'claude', host, log: () => {} });
  await assert.rejects(seat.reply({ chat: chatOf('m', 'hi'), text: 'hi', messageId: 'm-m0' }),
    /not installed: .*Install: npm install -g fake-acp/);
  await host.close();
});

test('attachTransports puts an opted-in seat on ACP and leaves the others on their transport', TIMEOUT, async () => {
  const dataDir = tmp();
  const registry = loadRegistry({ dataDir });
  const env = { ...process.env, FAKE_ACP_MODEL_MS: '0', FAKE_ACP_CHUNKS: '1', AGENT_ROOM_SEAT_TRANSPORT_claude: 'acp', AGENT_ROOM_SEAT_ACP_SPARE: '0',
    AGENT_ROOM_SEAT_TRANSPORT_scout: 'acp', AGENT_ROOM_SEAT_ACP_AGENT_scout: 'nope' };
  const acp = createAcpRoutes({ dataDir, readJson: async () => ({}), catalog: () => [entry('claude')], env });
  const events = [];
  const off = acp.subscribe((event) => events.push(event));
  const stub = (name) => ({ reply: async () => `${name} via hub` });
  attachTransports(registry, { dataDir, env, acp, claude: stub('claude'), gpt: stub('gpt'), grok: stub('grok') });
  try {
    const chat = chatOf('r', 'chat-reply');
    assert.equal(await registry.completeReply('claude', { chat, text: 'chat-reply', messageId: 'r-m0' }), 'turn 1 history:no.');
    assert.ok(events.some((e) => e.kind === 'update' && e.update.sessionUpdate === 'agent_message_chunk'), 'the ACP page feed saw the turn');
    assert.equal(acp.sessions.list()[0].title, 'Seat claude · project r');
    assert.equal(await registry.completeReply('gpt', { chat, text: 'hi' }), 'gpt via hub');
    assert.equal(await registry.completeReply('grok', { chat, text: 'hi' }), 'grok via hub');
    // A Grok Bot seat on ACP that cannot start keeps the disconnect marker.
    let meta;
    const line = await registry.completeReply('scout', { chat, text: 'hi', onReplyMeta: (m) => { meta = m; } });
    assert.match(line, /isn't connected: unknown ACP agent: nope/);
    assert.deepEqual(meta, { error: { kind: 'disconnect', seat: 'scout' } });
  } finally {
    off();
    await acp.close();
  }
});

test('end to end: the room stream route answers an opted-in seat from the ACP agent, chunk by chunk, with no GitHub call', TIMEOUT, async () => {
  const { createServer, HOST } = await import('../src/server.js');
  const { createFakeGitHub } = await import('../src/transports/github.js');
  const { readChatEvents } = await import('../src/ui/lane11-instant.js');
  const { randomUUID } = await import('node:crypto');
  const keys = ['AGENT_ROOM_SEAT_TRANSPORT_claude', 'AGENT_ROOM_SEAT_ACP_SPARE', 'ROOM_BOARD_URL'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { AGENT_ROOM_SEAT_TRANSPORT_claude: 'acp', AGENT_ROOM_SEAT_ACP_SPARE: '0', ROOM_BOARD_URL: 'http://board.invalid' });
  const github = createFakeGitHub();
  const env = { ...process.env, FAKE_ACP_MODEL_MS: '300', FAKE_ACP_CHUNKS: '4' };
  const server = createServer({ dataDir: tmp(), hub: { github }, acp: { catalog: () => [entry('claude')], env } });
  try {
    await new Promise((resolve) => { server.listen(0, HOST, resolve); });
    const base = `http://${HOST}:${server.address().port}`;
    const post = (endpoint, body) => fetch(base + endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const chat = await (await post('/api/chats', { agent: 'claude', project: { kind: 'new', name: 'seat' } })).json();
    const send = async () => {
      const events = [];
      await readChatEvents(await post(`/api/chats/${chat.id}/stream`, { text: 'chat-reply please', clientId: randomUUID() }), (event) => events.push(event));
      return events;
    };
    const first = await send();
    assert.deepEqual(first.filter((e) => e.type === 'token').map((e) => e.text), ['turn 1 ', 'history:no ', 'w2 ', 'w3.']);
    assert.equal(first.find((e) => e.type === 'done').message.text, 'turn 1 history:no w2 w3.');
    const second = await send();
    assert.equal(second.find((e) => e.type === 'done').message.text, 'turn 2 history:no w2 w3.', 'the same warm session answered');
    assert.deepEqual(github.calls, []);
    const listed = await (await fetch(`${base}/api/acp/sessions`)).json();
    assert.deepEqual(listed.map((s) => s.title), ['Seat claude · seat'], 'the seat session shows on the ACP page');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
