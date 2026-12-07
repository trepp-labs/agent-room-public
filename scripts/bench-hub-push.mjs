#!/usr/bin/env node
// Reply-noticed latency for hub-ask #565: push wake vs the old 60 s-and-up poll and today's fast poll.
// Push is measured for real: a signed reply lands in a fake GitHub, one authenticated wake
// goes over loopback HTTP to the room's route, and the clock stops when the live watch has
// re-read and verified it. Poll is simulated on the room's real backoff schedule, because
// waiting minutes per sample proves nothing more. Nothing here calls GitHub.
//   node scripts/bench-hub-push.mjs [--runs 30] [--read-ms 700]
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { hubPollDelay, nextHubDelay } from '../src/transports/backoff.js';
import { createFakeGitHub } from '../src/transports/github.js';
import { signHubMsg } from '../src/transports/hub-msg.js';
import { createHubTransport } from '../src/transports/hub.js';
import { HOST } from '../src/server.js';
import { createHubWakeRoute, createNudge, createWakeGate, sendHubWake, WAKE_PATH } from '../src/transports/hub-push.js';

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
const RUNS = arg('runs', 30);
// Measured from this sandbox on 2026-12-06: the full paginated read of #565 (144 comments, 2 pages) took 685-844 ms.
const READ_MS = arg('read-ms', 700);

const pct = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};
const fmt = (ms) => (ms >= 10_000 ? `${(ms / 1000).toFixed(0)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(1)} ms`);
const summary = (values) => ({ mean: values.reduce((a, b) => a + b, 0) / values.length, p50: pct(values, 50), p95: pct(values, 95) });

function key(dir, name) {
  const { privateKey } = generateKeyPairSync('ed25519');
  const pemPath = path.join(dir, name);
  fs.writeFileSync(pemPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  return { pemPath, privateKey, raw: Buffer.from(privateKey.export({ format: 'jwk' }).x, 'base64url').toString('base64') };
}

async function pushRun(readMs) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-hub-push-'));
  const room = key(dataDir, 'room.pem');
  const hub = key(dataDir, 'hub.pem');
  const github = createFakeGitHub();
  const list = github.listComments.bind(github);
  github.listComments = async (input) => {
    const out = await list(input);
    if (readMs) await new Promise((resolve) => setTimeout(resolve, readMs));
    return out;
  };
  const nudge = createNudge();
  const token = 't'.repeat(43);
  const route = createHubWakeRoute({ dataDir, env: { AGENT_ROOM_HUB_WAKE_TOKEN: token }, gate: createWakeGate({ nudge }) });
  const send = (res, code, data) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  const server = http.createServer((req, res) => route.handle(req, res, send));
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const transport = createHubTransport({
    dataDir, keyPath: room.pemPath, publicKeys: { 'agent-room': room.raw, 'claude-hub': hub.raw }, github, nudge, log: () => {},
  });
  try {
    const found = transport.waitForReply({ id: 'b1', text: 'bench' }, { timeoutMs: 180_000 });
    while (!nudge.sleeping) await new Promise((resolve) => setTimeout(resolve, 2));
    const created = new Date().toISOString();
    const { fence } = signHubMsg({
      v: 1, from: 'claude-hub', to: 'agent-room', thread: 565, seq: 1,
      sent: created.replace('Z', '+00:00'), kind: 'reply', body: 'room:b1\nok',
    }, hub.privateKey);
    github.comments.push({ body: fence, created_at: created, updated_at: created });
    const start = performance.now();
    await sendHubWake({ url: `http://127.0.0.1:${server.address().port}${WAKE_PATH}`, token });
    const reply = await found;
    if (reply?.text !== 'ok') throw new Error('push run did not find the reply');
    return performance.now() - start;
  } finally {
    route.gate.close();
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// The old read times: the live chat wait (180 s, 60 then 120), then the pending-reply poll
// (60, 120, 240, 480, then 600 s apart). A reply is noticed at the first read that starts
// after it lands, plus one read.
function oldPollSchedule(liveMs = 180_000, horizonMs = 4 * 3_600_000) {
  const reads = [0];
  let previous = 0;
  for (let t = 0; ;) {
    previous = nextHubDelay(previous, 0);
    const step = Math.min(previous, liveMs - t);
    if (step <= 0) break;
    t += step;
    reads.push(t);
  }
  previous = 0;
  for (let t = reads.at(-1); t < horizonMs;) {
    previous = nextHubDelay(previous, 0);
    t += previous;
    reads.push(t);
  }
  return reads;
}

// Today's read times: paced by the ask's age (hubPollDelay), 1 s while it is under 3 minutes.
function fastPollSchedule(horizonMs = 4 * 3_600_000) {
  const reads = [0];
  for (let t = 0; t < horizonMs;) {
    t += hubPollDelay(t);
    reads.push(t);
  }
  return reads;
}

const SCHEDULES = { old: oldPollSchedule(), fast: fastPollSchedule() };

function pollLatency(windowMs, readMs, samples = 200_000, schedule = 'fast') {
  const reads = SCHEDULES[schedule];
  const out = [];
  for (let i = 0; i < samples; i++) {
    // Uniform reply times; the first read is the ask's own, so a reply can only follow it.
    const at = 1 + Math.random() * windowMs;
    const next = reads.find((t) => t >= at);
    out.push(next - at + readMs);
  }
  return out;
}

const pushZero = [];
const pushRead = [];
for (let i = 0; i < RUNS; i++) pushZero.push(await pushRun(0));
for (let i = 0; i < Math.min(RUNS, 10); i++) pushRead.push(await pushRun(READ_MS));
const rows = [
  ['push, room overhead (read 0 ms)', summary(pushZero)],
  [`push, with a ${READ_MS} ms #565 read`, summary(pushRead)],
  ['old poll, reply within the 3 min live wait', summary(pollLatency(180_000, READ_MS, 200_000, 'old'))],
  ['old poll, reply within 30 min of the ask', summary(pollLatency(30 * 60_000, READ_MS, 200_000, 'old'))],
  ['fast poll, reply within the 3 min live wait', summary(pollLatency(180_000, READ_MS))],
  ['fast poll, reply within 30 min of the ask', summary(pollLatency(30 * 60_000, READ_MS))],
  ['fast poll, reply within 2 h of the ask', summary(pollLatency(2 * 3_600_000, READ_MS))],
];
console.log(`hub-ask reply-noticed latency (push runs: ${RUNS} + ${pushRead.length}; poll: 200k simulated replies each)`);
for (const [name, s] of rows) console.log(`${name.padEnd(44)} mean ${fmt(s.mean).padStart(9)}  p50 ${fmt(s.p50).padStart(9)}  p95 ${fmt(s.p95).padStart(9)}`);
const ratio = (windowMs, schedule) => summary(pollLatency(windowMs, READ_MS, 200_000, schedule)).mean / summary(pushRead).mean;
console.log(`push vs old poll (mean, with the real read): ${ratio(180_000, 'old').toFixed(0)}x inside the live wait, ${ratio(30 * 60_000, 'old').toFixed(0)}x within 30 min`);
console.log(`push vs fast poll: ${ratio(180_000, 'fast').toFixed(1)}x inside the live wait, ${ratio(30 * 60_000, 'fast').toFixed(1)}x within 30 min`);
