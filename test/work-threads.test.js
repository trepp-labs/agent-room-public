import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { renderRoomNav, unreadLabel } from '../src/ui/room-threads.js';
import { installDom } from './helpers.js';

process.env.ROOM_PACE_MS = '0';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function dataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-rooms-'));
}

async function start(dir = dataDir()) {
  const registry = loadRegistry({ dataDir: dir });
  for (const agent of registry.list()) registry.setReply(agent.id, async () => { throw new Error(`woken ${agent.id}`); });
  const server = createServer({ dataDir: dir, registry });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  const call = async (url, body) => {
    const response = await fetch(base + url, body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const raw = await response.text();
    let data = raw;
    try { data = raw ? JSON.parse(raw) : {}; } catch { /* html */ }
    return { status: response.status, data, raw };
  };
  const stop = () => new Promise((resolve) => server.close(resolve));
  return { call, dir, stop };
}

function spoken(chat) {
  return chat.messages.filter((message) => message.role === 'agent').map((message) => message.agent);
}

test('daily, build, and debate stay separate threads, with their own unread counts', async () => {
  const room = await start();
  const home = await room.call('/api/home');
  const threads = home.data.threads.filter((thread) => thread.room);
  assert.deepEqual(threads.map((thread) => thread.room), ['daily', 'build', 'debate', 'dot-architect']);
  assert.deepEqual(threads.map((thread) => thread.unread), [0, 0, 0, 0]);
  assert.equal(home.data.projects.some((project) => project.kind === 'thread'), false);

  const daily = threads.find((thread) => thread.room === 'daily');
  const build = threads.find((thread) => thread.room === 'build');
  const debate = threads.find((thread) => thread.room === 'debate');
  assert.notEqual(daily.id, build.id);
  assert.notEqual(build.id, debate.id);

  const said = await room.call(`/api/chats/${daily.id}/messages`, { text: '@ChatGPT Dot the day' });
  assert.equal(said.status, 200);
  assert.deepEqual(spoken(said.data), ['gpt']);
  assert.equal(said.data.unread, 1);
  assert.equal((await room.call(`/api/chats/${build.id}`)).data.unread, 0);
  assert.equal((await room.call(`/api/chats/${build.id}`)).data.messages.length, 0);
  assert.equal((await room.call(`/api/chats/${debate.id}`)).data.messages.length, 0);

  const quiet = await room.call(`/api/chats/${build.id}/messages`, { text: 'context only' });
  assert.equal(quiet.status, 200);
  assert.deepEqual(spoken(quiet.data), []);
  assert.equal(quiet.data.unread, 0);

  const read = await room.call(`/api/chats/${daily.id}/read`, {});
  assert.equal(read.status, 200);
  assert.equal(read.data.unread, 0);
  assert.equal((await room.call('/api/agents/gpt/inbox')).data.items.length, 0);
  assert.equal((await room.call('/api/agents/gpt/mentions')).data.items.length, 0);

  const archived = await room.call(`/api/chats/${daily.id}/archive`, {});
  assert.equal(archived.status, 400);
  assert.equal((await room.call(`/api/chats/${daily.id}`)).status, 200);

  await room.stop();
  const again = await start(room.dir);
  const kept = (await again.call('/api/home')).data.threads.filter((thread) => thread.room);
  assert.deepEqual(kept.map((thread) => thread.id), threads.map((thread) => thread.id));
  assert.equal(kept.filter((thread) => thread.room === 'daily').length, 1);
  await again.stop();
});

test('one mention-only thread holds only Dot and Architect', async () => {
  const room = await start();
  const home = await room.call('/api/home');
  const pair = home.data.threads.find((thread) => thread.room === 'dot-architect');
  assert.deepEqual(pair.seats, ['gpt', 'architect']);
  assert.equal(pair.mentionOnly, true);
  assert.equal(pair.agent, null);

  const outside = await room.call(`/api/chats/${pair.id}/messages`, { text: '@Claude Hub sit in' });
  assert.equal(outside.status, 400);
  assert.match(outside.data.error, /Dot and Architect/);
  assert.equal((await room.call(`/api/chats/${pair.id}`)).data.messages.length, 0);

  const both = await room.call(`/api/chats/${pair.id}/messages`, { text: '@ChatGPT Dot and @Architect' });
  assert.equal(both.status, 200);
  assert.deepEqual(spoken(both.data), ['gpt', 'architect']);
  assert.equal(both.data.unread, 2);
  assert.deepEqual(both.data.seats, ['gpt', 'architect']);

  const all = await room.call(`/api/chats/${pair.id}/messages`, { text: '@all the pair' });
  assert.deepEqual(spoken(all.data).slice(-2), ['gpt', 'architect']);
  assert.equal(all.data.messages.some((message) => message.agent === 'grok'), false);
  assert.equal(all.data.messages.some((message) => message.agent === 'claude'), false);

  const shared = await room.call('/api/chats', { shared: true });
  assert.equal(shared.data.shared, true);
  assert.notEqual(shared.data.id, pair.id);
  assert.equal(shared.data.seats.includes('claude'), true);
  await room.stop();
});

test('the sidebar renders the three work threads and their unread counts', (t) => {
  const dom = installDom(t);
  const nav = dom.add('nav');
  renderRoomNav(nav, [
    { id: 'room-daily', room: 'daily', title: 'Daily', unread: 0 },
    { id: 'room-build', room: 'build', title: 'Build', unread: 2 },
    { id: 'room-debate', room: 'debate', title: 'Debate', unread: 1 },
    { id: 'room-dot-architect', room: 'dot-architect', title: 'Dot and Architect', unread: 0 },
  ]);
  const rows = [...nav.children];
  assert.deepEqual(rows.map((row) => row.querySelector('strong').textContent), ['Daily', 'Build', 'Debate', 'Dot and Architect']);
  assert.deepEqual(rows.map((row) => row.querySelector('.unread').textContent), ['0 unread', '2 unread', '1 unread', '0 unread']);
  assert.equal(unreadLabel(4), '4 unread');
  const page = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  assert.match(page, /id="room-threads"/);
  assert.match(page, /<h2>Threads<\/h2>/);
});
