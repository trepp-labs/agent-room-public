import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HOST, createServer } from '../src/server.js';
import { openInbox } from '../src/inbox/inbox.js';

process.env.ROOM_PACE_MS = '0';
const fixture = fileURLToPath(new URL('./fixtures/fake-codex.cjs', import.meta.url));

async function room(t, overrides = {}, dotOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-codex-test-'));
  const env = {
    HOME: dir, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin',
    LANG: 'C', NO_PASS: 'excluded',
    AGENT_ROOM_DOT_CODEX_BIN: fixture, AGENT_ROOM_DOT_CODEX_MODEL: 'test-model',
    ...overrides,
  };
  let server;
  let base;
  async function start() {
    server = createServer({ dataDir: dir, dot: { ...dotOptions, env }, hub: { env: {} } });
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    base = `http://${HOST}:${server.address().port}`;
  }
  const close = () => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  await start();
  t.after(async () => {
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = (url, body) => fetch(base + url, {
    signal: AbortSignal.timeout(5000),
    ...(body && {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),
  });
  async function chat() {
    const response = await request('/api/chats', { agent: 'gpt', project: { kind: 'new', name: 'demo' } });
    return '/api/chats/' + (await response.json()).id;
  }
  const calls = () => fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { dir, request, chat, calls, close, start };
}

test('default Codex argv, private scratch, capped/redacted context, stream and durable delivery', async (t) => {
  const r = await room(t);
  const url = await r.chat();
  const secret = 'ghp_' + 'x'.repeat(30);
  for (const text of ['old-context', ...Array.from({ length: 6 }, (_, i) => `history-${i} ${'a'.repeat(7500)}`), 'recent ' + secret]) {
    const response = await r.request(url + '/messages', { text });
    assert.equal(response.status, 200);
    await response.json();
  }

  const events = (await r.request('/api/events')).body.getReader();
  await events.read();
  const response = await r.request(url + '/stream', { text: 'new question ' + 'b'.repeat(7900) });
  const stream = await response.text();
  assert.match(stream, /event: token/);
  assert.match(stream, /event: done/);
  let published = '';
  while (!published.includes('"text":"Dot answer"')) {
    const { done, value } = await events.read();
    assert.equal(done, false);
    published += Buffer.from(value).toString();
  }
  await events.cancel();
  assert.match(published, /event: thread/);
  assert.match(published, /event: message/);

  const call = r.calls().at(-1);
  assert.deepEqual(call.args, [
    '--ask-for-approval', 'never', 'exec', '--ignore-user-config', '--ignore-rules', '--sandbox', 'read-only',
    '--ephemeral', '--skip-git-repo-check', '--color', 'never', '-C',
    call.args[12], '-o', call.args[14], '-m', 'test-model', '--json', '-',
  ]);
  assert.equal(fs.realpathSync(path.dirname(call.args[12])), fs.realpathSync(os.tmpdir()));
  assert.equal(path.basename(call.args[12]), path.basename(call.cwd));
  assert.equal(path.dirname(call.args[14]), call.args[12]);
  assert.equal(call.mode, 0o700);
  assert.equal(fs.existsSync(call.cwd), false);
  const expectedEnv = ['HOME', 'LANG', 'PATH'];
  // Node injects this into child processes during built-in coverage collection.
  if (process.env.NODE_V8_COVERAGE) expectedEnv.splice(2, 0, 'NODE_V8_COVERAGE');
  assert.deepEqual(call.env.filter((key) => key !== '__CF_USER_TEXT_ENCODING'), expectedEnv);
  assert.match(call.prompt, /recent \[redacted: possible secret\]/);
  assert.match(call.prompt, /New message from Warren:\nnew question/);
  assert.doesNotMatch(call.prompt, /old-context|ghp_/);
  assert.ok(Buffer.byteLength(call.prompt) <= 12 * 1024);
  assert.match(call.prompt, /\[truncated\]/);

  const saved = await (await r.request(url)).json();
  const user = saved.messages.at(-2);
  const reply = saved.messages.at(-1);
  assert.deepEqual(reply.meta, { dotReply: { askId: user.id } });
  assert.equal(saved.messages.filter((m) => m.meta?.dotReply?.askId === user.id).length, 1);
  assert.equal(openInbox(r.dir).get(user.id).status, 'done');
  assert.equal((await (await r.request('/api/agents/gpt/inbox')).json()).unread, 0);

  // Simulate a restart after the reply was saved but before the delivery queue was marked done.
  const count = r.calls().length;
  await r.close();
  const queue = path.join(r.dir, 'delivery-queue.json');
  const stored = JSON.parse(fs.readFileSync(queue));
  stored.messages.at(-1).status = 'pending';
  fs.writeFileSync(queue, JSON.stringify(stored));
  await r.start();
  const restored = await (await r.request(url)).json();
  assert.equal(openInbox(r.dir).get(user.id).status, 'done');
  assert.deepEqual(restored, saved);
  assert.equal(r.calls().length, count);
});

for (const [input, env, expected] of [
  ['exit', {}, /codex exited with status 7/],
  ['empty', {}, /codex returned an empty reply/],
  ['missing', { AGENT_ROOM_DOT_CODEX_BIN: '/no/such/codex' }, /codex executable was not found/],
  ['timeout', { AGENT_ROOM_DOT_CODEX_TIMEOUT_MS: '500' }, /codex timed out after 0.5 s/],
  ['long', {}, /\[truncated\]$/],
  ['mcp', { AGENT_ROOM_DOT_TRANSPORT: 'mcp-events', AGENT_ROOM_DOT_MCP_URL: '' }, /AGENT_ROOM_DOT_MCP_URL is not configured/],
]) {
  test(`Dot handles ${input} in chat`, async (t) => {
    const r = await room(t, env);
    const url = await r.chat();
    const response = await r.request(url + '/messages', { text: input });
    assert.equal(response.status, 200);
    const { messages } = await response.json();
    const [user, reply] = messages;
    assert.equal(messages.length, 2);
    assert.match(reply.text, expected);
    assert.doesNotMatch(reply.text, /private stderr/);
    assert.ok(Buffer.byteLength(reply.text) <= 16 * 1024);
    assert.equal((await (await r.request('/api/agents/gpt/inbox')).json()).unread, 0);
    if (input === 'mcp') {
      assert.equal(fs.existsSync(path.join(r.dir, 'calls.jsonl')), false);
    }
    assert.equal(openInbox(r.dir).get(user.id).status, 'done');
    if (input === 'timeout') {
      const pid = Number(fs.readFileSync(path.join(r.dir, 'pid'), 'utf8'));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      await delay(600);
      assert.equal(fs.existsSync(path.join(r.dir, 'escaped')), false);
      assert.equal(fs.existsSync(r.calls()[0].cwd), false);
    }
  });
}

test('MCP Events opt-in still sends the wake and returns its placeholder', async (t) => {
  const sent = [];
  const r = await room(t, { AGENT_ROOM_DOT_TRANSPORT: 'mcp-events' }, {
    url: 'https://example.test/mcp',
    async fetchImpl(url, options) {
      sent.push({ url: String(url), payload: JSON.parse(options.body) });
      return new Response(null, { status: 202 });
    },
  });
  const url = await r.chat();
  const response = await r.request(url + '/messages', { text: 'hello' });
  assert.equal(response.status, 200);
  const { messages } = await response.json();
  assert.match(messages[1].text, /woke on "hello"/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://example.test/mcp');
  assert.equal(sent[0].payload.method, 'notifications/events/event');
  assert.equal(fs.existsSync(path.join(r.dir, 'calls.jsonl')), false);
});

test('Codex recovers a legacy MCP item once, even across another restart', async (t) => {
  const r = await room(t);
  const url = await r.chat();
  const chatId = url.split('/').at(-1);
  await r.close();
  const queue = openInbox(r.dir);
  queue.enqueue({ agentId: 'gpt', id: 'legacy-mcp', text: 'legacy question', meta: { chatId, project: 'demo' } });
  queue.close();
  await r.start();
  await waitFor(() => openInbox(r.dir).get('legacy-mcp').status === 'done');
  await r.close();
  await r.start();
  const { messages } = await (await r.request(url)).json();
  assert.deepEqual(messages.map((m) => m.meta.dotReply.askId), ['legacy-mcp']);
  assert.equal(r.calls().length, 1);
  assert.match(r.calls()[0].prompt, /legacy question/);
});

for (const retryVia of ['restart', 'backoff']) {
  test(`Codex unavailable at startup leaves delivery pending for ${retryVia}`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-codex-bin-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const bin = path.join(root, 'bin', 'codex');
    const r = await room(t, { AGENT_ROOM_DOT_CODEX_BIN: bin });
    const url = await r.chat();
    const messages = async () => (await (await r.request(url)).json()).messages;
    const before = await messages();
    await r.close();

    const id = 'startup-ask';
    const queue = openInbox(r.dir);
    queue.enqueue({ agentId: 'gpt', id, text: 'startup question', meta: { chatId: url.split('/').at(-1), transport: 'codex-cli' } });
    queue.close();
    const queuePath = path.join(r.dir, 'delivery-queue.json');
    const delivery = () => JSON.parse(fs.readFileSync(queuePath, 'utf8')).messages[0];
    let retry;
    let retryDelay;
    openInbox(r.dir, {
      schedule(fn, ms) {
        retry = fn;
        retryDelay = ms;
        return () => { retry = undefined; };
      },
    });
    await r.start();
    await waitFor(() => retry || delivery().status === 'done');
    assert.equal(delivery().status, 'pending');
    assert.ok(delivery().attempts >= 1);
    assert.deepEqual(await messages(), before);
    assert.equal(retryDelay, 1000);

    fs.mkdirSync(path.dirname(bin));
    fs.symlinkSync(fixture, bin);
    if (retryVia === 'restart') {
      await r.close();
      await r.start();
    } else {
      retry();
    }
    await waitFor(() => delivery().status === 'done');
    const saved = await messages();
    assert.deepEqual(saved.slice(0, -1), before);
    assert.equal(saved.at(-1).text, 'Dot answer');
    assert.equal(saved.at(-1).meta.dotReply.askId, id);
    assert.equal(r.calls().length, 1);
  });
}

test('a live send in the same chat as a stuck startup delivery still gets the error reply', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-codex-bin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin', 'codex');
  const r = await room(t, { AGENT_ROOM_DOT_CODEX_BIN: bin });
  const url = await r.chat();
  const messages = async () => (await (await r.request(url)).json()).messages;
  const before = await messages();
  await r.close();

  const id = 'startup-ask';
  const queue = openInbox(r.dir);
  queue.enqueue({ agentId: 'gpt', id, text: 'startup question', meta: { chatId: url.split('/').at(-1), transport: 'codex-cli' } });
  queue.close();
  const queuePath = path.join(r.dir, 'delivery-queue.json');
  const delivery = () => JSON.parse(fs.readFileSync(queuePath, 'utf8')).messages.find((message) => message.id === id);
  let retry;
  openInbox(r.dir, {
    schedule(fn) {
      retry = fn;
      return () => { retry = undefined; };
    },
  });
  await r.start();
  await waitFor(() => retry || delivery().status === 'done');
  assert.equal(delivery().status, 'pending');
  assert.deepEqual(await messages(), before);

  const started = Date.now();
  const response = await r.request(url + '/messages', { text: 'follow-up' }).catch((error) => {
    assert.fail(`live send hung after ${Date.now() - started} ms: ${error.name}`);
  });
  assert.ok(Date.now() - started < 4000, `live send took ${Date.now() - started} ms`);
  assert.equal(response.status, 200);
  const { messages: live } = await response.json();
  assert.equal(live.at(-2).text, 'follow-up');
  assert.match(live.at(-1).text, /codex executable was not found/);
  assert.equal(delivery().status, 'pending');
  assert.deepEqual((await messages()).slice(0, before.length), before);

  fs.mkdirSync(path.dirname(bin));
  fs.symlinkSync(fixture, bin);
  retry();
  await waitFor(() => delivery().status === 'done');
  const saved = await messages();
  const followUpAt = saved.findIndex((message) => message.text === 'follow-up');
  assert.match(saved[followUpAt + 1].text, /codex executable was not found/);
  assert.equal(saved.find((message) => message.meta?.dotReply?.askId === id).text, 'Dot answer');

  const later = await r.request(url + '/messages', { text: 'after recover' });
  assert.equal(later.status, 200);
  assert.equal((await later.json()).messages.at(-1).text, 'Dot answer');
});

async function waitFor(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(15);
  }
  assert.fail('timed out waiting for fixture state');
}

test('server shutdown during a Codex turn leaves one reply after restart', async (t) => {
  const r = await room(t);
  const url = await r.chat();
  const request = r.request(url + '/messages', { text: 'restart' }).catch(() => {});
  const marker = path.join(r.dir, 'first-run');
  await waitFor(() => fs.existsSync(marker));
  const scratch = r.calls()[0].cwd;
  await r.close();
  await request;
  await waitFor(() => !fs.existsSync(scratch));
  await r.start();
  await waitFor(() => openInbox(r.dir).pending('gpt').length === 0);
  const { messages } = await (await r.request(url)).json();
  assert.deepEqual(messages.map((m) => m.text), ['restart', 'Dot answer']);
  assert.equal(messages[1].meta.dotReply.askId, messages[0].id);
  assert.equal(r.calls().length, 2);
});

test('a denied process-group signal leaves the room running', async (t) => {
  const r = await room(t, { AGENT_ROOM_DOT_CODEX_TIMEOUT_MS: '100' });
  const url = await r.chat();
  const signals = [];
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid >= 0) return kill(pid, signal);
    signals.push(signal);
    throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
  });
  const response = await r.request(url + '/messages', { text: 'denied signal' });
  assert.equal(response.status, 200);
  assert.match((await response.json()).messages[1].text, /codex timed out/);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal((await r.request(url)).status, 200);
});
