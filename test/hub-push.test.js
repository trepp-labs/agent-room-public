import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createServer } from '../src/server.js';
import { createFakeGitHub } from '../src/transports/github.js';
import { signHubMsg } from '../src/transports/hub-msg.js';
import { closeHubAgent, createHubAgent, createHubTransport } from '../src/transports/hub.js';
import {
  createHubWakeRoute,
  createNudge,
  createWakeGate,
  initWakeToken,
  isHubWakeEvent,
  readWakeToken,
  sendHubWake,
  WAKE_PATH,
} from '../src/transports/hub-push.js';
import { makeKey, stamp } from './helpers.js';

const TOKEN = 'a'.repeat(43);

function workspace(extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-hub-push-'));
  const room = makeKey(dataDir, 'room.pem');
  const hub = makeKey(dataDir, 'hub.pem');
  const publicKeys = { 'agent-room': room.raw, 'claude-hub': hub.raw };
  const github = createFakeGitHub();
  const nudge = createNudge();
  const transport = createHubTransport({ dataDir, keyPath: room.pemPath, publicKeys, github, nudge, ...extra });
  return { dataDir, room, hub, publicKeys, github, nudge, transport };
}

function reply({ github, hub }, id, seq, text, key = hub.privateKey) {
  const created = new Date().toISOString();
  const { fence } = signHubMsg({
    v: 1, from: 'claude-hub', to: 'agent-room', thread: 565, seq, sent: stamp(), kind: 'reply', body: `room:${id}\n${text}`,
  }, key);
  github.comments.push({ body: fence, created_at: created, updated_at: created });
}

const until = async (check) => {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(check());
};

test('a nudge cuts a sleep short, stops its timer, and a nudge before the sleep skips it', async () => {
  const nudge = createNudge();
  const stopped = [];
  const sleepFn = (ms, signal) => new Promise((resolve) => signal.addEventListener('abort', () => { stopped.push(ms); resolve(); }));
  const seen = nudge.generation();
  const pending = nudge.sleep(3_600_000, seen, sleepFn);
  await until(() => nudge.sleeping === 1);
  assert.equal(nudge.nudge(), 1);
  assert.equal(await pending, 'nudged');
  assert.deepEqual(stopped, [3_600_000]);
  assert.equal(nudge.sleeping, 0);
  // The wake landed after `seen` was taken: the next sleep returns at once.
  assert.equal(await nudge.sleep(3_600_000, seen, sleepFn), 'nudged');
  assert.equal(await nudge.sleep(1, nudge.generation(), (ms) => new Promise((resolve) => setTimeout(resolve, ms))), 'slept');
});

test('a wake makes the live reply watch re-read and verify #565 at once instead of after its next poll', async () => {
  const fixture = workspace({ sleep: (ms, signal) => new Promise((resolve) => signal.addEventListener('abort', resolve)) });
  const { transport, github, nudge } = fixture;
  const waiting = transport.waitForReply({ id: 'm1', text: 'hi' }, { timeoutMs: 600_000 });
  await until(() => nudge.sleeping === 1);
  assert.equal(github.calls.filter((call) => call === 'listComments').length, 2);
  reply(fixture, 'm1', 1, 'pushed answer');
  nudge.nudge();
  assert.deepEqual(await waiting, { text: 'pushed answer', seq: 1 });
  assert.equal(github.calls.filter((call) => call === 'listComments').length, 3);
});

test('a wake that lands while comments are being read is not lost', async () => {
  const fixture = workspace({ sleep: () => new Promise(() => {}) });
  const { transport, github, nudge } = fixture;
  const list = github.listComments.bind(github);
  let reads = 0;
  github.listComments = async (input) => {
    const snapshot = await list(input);
    // The reply is posted and the webhook fires after GitHub served this read.
    if (++reads === 2) { reply(fixture, 'm1', 1, 'raced'); nudge.nudge(); }
    return snapshot;
  };
  assert.deepEqual(await transport.waitForReply({ id: 'm1', text: 'hi' }, { timeoutMs: 600_000 }), { text: 'raced', seq: 1 });
  assert.equal(reads, 3);
});

test('a wake never trusts content: a forged reply stays unread and a rate-limit backoff is not cut short', async () => {
  const forger = makeKey(os.tmpdir(), `forger-${process.pid}.pem`);
  let now = 0;
  const sleeps = [];
  const fixture = workspace({
    clock: () => now,
    sleep: (ms) => { sleeps.push(ms); now += ms; return Promise.resolve(); },
  });
  const { transport, github, nudge } = fixture;
  reply(fixture, 'm1', 1, 'forged', forger.privateKey);
  const list = github.listComments.bind(github);
  let reads = 0;
  github.listComments = async (input) => {
    // The watch's first read is rate-limited, and a wake arrives during it.
    if (++reads === 2) { nudge.nudge(); throw Object.assign(new Error('gh api request failed'), { status: 429 }); }
    return list(input);
  };
  const result = await transport.waitForReply({ id: 'm1', text: 'hi' }, { timeoutMs: 300_000 });
  assert.equal(result, undefined);
  // The rate-limit wait (at least a minute) runs in full although a wake is outstanding;
  // later reads never accept the forgery.
  assert.equal(sleeps[0], 60_000);
  assert.ok(reads >= 3);
  fs.rmSync(forger.pemPath, { force: true });
});

test('a wake ends the pending-reply poll sleep after the live wait gave up', async () => {
  const fixture = workspace();
  const { dataDir, room, publicKeys, github, nudge } = fixture;
  const delivered = [];
  const naps = [];
  const agent = createHubAgent({
    dataDir, keyPath: room.pemPath, publicKeys, github, nudge, env: {}, replyTimeoutMs: 0, log: () => {},
    pollSleep: (ms, signal) => new Promise((resolve, reject) => {
      naps.push(ms);
      signal.addEventListener('abort', () => reject(signal.reason));
    }),
    deliverReply: async (row) => { delivered.push(row); return { id: 'msg' }; },
  });
  const text = await agent.reply({ chat: { id: 'c1' }, text: 'later', dataDir, messageId: 'm9' });
  assert.match(text, /No reply yet/);
  await until(() => nudge.sleeping === 1);
  // The pending watch keeps the fast reply pace; the wake still ends its sleep early.
  assert.deepEqual(naps, [1_000]);
  reply(fixture, 'm9', 1, 'late but pushed');
  nudge.nudge();
  await until(() => delivered.length === 1);
  assert.equal(delivered[0].text, 'late but pushed');
  await until(() => github.comments.some(({ body }) => body.includes('"kind":"ack"')));
  closeHubAgent(dataDir);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function fakeReq({ method = 'POST', peer = '127.0.0.1', auth } = {}) {
  return { method, socket: { remoteAddress: peer }, headers: auth ? { authorization: auth } : {}, resume() {} };
}
function fakeSend() {
  const out = [];
  return { out, send: (_res, code, data) => out.push({ code, data }) };
}

test('the wake route is off without a token, refuses bad callers, and only nudges', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-hub-wake-'));
  const nudge = createNudge();
  const gate = createWakeGate({ nudge, minGapMs: 60_000 });
  const route = createHubWakeRoute({ dataDir, env: {}, gate });
  const { out, send } = fakeSend();
  route.handle(fakeReq({ auth: `Bearer ${TOKEN}` }), {}, send);
  assert.equal(out.at(-1).code, 404);

  const { file, created } = initWakeToken(dataDir);
  assert.equal(created, true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(initWakeToken(dataDir).created, false);
  const token = readWakeToken({ env: {}, dataDir });
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);

  route.handle(fakeReq({ method: 'GET', auth: `Bearer ${token}` }), {}, send);
  assert.equal(out.at(-1).code, 405);
  route.handle(fakeReq({ peer: '10.0.0.5', auth: `Bearer ${token}` }), {}, send);
  assert.equal(out.at(-1).code, 403);
  route.handle(fakeReq({ auth: `Bearer ${TOKEN}` }), {}, send);
  assert.equal(out.at(-1).code, 401);
  route.handle(fakeReq({}), {}, send);
  assert.equal(out.at(-1).code, 401);
  assert.equal(nudge.generation(), 0);

  route.handle(fakeReq({ auth: `Bearer ${token}` }), {}, send);
  assert.deepEqual(out.at(-1), { code: 202, data: { status: 'woke', woken: 0 } });
  route.handle(fakeReq({ auth: `Bearer ${token}` }), {}, send);
  assert.deepEqual(out.at(-1), { code: 202, data: { status: 'coalesced' } });
  assert.equal(nudge.generation(), 1);
  gate.close();

  // A token other users could read turns the route off.
  fs.chmodSync(file, 0o644);
  assert.equal(readWakeToken({ env: {}, dataDir }), null);
  assert.equal(readWakeToken({ env: { AGENT_ROOM_HUB_WAKE_TOKEN: 'short' }, dataDir }), null);
  assert.equal(readWakeToken({ env: { AGENT_ROOM_HUB_WAKE_TOKEN: TOKEN }, dataDir }), TOKEN);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a burst of wakes folds into one trailing wake and the hourly budget holds', async () => {
  let now = 0;
  const nudge = createNudge();
  const gate = createWakeGate({ nudge, minGapMs: 20, perHour: 3, clock: () => now });
  assert.equal(gate.request().status, 'woke');
  now = 5;
  for (let i = 0; i < 10; i++) assert.equal(gate.request().status, 'coalesced');
  now = 25;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(nudge.generation(), 2);
  now = 60;
  assert.equal(gate.request().status, 'woke');
  now = 100;
  assert.equal(gate.request().status, 'over-budget');
  now = 3_600_001;
  assert.equal(gate.request().status, 'woke');
  gate.close();
});

test('the event filter wakes only for comments on hub-ask #565', () => {
  const base = { action: 'created', repository: { full_name: 'trepp-labs/hub' }, issue: { number: 565 } };
  assert.equal(isHubWakeEvent('issue_comment', base), true);
  assert.equal(isHubWakeEvent('issue_comment', { ...base, repository: { full_name: 'Trepp-Labs/Hub' } }), true);
  assert.equal(isHubWakeEvent('issue_comment', { ...base, action: 'deleted' }), false);
  assert.equal(isHubWakeEvent('issue_comment', { ...base, issue: { number: 564 } }), false);
  assert.equal(isHubWakeEvent('issue_comment', { ...base, issue: { number: 565, pull_request: {} } }), false);
  assert.equal(isHubWakeEvent('issue_comment', { ...base, repository: { full_name: 'trepp-labs/agent-room' } }), false);
  assert.equal(isHubWakeEvent('issues', base), false);
  assert.equal(isHubWakeEvent('issue_comment', null), false);
});

test('the wake client refuses to send its token off this machine', async () => {
  await assert.rejects(sendHubWake({ url: 'http://10.0.0.5:4310/api/hub/wake', token: TOKEN }), /loopback/);
  await assert.rejects(sendHubWake({ url: 'https://127.0.0.1:4310/api/hub/wake', token: TOKEN }), /loopback/);
  await assert.rejects(sendHubWake({ url: 'http://127.0.0.1:4310/api/hub/wake', token: '' }), /not configured/);
});

test('end to end: a signed reply plus one authenticated wake reaches the chat in well under a second', { timeout: 10_000 }, async (t) => {
  const fixture = workspace();
  const { dataDir, room, publicKeys, github } = fixture;
  const hub = {
    env: { AGENT_ROOM_HUB_WAKE_TOKEN: TOKEN }, keyPath: room.pemPath, publicKeys, github, replyTimeoutMs: 600_000, log: () => {},
  };
  const server = createServer({ dataDir, hub, grok: { ...hub, env: {} } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (pathname, body) => fetch(base + pathname, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const chat = await (await post('/api/chats', { agent: 'claude', project: { kind: 'new', name: 'Push' } })).json();
  const answered = post(`/api/chats/${chat.id}/messages`, { text: 'Push ask' }).then((res) => res.json());
  for (let i = 0; i < 200 && !github.comments.length; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const id = /room:([A-Za-z0-9_-]+)/.exec(github.comments[0].body)[1];
  // Let the first read finish so the watch is asleep on its 60 s timer.
  await new Promise((resolve) => setTimeout(resolve, 50));

  const refused = await fetch(base + WAKE_PATH, {
    method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, origin: 'https://evil.example' },
  });
  assert.equal(refused.status, 403);
  assert.equal((await sendHubWake({ url: base + WAKE_PATH, token: 'b'.repeat(43) })).status, 401);

  reply(fixture, id, 1, 'Pushed reply');
  const start = performance.now();
  const woke = await sendHubWake({ url: base + WAKE_PATH, token: TOKEN });
  assert.equal(woke.status, 202);
  assert.equal(woke.body.status, 'woke');
  const result = await answered;
  const elapsed = performance.now() - start;
  assert.equal(result.messages.at(-1).text, 'Pushed reply');
  assert.ok(elapsed < 1_000, `reply took ${elapsed} ms after the wake`);
});
