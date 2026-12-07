import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST, createServer } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

const EMPTY = { idea: '', outcome: '', split: '', stopped: false, word: 'stopped', passes: 0 };

async function listen(dir) {
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  await once(server.listen(0, HOST), 'listening');
  return server;
}

function close(server) {
  if (!server?.listening) return;
  const closed = once(server, 'close');
  server.close();
  return closed;
}

async function call(server, method, pathname, body) {
  const response = await fetch(`http://${HOST}:${server.address().port}${pathname}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  return { status: response.status, data };
}

function quiet(server) {
  assert.deepEqual(server.inbox && [...server.registry.list()].map((agent) => server.inbox.list(agent.id).items).flat(), []);
  for (const agent of server.registry.list()) {
    assert.deepEqual(server.mentions.list(agent.id), { agent: agent.id, open: 0, items: [] });
  }
}

test('the hearth shows the empty paper, and writing it does not wake anyone', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-paper-'));
  let server;
  t.after(async () => {
    try {
      await close(server);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  server = await listen(dir);
  const base = `http://${HOST}:${server.address().port}`;
  const html = await (await fetch(`${base}/`)).text();
  const hearth = html.slice(html.indexOf('data-room="hearth"'), html.indexOf('data-room="night-desk"'));
  assert.match(hearth, /id="hearth-paper"/);
  assert.match(hearth, /id="hearth-idea"/);
  assert.match(hearth, /id="hearth-second"/);
  assert.match(hearth, />Outcome</);
  assert.match(hearth, /id="hearth-stopped-line"[^>]*>stopped</);
  assert.match(hearth, /id="hearth-stop"/);
  assert.match(hearth, /No one is sitting\./);

  const opened = await call(server, 'GET', '/api/house');
  assert.deepEqual(opened.data.paper, EMPTY);
  const place = opened.data.brief.place;

  const idea = await call(server, 'POST', '/api/house/paper', { pass: 'idea', text: '  The fight already ended.  ' });
  assert.equal(idea.status, 200);
  assert.equal(idea.data.paper.idea, 'The fight already ended.');
  assert.equal(idea.data.paper.passes, 1);
  assert.equal(idea.data.speech, undefined);
  assert.equal(idea.data.brief.place, place);

  const named = await call(server, 'POST', '/api/house/paper', { pass: 'outcome', text: 'Ask @Architect' });
  assert.equal(named.status, 400);
  assert.match(named.data.error, /does not mention anyone/);
  assert.deepEqual((await call(server, 'GET', '/api/house')).data.paper, idea.data.paper);

  const early = await call(server, 'POST', '/api/house/paper', { pass: 'idea', text: 'A second idea.' });
  assert.equal(early.status, 409);

  const outcome = await call(server, 'POST', '/api/house/paper', { pass: 'outcome', text: 'Leave it on the hearth.' });
  assert.equal(outcome.status, 200);
  assert.equal(outcome.data.paper.outcome, 'Leave it on the hearth.');
  assert.equal(outcome.data.paper.passes, 2);
  const third = await call(server, 'POST', '/api/house/paper', { pass: 'split', text: 'And another.' });
  assert.equal(third.status, 409);
  assert.match(third.data.error, /third pass/);

  const mixed = await call(server, 'POST', '/api/house/paper', { stop: true, pass: 'split', text: 'Nope.' });
  assert.equal(mixed.status, 400);
  const stopped = await call(server, 'POST', '/api/house/paper', { stop: true });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.data.paper.stopped, true);
  assert.equal(stopped.data.paper.word, 'stopped');
  assert.equal(stopped.data.paper.idea, 'The fight already ended.');
  assert.equal(stopped.data.brief.place, place);
  assert.equal((await call(server, 'POST', '/api/house/paper', { stop: true })).status, 409);
  assert.equal((await call(server, 'GET', '/api/house/paper')).status, 405);
  const chats = (await call(server, 'GET', '/api/chats')).data;
  assert.deepEqual(chats.filter((chat) => !chat.room), []);
  assert.ok(chats.length > 0 && chats.every((chat) => chat.room && chat.count === 0));
  quiet(server);

  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8'));
  assert.equal(stored.paper.stopped, true);
  assert.equal(stored.paper.word, 'stopped');
  await close(server);
  server = await listen(dir);
  const restored = await call(server, 'GET', '/api/house');
  assert.equal(restored.data.paper.idea, 'The fight already ended.');
  assert.equal(restored.data.paper.outcome, 'Leave it on the hearth.');
  assert.equal(restored.data.paper.stopped, true);
  assert.equal(restored.data.brief.place, place);
  quiet(server);
});
