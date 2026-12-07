#!/usr/bin/env node
// Time to first token and to the full reply for one chat seat, today's hub path against the direct ACP seat.
//
//   node scripts/bench-direct-seat.mjs [--model-ms 2000] [--chunks 20] [--startup-ms 0] [--gh-ms 0] [--runs 5] [--json]
//
// (a) hub: the real createHubAgent reply path (signed ask on issue #565, then the reply watch: one read at once, then
//     60 s, 120 s, ...) against a fake GitHub whose Claude Hub posts a signed reply --model-ms after the ask. The clock
//     is fake: sleeps advance it, so a 60 s wait costs no real time. --gh-ms adds that much fake time per gh call
//     (0 by default, which flatters the hub path). Hub's own wake-up delay on its Mac is not modeled (also flattering).
// (b) acp: the real acp-seat transport and ACP client against test/fixtures/fake-acp-seat-agent.js, a local process
//     that answers after --model-ms of model time, its words spread over --chunks updates. Real clock.
//     cold: a chat's first turn starts the agent process. warm: later turns reuse the chat's session.
//     spare: a chat's first turn served by the seat's warm spare (started before the chat).
//     --startup-ms models the adapter's own boot (claude-agent-acp loading its SDK) before it answers initialize.
// (c) unless --no-e2e: both paths again through the room server's own stream route, as the chat UI sends.
// Nothing here calls GitHub, spawns a real agent or reads a real key.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createFakeGitHub } from '../src/transports/github.js';
import { signHubMsg, parseHubFence } from '../src/transports/hub-msg.js';
import { closeHubAgent, createHubAgent } from '../src/transports/hub.js';
import { createAcpSeat, createSeatAcpHost } from '../src/transports/acp-seat.js';
import { createServer, HOST } from '../src/server.js';
import { readChatEvents } from '../src/ui/lane11-instant.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FAKE_AGENT = path.join(ROOT, 'test', 'fixtures', 'fake-acp-seat-agent.js');

const { values } = parseArgs({ options: {
  'model-ms': { type: 'string', default: '2000' },
  chunks: { type: 'string', default: '20' },
  'startup-ms': { type: 'string', default: '0' },
  'gh-ms': { type: 'string', default: '0' },
  runs: { type: 'string', default: '5' },
  json: { type: 'boolean', default: false },
  e2e: { type: 'boolean', default: true },
} });
const M = Number(values['model-ms']);
const CHUNKS = Math.max(1, Number(values.chunks));
const STARTUP = Number(values['startup-ms']);
const GH_MS = Number(values['gh-ms']);
const RUNS = Math.max(1, Number(values.runs));

const tmp = (label) => fs.mkdtempSync(path.join(os.tmpdir(), label));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

function makeKey(dir, name) {
  const { privateKey } = generateKeyPairSync('ed25519');
  const pemPath = path.join(dir, name);
  fs.writeFileSync(pemPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const raw = Buffer.from(privateKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  return { pemPath, privateKey, raw };
}

// A fake GitHub on a fake clock whose Claude Hub posts a signed reply M ms (fake) after each ask.
function fakeHubWorld(run) {
  const dataDir = tmp('bench-hub-');
  const room = makeKey(dataDir, 'room.pem');
  const hub = makeKey(dataDir, 'hub.pem');
  const T0 = Date.parse('2026-12-06T00:00:00Z');
  const world = { dataDir, fake: 0 }; // fake ms since the run started
  const github = createFakeGitHub();
  const reveal = []; // [{ at, comment }]: Hub's replies, visible from `at`
  const charge = () => { world.fake += GH_MS; };
  const base = { getIssue: github.getIssue, listComments: github.listComments, postComment: github.postComment };
  let seq = 0;
  github.getIssue = async (input) => { charge(); return base.getIssue(input); };
  github.postComment = async (input) => {
    charge();
    const posted = await base.postComment(input);
    const ask = JSON.parse(parseHubFence(input.body).jsonText);
    if (ask.kind === 'ask') {
      const id = ask.body.split('\n')[0];
      const created = new Date().toISOString();
      const { fence } = signHubMsg({
        v: 1, from: 'claude-hub', to: 'agent-room', thread: 565, seq: ++seq,
        sent: created.replace('Z', '+00:00'), kind: 'reply', body: `${id}\n${'word '.repeat(CHUNKS).trim()}.`,
      }, hub.privateKey);
      reveal.push({ at: world.fake + M, comment: { id: 1000 + run * 10 + seq, body: fence, html_url: 'https://github.invalid/c', created_at: created, updated_at: created } });
    }
    return posted;
  };
  github.listComments = async (input) => {
    charge();
    const { comments } = await base.listComments(input);
    return { status: 200, comments: [...comments, ...reveal.filter((r) => world.fake >= r.at).map((r) => r.comment)] };
  };
  world.github = github;
  world.options = {
    keyPath: room.pemPath, publicKeys: { 'agent-room': room.raw, 'claude-hub': hub.raw }, github,
    clock: () => T0 + world.fake, sleep: async (ms) => { world.fake += ms; }, log: () => {},
  };
  return world;
}

// (a) One chat turn through today's hub reply path, on a fake clock.
async function hubTurn(run) {
  const world = fakeHubWorld(run);
  const { dataDir } = world;
  let firstAt = null;
  const agent = createHubAgent({
    dataDir, ...world.options,
    deliverReply: async ({ text }) => { firstAt ??= world.fake; return { id: 'stored', text }; },
  });
  const real = performance.now();
  const text = await agent.reply({
    chat: { id: `hub-${run}`, project: { name: 'bench' } }, text: 'chat-reply please', agent: { id: 'claude', name: 'Claude Hub' },
    dataDir, messageId: `bench-${run}`,
  });
  const realMs = performance.now() - real;
  closeHubAgent(dataDir);
  if (!/word/.test(text)) throw new Error(`hub path gave no reply: ${text}`);
  // A hub reply is one whole comment: the first token and the full reply land together.
  return { ttft: firstAt + realMs, full: world.fake + realMs, githubCalls: world.github.calls.length };
}

// (b) The direct ACP seat, real clock.
async function acpRuns() {
  const env = {
    ...process.env, FAKE_ACP_MODEL_MS: String(M), FAKE_ACP_CHUNKS: String(CHUNKS), FAKE_ACP_STARTUP_MS: String(STARTUP),
  };
  const catalog = () => [{ id: 'claude', name: 'Claude Code', command: [process.execPath, FAKE_AGENT], installed: true, install: '', note: '', auth: null, mode: 'default' }];
  const host = createSeatAcpHost({ dataDir: tmp('bench-acp-'), env, catalog });
  const rows = { cold: [], warm: [], spare: [] };

  async function timed(seat, chat, messageId) {
    const t = performance.now();
    let ttft = null;
    let text = '';
    for await (const chunk of await seat.reply({ chat, text: 'chat-reply please', agent: { id: 'claude', name: 'Claude' }, messageId })) {
      ttft ??= performance.now() - t;
      text += chunk;
    }
    if (!text.startsWith('turn ')) throw new Error(`acp seat gave no reply: ${text}`);
    return { ttft, full: performance.now() - t, text };
  }

  try {
    const plain = createAcpSeat({ seatId: 'claude', host, idleMs: 0, log: () => {} });
    for (let run = 0; run < RUNS; run++) {
      const chat = { id: `cold-${run}`, project: { name: 'bench' }, messages: [{ id: `c-${run}`, role: 'user', text: 'chat-reply please' }] };
      rows.cold.push(await timed(plain, chat, `c-${run}`));
      // Warm turns on the same chat: the session and its process stay up between turns.
      for (let turn = 1; turn <= 2; turn++) rows.warm.push(await timed(plain, chat, `c-${run}`));
    }
    await plain.close();

    const spared = createAcpSeat({ seatId: 'claude', host, idleMs: 0, spare: true, log: () => {} });
    spared.warm();
    for (let run = 0; run < RUNS; run++) {
      // Warren opens the next chat a moment after the last: the replacement spare has had time to boot.
      await new Promise((resolve) => { setTimeout(resolve, 300 + STARTUP); });
      const chat = { id: `spare-${run}`, project: { name: 'bench' }, messages: [{ id: `s-${run}`, role: 'user', text: 'chat-reply please' }] };
      rows.spare.push(await timed(spared, chat, `s-${run}`));
    }
    await spared.close();
  } finally {
    await host.close();
  }
  return rows;
}

// (c) The same turns end to end through the room: POST /api/chats/:id/stream (the UI's send, with a clientId),
// timed at the HTTP client from the request to the first `token` event and to `done`.
async function roomTurns({ hubWorld, acpEnv, turns }) {
  const saved = Object.fromEntries(['AGENT_ROOM_SEAT_TRANSPORT_claude', 'AGENT_ROOM_SEAT_ACP_SPARE', 'ROOM_BOARD_URL'].map((k) => [k, process.env[k]]));
  if (acpEnv) {
    process.env.AGENT_ROOM_SEAT_TRANSPORT_claude = 'acp';
    process.env.AGENT_ROOM_SEAT_ACP_SPARE = '1';
  } else delete process.env.AGENT_ROOM_SEAT_TRANSPORT_claude;
  process.env.ROOM_BOARD_URL = 'http://bench-board.invalid';
  const dataDir = hubWorld?.dataDir ?? tmp('bench-room-');
  const catalog = () => [{ id: 'claude', name: 'Claude Code', command: [process.execPath, FAKE_AGENT], installed: true, install: '', note: '', auth: null, mode: 'default' }];
  const server = createServer({ dataDir, ...(hubWorld ? { hub: hubWorld.options } : { acp: { catalog, env: acpEnv } }) });
  const results = [];
  try {
    await new Promise((resolve) => { server.listen(0, HOST, resolve); });
    const base = `http://${HOST}:${server.address().port}`;
    const post = (endpoint, body) => fetch(base + endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body: JSON.stringify(body),
    });
    if (acpEnv) await new Promise((resolve) => { setTimeout(resolve, 300 + STARTUP); }); // the spare boots with the room
    const created = await post('/api/chats', { agent: 'claude', project: { kind: 'new', name: 'bench' } });
    const chat = await created.json();
    if (!created.ok) throw new Error(`room refused the chat: ${created.status} ${JSON.stringify(chat)}`);
    for (let turn = 0; turn < turns; turn++) {
      const fake0 = hubWorld?.fake ?? 0;
      const t = performance.now();
      let ttft = null;
      let full = null;
      let text = '';
      const sent = await post(`/api/chats/${chat.id}/stream`, { text: 'chat-reply please', clientId: randomUUID() });
      if (!sent.ok) throw new Error(`room refused the turn: ${sent.status} ${await sent.text()}`);
      await readChatEvents(sent, (event) => {
        const now = performance.now() - t + ((hubWorld?.fake ?? 0) - fake0);
        if (event.type === 'token') ttft ??= now;
        if (event.type === 'done') { full = now; text = event.message.text; }
        if (event.type === 'error') throw new Error(event.error);
      });
      if (!/turn |word/.test(text)) throw new Error(`room gave no reply: ${text}`);
      results.push({ ttft, full });
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return results;
}

const hub = [];
for (let run = 0; run < RUNS; run++) hub.push(await hubTurn(run));
const acp = await acpRuns();
const room = { hub: [], first: [], warm: [] };
if (values.e2e) {
  for (let run = 0; run < RUNS; run++) room.hub.push(...await roomTurns({ hubWorld: fakeHubWorld(run), turns: 1 }));
  const acpEnv = { ...process.env, FAKE_ACP_MODEL_MS: String(M), FAKE_ACP_CHUNKS: String(CHUNKS), FAKE_ACP_STARTUP_MS: String(STARTUP) };
  for (let run = 0; run < RUNS; run++) {
    const [first, ...warm] = await roomTurns({ acpEnv, turns: 3 });
    room.first.push(first);
    room.warm.push(...warm);
  }
}

const row = (name, list) => ({ path: name, n: list.length, ttftMs: Math.round(median(list.map((r) => r.ttft))), fullMs: Math.round(median(list.map((r) => r.full))) });
const table = [
  row('hub #565 (today)', hub),
  row('acp cold first turn', acp.cold),
  row('acp warm later turn', acp.warm),
  row('acp first turn, warm spare', acp.spare),
  ...(values.e2e ? [
    row('room HTTP stream: hub', room.hub),
    row('room HTTP stream: acp first turn (spare)', room.first),
    row('room HTTP stream: acp warm turn', room.warm),
  ] : []),
];
const hubRow = table[0];
const result = {
  params: { modelMs: M, chunks: CHUNKS, startupMs: STARTUP, ghMsPerCall: GH_MS, runs: RUNS, node: process.version, cpus: os.cpus().length },
  rows: table.map((r) => ({ ...r, ttftSpeedup: +(hubRow.ttftMs / r.ttftMs).toFixed(1), fullSpeedup: +(hubRow.fullMs / r.fullMs).toFixed(1) })),
  hubGithubCallsPerTurn: median(hub.map((r) => r.githubCalls)),
};
if (values.json) console.log(JSON.stringify(result, null, 2));
else {
  console.log(`model ${M} ms, ${CHUNKS} chunk(s), adapter boot ${STARTUP} ms, gh ${GH_MS} ms/call, median of ${RUNS} run(s)\n`);
  console.log('| path | n | first token | full reply | vs hub (first / full) |');
  console.log('|---|---|---|---|---|');
  for (const r of result.rows) {
    console.log(`| ${r.path} | ${r.n} | ${(r.ttftMs / 1000).toFixed(2)} s | ${(r.fullMs / 1000).toFixed(2)} s | ${r.ttftSpeedup}x / ${r.fullSpeedup}x |`);
  }
  console.log(`\nhub path: ${result.hubGithubCallsPerTurn} GitHub API calls per turn; acp path: 0.`);
}
