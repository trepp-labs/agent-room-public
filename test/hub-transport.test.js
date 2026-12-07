import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createServer } from '../src/server.js';
import { hubPollDelay, nextHubDelay } from '../src/transports/backoff.js';
import { createFakeGitHub } from '../src/transports/github.js';
import { canonical, keyFromRaw, loadSigningKey, parseHubFence, signHubMsg, verifyHubMsg } from '../src/transports/hub-msg.js';
import { closeInbox, openInbox } from '../src/inbox/inbox.js';
import { loadRegistry } from '../src/agents/registry.js';
import { attachTransports } from '../src/transports/attach.js';
import { closeHubAgent, createGrokAgent, createHubAgent, createHubTransport } from '../src/transports/hub.js';
import { makeKey, stamp } from './helpers.js';

const FIXTURE = {
  v: 1,
  from: 'agent-room',
  to: 'claude-hub',
  thread: 565,
  seq: 1,
  sent: '2026-11-30T00:00:00+00:00',
  kind: 'ask',
  body: 'hello',
};

function workspace() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-hub-'));
  const room = makeKey(dataDir, 'room.pem');
  const hub = makeKey(dataDir, 'hub.pem');
  const publicKeys = { 'agent-room': room.raw, 'claude-hub': hub.raw };
  const github = createFakeGitHub();
  const logs = [];
  const transport = createHubTransport({
    dataDir,
    keyPath: room.pemPath,
    publicKeys,
    github,
    log: (line) => logs.push(line),
    clock: () => Date.parse('2026-11-30T00:00:00Z'),
  });
  return { dataDir, room, hub, publicKeys, github, logs, transport };
}

function keyObjects(publicKeys) {
  return Object.fromEntries(Object.entries(publicKeys).map(([seat, raw]) => [seat, keyFromRaw(raw)]));
}

test('canonical hub-msg matches the hub-ask byte string', () => {
  assert.equal(
    canonical(FIXTURE),
    '{"body":"hello","from":"agent-room","kind":"ask","sent":"2026-11-30T00:00:00+00:00","seq":1,"thread":565,"to":"claude-hub","v":1}',
  );
});

test('the hub transport posts one signed ask on issue 565 and does not call out while idle', async () => {
  const { transport, github, logs, room, publicKeys, dataDir } = workspace();
  await transport.wake();
  assert.deepEqual(github.calls, []);

  const posted = await transport.send({ id: 'm1', text: 'hello' });
  assert.equal(github.calls.filter((call) => call === 'postComment').length, 1);
  assert.match(posted.url, /issues\/565#issuecomment-1$/);

  const keys = keyObjects(publicKeys);
  const parsed = parseHubFence(github.comments[0].body);
  const result = verifyHubMsg(parsed.jsonText, keys, {
    issue: 565,
    createdAt: github.comments[0].created_at,
    updatedAt: github.comments[0].updated_at,
  });
  assert.equal(result.ok, true);
  assert.equal(result.message.from, 'agent-room');
  assert.equal(result.message.to, 'claude-hub');
  assert.equal(result.message.thread, 565);
  assert.equal(result.message.kind, 'ask');
  assert.equal(result.message.seq, 1);
  assert.equal(result.message.body, 'room:m1\nhello');
  assert.equal(github.comments[0].body.startsWith('```hub-msg\n'), true);

  await transport.send({ id: 'm1', text: 'hello' });
  assert.equal(github.calls.filter((call) => call === 'postComment').length, 1);

  const again = createHubTransport({
    dataDir,
    keyPath: room.pemPath,
    publicKeys,
    github,
    clock: () => Date.parse('2026-11-30T00:00:00Z'),
  });
  await again.send({ id: 'm1', text: 'hello' });
  assert.equal(github.calls.filter((call) => call === 'postComment').length, 1);
  assert.equal(logs.join('\n').includes(room.pemPath), false);
  assert.equal(logs.join('\n').includes('PRIVATE KEY'), false);
  assert.equal(fs.readFileSync(`${room.pemPath}.seq`, 'utf8').trim(), '1');
});

test('a reply is streamed only when its signature verifies, then acked once', async () => {
  const { transport, github, hub, publicKeys } = workspace();
  const keys = keyObjects(publicKeys);

  const original = github.postComment.bind(github);
  github.postComment = async (input) => {
    const posted = await original(input);
    if (input.body.includes('"kind":"ask"')) {
      const good = signHubMsg({
        v: 1, from: 'claude-hub', to: 'agent-room', thread: 565, seq: 2,
        sent: stamp(), kind: 'reply', body: 'room:m1\nshipped',
      }, hub.privateKey);
      const forged = signHubMsg({
        v: 1, from: 'claude-hub', to: 'agent-room', thread: 565, seq: 1,
        sent: stamp(), kind: 'reply', body: 'room:m1\nforged',
      }, hub.privateKey);
      const edited = signHubMsg({
        v: 1, from: 'claude-hub', to: 'agent-room', thread: 565, seq: 3,
        sent: stamp(), kind: 'reply', body: 'room:m1\nedited',
      }, hub.privateKey);
      const flipped = forged.json.replace(/"sig":"([^"]+)"/, (_all, sig) => `"sig":"${sig.slice(0, -2)}AA"`);
      const created = new Date().toISOString();
      github.comments.push(
        { id: 50, body: `\`\`\`hub-msg\n${flipped}\n\`\`\``, html_url: 'https://github.com/trepp-labs/hub/issues/565#issuecomment-50', created_at: created, updated_at: created },
        { id: 52, body: edited.fence, html_url: 'https://github.com/trepp-labs/hub/issues/565#issuecomment-52', created_at: created, updated_at: new Date(Date.now() + 1000).toISOString() },
        { id: 51, body: good.fence, html_url: 'https://github.com/trepp-labs/hub/issues/565#issuecomment-51', created_at: created, updated_at: created },
      );
    }
    return posted;
  };

  const chunks = [];
  for await (const chunk of transport.stream({ id: 'm1', text: 'hello' }, { timeoutMs: 0 })) chunks.push(chunk);
  assert.deepEqual(chunks, ['shipped']);
  await transport.ack('m1');
  await transport.ack('m1');
  const acks = github.comments.filter((comment) => comment.body.includes('"kind":"ack"'));
  assert.equal(acks.length, 1);
  const ack = verifyHubMsg(parseHubFence(acks[0].body).jsonText, keys, {
    issue: 565,
    createdAt: acks[0].created_at,
    updatedAt: acks[0].updated_at,
  });
  assert.equal(ack.ok, true);
  assert.equal(ack.message.body, '');
  assert.equal(ack.message.from, 'agent-room');
});

test('reply watch backs off and does nothing while no reply is outstanding', async () => {
  assert.equal(nextHubDelay(0, 0), 60_000);
  assert.equal(nextHubDelay(60_000, 0), 120_000);
  assert.equal(nextHubDelay(0, 429), 240_000);
  assert.equal(nextHubDelay(60_000, 403), 240_000);
  assert.ok(nextHubDelay(0, 429) >= 60_000);

  const { github, room, publicKeys, dataDir } = workspace();
  let now = 0;
  const sleeps = [];
  let reads = 0;
  const inner = github.listComments.bind(github);
  github.listComments = async (query) => {
    reads += 1;
    if (reads === 2) throw Object.assign(new Error('rate'), { status: 429 });
    return inner(query);
  };
  const transport = createHubTransport({
    dataDir,
    keyPath: room.pemPath,
    publicKeys,
    github,
    clock: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    replyTimeoutMs: 300_000,
  });
  const result = await transport.stream({ id: 'm9', text: 'wait' }, { timeoutMs: 300_000 }).next();
  assert.equal(result.done, true);
  // A 429 waits at least a minute; then the watch looks every 1-3 s, never faster.
  assert.equal(sleeps[0], 60_000);
  assert.ok(sleeps.every((ms) => ms >= 1_000));
  assert.ok(reads < 200, `${reads} reads in five minutes`);
});

test('the fast reply watch stretches with the age of the ask and backs off on rate limits', () => {
  assert.equal(hubPollDelay(0), 1_000);
  assert.equal(hubPollDelay(179_999), 1_000);
  assert.equal(hubPollDelay(180_000), 2_000);
  assert.equal(hubPollDelay(900_000), 3_000);
  assert.equal(hubPollDelay(2_000_000), 10_000);
  assert.equal(hubPollDelay(4_000_000), 60_000);
  assert.equal(hubPollDelay(4_000_000, { cap: 30_000 }), 30_000);
  assert.equal(hubPollDelay(0, { status: 429, strikes: 1 }), 60_000);
  assert.equal(hubPollDelay(0, { status: 403, strikes: 2 }), 240_000);
  assert.equal(hubPollDelay(0, { status: 429, strikes: 1, retryAfterMs: 90_000 }), 90_000);
  assert.equal(hubPollDelay(0, { status: 429, strikes: 5 }), 600_000);
  assert.equal(hubPollDelay(0, { status: 429, strikes: 5, cap: 300_000 }), 300_000);
  assert.ok(hubPollDelay(-5) >= 1_000 && hubPollDelay(Number.NaN) >= 1_000);
});

function addReply({ github, hub }, id, seq, text) {
  const created = new Date().toISOString();
  const { fence } = signHubMsg({
    ...FIXTURE, from: 'claude-hub', to: 'agent-room', seq,
    sent: stamp(), kind: 'reply', body: `room:${id}\n${text}`,
  }, hub.privateKey);
  github.comments.push({ body: fence, created_at: created, updated_at: created });
}

test('reply watch finds a reply at the final poll of the 180-second deadline', async () => {
  const fixture = workspace();
  const { dataDir, room, publicKeys, github } = fixture;
  const start = Date.now();
  let elapsed = 0;
  const sleeps = [];
  const transport = createHubTransport({
    dataDir, keyPath: room.pemPath, publicKeys, github,
    clock: () => start + elapsed,
    sleep: async (ms) => {
      sleeps.push(ms);
      if (elapsed < 179_500 && elapsed + ms >= 179_500) addReply(fixture, 'deadline', 1, 'At deadline');
      elapsed += ms;
    },
  });
  const chunks = [];
  for await (const chunk of transport.stream({ id: 'deadline', text: 'Wait' })) chunks.push(chunk);
  assert.deepEqual(chunks, ['At deadline']);
  assert.deepEqual(sleeps, Array(180).fill(1_000));
  assert.equal(elapsed, 180_000);
});

test('reply watch caps a 403 backoff to the remaining deadline and polls again', async () => {
  const fixture = workspace();
  const { dataDir, room, publicKeys, github } = fixture;
  let elapsed = 0;
  const reads = [];
  const listComments = github.listComments.bind(github);
  github.listComments = async (query) => {
    reads.push(elapsed);
    if (reads.length === 2) throw Object.assign(new Error('rate'), { status: 403, retryAfterMs: 10_000 });
    return listComments(query);
  };
  const transport = createHubTransport({
    dataDir, keyPath: room.pemPath, publicKeys, github,
    clock: () => elapsed,
    sleep: async (ms) => {
      elapsed += ms;
      addReply(fixture, 'capped', 1, 'At capped deadline');
    },
  });
  assert.equal(await transport.waitForReply({ id: 'capped', text: 'Wait' }, { timeoutMs: 30_000 }).then((reply) => reply.text),
    'At capped deadline');
  assert.deepEqual(reads, [0, 0, 30_000]);
});

test('Hub replies use the persisted chat and SSE path across late wakes, retries and restart', { timeout: 5000 }, async (t) => {
  const fixture = workspace();
  const { dataDir, room, publicKeys, github } = fixture;
  const logs = [];
  let timer;
  let poll;
  let sleep = async () => {};
  let elapsed = 0;
  const start = Date.now();
  const hub = {
    env: {}, keyPath: room.pemPath, publicKeys, github, replyTimeoutMs: 0,
    clock: () => start + elapsed,
    sleep: (ms) => sleep(ms),
    pollSleep: (ms, signal) => new Promise((resolve) => {
      poll = { ms, signal, tick: () => { elapsed += ms; resolve(); } };
    }),
    log: (line) => logs.push(line),
  };
  const connect = async (options = hub) => {
    const server = createServer({ dataDir, hub: options });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    return { server, base };
  };
  const close = async (server) => {
    if (!server.listening) return;
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  };
  const queue = openInbox(dataDir, {
    schedule(fn) {
      timer = fn;
      return () => { if (timer === fn) timer = undefined; };
    },
  });
  let { server, base } = await connect();
  t.after(async () => {
    await close(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const post = (pathname, body) => fetch(base + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  const createChat = async (name) => (await post('/api/chats', {
    agent: 'claude', project: { kind: 'new', name },
  })).json();
  const readChat = (chat) => fetch(base + `/api/chats/${chat.id}`).then((res) => res.json());
  const acks = () => github.comments.filter(({ body }) => body.includes('"kind":"ack"'));
  const first = await createChat('First');
  const second = await createChat('Second');
  const pathFor = (chat, route = 'messages') => `/api/chats/${chat.id}/${route}`;
  const response = await (await post(pathFor(first), { text: 'Late ask' })).json();
  assert.match(response.messages.at(-1).text, /No reply yet/);
  const [late] = queue.pending('claude');
  addReply(fixture, late.id, 1, 'Recovered reply');

  const events = (await fetch(base + '/api/events', { signal: AbortSignal.timeout(5000) }))
    .body.pipeThrough(new TextDecoderStream()).getReader();
  const tmpPath = path.join(dataDir, 'chats.json.tmp');
  fs.mkdirSync(tmpPath);
  await assert.rejects(server.wakeHub(), /EISDIR/);
  assert.equal(acks().length, 0);
  assert.equal(queue.get(late.id).status, 'pending');
  assert.equal((await readChat(first)).messages.length, 2);
  fs.rmdirSync(tmpPath);
  assert.equal(typeof timer, 'function');
  assert.equal(poll.ms, 1_000);
  poll.tick();
  let sse = '';
  while (!sse.includes('Recovered reply')) {
    const chunk = await events.read();
    assert.equal(chunk.done, false);
    sse += chunk.value;
  }
  await events.cancel();
  await server.wakeHub();
  assert.equal(poll.signal.aborted, true);
  assert.match(sse, /event: message\ndata: .*Recovered reply/);
  const recovered = (await readChat(first)).messages.at(-1);
  assert.equal(recovered.role, 'agent');
  assert.equal(recovered.agent, 'claude');
  assert.deepEqual(recovered.meta.hubReply, { askId: `room:${late.id}`, seq: 1 });
  assert.equal((await readChat(second)).messages.length, 0);
  assert.equal(acks().length, 1);

  const startupResponse = await (await post(pathFor(first), { text: 'Recover at startup' })).json();
  assert.match(startupResponse.messages.at(-1).text, /No reply yet/);
  const [startup] = queue.pending('claude');
  addReply(fixture, startup.id, 2, 'Startup reply');

  // Restore a pending snapshot to model interruption after chat save and remote ack.
  await close(server);
  const ledgerPath = path.join(dataDir, 'transports', 'hub-posted.json');
  const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  delete ledger.messages[late.id].acked;
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger));
  const queuePath = path.join(dataDir, 'delivery-queue.json');
  const savedQueue = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
  savedQueue.messages.find(({ id }) => id === late.id).status = 'pending';
  fs.writeFileSync(queuePath, JSON.stringify(savedQueue));

  const afterStartup = new Promise((resolve) => {
    const postComment = github.postComment.bind(github);
    github.postComment = async (input) => {
      const posted = await postComment(input);
      if (input.body.includes('"kind":"ack"')) resolve();
      return posted;
    };
  });
  ({ server, base } = await connect({ ...hub, replyTimeoutMs: 180_000 }));
  await afterStartup;
  await server.wakeHub();
  const firstMessages = (await readChat(first)).messages;
  assert.equal(firstMessages.filter(({ text }) => text === 'Recovered reply').length, 1);
  assert.equal(firstMessages.filter(({ text }) => text === 'Startup reply').length, 1);
  assert.equal(acks().length, 2);

  let polling, resumePoll;
  const waiting = new Promise((resolve) => { polling = resolve; });
  sleep = (ms) => new Promise((resolve) => {
    resumePoll = () => { elapsed += ms; resolve(); };
    polling();
  });
  const liveResponse = await post(pathFor(second, 'stream'), { text: 'Live ask' });
  await waiting;
  const [live] = openInbox(dataDir).pending('claude');
  const concurrentWake = server.wakeHub();
  addReply(fixture, live.id, 3, 'Live reply');
  resumePoll();
  await concurrentWake;
  assert.match(await liveResponse.text(), /event: done\ndata: .*Live reply/);
  const messages = (await readChat(second)).messages;
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[1].meta.hubReply, { askId: `room:${live.id}`, seq: 3 });
  assert.equal(acks().length, 3);

  const waitingForSave = new Promise((resolve) => { polling = resolve; });
  const failedLive = post(pathFor(second), { text: 'Live save fails' });
  await waitingForSave;
  const [retry] = openInbox(dataDir).pending('claude');
  addReply(fixture, retry.id, 4, 'Retried live reply');
  fs.mkdirSync(tmpPath);
  resumePoll();
  assert.equal((await failedLive).status, 400);
  assert.equal(acks().length, 3);
  assert.equal(openInbox(dataDir).get(retry.id).status, 'pending');
  fs.rmdirSync(tmpPath);
  await server.wakeHub();
  await server.wakeHub();
  assert.equal((await readChat(second)).messages.filter(({ text }) => text === 'Retried live reply').length, 1);
  assert.equal(acks().length, 4);

  const orphan = openInbox(dataDir).enqueue({ agentId: 'claude', text: 'Orphan', meta: { chatId: 'missing' } });
  addReply(fixture, orphan.id, 5, 'Orphan reply');
  await server.wakeHub();
  assert.equal(openInbox(dataDir).get(orphan.id).status, 'done');
  assert.ok(logs.includes('hub-ask reply chat no longer exists'));
  assert.equal(acks().length, 5);
});

test('wake delivers a pending ask once and does not poll for the reply', async () => {
  const { dataDir, room, publicKeys, github } = workspace();
  const inbox = openInbox(dataDir);
  inbox.enqueue({ agentId: 'claude', id: 'w1', text: 'ping' });
  const agent = createHubAgent({
    env: {},
    dataDir,
    keyPath: room.pemPath,
    publicKeys,
    github,
    replyTimeoutMs: 999999,
  });
  await agent.wake({ dataDir });
  assert.equal(github.calls.filter((call) => call === 'postComment').length, 1);
  assert.equal(inbox.get('w1').status, 'pending');
  const reads = github.calls.length;
  await agent.wake({ dataDir });
  assert.equal(github.calls.filter((call) => call === 'postComment').length, 1);
  assert.ok(github.calls.length >= reads);
  assert.equal(inbox.get('w1').status, 'pending');
  closeInbox(dataDir);
  closeHubAgent(dataDir);
});

test('setReply wires claude and gpt on the lane A registry', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-wire-'));
  const registry = attachTransports(loadRegistry({ dataDir }), {
    dataDir, env: { AGENT_ROOM_DOT_TRANSPORT: 'mcp-events' },
  });
  await assert.rejects(
    registry.completeReply('claude', { chat: { id: 'c', project: { name: 'demo' } }, text: 'hi' }),
    /Claude isn't connected: signing key is not configured/,
  );
  await assert.rejects(
    registry.completeReply('gpt', { chat: { id: 'c', project: { name: 'demo' } }, text: 'hello' }),
    /ChatGPT Dot isn't connected: AGENT_ROOM_DOT_MCP_URL is not configured/,
  );
  assert.equal(registry.list().some((agent) => agent.reply), false);
});

test('the signing key path is never put in an error', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-key-'));
  const room = makeKey(dataDir, 'SUPER_SECRET_PATH_SENTINEL.pem');
  fs.chmodSync(room.pemPath, 0o644);
  assert.throws(() => loadSigningKey(room.pemPath), (error) => {
    assert.equal(error.message.includes('SUPER_SECRET_PATH_SENTINEL'), false);
    assert.equal(error.message.includes('PRIVATE KEY'), false);
    assert.match(error.message, /private to its account/);
    return true;
  });
});

test('refuses another seat, a mismatched key, a closed thread, and a secret', async () => {
  const { transport, github, room, publicKeys, dataDir } = workspace();
  const other = makeKey(dataDir, 'other.pem');
  await assert.rejects(
    createHubTransport({
      dataDir,
      seat: 'claude-hub',
      keyPath: room.pemPath,
      publicKeys: { ...publicKeys, 'claude-hub': room.raw },
      github,
    }).send({ id: 'm1', text: 'x' }),
    /refusing to sign as another agent seat/,
  );
  await assert.rejects(
    createHubTransport({
      dataDir: path.join(dataDir, 'mismatch'),
      keyPath: other.pemPath,
      publicKeys,
      github,
    }).send({ id: 'm2', text: 'x' }),
    /does not match seat/,
  );
  github.setOpen(false);
  await assert.rejects(transport.send({ id: 'm3', text: 'x' }), /open hub-ask issue/);
  github.setOpen(true);
  await assert.rejects(transport.send({ id: 'm4', text: `leak ghp_${'b'.repeat(24)}` }), /possible secret/);
  assert.equal(github.calls.includes('postComment'), false);
});

test('claude reply without a key fails closed, and a fake hub round-trip answers', async () => {
  await assert.rejects(
    createHubAgent({ env: {} }).reply({ chat: { id: 'c', project: { name: 'demo' } }, text: 'hi', dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-nokey-')) }),
    (error) => {
      assert.equal(error.message, 'signing key is not configured');
      assert.equal(error.message.includes('/'), false);
      return true;
    },
  );

  const { dataDir, room, hub, publicKeys, github } = workspace();
  github.postComment = async function hooked(input) {
    const posted = await createFakeGitHubPost(this, input);
    if (input.body.includes('"kind":"ask"')) {
      const id = /room:([A-Za-z0-9_-]+)/.exec(input.body)[1];
      const reply = signHubMsg({
        v: 1, from: 'claude-hub', to: 'agent-room', thread: 565, seq: 4,
        sent: stamp(), kind: 'reply', body: `room:${id}\nAnswered`,
      }, hub.privateKey);
      const created = new Date().toISOString();
      this.comments.push({
        id: 70, body: reply.fence,
        html_url: 'https://github.com/trepp-labs/hub/issues/565#issuecomment-70',
        created_at: created, updated_at: created,
      });
    }
    return posted;
  };
  const warnings = [];
  const agent = createHubAgent({
    env: {},
    dataDir,
    keyPath: room.pemPath,
    publicKeys,
    github,
    log: (line) => warnings.push(line),
    replyTimeoutMs: 0,
  });
  const request = { chat: { id: 'c', project: { name: 'demo' } }, text: 'hello', dataDir, messageId: 'room-msg' };
  assert.equal(await agent.reply(request), 'Answered');
  const calls = github.calls.length;
  await agent.wake();
  assert.equal(github.calls.length, calls);
  assert.equal(openInbox(dataDir).pending('claude').length, 0);
  assert.ok(warnings.includes('hub-ask reply delivery callback is unavailable'));
  assert.equal(github.comments.filter(({ body }) => body.includes('"kind":"ack"')).length, 1);
  closeHubAgent(dataDir);
  assert.equal(await agent.reply(request), 'Answered');
  assert.equal(github.comments.filter((comment) => comment.body.includes('"kind":"ask"')).length, 1);
  assert.match(github.comments[0].body, /room:room-msg/);
  closeHubAgent(dataDir);
});

async function createFakeGitHubPost(github, input) {
  const created = new Date().toISOString();
  const comment = {
    id: github.comments.length + 1,
    body: input.body,
    html_url: `https://github.com/trepp-labs/hub/issues/565#issuecomment-${github.comments.length + 1}`,
    created_at: created,
    updated_at: created,
  };
  github.comments.push(comment);
  github.calls.push('postComment');
  return { ...comment };
}

test('Grok Bot routes signed replies to the originating chats and shares room sequences', { timeout: 5000 }, async (t) => {
  const { dataDir, room, hub, publicKeys, github } = workspace();
  const grok = makeKey(dataDir, 'grok.pem');
  publicKeys['grok-bot'] = grok.raw;
  let tick;
  const options = {
    dataDir, env: {}, publicKeys, github, keyPath: room.pemPath, replyTimeoutMs: 0,
    log: () => {},
  };
  const server = createServer({
    dataDir,
    hub: options,
    grok: { ...options, pollSleep: () => new Promise((resolve) => { tick = resolve; }) },
  });
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body) => fetch(base + url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then((res) => res.json());
  const read = (chat) => fetch(base + `/api/chats/${chat.id}`).then((res) => res.json());
  const messages = () => github.comments.map(({ body }) => JSON.parse(parseHubFence(body).jsonText));
  const reply = async (from, key, seq, id, text) => {
    const { fence } = signHubMsg({
      ...FIXTURE, from, to: 'agent-room', seq, sent: stamp(), kind: 'note',
      body: `Relay header\nroom:${id}\n${text}`,
    }, key.privateKey);
    await github.postComment({ body: fence });
  };
  const agents = await fetch(base + '/api/agents').then((res) => res.json());
  assert.deepEqual(agents.map(({ transport }) => transport), ['hub-ask', 'codex-cli', ...Array(5).fill('grok-bot')]);
  assert.equal(github.calls.length, 0);

  const chats = {};
  const ids = {};
  for (const agent of ['claude', 'grok', 'architect', 'scout', 'steward', 'eggbot']) {
    const chat = await post('/api/chats', { agent, project: { kind: 'new', name: agent } });
    const result = await post(`/api/chats/${chat.id}/messages`, { text: `Hello ${agent}` });
    assert.match(result.messages.at(-1).text, /No reply yet/);
    chats[agent] = chat;
    const ask = messages().at(-1);
    ids[agent] = ask.body.split('\n')[0].slice('room:'.length);
    assert.equal(ask.from, 'agent-room');
    assert.equal(ask.to, agent === 'claude' ? 'claude-hub' : 'grok-bot');
    assert.equal(ask.thread, 565);
    assert.equal(ask.body, `room:${ids[agent]}\n${agent === 'claude' ? '' : `for:${agent}\n`}Hello ${agent}`);
  }
  await reply('claude-hub', hub, 1, ids.architect, 'Wrong sender');
  await reply('grok-bot', grok, 1, ids.claude, 'Wrong chat');
  await reply('grok-bot', grok, 2, ids.grok + '-other', 'Inexact marker');
  await reply('grok-bot', grok, 3, ids.scout, 'Scout reply');
  await reply('grok-bot', grok, 4, ids.architect, 'Architect reply');
  tick();
  await server.wakeHub();
  const deadline = Date.now() + 1000;
  while (messages().filter(({ kind }) => kind === 'ack').length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  for (const [agent, expected] of [['architect', 'Architect reply'], ['scout', 'Scout reply']]) {
    const chat = await read(chats[agent]);
    assert.deepEqual(chat.messages.filter((row) => row.meta?.hubReply).map(({ text }) => text), [expected]);
  }
  for (const agent of ['claude', 'grok']) {
    assert.equal((await read(chats[agent])).messages.some((row) => row.meta?.hubReply), false);
  }
  const signed = messages().filter(({ from }) => from === 'agent-room');
  assert.deepEqual(signed.map(({ seq }) => seq), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(signed.slice(-2).map(({ kind, to, body }) => [kind, to, body]),
    [['ack', 'grok-bot', ''], ['ack', 'grok-bot', '']]);
  await assert.rejects(createHubTransport({ ...options, seat: 'grok-bot' }).send({ id: 'bad', text: 'hi' }),
    /refusing to sign/);

  const getIssue = github.getIssue;
  github.getIssue = async () => { throw new Error('gh api request failed'); };
  const result = await post(`/api/chats/${chats.eggbot.id}/messages`, { text: 'Check failure' });
  assert.match(result.messages.at(-1).text, /^Not posted to TOP DAWG for dr eggbot yet \(gh api request failed\)\. The room will retry/);
  github.getIssue = getIssue;
  const retried = Date.now() + 3000;
  let notes = [];
  while (!notes.length && Date.now() < retried) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    notes = (await read(chats.eggbot)).messages.filter(({ text }) => /after a retry/.test(text));
  }
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /^Posted to TOP DAWG for dr eggbot on hub-ask #565 after a retry/);
  assert.equal(messages().at(-1).body.split('\n').slice(1).join('\n'), 'for:eggbot\nCheck failure');
});

test('Grok Bot shows a missing recipient seat or registry in the chat reply', async (t) => {
  const { dataDir, room, publicKeys, github } = workspace();
  t.after(() => {
    closeHubAgent(dataDir);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = { dataDir, keyPath: room.pemPath, github };
  const registry = loadRegistry({ dataDir });
  attachTransports(registry, { dataDir, env: {}, hub: { ...base, publicKeys } });
  assert.match(await registry.completeReply('scout', { text: 'hello' }), /Scout isn't connected: unknown seat: grok-bot/);
  // A configuration error finishes the item, so no retry can post it later.
  assert.equal(openInbox(dataDir).pending('grok-bot-scout').length, 0);
  attachTransports(registry, { dataDir, env: {}, hub: { ...base, keysPath: path.join(dataDir, 'missing.json') } });
  assert.match(await registry.completeReply('scout', { text: 'hello' }), /Scout isn't connected: hub-ask public key registry is not readable$/);
  assert.equal(github.calls.length, 0);
});

test('concurrent Claude and Grok sends with the same id use separate ledgers and ordered sequences', async (t) => {
  const { dataDir, room, publicKeys, github } = workspace();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  publicKeys['grok-bot'] = makeKey(dataDir, 'grok.pem').raw;
  const options = { dataDir, github, publicKeys, keyPath: room.pemPath };
  const claude = createHubTransport(options);
  const grok = createHubTransport({ ...options, to: 'grok-bot' });
  const post = github.postComment;
  github.postComment = async (input) => {
    if (input.body.includes('"to":"claude-hub"')) await new Promise((resolve) => setTimeout(resolve, 10));
    return post(input);
  };
  const message = { id: 'shared-id', text: 'Hello' };
  const results = await Promise.all([claude.send(message), grok.send(message)]);
  await claude.send(message);
  await grok.send(message);
  assert.deepEqual(results.map(({ seq }) => seq), [1, 2]);
  const posted = github.comments.map(({ body }) => JSON.parse(parseHubFence(body).jsonText));
  assert.deepEqual(posted.map(({ to, seq }) => [to, seq]), [['claude-hub', 1], ['grok-bot', 2]]);
});

async function until(check, ms = 1000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function grokWorkspace(extra = {}) {
  const ws = workspace();
  ws.grokKey = makeKey(ws.dataDir, 'grok.pem');
  ws.publicKeys['grok-bot'] = ws.grokKey.raw;
  ws.delivered = [];
  ws.agent = createGrokAgent({
    dataDir: ws.dataDir,
    env: {},
    publicKeys: ws.publicKeys,
    github: ws.github,
    keyPath: ws.room.pemPath,
    log: () => {},
    deliverReply: (row) => { ws.delivered.push(row); return row; },
    ...extra,
  });
  ws.asks = () => ws.github.comments
    .map(({ body }) => JSON.parse(parseHubFence(body).jsonText))
    .filter(({ kind }) => kind === 'ask');
  return ws;
}

test('an expired Grok ask makes no GitHub call and says so once in its chat', async (t) => {
  let now = Date.parse('2026-11-30T00:00:00Z');
  const { dataDir, github, agent, delivered } = grokWorkspace({
    clock: () => now, replyTimeoutMs: 0, env: { AGENT_ROOM_GROK_LATE_REPLY_MS: '1000' },
  });
  t.after(() => {
    closeHubAgent(dataDir);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const text = await agent.reply({ chat: { id: 'c1' }, agent: { id: 'scout', name: 'Scout' }, text: 'hi', dataDir });
  const id = /room:(\S+)$/.exec(text)[1];
  now += 999;
  let calls = github.calls.length;
  await agent.wake({ dataDir });
  assert.ok(github.calls.length > calls, 'still inside the horizon, so it looks for a reply');
  now += 1;
  calls = github.calls.length;
  await agent.wake({ dataDir });
  await agent.wake({ dataDir });
  assert.equal(github.calls.length, calls);
  assert.deepEqual(delivered.map(({ chatId, askId, text: note }) => [chatId, askId, note]),
    [['c1', `room:${id}:expired`, 'No reply from Scout within the hour; ask again.']]);
  assert.equal(openInbox(dataDir).pending('grok-bot-scout').length, 0);
});

test('Grok pending polls back off 4x on 403 and 429 and cap at five minutes', async (t) => {
  const delays = [];
  let tick;
  let now = Date.parse('2026-11-30T00:00:00Z');
  const { dataDir, github, agent } = grokWorkspace({
    replyTimeoutMs: 0,
    clock: () => now,
    pollSleep: (ms) => { delays.push(ms); return new Promise((resolve) => { tick = () => { now += ms; resolve(); }; }); },
  });
  t.after(() => {
    closeHubAgent(dataDir);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await agent.reply({ chat: { id: 'c1' }, agent: { id: 'architect', name: 'Architect' }, text: 'hi', dataDir });
  assert.deepEqual(delays, [1_000]);
  for (const status of [429, 403, 429, 0]) {
    if (status) github.failNext(status);
    const seen = delays.length;
    tick();
    await until(() => delays.length > seen);
  }
  // Fast while the ask is young; a minute, then 4x per rate-limit answer, capped at five
  // minutes; back to the ask's own pace (601 s old: every 3 s) once a read succeeds.
  assert.deepEqual(delays, [1_000, 60_000, 240_000, 300_000, 3_000]);
  assert.equal(nextHubDelay(300_000, 429, 300_000), 300_000);
});

test('a reply signed by the other seat never answers an ask', async (t) => {
  const { dataDir, room, hub, publicKeys, github } = workspace();
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const grokKey = makeKey(dataDir, 'grok.pem');
  publicKeys['grok-bot'] = grokKey.raw;
  const options = { dataDir, github, publicKeys, keyPath: room.pemPath };
  const claude = createHubTransport(options);
  const grok = createHubTransport({ ...options, to: 'grok-bot', buildBody: ({ id, text }) => `room:${id}\nfor:scout\n${text}` });
  const claudeAsk = { id: 'ask-claude', text: 'hi' };
  const grokAsk = { id: 'ask-grok', text: 'hi' };
  await claude.send(claudeAsk);
  await grok.send(grokAsk);
  const reply = async (from, key, seq, id, text) => {
    const { fence } = signHubMsg({
      ...FIXTURE, from, to: 'agent-room', seq, sent: stamp(), kind: 'reply', body: `room:${id}\n${text}`,
    }, key.privateKey);
    await github.postComment({ body: fence });
  };
  await reply('claude-hub', hub, 1, grokAsk.id, 'Claude answering Grok');
  await reply('grok-bot', grokKey, 1, claudeAsk.id, 'Grok answering Claude');
  assert.equal(await claude.waitForReply(claudeAsk, { timeoutMs: 0 }), undefined);
  assert.equal(await grok.waitForReply(grokAsk, { timeoutMs: 0 }), undefined);
  await reply('claude-hub', hub, 2, claudeAsk.id, 'Claude answer');
  await reply('grok-bot', grokKey, 2, grokAsk.id, 'Grok answer');
  assert.equal((await claude.waitForReply(claudeAsk, { timeoutMs: 0 })).text, 'Claude answer');
  assert.equal((await grok.waitForReply(grokAsk, { timeoutMs: 0 })).text, 'Grok answer');
});

test("asking one Grok teammate during another's live wait posts at once", { timeout: 5000 }, async (t) => {
  const { dataDir, agent, asks } = grokWorkspace({
    replyTimeoutMs: 60_000,
    sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
  });
  t.after(() => {
    closeHubAgent(dataDir);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const ask = (id, name) => {
    const controller = new AbortController();
    const done = agent.reply({ chat: { id }, agent: { id, name }, text: `Hello ${name}`, dataDir, signal: controller.signal });
    return { controller, done };
  };
  const architect = ask('architect', 'Architect');
  await until(() => asks().length === 1);
  const scout = ask('scout', 'Scout');
  await until(() => asks().length === 2);
  assert.deepEqual(asks().map(({ body }) => body.split('\n')[1]), ['for:architect', 'for:scout']);
  architect.controller.abort();
  scout.controller.abort();
  assert.match(await architect.done, /^Posted to TOP DAWG for Architect/);
  assert.match(await scout.done, /^Posted to TOP DAWG for Scout/);
});

test('a Claude ask enqueued while Claude is awake still wakes it at once', async (t) => {
  const { dataDir, room, publicKeys, github } = workspace();
  const claude = createHubAgent({
    dataDir, env: {}, publicKeys, github, keyPath: room.pemPath, replyTimeoutMs: 0, log: () => {},
  });
  t.after(() => {
    closeHubAgent(dataDir);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await claude.reply({ chat: { id: 'c1' }, text: 'first', dataDir });
  const posted = github.comments.length;
  const item = openInbox(dataDir).enqueue({ agentId: 'claude', text: 'second' });
  await until(() => github.comments.length > posted);
  assert.equal(JSON.parse(parseHubFence(github.comments.at(-1).body).jsonText).body, `room:${item.id}\nsecond`);
});
