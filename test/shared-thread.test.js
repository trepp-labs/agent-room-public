import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { findMentions } from '../src/agents/mentions.js';
import { DEAL, speakersFor } from '../src/thread/shared.js';
import { QUIET, tellLine, seatedList } from '../src/ui/shared-thread.js';
import { installDom } from './helpers.js';

process.env.ROOM_PACE_MS = '0';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NEXT = ['Claude Hub', 'Scout', 'Floor Steward', 'dr eggbot'];
const QUIET_SEATS = ['claude', 'scout', 'steward', 'eggbot'];

function dataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-shared-'));
}

async function start(dir = dataDir(), registry, options = {}) {
  const reg = registry ?? loadRegistry({ dataDir: dir });
  const server = createServer({ dataDir: dir, registry: reg, ...options });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const call = async (url, body, headers = {}) => {
    const response = await fetch(base + url, body === undefined
      ? { headers }
      : { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const raw = await response.text();
    let parsed = raw;
    try { parsed = raw ? JSON.parse(raw) : {}; } catch { /* html or sse */ }
    return { status: response.status, data: parsed, raw };
  };
  const stop = () => new Promise((resolve) => server.close(resolve));
  return { server, base, call, dir, reg, stop };
}

async function queues(call) {
  const agents = (await call('/api/agents')).data;
  const out = {};
  for (const agent of agents) {
    out[agent.id] = {
      inbox: (await call(`/api/agents/${agent.id}/inbox`)).data,
      mentions: (await call(`/api/agents/${agent.id}/mentions`)).data,
    };
  }
  return out;
}

function spoken(chat) {
  return chat.messages.filter((message) => message.role === 'agent').map((message) => message.agent);
}

test('TOP DAWG deals Dot against Architect, and everyone else stays quiet', async () => {
  const dir = dataDir();
  const registry = loadRegistry({ dataDir: dir });
  let calls = 0;
  for (const agent of registry.list()) {
    registry.setReply(agent.id, async () => {
      calls += 1;
      throw new Error(`woken ${agent.id}`);
    });
  }
  // Written-lines mode: the room writes the seats' lines and never calls a transport.
  const room = await start(dir, registry, { groupReal: false });
  const before = await queues(room.call);
  const opened = await room.call('/api/chats', { shared: true });
  assert.equal(opened.status, 201);
  assert.equal(opened.data.shared, true);
  assert.equal(opened.data.agent, null);
  assert.deepEqual(opened.data.seats, registry.list().map((agent) => agent.id));
  const again = await room.call('/api/chats', { shared: true });
  assert.equal(again.status, 200);
  assert.equal(again.data.id, opened.data.id);
  const refused = await room.call('/api/chats', { shared: true, agent: 'gpt' });
  assert.equal(refused.status, 400);

  const quiet = await room.call(`/api/chats/${opened.data.id}/messages`, { text: 'The room can sit without a pull.' });
  assert.equal(quiet.status, 200);
  assert.deepEqual(spoken(quiet.data), []);

  const pull = await room.call(`/api/chats/${opened.data.id}/messages`, { text: '@TOP DAWG who is talking?' });
  assert.equal(pull.status, 200);
  assert.deepEqual(spoken(pull.data), ['grok', 'gpt', 'architect']);
  const [deal, proof, napkin] = pull.data.messages.filter((message) => message.role === 'agent');
  assert.equal(deal.agent, 'grok');
  assert.equal(deal.text, DEAL);
  assert.match(deal.text, /I stop\./);
  assert.equal(deal.meta.toy, 'deal');
  assert.equal(deal.tell, 'One or two names, why them, then he stops.');
  for (const name of NEXT) assert.equal(deal.text.includes(name), false, name);
  assert.equal(findMentions(proof.text, registry.list()).length, 0);
  assert.equal(findMentions(napkin.text, registry.list()).length, 0);
  assert.match(proof.text, /^Proof\./);
  assert.equal(proof.meta.toy, 'proof');
  assert.equal(proof.tell, 'A thing he put on disk, then what it proved.');
  assert.match(napkin.text, /^Napkin\./);
  assert.equal(napkin.meta.toy, 'napkin');
  assert.match(napkin.text, /verdict stays blank/);
  assert.equal(napkin.tell, 'A napkin: a few lines, and one wall the shape leans on.');
  for (const id of QUIET_SEATS) assert.equal(pull.data.messages.some((message) => message.agent === id), false);
  assert.equal(calls, 0);
  assert.deepEqual(await queues(room.call), before);

  const onlyDot = await room.call(`/api/chats/${opened.data.id}/messages`, { text: '@ChatGPT Dot show me the slice' });
  assert.deepEqual(spoken(onlyDot.data).slice(-1), ['gpt']);
  assert.equal(onlyDot.data.messages.at(-1).meta.toy, 'proof');
  const onlyHub = await room.call(`/api/chats/${opened.data.id}/messages`, { text: '@Claude Hub what will be wrong?' });
  assert.equal(onlyHub.data.messages.at(-1).agent, 'claude');
  assert.equal(onlyHub.data.messages.some((message) => message.replyTo === onlyHub.data.messages.at(-2).id && message.agent === 'gpt'), false);
  assert.equal(calls, 0);
  assert.deepEqual(await queues(room.call), before);

  const home = await room.call('/api/home');
  const shared = home.data.threads.find((thread) => thread.id === opened.data.id);
  assert.equal(shared.title, 'Shared thread');
  assert.equal(shared.shared, true);
  assert.equal(shared.agent, null);
  const solo = await room.call('/api/chats', { agent: 'gpt', project: { kind: 'new', name: 'alone' } });
  assert.equal(solo.status, 201);
  const listed = await room.call('/api/chats?agent=gpt');
  assert.equal(listed.data.some((chat) => chat.id === solo.data.id), true);
  assert.equal(listed.data.some((chat) => chat.id === opened.data.id), false);
  const html = (await room.call('/')).raw;
  assert.match(html, /id="open-shared"/);
  assert.ok(html.includes(QUIET));
  await room.stop();
});

test('a solo mention still queues, and the shared thread never does', async () => {
  const room = await start();
  const solo = await room.call('/api/chats', { agent: 'claude', project: { kind: 'new', name: 'solo' } });
  await room.call(`/api/chats/${solo.data.id}/messages`, { text: '@TOP DAWG the wake is yours' });
  const grok = await room.call('/api/agents/grok/inbox');
  assert.equal(grok.data.items[0].reason, 'mention');
  const woken = await room.call('/api/agents/grok/mentions');
  assert.equal(woken.data.items.length, 1);

  const shared = await room.call('/api/chats', { shared: true });
  const before = (await room.call('/api/agents/claude/mentions')).data;
  await room.call(`/api/chats/${shared.data.id}/messages`, { text: '@Claude Hub sit this one out' });
  assert.deepEqual((await room.call('/api/agents/claude/mentions')).data, before);
  assert.equal((await room.call('/api/agents/claude/inbox')).data.items.length, 1);
  await room.stop();
});

test('the stream and a later MCP post do not wake a seat', async () => {
  const room = await start();
  const shared = await room.call('/api/chats', { shared: true });
  const clientId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const response = await fetch(`${room.base}/api/chats/${shared.data.id}/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ text: '@TOP DAWG deal the pair', clientId }),
  });
  assert.equal(response.status, 200);
  const frames = (await response.text()).split('\n\n').map((frame) => {
    const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('');
    return data ? JSON.parse(data) : null;
  }).filter(Boolean);
  const agents = frames.filter((frame) => frame.message?.role === 'agent').map((frame) => frame.message.agent);
  assert.deepEqual(agents, ['grok', 'gpt', 'architect']);
  const retry = await fetch(`${room.base}/api/chats/${shared.data.id}/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ text: '@TOP DAWG deal the pair', clientId }),
  });
  const second = (await retry.text()).split('"role":"agent"').length - 1;
  assert.equal(second, 3);
  const saved = await room.call(`/api/chats/${shared.data.id}`);
  assert.equal(saved.data.messages.filter((message) => message.role === 'agent').length, 3);

  const posted = await room.call('/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'post', arguments: { chatId: shared.data.id, text: '@Scout @Floor Steward the next chair' } },
  }, { 'x-room-agent': 'grok' });
  assert.equal(posted.status, 200);
  assert.equal(posted.data.result.structuredContent.woken, false);
  assert.deepEqual((await room.call('/api/agents/scout/mentions')).data.items, []);
  assert.deepEqual((await room.call('/api/agents/steward/inbox')).data.items, []);
  const after = await room.call(`/api/chats/${shared.data.id}`);
  assert.equal(after.data.messages.at(-1).agent, 'grok');
  assert.equal(after.data.messages.filter((message) => message.agent === 'scout').length, 0);
  await room.stop();

  const restarted = await start(room.dir);
  const kept = await restarted.call(`/api/chats/${shared.data.id}`);
  assert.equal(kept.data.messages.filter((message) => message.role === 'agent').length, 4);
  assert.equal(kept.data.seats.includes('architect'), true);
  await restarted.stop();
});

test('a named new seat answers as itself, and an unmentioned seat does not', async () => {
  const room = await start();
  await room.call('/api/agents', {
    id: 'scribe', name: 'Scribe', role: 'Writes the notes', grades: ['C'], defaultGrade: 'C', defaultEffort: 'low',
  });
  const shared = await room.call('/api/chats', { shared: true });
  assert.equal(shared.data.seats.includes('scribe'), true);
  const pull = await room.call(`/api/chats/${shared.data.id}/messages`, { text: '@Scribe a line' });
  assert.deepEqual(spoken(pull.data), ['scribe']);
  assert.match(pull.data.messages.at(-1).text, /Scribe/);
  assert.equal((await room.call('/api/agents/scribe/mentions')).data.items.length, 0);
  await room.stop();
});

test('the deal names Dot and Architect and does not name the next chair', () => {
  const agents = [
    { id: 'claude', name: 'Claude Hub' },
    { id: 'gpt', name: 'ChatGPT Dot' },
    { id: 'grok', name: 'TOP DAWG' },
    { id: 'architect', name: 'Architect' },
  ];
  assert.deepEqual(speakersFor('@TOP DAWG who is talking?', agents), ['grok', 'gpt', 'architect']);
  assert.deepEqual(speakersFor('@ChatGPT Dot only', agents), ['gpt']);
  assert.deepEqual(findMentions(DEAL, agents), ['gpt', 'architect']);
});

test('a message shows who said it, and the tell gives the seat away', (t) => {
  const dom = installDom(t);
  const article = dom.add('article');
  const line = tellLine('A thing he put on disk, then what it proved.', '#3dbe86');
  article.append(line);
  const list = seatedList(['gpt', 'architect'], (id) => ({ gpt: { name: 'ChatGPT Dot', color: '#3dbe86' }, architect: { name: 'Architect', color: '#7aa2f7' } }[id]));
  article.append(list);
  assert.equal(line.className, 'tell');
  assert.equal(line.textContent, 'A thing he put on disk, then what it proved.');
  assert.equal(line.style.color, '#3dbe86');
  assert.deepEqual([...list.children].map((item) => item.textContent), ['ChatGPT Dot', 'Architect']);
  const page = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  assert.ok(page.includes(QUIET));
});
