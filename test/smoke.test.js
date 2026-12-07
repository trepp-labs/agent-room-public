import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.js';

async function start(dataDir) {
  const server = createServer({ dataDir, grok: { env: {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (url, body) => {
    const r = await fetch(base + url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    return { status: r.status, data: url === '/' ? await r.text() : await r.json() };
  };
  return { server, call };
}

test('single-chat flow: new chat, open folder, pick agent, talk, history persists', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'));
  let { server, call } = await start(dataDir);

  assert.match((await call('/')).data, /Agent Room/);
  const ids = (await call('/api/agents')).data.map((a) => a.id);
  assert.deepEqual(ids, ['claude', 'gpt', 'grok', 'architect', 'scout', 'steward', 'eggbot']);

  const bad = await call('/api/chats', { agent: 'claude', project: { kind: 'folder', path: path.join(dataDir, 'nope') } });
  assert.equal(bad.status, 400);

  const created = await call('/api/chats', { agent: 'grok', project: { kind: 'folder', path: dataDir } });
  assert.equal(created.status, 201);
  const chat = (await call(`/api/chats/${created.data.id}/messages`, { text: 'hello' })).data;
  assert.equal(chat.messages.length, 2);
  assert.equal(chat.messages[1].agent, 'grok');
  assert.match(chat.messages[1].text, /TOP DAWG isn't connected: signing key is not configured/);

  await call('/api/chats', { agent: 'gpt', project: { kind: 'new', name: 'demo' } });

  // Restart on the same data dir: history must survive.
  server.close();
  ({ server, call } = await start(dataDir));
  const list = (await call('/api/chats')).data.filter((chat) => !chat.room);
  assert.equal(list.length, 2);
  assert.equal((await call(`/api/chats/${chat.id}`)).data.messages.length, 2);
  server.close();
});
