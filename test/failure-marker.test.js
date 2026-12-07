import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { loadRegistry } from '../src/agents/registry.js';
import { closeInbox } from '../src/inbox/inbox.js';
import { findMismatches } from '../src/inbox/sources/mismatch.js';
import { createServer, HOST } from '../src/server.js';
import { attachTransports } from '../src/transports/attach.js';
import { createSendError } from '../src/ui/send-error.js';

process.env.ROOM_PACE_MS = '0';

const TOKEN = `ghp_${'a'.repeat(36)}`;
const MARK = (seat) => ({ error: { kind: 'disconnect', seat } });
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-marker-'));
  t.after(() => { closeInbox(dir); fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
};
const failing = (message) => ({ async reply() { throw new Error(message); } });

function room(t, { grok, claude, gpt } = {}) {
  const dataDir = tempDir(t);
  return attachTransports(loadRegistry({ dataDir }), {
    dataDir,
    env: {},
    grok: grok ?? failing('hub-ask public key registry is not readable'),
    claude: claude ?? failing('claude down'),
    gpt: gpt ?? failing('dot down'),
  });
}

// Runs one turn and records every marker the transport hands back.
async function turn(registry, id, text = 'hello') {
  const marks = [];
  const reply = await registry.completeReply(id, { chat: { id: 'c' }, text, onReplyMeta: (meta) => marks.push(meta) });
  return { reply, marks };
}

test('a throwing Grok seat answers with the text and one disconnect marker holding only the seat id', async (t) => {
  const registry = room(t);
  for (const id of ['grok', 'scout']) {
    const { reply, marks } = await turn(registry, id);
    assert.equal(reply, `${registry.get(id).name} isn't connected: hub-ask public key registry is not readable`);
    assert.deepEqual(marks, [MARK(id)]);
  }
});

test('an ordinary reply that opens with the same words gets no marker', async (t) => {
  const text = "Scout isn't connected: just quoting the old message back.";
  const registry = room(t, { grok: { async reply() { return text; } } });
  assert.deepEqual(await turn(registry, 'scout'), { reply: text, marks: [] });
});

test('a secret in the error is redacted in the text and absent from the marker', async (t) => {
  const registry = room(t, { grok: failing(`bad token ${TOKEN} at /Users/x/key.pem`) });
  const { reply, marks } = await turn(registry, 'grok');
  assert.equal(reply.includes(TOKEN), false);
  assert.match(reply, /\[redacted: possible secret\]/);
  const saved = JSON.stringify(marks);
  for (const leak of [TOKEN, 'bad token', 'key.pem', '/Users']) assert.equal(saved.includes(leak), false);
});

test('Claude and Dot errors still propagate and set no marker', async (t) => {
  const registry = room(t);
  for (const [id, said] of [['claude', /Claude isn't connected: claude down/], ['gpt', /isn't connected: dot down/]]) {
    const marks = [];
    await assert.rejects(registry.completeReply(id, { text: 'hi', onReplyMeta: (meta) => marks.push(meta) }), said);
    assert.deepEqual(marks, []);
  }
});

test('a turn without the callback still gets the disconnect text', async (t) => {
  const registry = room(t);
  assert.match(await registry.completeReply('grok', { text: 'hi' }), /isn't connected: hub-ask public key/);
});

// --- Through the real HTTP send paths, persisted, and read back after a restart. ---

async function serve(dir, registry) {
  const server = createServer({ dataDir: dir, registry });
  await once(server.listen(0, HOST), 'listening');
  const base = `http://${HOST}:${server.address().port}`;
  const post = (url, body, headers = {}) => fetch(base + url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  const get = async (url) => (await fetch(base + url)).json();
  const close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    closeInbox(dir);
  };
  return { post, get, close };
}

// One JSON send and one streamed send in a fresh chat with this seat; returns the chat ids.
async function sendBoth(http, agent) {
  const ids = [];
  for (const stream of [false, true]) {
    const chat = await (await http.post('/api/chats', { agent, project: { kind: 'new', name: `marker ${stream}` } })).json();
    const res = stream
      ? await http.post(`/api/chats/${chat.id}/stream`, { text: 'hello' }, { accept: 'text/event-stream' })
      : await http.post(`/api/chats/${chat.id}/messages`, { text: 'hello' });
    assert.equal(res.status, 200);
    const body = await res.text();
    if (stream) assert.match(body, /event: done/);
    ids.push(chat.id);
  }
  return ids;
}

const agentRows = async (http, id) => (await http.get(`/api/chats/${id}`)).messages.filter((m) => m.role === 'agent');

test('HTTP: the real Grok transport failing stores the marker on that reply, on both send paths, across a restart', async (t) => {
  const dir = tempDir(t);
  // No signing key is configured, so the real Grok transport throws before any network call.
  const build = () => attachTransports(loadRegistry({ dataDir: dir }), { dataDir: dir, env: {} });
  let http = await serve(dir, build());
  t.after(() => http.close());
  const ids = await sendBoth(http, 'grok');
  const check = async () => {
    for (const id of ids) {
      const rows = await agentRows(http, id);
      assert.equal(rows.length, 1);
      assert.match(rows[0].text, /^TOP DAWG isn't connected: signing key is not configured/);
      assert.deepEqual(rows[0].meta, MARK('grok'));
    }
  };
  await check();
  await http.close();
  http = await serve(dir, build());
  await check();
});

test('HTTP: an ordinary reply with the same opening words is stored with no marker, across a restart', async (t) => {
  const dir = tempDir(t);
  const text = "TOP DAWG isn't connected: that is what the old banner said.";
  const build = () => attachTransports(loadRegistry({ dataDir: dir }), {
    dataDir: dir, env: {}, grok: { async reply() { return text; } },
  });
  let http = await serve(dir, build());
  t.after(() => http.close());
  const ids = await sendBoth(http, 'grok');
  const check = async () => {
    for (const id of ids) {
      const rows = await agentRows(http, id);
      assert.deepEqual(rows.map((row) => [row.text, row.meta]), [[text, undefined]]);
    }
  };
  await check();
  await http.close();
  http = await serve(dir, build());
  await check();
});

// --- Consumers that read meta.error treat the marker exactly like the legacy meta.error: true. ---

test('send-error: a marked reply clears the red line exactly like a legacy error reply, in either order', () => {
  const text = "TOP DAWG isn't connected: signing key is not configured";
  const run = (meta) => {
    const line = { textContent: '', hidden: true };
    const errors = createSendError(line);
    const states = [];
    errors.show(text);
    states.push([line.textContent, line.hidden]);
    errors.row({ role: 'agent', text, meta });
    states.push([line.textContent, line.hidden]);
    errors.show(text);
    states.push([line.textContent, line.hidden]);
    return states;
  };
  const legacy = run({ error: true });
  assert.deepEqual(legacy, [[text, false], ['', true], ['', true]]);
  assert.deepEqual(run(MARK('grok')), legacy);
  assert.deepEqual(run(undefined), [[text, false], [text, false], [text, false]]);
});

test('mismatch filter skips a marked reply exactly like a legacy error reply', () => {
  const at = '2026-12-04T23:40:00.000Z';
  const seat = { id: 'scout', name: 'Scout' };
  const task = { id: 'held', title: 'wire inbox', status: 'claimed', claim: { agent: seat.id }, updatedAt: '2026-12-04T23:39:00.000Z' };
  const find = (meta) => findMismatches({
    tasks: [task],
    chats: [{ id: 'c', messages: [{ role: 'agent', agent: seat.id, text: 'Done.', at, ...(meta && { meta }) }] }],
    agents: [seat],
    now: Date.parse(at) + 1000,
  }).length;
  assert.equal(find(undefined), 1);
  assert.equal(find({ error: true }), 0);
  assert.equal(find(MARK('scout')), 0);
});

const chrome = process.env.CHROME;
test('the thread paints a marked reply with the same Failed label as a legacy error reply', { skip: !chrome }, async (t) => {
  const dataDir = tempDir(t);
  const profile = path.join(dataDir, 'chrome');
  const at = '2026-12-04T22:00:00.000Z';
  const messages = [
    { id: 'plain', role: 'agent', agent: 'grok', text: "TOP DAWG isn't connected: just quoting.", at },
    { id: 'legacy', role: 'agent', agent: 'grok', text: 'Old failure.', at, meta: { error: true } },
    { id: 'marked', role: 'agent', agent: 'grok', text: "TOP DAWG isn't connected: no key", at, meta: MARK('grok') },
  ];
  fs.writeFileSync(path.join(dataDir, 'chats.json'), JSON.stringify([{
    id: 'marker-thread', agent: 'grok', project: { kind: 'new', name: 'Marker' }, createdAt: at, messages,
  }]));
  const server = createServer({ dataDir, boardClient: { async getJson() { throw new Error('Board offline'); } } });
  const browser = spawn(chrome, [
    '--headless', '--no-sandbox', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  const waitFor = async (check, what) => {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (await check()) return;
      await delay(100);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const portFile = path.join(profile, 'DevToolsActivePort');
    await waitFor(() => fs.existsSync(portFile), 'Chrome');
    const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.navigate', { url: `http://${HOST}:${server.address().port}/#/threads/marker-thread` });
    await waitFor(() => tab.eval("document.querySelectorAll('#log .msg').length === 3"), 'the persisted replies');
    assert.deepEqual(await tab.eval(`[...document.querySelectorAll('#log .msg')].map((row) => [
      row.classList.contains('error'), row.querySelector('.message-failure')?.innerText ?? '',
    ])`), [[false, ''], [true, '⚠ Failed'], [true, '⚠ Failed']]);
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await stopped;
  }
});
