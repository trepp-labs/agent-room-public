import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGhClient, createFakeGitHub } from '../src/transports/github.js';
import { createWatcher } from '../src/transports/hub-thread.js';
import { signHubMsg } from '../src/transports/hub-msg.js';
import { closeHubAgent, createHubAgent, createHubTransport } from '../src/transports/hub.js';
import { makeKey, stamp } from './helpers.js';

const at = (ms) => new Date(Date.parse('2026-12-06T12:00:00Z') + ms).toISOString();

// A fake GitHub with explicit times and request accounting.
function threadServer(rows = []) {
  const comments = rows.map((row) => ({ ...row }));
  const calls = [];
  let fail = null;
  return {
    comments,
    calls,
    failNext(error) { fail = error; },
    async listComments() {
      calls.push('full');
      if (fail) { const error = fail; fail = null; throw error; }
      return { status: 200, comments: comments.map((row) => ({ ...row })) };
    },
    async listCommentsSince({ since, etag }) {
      calls.push(`since:${since}:${etag ? 'etag' : 'none'}`);
      if (fail) { const error = fail; fail = null; throw error; }
      const floor = since ? Date.parse(since) : -Infinity;
      const list = comments.filter((row) => Date.parse(row.updated_at) >= floor);
      const tag = `"${list.map((row) => `${row.id}@${row.updated_at}`).join(',')}"`;
      if (etag === tag) return { notModified: true, etag, status: 304, comments: [] };
      return { notModified: false, etag: tag, status: 200, comments: list.map((row) => ({ ...row })) };
    },
  };
}

const row = (id, ms, extra = {}) => ({ id, body: `c${id}`, created_at: at(ms), updated_at: at(ms), ...extra });

test('the thread watcher reads once in full, then only what changed, as conditional reads', async () => {
  const server = threadServer([row(1, 0), row(2, 120_000), row(3, 240_000)]);
  let now = 0;
  const watcher = createWatcher(server, { repo: 'r', issue: 1, clock: () => now });
  assert.deepEqual((await watcher.read({ fresh: true })).map(({ id }) => id), [1, 2, 3]);
  assert.deepEqual(server.calls, ['full']);

  now = 5_000;
  assert.deepEqual((await watcher.read({ fresh: true })).map(({ id }) => id), [1, 2, 3]);
  // since = newest comment minus a minute of slack, first without an ETag.
  assert.equal(server.calls[1], `since:${at(180_000).replace('.000Z', 'Z')}:none`);
  now = 10_000;
  await watcher.read({ fresh: true });
  assert.match(server.calls[2], /:etag$/);
  assert.equal(watcher.stats.notModified, 1);

  // A new comment and an edit merge in server order; nothing is read in full again.
  server.comments.push(row(4, 300_000));
  server.comments[2] = row(3, 240_000, { body: 'edited', updated_at: at(301_000) });
  now = 15_000;
  const merged = await watcher.read({ fresh: true });
  assert.deepEqual(merged.map(({ id, body }) => [id, body]), [[1, 'c1'], [2, 'c2'], [3, 'edited'], [4, 'c4']]);
  assert.equal(server.calls.filter((call) => call === 'full').length, 1);
});

test('the thread watcher shares reads, never reads twice within a second, and caps reads per hour', async () => {
  const server = threadServer([row(1, 0)]);
  let now = 0;
  const watcher = createWatcher(server, { repo: 'r', issue: 1, clock: () => now });
  await watcher.read({ fresh: true });
  // Two waits asking together make one request.
  now = 2_000;
  await Promise.all([watcher.read({ maxAgeMs: 900 }), watcher.read({ maxAgeMs: 900 })]);
  assert.equal(server.calls.length, 2);
  now = 2_500;
  await watcher.read({ maxAgeMs: 900 });
  now = 2_800;
  await watcher.read({ maxAgeMs: 100 });
  assert.equal(server.calls.length, 2, 'reads closer than 900 ms reuse the copy');

  // A wait polling every second for an hour makes at most ~1200 + the 240 burst reads.
  for (let i = 0; i < 3600; i += 1) {
    now += 1_000;
    await watcher.read({ maxAgeMs: 900 });
  }
  assert.ok(server.calls.length <= 240 + 1200 + 2, `${server.calls.length} reads in an hour`);
  assert.ok(server.calls.length >= 1200, 'the budget is used, not starved');
});

test('the thread watcher slows down when GitHub asks it to or the budget runs low', async () => {
  const server = threadServer([row(1, 0)]);
  const since = server.listCommentsSince.bind(server);
  let rate = { remaining: 4000, pollIntervalMs: 60_000 };
  server.listCommentsSince = async (query) => ({ ...(await since(query)), rate });
  let now = 0;
  const watcher = createWatcher(server, { repo: 'r', issue: 1, clock: () => now });
  await watcher.read({ fresh: true });
  now = 1_000;
  await watcher.read({ fresh: true });
  const reads = () => server.calls.length;
  for (now = 2_000; now < 61_000; now += 1_000) await watcher.read({ maxAgeMs: 900 });
  assert.equal(reads(), 2, 'x-poll-interval: 60 holds paced reads for a minute');
  now = 62_000;
  rate = { remaining: 150 };
  await watcher.read({ maxAgeMs: 900 });
  assert.equal(reads(), 3);
  for (now = 63_000; now < 92_000; now += 1_000) await watcher.read({ maxAgeMs: 900 });
  assert.equal(reads(), 3, 'under 200 requests left: one read every 30 s');
  rate = { remaining: 0, resetAt: 500_000, now: 92_000 };
  now = 92_000;
  await watcher.read({ maxAgeMs: 900 });
  await assert.rejects(watcher.read({ fresh: true }), { status: 429 });
});

test('the thread watcher honours Retry-After and x-ratelimit-reset before reading again', async () => {
  const server = threadServer([row(1, 0)]);
  let now = 0;
  const watcher = createWatcher(server, { repo: 'r', issue: 1, clock: () => now });
  await watcher.read({ fresh: true });
  server.failNext(Object.assign(new Error('gh api request failed'), { status: 429, retryAfterMs: 120_000 }));
  now = 1_000;
  await assert.rejects(watcher.read({ fresh: true }), { status: 429 });
  now = 100_000;
  await assert.rejects(watcher.read({ fresh: true }), (error) => error.status === 429 && error.retryAfterMs === 21_000);
  assert.equal(server.calls.length, 2, 'no request while GitHub said to wait');
  now = 121_000;
  await watcher.read({ fresh: true });
  assert.equal(server.calls.length, 3);

  // A 403 without headers still waits a minute.
  server.failNext(Object.assign(new Error('gh api request failed'), { status: 403 }));
  now = 130_000;
  await assert.rejects(watcher.read({ fresh: true }), { status: 403 });
  now = 189_000;
  await assert.rejects(watcher.read({ fresh: true }), { status: 403 });
  now = 190_000;
  await watcher.read({ fresh: true });
});

test('the thread watcher falls back to a full read when a page is full or the copy is old', async () => {
  const server = threadServer([row(1, 0)]);
  let now = 0;
  const watcher = createWatcher(server, { repo: 'r', issue: 1, clock: () => now });
  await watcher.read({ fresh: true });
  for (let id = 2; id <= 101; id += 1) server.comments.push(row(id, id * 1000));
  now = 5_000;
  assert.equal((await watcher.read({ fresh: true })).length, 101);
  assert.deepEqual(server.calls.slice(-2).map((call) => call.split(':')[0]), ['since', 'full']);
  // Deleted comments leave the copy at the next periodic full read.
  server.comments.splice(1, 50);
  now = 31 * 60_000;
  assert.equal((await watcher.read({ fresh: true })).length, 51);
  assert.equal(server.calls.at(-1), 'full');
});

test('an incremental copy keeps the per-sender seq check: a replayed old reply never answers', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-fast-'));
  const room = makeKey(dataDir, 'room.pem');
  const hub = makeKey(dataDir, 'hub.pem');
  const github = createFakeGitHub();
  const transport = createHubTransport({
    dataDir, keyPath: room.pemPath, publicKeys: { 'agent-room': room.raw, 'claude-hub': hub.raw }, github,
  });
  const reply = (seq, id, text) => signHubMsg({
    v: 1, from: 'claude-hub', to: 'agent-room', thread: 565, seq, sent: stamp(), kind: 'reply', body: `room:${id}\n${text}`,
  }, hub.privateKey).fence;
  // Hub's seq 5 is older than a minute, so the incremental read never fetches it again.
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  github.comments.push({ id: 900, body: reply(5, 'earlier', 'old'), created_at: old, updated_at: old });
  await transport.send({ id: 'fresh', text: 'hi' });
  // A replay with a lower seq (e.g. pasted by anyone) is ignored; seq 6 answers.
  await github.postComment({ body: reply(4, 'fresh', 'replayed') });
  assert.equal(await transport.waitForReply({ id: 'fresh', text: 'hi' }, { timeoutMs: 0 }), undefined);
  await github.postComment({ body: reply(6, 'fresh', 'real') });
  assert.equal((await transport.waitForReply({ id: 'fresh', text: 'hi' }, { timeoutMs: 0 })).text, 'real');
  const fullReads = github.calls.filter((call) => call === 'listComments').length;
  assert.ok(fullReads >= 1);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a post checks the thread and reads the seq side by side', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-fast-'));
  const room = makeKey(dataDir, 'room.pem');
  const hub = makeKey(dataDir, 'hub.pem');
  const github = createFakeGitHub();
  const order = [];
  const pending = new Set();
  const track = (name, fn) => async (...args) => {
    pending.add(name);
    order.push(`${name}:start:${[...pending].sort().join('+')}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    try { return await fn(...args); } finally { pending.delete(name); }
  };
  github.getIssue = track('issue', github.getIssue.bind(github));
  github.listComments = track('comments', github.listComments.bind(github));
  const transport = createHubTransport({
    dataDir, keyPath: room.pemPath, publicKeys: { 'agent-room': room.raw, 'claude-hub': hub.raw }, github,
  });
  await transport.send({ id: 'p1', text: 'hi' });
  assert.ok(order.some((line) => line.endsWith('comments+issue')), order.join(' '));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a live wait notices a reply within about a second, not a minute', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-fast-'));
  const room = makeKey(dataDir, 'room.pem');
  const hub = makeKey(dataDir, 'hub.pem');
  const github = createFakeGitHub();
  let now = 0;
  let replyAt = null;
  const transport = createHubTransport({
    dataDir, keyPath: room.pemPath, publicKeys: { 'agent-room': room.raw, 'claude-hub': hub.raw }, github,
    clock: () => now,
    sleep: async (ms) => {
      if (replyAt === null && now + ms >= 12_300) {
        replyAt = 12_300;
        const { fence } = signHubMsg({
          v: 1, from: 'claude-hub', to: 'agent-room', thread: 565, seq: 1, sent: stamp(), kind: 'reply', body: 'room:q\nok',
        }, hub.privateKey);
        github.comments.push({ id: 99, body: fence, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
      }
      now += ms;
    },
  });
  const reply = await transport.waitForReply({ id: 'q', text: 'hi' });
  assert.equal(reply.text, 'ok');
  assert.ok(now - replyAt <= 1_000, `noticed ${now - replyAt} ms after the reply`);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('the pending watch paces on the age of the newest ask', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-fast-'));
  const room = makeKey(dataDir, 'room.pem');
  const hub = makeKey(dataDir, 'hub.pem');
  let now = Date.parse('2026-12-06T12:00:00Z');
  const delays = [];
  let tick;
  const agent = createHubAgent({
    dataDir, env: {}, keyPath: room.pemPath, publicKeys: { 'agent-room': room.raw, 'claude-hub': hub.raw },
    github: createFakeGitHub(), replyTimeoutMs: 0, log: () => {}, clock: () => now,
    pollSleep: (ms) => { delays.push(ms); return new Promise((resolve) => { tick = () => { now += ms; resolve(); }; }); },
    deliverReply: (value) => value,
  });
  t.after(() => {
    closeHubAgent(dataDir);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await agent.reply({ chat: { id: 'c1' }, text: 'hi', dataDir });
  while (now < Date.parse('2026-12-06T12:11:00Z')) {
    const seen = delays.length;
    tick();
    for (let i = 0; i < 50 && delays.length === seen; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(delays[0], 1_000);
  assert.ok(delays.includes(2_000) && delays.includes(3_000));
  assert.ok(delays.every((ms, i) => i === 0 || ms >= delays[i - 1] || ms >= 250), 'never a tight loop');
  assert.ok(delays.every((ms) => ms >= 250));
});

test('the gh client reads comments since a time as a conditional request', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-gh-test-'));
  const oldPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh
set -eu
case "$*" in
  *"If-None-Match: W/\\"e1\\""*"since=2026-12-06T12%3A00%3A00Z"*)
    printf 'HTTP/2.0 304 Not Modified\\r\\nX-Ratelimit-Remaining: 4999\\r\\n\\r\\n'
    printf '%s\\n' 'gh: HTTP 304' >&2
    exit 1 ;;
  *"comments?per_page=100&since=2026-12-06T12%3A00%3A00Z")
    printf 'HTTP/2.0 200 OK\\r\\nEtag: W/"e1"\\r\\nX-Ratelimit-Remaining: 4999\\r\\n\\r\\n[{"id":1}]' ;;
  *)
    printf 'HTTP/2.0 429 Too Many Requests\\r\\nRetry-After: 30\\r\\n\\r\\n{}'
    printf '%s\\n' 'gh: rate (HTTP 429)' >&2
    exit 1 ;;
esac
`, { mode: 0o700 });
  process.env.PATH = dir;
  const client = createGhClient();
  const query = { repo: 'fixture/room', issue: 7, since: '2026-12-06T12:00:00Z' };
  const first = await client.listCommentsSince(query);
  assert.deepEqual([first.status, first.etag, first.comments, first.rate.remaining], [200, 'W/"e1"', [{ id: 1 }], 4999]);
  const second = await client.listCommentsSince({ ...query, etag: 'W/"e1"' });
  assert.deepEqual([second.status, second.notModified, second.comments], [304, true, []]);
  await assert.rejects(client.listCommentsSince({ ...query, since: 'other' }), { status: 429, retryAfterMs: 30_000 });
});
