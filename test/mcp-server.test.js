import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

process.env.ROOM_PACE_MS = '0';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function start() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-mcp-'));
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const port = server.address().port;
  const base = `http://${HOST}:${port}`;
  const api = async (url, body) => {
    const r = await fetch(base + url, body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  let seq = 0;
  // Raw POST /mcp: `body` is sent as-is when it is a string.
  const post = async (body, headers = {}) => {
    const r = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const raw = await r.text();
    return { status: r.status, headers: r.headers, raw, body: raw ? JSON.parse(raw) : null };
  };
  const rpc = (method, params, { agent, headers = {} } = {}) => post(
    { jsonrpc: '2.0', id: ++seq, method, ...(params !== undefined && { params }) },
    { ...(agent && { 'x-room-agent': agent }), ...headers },
  );
  // tools/call, returning the JSON-RPC response body.
  const tool = async (agent, name, args = {}) => (await rpc('tools/call', { name, arguments: args }, { agent })).body;
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };
  return { server, dataDir, port, base, api, post, rpc, tool, stop };
}

async function newChat(room, agent = 'gpt') {
  const made = await room.api('/api/chats', { agent, project: { kind: 'new', name: 'demo' } });
  assert.equal(made.status, 201);
  return made.data.id;
}

// SSE reader on /api/events. Resolves once the bus has subscribed us (the `ready` event).
async function openEvents(base) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/events`, { signal: ctrl.signal });
  const events = [];
  let ready;
  const isReady = new Promise((resolve) => { ready = resolve; });
  const pump = (async () => {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let cut;
        while ((cut = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          const line = block.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          const event = JSON.parse(line.slice(6));
          events.push(event);
          if (event.type === 'ready') ready();
        }
      }
    } catch { /* aborted */ }
  })();
  // A plain sleep(3000) here outlived the test and held the file open 3 s after its last test.
  let notReady;
  try {
    await Promise.race([isReady, new Promise((_, reject) => { notReady = setTimeout(reject, 3000, new Error('SSE never became ready')); })]);
  } finally { clearTimeout(notReady); }
  const until = async (pred, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (events.some(pred)) return;
      await sleep(10);
    }
    throw new Error('SSE event never arrived');
  };
  const close = async () => {
    ctrl.abort();
    await pump;
  };
  return { events, until, close };
}

const isErrorText = (body) => {
  assert.equal(body.result?.isError, true, JSON.stringify(body));
  return body.result.content[0].text;
};

// ---------- 1. lifecycle ----------

test('initialize negotiates the version, opens a session, and initialized/ping behave', { timeout: 10000 }, async () => {
  const room = await start();
  try {
    const init = await room.rpc('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' },
    });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.protocolVersion, '2025-06-18');
    assert.ok(init.body.result.capabilities.tools);
    assert.equal(init.body.result.serverInfo.name, 'agent-room');
    const session = init.headers.get('mcp-session-id');
    assert.ok(session, 'initialize carries mcp-session-id');

    const odd = await room.rpc('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
    assert.equal(odd.body.result.protocolVersion, '2025-06-18');
    const older = await room.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    assert.equal(older.body.result.protocolVersion, '2025-03-26');

    const note = await room.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': session });
    assert.equal(note.status, 202);
    assert.equal(note.raw, '');

    const ping = await room.rpc('ping', undefined, { headers: { 'mcp-session-id': session, 'mcp-protocol-version': '2025-06-18' } });
    assert.equal(ping.status, 200);
    assert.deepEqual(ping.body.result, {});
  } finally {
    await room.stop();
  }
});

// ---------- 2. tools/list ----------

test('tools/list names exactly the room tools with schemas', { timeout: 10000 }, async () => {
  const room = await start();
  try {
    const { body } = await room.rpc('tools/list', {});
    const tools = body.result.tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), ['ack', 'card_create', 'card_wait', 'inbox', 'post', 'slate_claim', 'slate_read']);
    for (const t of tools) {
      assert.equal(typeof t.title, 'string', t.name);
      assert.equal(typeof t.description, 'string', t.name);
      assert.equal(t.inputSchema.type, 'object', t.name);
    }
    assert.equal(tools.find((t) => t.name === 'inbox').annotations.readOnlyHint, true);
  } finally {
    await room.stop();
  }
});

// ---------- 3. protocol errors ----------

test('protocol errors: unknown method/tool, bad args, bad JSON, batches', { timeout: 10000 }, async () => {
  const room = await start();
  try {
    const chatId = await newChat(room);
    assert.equal((await room.rpc('resources/list', {})).body.error.code, -32601);
    assert.equal((await room.tool('claude', 'nope', {})).error.code, -32602);

    const bad = [
      ['post', { chatId }], // missing text
      ['post', { chatId, text: 42 }], // wrong type
      ['post', { chatId, text: 'hi', extra: 1 }], // unknown argument
      ['card_wait', { id: 'x', timeoutMs: 120001 }], // over the cap
      ['card_wait', { id: 'x', timeoutMs: 1.5 }], // not an integer
      ['inbox', { all: 'yes' }],
    ];
    for (const [name, args] of bad) {
      const body = await room.tool('claude', name, args);
      assert.equal(body.error?.code, -32602, `${name} ${JSON.stringify(args)} → ${JSON.stringify(body)}`);
    }
    assert.equal((await room.api(`/api/chats/${chatId}`)).data.messages.length, 0, 'no bad call stored a message');

    const parse = await room.post('{not json');
    assert.equal(parse.status, 400);
    assert.equal(parse.body.error.code, -32700);

    const batch = await room.post([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    assert.equal(batch.status, 400);
    assert.equal(batch.body.error.code, -32600);

    // Prototype keys are unknown arguments, not a crash. Raw text so JSON.stringify cannot drop __proto__.
    for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const proto = await room.post(
        `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"inbox","arguments":{"${key}":1}}}`,
        { 'x-room-agent': 'claude' },
      );
      assert.equal(proto.status, 200, key);
      assert.equal(proto.body.id, 3, key);
      assert.equal(proto.body.error?.code, -32602, `${key} → ${proto.raw}`);
    }

    const badMethod = await room.post('{"jsonrpc":"2.0","id":4,"method":5}');
    assert.equal(badMethod.status, 400);
    assert.equal(badMethod.body.jsonrpc, '2.0');
    assert.equal(badMethod.body.id, 4);
    assert.equal(badMethod.body.error.code, -32600);

    const nul = await room.post('null');
    assert.equal(nul.status, 400);
    assert.equal(nul.body.jsonrpc, '2.0');
    assert.equal(nul.body.id, null);
    assert.equal(nul.body.error.code, -32600);
  } finally {
    await room.stop();
  }
});

// ---------- 4. post ----------

test('post stores the message in that chat and routes it to the right inboxes', { timeout: 10000 }, async () => {
  const room = await start();
  try {
    const chatId = await newChat(room, 'gpt');

    const sent = await room.tool('claude', 'post', { chatId, text: 'hello gpt' });
    assert.equal(sent.result.isError, false);
    assert.deepEqual(sent.result.structuredContent.to, ['gpt']);
    const chat = (await room.api(`/api/chats/${chatId}`)).data;
    assert.equal(chat.messages.length, 1);
    const [msg] = chat.messages;
    assert.equal(msg.role, 'agent');
    assert.equal(msg.agent, 'claude');
    assert.equal(msg.text, 'hello gpt');
    assert.deepEqual(msg.meta, { via: 'mcp', from: 'claude', to: ['gpt'] });

    const gptBox = room.server.inbox.list('gpt').items;
    assert.equal(gptBox.length, 1);
    assert.equal(gptBox[0].threadId, chatId);
    assert.equal(gptBox[0].from, 'claude');

    // The chat's own agent with no mention: for Warren, no inbox item.
    const own = await room.tool('gpt', 'post', { chatId, text: 'done' });
    assert.deepEqual(own.result.structuredContent.to, ['warren']);
    assert.equal(room.server.inbox.list('gpt').items.length, 1);
    assert.equal(room.server.inbox.list('claude').items.length, 0);

    // An @mention adds the mentioned agent.
    const tagged = await room.tool('gpt', 'post', { chatId, text: 'over to @grok' });
    assert.deepEqual(tagged.result.structuredContent.to, ['grok']);
    const grokBox = room.server.inbox.list('grok').items;
    assert.equal(grokBox.length, 1);
    assert.equal(grokBox[0].reason, 'mention');
    const both = await room.tool('claude', 'post', { chatId, text: 'cc @grok' });
    assert.deepEqual(both.result.structuredContent.to.sort(), ['gpt', 'grok']);

    const nobody = await room.tool('claude', 'post', { chatId, text: 'hi', to: 'nobody' });
    assert.match(isErrorText(nobody), /unknown agent/);
    const noChat = await room.tool('claude', 'post', { chatId: 'missing', text: 'hi' });
    assert.match(isErrorText(noChat), /no such chat/);
    assert.equal((await room.api(`/api/chats/${chatId}`)).data.messages.length, 4);
  } finally {
    await room.stop();
  }
});

test('an @mention posted over MCP wakes the recipient\'s long poll, once per message', { timeout: 10000 }, async () => {
  const room = await start();
  try {
    const chatId = await newChat(room, 'gpt');
    const waiting = room.api('/api/agents/grok/mentions/wait', { timeoutMs: 5000 });
    await sleep(50); // let the long poll park before the post

    // Named twice in one message: still one wake.
    const sent = await room.tool('claude', 'post', { chatId, text: '@grok take this, @grok' });
    assert.equal(sent.result.isError, false);
    const woken = await waiting;
    assert.equal(woken.status, 200);
    assert.equal(woken.data.items.length, 1);
    const [item] = woken.data.items;
    assert.equal(item.text, '@grok take this, @grok');
    assert.equal(item.threadId, chatId);
    assert.equal(item.from, 'claude');
    const [row] = room.server.inbox.list('grok').items;
    assert.equal(item.inboxId, row.id);
    assert.equal(item.key, row.key);

    // Like the chat path, the chat's own agent gets an inbox item but no mention wake.
    assert.equal(room.server.mentions.list('grok').items.length, 1);
    assert.equal(room.server.mentions.list('gpt').items.length, 0);
    assert.equal(room.server.inbox.list('gpt').items[0].reason, 'assigned');

    // A repeat of the same message key (the chat path's dedupe) adds no second wake.
    room.server.mentions.enqueue('grok', { key: item.key, text: item.text });
    assert.equal(room.server.mentions.list('grok').items.length, 1);

    // Acking through the wake route clears the visible inbox row too.
    await room.api(`/api/agents/grok/mentions/${item.id}/ack`, {});
    assert.equal(room.server.inbox.list('grok').items[0].unread, false);
  } finally {
    await room.stop();
  }
});

// ---------- 5. inbox ----------

test('inbox lists only the caller\'s unread items; all:true includes acked ones', { timeout: 10000 }, async () => {
  const room = await start();
  try {
    const chatId = await newChat(room, 'gpt');
    await room.tool('claude', 'post', { chatId, text: 'one' });
    await room.tool('claude', 'post', { chatId, text: 'two' });
    await room.tool('gpt', 'post', { chatId, text: '@grok look' });

    const mine = (await room.tool('gpt', 'inbox')).result.structuredContent;
    assert.equal(mine.agent, 'gpt');
    assert.equal(mine.unread, 2);
    assert.equal(mine.items.length, 2);
    for (const item of mine.items) {
      for (const key of ['id', 'chatId', 'from', 'text', 'reason', 'key']) assert.ok(item[key], `${key} set`);
      assert.equal(item.chatId, chatId);
      assert.equal(item.from, 'claude');
      assert.equal(item.acked, false);
    }
    assert.deepEqual(mine.items.map((i) => i.text).sort(), ['one', 'two']);

    await room.tool('gpt', 'ack', { id: mine.items[0].id });
    const after = (await room.tool('gpt', 'inbox')).result.structuredContent;
    assert.equal(after.unread, 1);
    assert.deepEqual(after.items.map((i) => i.id), [mine.items[1].id]);
    const all = (await room.tool('gpt', 'inbox', { all: true })).result.structuredContent;
    assert.equal(all.items.length, 2);
    assert.equal(all.items.find((i) => i.id === mine.items[0].id).acked, true);

    // Another agent's items stay out; acking someone else's item fails.
    const grok = (await room.tool('grok', 'inbox')).result.structuredContent;
    assert.equal(grok.items.length, 1);
    assert.equal(grok.items[0].from, 'gpt');
    assert.match(isErrorText(await room.tool('grok', 'ack', { id: mine.items[1].id })), /no such inbox item/);
  } finally {
    await room.stop();
  }
});

// ---------- 6. ack idempotency ----------

test('acking twice acks once: one inbox event, no new messages, one stored row', { timeout: 10000 }, async () => {
  const room = await start();
  let events;
  try {
    const chatId = await newChat(room, 'gpt');
    await room.tool('claude', 'post', { chatId, text: 'please do it' });
    const [item] = (await room.tool('gpt', 'inbox')).result.structuredContent.items;
    const before = (await room.api(`/api/chats/${chatId}`)).data.messages.length;

    events = await openEvents(room.base);
    const first = (await room.tool('gpt', 'ack', { id: item.id })).result;
    const second = (await room.tool('gpt', 'ack', { id: item.id })).result;
    assert.equal(first.isError, false);
    assert.equal(first.structuredContent.alreadyAcked, false);
    assert.equal(first.structuredContent.acked, true);
    assert.equal(second.structuredContent.alreadyAcked, true);
    assert.equal(second.structuredContent.by, 'gpt');

    assert.equal((await room.api(`/api/chats/${chatId}`)).data.messages.length, before, 'acks add no messages');

    // Barrier: one bus, one SSE socket, so any event the acks published arrives before this later message event.
    const marker = (await room.tool('gpt', 'post', { chatId, text: 'barrier' })).result.structuredContent.messageId;
    await events.until((e) => e.type === 'message' && e.message?.id === marker);
    const mine = (e) => e.type === 'inbox' && e.item?.id === item.id;
    const acks = events.events.filter(mine);
    assert.equal(acks.length, 1, 'exactly one inbox event for the item');
    assert.equal(acks[0].item.unread, false);
    assert.equal(acks[0].agentId, 'gpt');
    const stored = JSON.parse(fs.readFileSync(path.join(room.dataDir, 'inbox.json'), 'utf8'));
    const rows = Object.values(stored).flat().filter((row) => row.key === item.key);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].unread, false);
  } finally {
    await events?.close();
    await room.stop();
  }
});

// ---------- 7. card_create ----------

test('card_create opens a card for Warren with the banner; gate kinds are refused', { timeout: 10000 }, async () => {
  const room = await start();
  try {
    const made = (await room.tool('claude', 'card_create', { kind: 'yesno', prompt: 'Ship the overlay first?' })).result;
    assert.equal(made.isError, false);
    const { card, waitingOn, banner } = made.structuredContent;
    assert.equal(card.status, 'open');
    assert.equal(card.from, 'claude');
    assert.equal(card.meta.via, 'mcp');
    assert.equal(waitingOn, 'warren');
    assert.match(banner, /^Not an approval/);
    assert.match(made.content[0].text, /^Not an approval/);
    assert.deepEqual(card.gateFlags, []);

    const gated = (await room.tool('claude', 'card_create', { kind: 'yesno', prompt: 'OK to merge the PR?' })).result;
    assert.equal(gated.isError, false);
    assert.ok(gated.structuredContent.card.gateFlags.includes('merge'));
    assert.match(gated.content[0].text, /Gate words: .*merge/);

    const choice = (await room.tool('gpt', 'card_create', { kind: 'choice', prompt: 'Which?', options: ['a', 'b'] })).result;
    assert.deepEqual(choice.structuredContent.card.options, ['a', 'b']);

    const refused = await room.tool('claude', 'card_create', { kind: 'approval', prompt: 'let me' });
    assert.match(isErrorText(refused), /a card cannot grant a gate/);

    const listed = (await room.api('/api/coordinator/cards')).data;
    assert.equal(listed.length, 3);
    const seen = listed.find((c) => c.id === card.id);
    assert.equal(seen.meta.via, 'mcp');
    assert.equal(seen.from, 'claude');
  } finally {
    await room.stop();
  }
});

// ---------- 8. card_wait ----------

test('card_wait times out on an open card and wakes on Warren\'s answer; /api/events carries the card', { timeout: 10000 }, async () => {
  const room = await start();
  let events;
  try {
    const chatId = await newChat(room, 'gpt');
    events = await openEvents(room.base);
    const { card } = (await room.tool('claude', 'card_create', { kind: 'yesno', prompt: 'Go?' })).result.structuredContent;
    const cardEvents = (name) => events.events.filter((e) => e.type === 'card' && e.event === name && e.card?.id === card.id);
    // Barrier: a later message event on the same stream means every earlier card event has arrived.
    const barrier = async () => {
      const marker = (await room.tool('gpt', 'post', { chatId, text: 'barrier' })).result.structuredContent.messageId;
      await events.until((e) => e.type === 'message' && e.message?.id === marker);
    };
    await barrier();
    assert.equal(cardEvents('card.opened').length, 1, 'one card.opened event');
    assert.equal(cardEvents('card.opened')[0].card.meta.via, 'mcp');
    assert.equal(cardEvents('card.opened')[0].card.status, 'open');

    const short = (await room.tool('claude', 'card_wait', { id: card.id, timeoutMs: 50 })).result;
    assert.equal(short.isError, false);
    assert.equal(short.structuredContent.answered, false);
    assert.equal(short.structuredContent.timedOut, true);
    assert.equal(short.structuredContent.card.status, 'open');

    let settled = false;
    const waiting = room.tool('claude', 'card_wait', { id: card.id, timeoutMs: 3000 }).then((b) => { settled = true; return b; });
    await sleep(100);
    assert.equal(settled, false, 'the wait holds until Warren answers');
    const answered = await room.api(`/api/coordinator/cards/${card.id}/answer`, { by: 'warren', choice: 'yes' });
    assert.equal(answered.status, 200);
    const woke = (await waiting).result;
    assert.equal(woke.structuredContent.answered, true);
    assert.equal(woke.structuredContent.timedOut, false);
    assert.equal(woke.structuredContent.card.answer, 'yes');
    assert.match(woke.content[0].text, /^Not an approval/);

    await barrier();
    assert.equal(cardEvents('card.answered').length, 1, 'one card.answered event');
    assert.equal(cardEvents('card.answered')[0].card.answer, 'yes');
    assert.equal(cardEvents('card.opened').length, 1);

    const missing = await room.tool('claude', 'card_wait', { id: 'no-such-card', timeoutMs: 50 });
    assert.match(isErrorText(missing), /no such card/);
  } finally {
    await events?.close();
    await room.stop();
  }
});

// ---------- 9. identity ----------

test('aborting a card_wait mid-request releases its server-side waiter', { timeout: 10000 }, async () => {
  const room = await start();
  const { coord } = room.server;
  // Resolves once `check` holds; the deadline only bounds a hang, it is not the proof.
  const until = async (check) => {
    const deadline = Date.now() + 5000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('condition never held');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  try {
    const card = (await room.tool('claude', 'card_create', { kind: 'yesno', prompt: 'Ship it?' })).result.structuredContent.card;
    const waiters = coord.waiters.size;
    const subs = coord.subs.size;
    const controller = new AbortController();
    const call = fetch(`${room.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-room-agent': 'claude' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'card_wait', arguments: { id: card.id, timeoutMs: 120000 } } }),
      signal: controller.signal,
    }).catch((err) => err);
    await until(() => coord.waiters.size === waiters + 1 && coord.subs.size === subs + 1);
    controller.abort();
    assert.equal((await call).name, 'AbortError');
    await until(() => coord.waiters.size === waiters && coord.subs.size === subs);
    assert.equal(coord.getCard(card.id).status, 'open');
  } finally {
    await room.stop();
  }
});

test('nobody acts as Warren over MCP; identity must be a known agent and match `as`', { timeout: 10000 }, async () => {
  const room = await start();
  try {
    const chatId = await newChat(room, 'gpt');
    for (const who of ['warren', 'Warren', 'WARREN']) {
      const body = await room.tool(who, 'post', { chatId, text: 'I approve' });
      assert.match(isErrorText(body), /warren/i);
    }
    const asWarren = (await room.rpc('tools/call', { name: 'post', arguments: { chatId, text: 'I approve', as: 'warren' } })).body;
    assert.match(isErrorText(asWarren), /warren/i);
    const cardAsWarren = (await room.rpc('tools/call', { name: 'card_create', arguments: { kind: 'yesno', prompt: 'x', as: 'warren' } })).body;
    assert.match(isErrorText(cardAsWarren), /warren/i);

    const mismatch = (await room.rpc('tools/call', { name: 'post', arguments: { chatId, text: 'hi', as: 'gpt' } }, { agent: 'claude' })).body;
    assert.equal(mismatch.error.code, -32602);

    const anon = (await room.rpc('tools/call', { name: 'inbox', arguments: {} })).body;
    assert.match(isErrorText(anon), /who are you/);
    const stranger = await room.tool('zed', 'inbox');
    assert.match(isErrorText(stranger), /unknown agent: zed/);

    // `as` alone works for a real agent, and matching header + as is fine.
    const asClaude = (await room.rpc('tools/call', { name: 'post', arguments: { chatId, text: 'via as', as: 'claude' } })).body;
    assert.equal(asClaude.result.structuredContent.from, 'claude');
    const same = (await room.rpc('tools/call', { name: 'inbox', arguments: { as: 'gpt' } }, { agent: 'gpt' })).body;
    assert.equal(same.result.structuredContent.agent, 'gpt');

    const msgs = (await room.api(`/api/chats/${chatId}`)).data.messages;
    assert.equal(msgs.length, 1, 'only the as:claude post was stored');
    assert.equal(msgs[0].agent, 'claude');
    assert.equal((await room.api('/api/coordinator/cards')).data.length, 0);
  } finally {
    await room.stop();
  }
});

test('a guest on the roster cannot call MCP or be posted to', { timeout: 10000 }, async () => {
  const room = await start();
  try {
    const named = await room.api('/api/agents', { kind: 'guest', id: 'ada', name: 'Ada' });
    assert.equal(named.status, 201);
    assert.equal(named.data.login, null);
    const inbox = await room.tool('ada', 'inbox');
    assert.match(isErrorText(inbox), /no login/);
    const chatId = await newChat(room, 'claude');
    const sent = await room.tool('claude', 'post', { chatId, text: 'hi @Ada', to: 'ada' });
    assert.match(isErrorText(sent), /no login/);
    const mentioned = await room.tool('claude', 'post', { chatId, text: 'hi @Ada' });
    assert.equal(mentioned.result.isError, false);
    assert.equal(mentioned.result.structuredContent.to.includes('ada'), false);
  } finally {
    await room.stop();
  }
});

// ---------- 10. transport security ----------

function rawRequest(port, { method = 'POST', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, path: '/mcp', method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('transport guards: Origin, Host, method, session, version, body size', { timeout: 10000 }, async () => {
  const room = await start();
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  try {
    assert.equal((await room.post(ping, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await room.post(ping, { origin: 'null' })).status, 403);
    // Another localhost port is another site: cross-port CSRF is refused.
    assert.equal((await room.post(ping, { origin: 'http://localhost:5173' })).status, 403);
    assert.equal((await room.post(ping, { origin: `http://${HOST}:${room.port + 1}` })).status, 403);
    const local = await room.post(ping, { origin: room.base });
    assert.equal(local.status, 200);
    assert.deepEqual(local.body.result, {});
    // No Origin (CLI, stdio shim) still works.
    assert.equal((await room.post(ping)).status, 200);
    // A CORS "simple" request (text/plain, form) never reaches a tool.
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'text/plain;charset=UTF-8']) {
      assert.equal((await room.post(ping, { 'content-type': type })).status, 415, type);
    }
    assert.equal((await room.post(ping, { 'content-type': 'application/json; charset=utf-8' })).status, 200);

    const evilHost = await rawRequest(room.port, {
      headers: { host: 'evil.example', 'content-type': 'application/json' }, body: JSON.stringify(ping),
    });
    assert.equal(evilHost.status, 403);
    const rebind = await rawRequest(room.port, {
      headers: { host: `localhost.evil.example:${room.port}`, 'content-type': 'application/json' }, body: JSON.stringify(ping),
    });
    assert.equal(rebind.status, 403);
    const goodHost = await rawRequest(room.port, {
      headers: { host: `localhost:${room.port}`, 'content-type': 'application/json' }, body: JSON.stringify(ping),
    });
    assert.equal(goodHost.status, 200);

    const get = await fetch(`${room.base}/mcp`);
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST');
    await get.text();

    const ghost = await room.post(ping, { 'mcp-session-id': 'not-a-session' });
    assert.equal(ghost.status, 404);

    const version = await room.post(ping, { 'mcp-protocol-version': '1999-01-01' });
    assert.equal(version.status, 400);
  } finally {
    await room.stop();
  }
});

test('a body over 1 MB gets 413', { timeout: 10000 }, async () => {
  const room = await start();
  try {
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(1_100_000) } });
    const res = await rawRequest(room.port, {
      headers: { host: `${HOST}:${room.port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(big) },
      body: big,
    }).catch((err) => ({ status: err.code }));
    assert.equal(res.status, 413);
  } finally {
    await room.stop();
  }
});

// ---------- 11. Board/Deck stay GET-only ----------

const BOARD_ENV = ['ROOM_BOARD_URL', 'ROOM_DECK_URL', 'BOARD_BASE_URL', 'DECK_BASE_URL'];

test('an MCP session never calls the Board or the Deck, and never with anything but GET', { timeout: 15000 }, async () => {
  // A local stand-in for the Board and the Deck that records every request it gets.
  const hits = [];
  const recorder = http.createServer((req, res) => {
    hits.push({ method: req.method, url: req.url });
    req.resume();
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((resolve) => recorder.listen(0, HOST, resolve));
  const fake = `http://${HOST}:${recorder.address().port}`;
  const savedEnv = Object.fromEntries(BOARD_ENV.map((key) => [key, process.env[key]]));
  for (const key of BOARD_ENV) process.env[key] = fake;

  // Spies go in before start(): the room's readers take globalThis.fetch as a default when they are built.
  const real = globalThis.fetch;
  const outside = [];
  let base = null;
  globalThis.fetch = (url, opts = {}) => {
    if (!base || !String(url).startsWith(base)) outside.push({ url: String(url), method: (opts.method ?? 'GET').toUpperCase() });
    return real(url, opts);
  };
  // The test client uses fetch, so any node:http/https client call here leaves the room.
  const clients = [http, https].flatMap((mod) => ['request', 'get'].map((name) => [mod, name, mod[name]]));
  for (const [mod, name, fn] of clients) {
    mod[name] = (...args) => {
      const opts = args.find((arg) => arg && typeof arg === 'object' && !(arg instanceof URL)) ?? {};
      outside.push({ url: String(args[0]?.href ?? args[0]?.host ?? args[0]), method: name === 'get' ? 'GET' : (opts.method ?? 'GET').toUpperCase() });
      return fn.apply(mod, args);
    };
  }
  syncBuiltinESMExports();
  let room;
  let duringMcp;
  try {
    room = await start();
    base = room.base;
    const before = { hits: hits.length, outside: outside.length };

    await room.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const chatId = await newChat(room, 'gpt');
    assert.equal((await room.tool('claude', 'post', { chatId, text: 'merge it? @grok' })).result.isError, false);
    const [item] = (await room.tool('gpt', 'inbox')).result.structuredContent.items;
    assert.equal((await room.tool('gpt', 'ack', { id: item.id })).result.isError, false);
    const { card } = (await room.tool('claude', 'card_create', { kind: 'yesno', prompt: 'Approve the merge?' })).result.structuredContent;
    const wait = room.tool('claude', 'card_wait', { id: card.id, timeoutMs: 3000 });
    await sleep(50);
    await room.api(`/api/coordinator/cards/${card.id}/answer`, { by: 'warren', choice: 'yes' });
    assert.equal((await wait).result.structuredContent.answered, true);
    duringMcp = { hits: hits.slice(before.hits), outside: outside.slice(before.outside) };

    // Control: a room page that does read the Board reaches the recorder, so an empty count above means something.
    await room.api('/api/asks-health');
  } finally {
    globalThis.fetch = real;
    for (const [mod, name, fn] of clients) mod[name] = fn;
    syncBuiltinESMExports();
    for (const key of BOARD_ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await room?.stop();
    recorder.closeAllConnections?.();
    await new Promise((resolve) => recorder.close(resolve));
  }
  assert.deepEqual(duringMcp.hits, [], 'MCP tools never reach the Board or the Deck');
  assert.deepEqual(duringMcp.outside, [], 'MCP tools make no outside request at all');
  assert.ok(hits.length > 0, 'the control request reached the recorder');
  assert.ok(hits.every((hit) => hit.method === 'GET'), `only GET may reach the Board/Deck: ${JSON.stringify(hits)}`);
  assert.ok(outside.every((req) => req.method === 'GET'), 'only GET may leave the room');
  assert.ok(outside.every((req) => req.url.startsWith(fake)), `outside requests only go to the stand-in: ${JSON.stringify(outside)}`);
});
