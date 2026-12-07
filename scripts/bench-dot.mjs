// ChatGPT Dot latency bench: time to first visible text and time to done, through the real room
// server and the real codex-cli transport, against a fake `codex` that is on PATH only here.
//
// The fake models one codex exec turn: process startup S, the model's first token at F, the
// final agent message just before D, and process exit at D. Real `codex exec --json` prints the
// agent message as one `item.completed` event (no text deltas); `--events delta` also makes the
// fake print legacy `agent_message_delta` events, for a codex build that streams.
//
// Usage: node scripts/bench-dot.mjs [--repo .] [--runs 3] [--events exec|delta]
//          [--startup 800] [--first 1500] [--done 4000] [--shutdown 300] [--out file.json]
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const { values } = parseArgs({ options: {
  repo: { type: 'string', default: '.' },
  runs: { type: 'string', default: '3' },
  events: { type: 'string', default: 'exec' },
  startup: { type: 'string', default: '800' },
  first: { type: 'string', default: '1500' },
  done: { type: 'string', default: '4000' },
  shutdown: { type: 'string', default: '300' },
  chats: { type: 'string', default: '4' },
  out: { type: 'string' },
} });
const runs = Number(values.runs);
const parallel = Number(values.chats);
const timing = {
  startup: Number(values.startup), first: Number(values.first),
  done: Number(values.done), shutdown: Number(values.shutdown), events: values.events,
};
assert.ok(['exec', 'delta'].includes(timing.events), '--events is exec or delta');
assert.ok(timing.startup < timing.first && timing.first < timing.done - timing.shutdown);

const FAKE = String.raw`#!/usr/bin/env node
// Fake codex for scripts/bench-dot.mjs. Timings are measured from this process's start.
const fs = require('node:fs');
const t0 = Date.now() - Math.round(process.uptime() * 1000);
const T = JSON.parse(fs.readFileSync(require('node:path').join(process.env.HOME, 'bench-timing.json'), 'utf8'));
const args = process.argv.slice(2);
const json = args.includes('--json');
const out = args[args.indexOf('-o') + 1];
const at = (ms, fn) => setTimeout(fn, Math.max(0, t0 + ms - Date.now()));
const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');
const words = ('Here is a considered answer from the fake Dot. ').repeat(12).trim().split(' ');
const text = words.join(' ');
let prompt = '';
process.stdin.setEncoding('utf8').on('data', (d) => { prompt += d; }).on('end', () => {
  if (prompt.endsWith('warmup')) {
    if (json) emit({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'ok' } });
    fs.writeFileSync(out, 'ok');
    return;
  }
  const finalAt = T.done - T.shutdown;
  at(T.startup, () => {
    if (json) emit({ type: 'thread.started', thread_id: 'bench' });
    if (json) emit({ type: 'turn.started' });
  });
  if (json && T.events === 'delta') {
    const step = (finalAt - T.first) / words.length;
    words.forEach((word, i) => at(T.first + i * step, () =>
      emit({ id: '1', msg: { type: 'agent_message_delta', delta: (i ? ' ' : '') + word } })));
  }
  at(finalAt, () => {
    if (json) emit({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text } });
    fs.writeFileSync(out, text);
    if (json) emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
  });
  at(T.done, () => process.exit(0));
});
`;

const { createServer, HOST } = await import(pathToFileURL(path.join(path.resolve(values.repo), 'src/server.js')));
assert.equal(HOST, '127.0.0.1');

function median(list) {
  const sorted = [...list].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function withRoom(run) {
  const root = mkdtempSync(path.join(process.env.BENCH_TMPDIR || os.tmpdir(), 'bench-dot-'));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'codex'), FAKE);
  chmodSync(path.join(bin, 'codex'), 0o755);
  // The fake is on PATH only for the Dot's child processes, never for this shell.
  const env = {
    HOME: root, LANG: 'C', PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
  };
  // The transport passes only a few variables to codex, so the fake reads its timings from HOME.
  writeFileSync(path.join(root, 'bench-timing.json'), JSON.stringify(timing));
  if (process.env.AGENT_ROOM_DOT_CONCURRENCY) env.AGENT_ROOM_DOT_CONCURRENCY = process.env.AGENT_ROOM_DOT_CONCURRENCY;
  const server = createServer({ dataDir: root, dot: { env }, hub: { env: {} } });
  server.listen(0, HOST);
  await once(server, 'listening');
  const base = `http://${HOST}:${server.address().port}`;
  try {
    return await run(base);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
}

async function newChat(base) {
  const response = await fetch(base + '/api/chats', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'gpt', project: { kind: 'new', name: 'bench' } }),
  });
  const url = `${base}/api/chats/${(await response.json()).id}`;
  // A little history, so prompt assembly does real work.
  for (let i = 0; i < 6; i++) {
    const warm = await fetch(url + '/messages', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `context line ${i} `.repeat(40) + 'warmup' }),
    });
    assert.equal(warm.status, 200);
    await warm.json();
  }
  return url;
}

// One streamed turn, like the UI sends it (with a clientId). Times are from the POST.
async function turn(url, text) {
  const started = performance.now();
  const response = await fetch(url + '/stream', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ text, clientId: crypto.randomUUID() }),
  });
  assert.equal(response.status, 200);
  const decoder = new TextDecoder();
  let buffer = '';
  let first;
  let done;
  let tokens = 0;
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const type = /^event: (.*)$/m.exec(block)?.[1];
      if (type === 'token') {
        tokens += 1;
        first ??= performance.now() - started;
      } else if (type === 'done') {
        done = performance.now() - started;
      } else if (type === 'error') {
        throw new Error('turn failed: ' + block);
      }
    }
  }
  assert.ok(done, 'stream ended without done');
  return { first: first ?? done, done, tokens };
}

async function scenario(chats) {
  const rows = [];
  for (let run = 0; run < runs; run++) {
    await withRoom(async (base) => {
      const urls = [];
      for (let i = 0; i < chats; i++) urls.push(await newChat(base));
      const results = await Promise.all(urls.map((url, i) => turn(url, `bench question ${run}.${i}`)));
      rows.push(...results);
    });
  }
  const firsts = rows.map((row) => row.first);
  const dones = rows.map((row) => row.done);
  return {
    chats,
    firstMedian: Math.round(median(firsts)), firstWorst: Math.round(Math.max(...firsts)),
    doneMedian: Math.round(median(dones)), doneWorst: Math.round(Math.max(...dones)),
    tokenEvents: median(rows.map((row) => row.tokens)),
  };
}

const results = [await scenario(1), await scenario(parallel)];
const report = { timing, runs, concurrency: process.env.AGENT_ROOM_DOT_CONCURRENCY ?? 'default', results };
console.log(`fake codex: startup ${timing.startup} ms, first token ${timing.first} ms, final message ${timing.done - timing.shutdown} ms, exit ${timing.done} ms, events ${timing.events}`);
console.log('chats | first text median | first text worst | done median | done worst | token events');
for (const r of results) {
  console.log(`${String(r.chats).padStart(5)} | ${String(r.firstMedian).padStart(17)} | ${String(r.firstWorst).padStart(16)} | ${String(r.doneMedian).padStart(11)} | ${String(r.doneWorst).padStart(10)} | ${r.tokenEvents}`);
}
if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 2) + '\n');
