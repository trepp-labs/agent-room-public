#!/usr/bin/env node
// Deterministic Hub/Grok reply-latency benchmark. No network, no gh, no keys on disk
// outside a temp dir. A virtual clock drives the real createHubAgent/createGrokAgent,
// and a fake GitHub charges each request a modelled latency and byte count.
//
// For each reply arrival r (seconds after the ask comment exists) it reports how long
// after r the room hands the reply to the chat ("added delay"), plus the GitHub
// requests and response bytes the ask cost from the chat turn until that moment.
//
//   node scripts/bench-hub-latency.mjs            # table for claude and grok
//   node scripts/bench-hub-latency.mjs --json     # machine-readable
//   node scripts/bench-hub-latency.mjs --dense    # also sweep r = 1..300 s every 1.7 s
//   node scripts/bench-hub-latency.mjs --cold     # measure the first ask of a fresh process
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { signHubMsg } from '../src/transports/hub-msg.js';
import { closeHubAgent, createGrokAgent, createHubAgent } from '../src/transports/hub.js';

// Modelled from measurements on the dev machine (see docs/perf/hub-latency.md).
export const MODEL = {
  pageMs: 375, // one 100-comment page of an unfiltered list (two pages ~0.75 s)
  sinceMs: 340, // since-filtered single page, 200
  notModifiedMs: 350, // conditional read answered 304
  issueMs: 350, // GET issue
  postMs: 600, // POST comment (assumed; identical before and after)
  headerBytes: 1_200, // response headers per request
  comments: 144,
  commentBytes: 2_700, // ~388 KB / 144
};

const R_SET = [3, 5, 10, 20, 30, 45, 60, 90, 120, 180, 300];
const T0 = Date.parse('2026-12-06T12:00:00Z');

function makeKey() {
  const { privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(privateKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  return { privateKey, raw };
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const stamp = (ms) => new Date(ms).toISOString().replace('Z', '+00:00');

// Virtual time: every sleep and every fake request waits on this queue.
function createScheduler() {
  let now = T0;
  let seq = 0;
  const timers = [];
  const settle = async () => {
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  function at(time, fn) {
    const timer = { time: Math.max(time, now), seq: seq += 1, fn };
    timers.push(timer);
    return timer;
  }
  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        return;
      }
      const timer = at(now + Math.max(0, ms), resolve);
      signal?.addEventListener('abort', () => {
        const index = timers.indexOf(timer);
        if (index >= 0) timers.splice(index, 1);
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      }, { once: true });
    });
  }
  async function runUntil(done, limitMs) {
    for (;;) {
      await settle();
      if (done()) return true;
      if (!timers.length) return false;
      timers.sort((a, b) => a.time - b.time || a.seq - b.seq);
      const next = timers.shift();
      if (next.time - T0 > limitMs) return false;
      now = next.time;
      next.fn();
    }
  }
  return { clock: () => now, sleep, at, runUntil, settle };
}

function etagOf(text) {
  return `"${createHash('sha1').update(text).digest('hex')}"`;
}

// The fake answers like api.github.com: a GET sees the thread as it was halfway through
// its round trip, and resolves at the end of it.
function createBenchGitHub(sched, seedComments) {
  const comments = seedComments.map((comment) => ({ ...comment }));
  let nextId = comments.length + 1;
  const stats = { requests: 0, rated: 0, bytes: 0, log: [] };
  const hooks = { onPost: null };
  const visible = () => comments.filter((comment) => Date.parse(comment.created_at) <= sched.clock());
  const charge = (kind, bytes) => {
    stats.requests += 1;
    // GitHub does not count an authenticated 304 against the primary rate limit.
    if (!kind.endsWith('-304')) stats.rated += 1;
    stats.bytes += bytes + MODEL.headerBytes;
    stats.log.push([sched.clock() - T0, kind]);
  };
  async function roundTrip(ms, read) {
    await sched.sleep(ms / 2);
    const result = read();
    await sched.sleep(ms / 2);
    return result;
  }
  const issueBody = { number: 565, state: 'open', labels: [{ name: 'hub-ask' }], comments: 0 };
  return {
    comments,
    stats,
    hooks,
    async getIssue({ etag } = {}) {
      return roundTrip(MODEL.issueMs, () => {
        const body = JSON.stringify({ ...issueBody, comments: visible().length });
        const tag = etagOf(body);
        if (etag && etag === tag) {
          charge('issue-304', 0);
          return { notModified: true, etag, status: 304 };
        }
        charge('issue', body.length);
        return { notModified: false, etag: tag, status: 200, issue: JSON.parse(body) };
      });
    },
    async listComments() {
      // gh --paginate: one request per 100 comments, back to back.
      const pages = Math.max(1, Math.ceil(visible().length / 100));
      const snapshot = await roundTrip(MODEL.pageMs * pages, visible);
      for (let page = 0; page < pages; page += 1) {
        const slice = snapshot.slice(page * 100, page * 100 + 100);
        charge('list-page', JSON.stringify(slice).length);
      }
      return { status: 200, comments: snapshot.map((comment) => ({ ...comment })) };
    },
    async listCommentsSince({ since, etag } = {}) {
      const read = () => {
        const floor = since ? Date.parse(since) : -Infinity;
        const rows = visible().filter((comment) => Date.parse(comment.updated_at) >= floor).slice(0, 100);
        const text = JSON.stringify(rows);
        return { rows, text, tag: etagOf(text) };
      };
      // A 304 is decided at the server, so the round trip is the 304 one when nothing changed.
      const peek = read();
      const ms = etag && etag === peek.tag ? MODEL.notModifiedMs : MODEL.sinceMs;
      const { rows, text, tag } = await roundTrip(ms, read);
      if (etag && etag === tag) {
        charge('since-304', 0);
        return { notModified: true, etag, status: 304, comments: [] };
      }
      charge('since', text.length);
      return { notModified: false, etag: tag, status: 200, comments: rows.map((comment) => ({ ...comment })) };
    },
    async postComment({ body }) {
      return roundTrip(MODEL.postMs, () => {
        const created = iso(sched.clock());
        const comment = {
          id: nextId,
          body,
          html_url: `https://github.com/trepp-labs/hub/issues/565#issuecomment-${nextId}`,
          created_at: created,
          updated_at: created,
        };
        nextId += 1;
        comments.push(comment);
        charge('post', JSON.stringify(comment).length);
        hooks.onPost?.(comment, sched.clock());
        return { ...comment };
      });
    },
    inject(comment) {
      comment.id = nextId;
      comment.html_url = `https://github.com/trepp-labs/hub/issues/565#issuecomment-${nextId}`;
      nextId += 1;
      comments.push(comment);
    },
  };
}

function seedThread(keys) {
  // A busy thread: signed traffic both ways, padded to the measured comment size.
  const rows = [];
  const seqs = { 'agent-room': 0, 'claude-hub': 0, 'grok-bot': 0 };
  for (let i = 0; i < MODEL.comments; i += 1) {
    const from = ['agent-room', 'claude-hub', 'grok-bot'][i % 3];
    const to = from === 'agent-room' ? 'claude-hub' : 'agent-room';
    seqs[from] += 1;
    const created = iso(T0 - (MODEL.comments - i) * 3_600_000);
    const pad = 'x'.repeat(Math.max(0, MODEL.commentBytes - 900));
    const { fence } = signHubMsg({
      v: 1, from, to, thread: 565, seq: seqs[from], sent: stamp(Date.parse(created)),
      kind: from === 'agent-room' ? 'ask' : 'reply', body: `room:old${i}\n${pad}`,
    }, keys[from].privateKey);
    rows.push({ id: i + 1, body: fence, created_at: created, updated_at: created });
  }
  return { rows, seqs };
}

async function scenario({ kind, r, keys, seed, cold }) {
  const sched = createScheduler();
  const github = createBenchGitHub(sched, seed.rows);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-hub-'));
  const keyPath = path.join(dataDir, 'room.pem');
  fs.writeFileSync(keyPath, keys['agent-room'].privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const publicKeys = Object.fromEntries(Object.entries(keys).map(([seat, key]) => [seat, key.raw]));
  const delivered = new Map();
  const from = kind === 'grok' ? 'grok-bot' : 'claude-hub';
  const replySeq = { value: seed.seqs[from] };
  const options = {
    env: {},
    dataDir,
    keyPath,
    publicKeys,
    github,
    clock: sched.clock,
    sleep: (ms) => sched.sleep(ms),
    pollSleep: (ms, signal) => sched.sleep(ms, signal),
    log: () => {},
    deliverReply: async ({ askId, text }) => {
      if (!delivered.has(askId)) delivered.set(askId, { at: sched.clock(), text });
      return { id: askId };
    },
  };
  const agent = kind === 'grok' ? createGrokAgent(options) : createHubAgent(options);
  const agentRef = kind === 'grok' ? { id: 'scout', name: 'Scout' } : undefined;

  const replyAfter = (id, ms) => {
    github.hooks.onPost = (comment, postedAt) => {
      if (!comment.body.includes(`room:${id}`) || !comment.body.includes('"kind":"ask"')) return;
      sched.at(postedAt + ms, () => {
        replySeq.value += 1;
        const created = iso(sched.clock());
        const { fence } = signHubMsg({
          v: 1, from, to: 'agent-room', thread: 565, seq: replySeq.value,
          sent: stamp(sched.clock()), kind: 'reply', body: `room:${id}\nanswer for ${id}`,
        }, keys[from].privateKey);
        github.inject({ body: fence, created_at: created, updated_at: created });
      });
    };
  };

  const ask = async (id, ms, limitMs) => {
    replyAfter(id, ms);
    let posted = null;
    const prevHook = github.hooks.onPost;
    github.hooks.onPost = (comment, postedAt) => {
      if (posted == null && comment.body.includes(`room:${id}`)) posted = postedAt;
      prevHook(comment, postedAt);
    };
    const start = sched.clock();
    const before = { requests: github.stats.requests, rated: github.stats.rated, bytes: github.stats.bytes };
    const turn = agent.reply({ chat: { id: `chat-${id}` }, agent: agentRef, text: `question ${id}`, dataDir, messageId: id });
    turn.catch(() => {});
    const askId = `room:${id}`;
    const ok = await sched.runUntil(() => delivered.has(askId), limitMs);
    if (!ok) throw new Error(`no reply delivered for ${id} (r=${ms / 1000}s)`);
    const noticed = delivered.get(askId).at;
    return {
      postMs: posted - start,
      addedMs: noticed - (posted + ms),
      requests: github.stats.requests - before.requests,
      rated: github.stats.rated - before.rated,
      bytes: github.stats.bytes - before.bytes,
    };
  };

  try {
    if (!cold) {
      // A running room has served asks before; warm it with one quickly-answered ask.
      await ask('warmup', 2_000, 3_600_000);
      await sched.runUntil(() => false, sched.clock() - T0 + 30_000);
    }
    return await ask(`m${String(r).replace('.', '_')}`, r * 1000, sched.clock() - T0 + 7_200_000);
  } finally {
    closeHubAgent(dataDir);
    await sched.settle();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

function summarize(rows) {
  const added = rows.map((row) => row.addedMs / 1000).sort((a, b) => a - b);
  const pick = (q) => added[Math.min(added.length - 1, Math.ceil(q * added.length) - 1)];
  const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
  return {
    meanS: mean(added),
    p50S: pick(0.5),
    p90S: pick(0.9),
    maxS: added.at(-1),
    requests: mean(rows.map((row) => row.requests)),
    rated: mean(rows.map((row) => row.rated)),
    kb: mean(rows.map((row) => row.bytes)) / 1024,
    postS: mean(rows.map((row) => row.postMs)) / 1000,
  };
}

export async function runBench({ dense = false, cold = false, kinds = ['claude', 'grok'] } = {}) {
  const keys = { 'agent-room': makeKey(), 'claude-hub': makeKey(), 'grok-bot': makeKey() };
  const seed = seedThread(keys);
  const out = {};
  for (const kind of kinds) {
    const rows = [];
    for (const r of R_SET) rows.push({ r, ...(await scenario({ kind, r, keys, seed, cold })) });
    const entry = { rows, summary: summarize(rows) };
    if (dense) {
      const sweep = [];
      for (let r = 1; r <= 300; r += 1.7) sweep.push({ r, ...(await scenario({ kind, r: Math.round(r * 10) / 10, keys, seed, cold })) });
      entry.dense = summarize(sweep);
    }
    out[kind] = entry;
  }
  return out;
}

const fmt = (value, digits = 2) => Number(value).toFixed(digits);

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({ options: {
    json: { type: 'boolean', default: false },
    dense: { type: 'boolean', default: false },
    cold: { type: 'boolean', default: false },
  } });
  const result = await runBench(values);
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const [kind, { rows, summary, dense }] of Object.entries(result)) {
      console.log(`\n${kind}${values.cold ? ' (cold process)' : ' (warm process)'}`);
      console.log('r (s) | added (s) | requests (rate-counted) | KB     | post (s)');
      for (const row of rows) {
        console.log(`${String(row.r).padStart(5)} | ${fmt(row.addedMs / 1000).padStart(9)} | ${`${row.requests} (${row.rated})`.padStart(22)} | ${fmt(row.bytes / 1024, 1).padStart(6)} | ${fmt(row.postMs / 1000)}`);
      }
      const line = (label, s) => console.log(`${label}: mean ${fmt(s.meanS)} s, p50 ${fmt(s.p50S)} s, p90 ${fmt(s.p90S)} s, max ${fmt(s.maxS)} s; ${fmt(s.requests, 1)} requests (${fmt(s.rated, 1)} rate-counted), ${fmt(s.kb, 1)} KB per ask; post ${fmt(s.postS)} s`);
      line('summary', summary);
      if (dense) line('dense r=1..300', dense);
    }
  }
}
