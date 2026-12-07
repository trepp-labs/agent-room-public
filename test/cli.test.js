import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

process.env.ROOM_PACE_MS = '0';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, 'bin', 'room');

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], { cwd: root });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-'));
  const registry = loadRegistry({ dataDir: dir });
  // A dead Board stub keeps `room search` off the network; the palette tests cover a live one.
  const board = { board: 'http://127.0.0.1:9', deck: 'http://127.0.0.1:9', status: async () => ({ ok: false, error: 'Board unreachable (test)' }) };
  const server = createServer({ dataDir: dir, registry, board });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  return { server, base, dir };
}

test('room CLI matches the HTTP API for every entrance action', async () => {
  const { server, base, dir } = await start();
  const url = ['--url', base];
  const agents = await run([...url, 'agents']);
  assert.equal(agents.code, 0);
  const httpAgents = await (await fetch(`${base}/api/agents`)).json();
  assert.deepEqual(JSON.parse(agents.out), httpAgents);

  const added = await run([...url, 'agents', 'add', '--id', 'scribe', '--name', 'Scribe', '--role', 'Writes the notes', '--grades', 'B', '--grade', 'B', '--effort', 'low', '--presence', 'online']);
  assert.equal(added.code, 0, added.err);
  const profile = await run([...url, 'profile', 'scribe']);
  assert.deepEqual(JSON.parse(profile.out), await (await fetch(`${base}/api/agents/scribe`)).json());
  assert.equal(JSON.parse(profile.out).space, '/#/agents/scribe');

  const created = await run([...url, 'new', '--agent', 'scribe', '--folder', dir]);
  assert.equal(created.code, 0, created.err);
  const chat = JSON.parse(created.out);
  const sent = await run([...url, 'send', chat.id, 'hello from the cli']);
  assert.equal(sent.code, 0, sent.err);
  const thread = await run([...url, 'thread', chat.id]);
  assert.deepEqual(JSON.parse(thread.out), await (await fetch(`${base}/api/chats/${chat.id}`)).json());
  assert.match(JSON.parse(thread.out).messages[1].text, /hello from the cli/);

  const inbox = await run([...url, 'inbox', 'scribe']);
  assert.deepEqual(JSON.parse(inbox.out), await (await fetch(`${base}/api/agents/scribe/inbox`)).json());
  const item = JSON.parse(inbox.out).items[0];
  const acked = await run([...url, 'inbox', 'ack', 'scribe', item.id]);
  assert.equal(JSON.parse(acked.out).unread, false);

  const presence = await run([...url, 'presence', 'set', 'scribe', 'asleep', '--detail', 'resting']);
  assert.equal(JSON.parse(presence.out).presence.status, 'asleep');
  assert.deepEqual(JSON.parse((await run([...url, 'grades'])).out), await (await fetch(`${base}/api/grades`)).json());
  assert.deepEqual(JSON.parse((await run([...url, 'panels'])).out).panels.map((panel) => panel.id), ['room', 'coordinator']);
  assert.deepEqual(JSON.parse((await run([...url, 'projects'])).out), await (await fetch(`${base}/api/projects`)).json());
  const found = JSON.parse((await run([...url, 'search', 'scribe'])).out);
  assert.equal(found.agents[0].id, 'scribe');
  assert.equal((await run([...url, 'home'])).code, 0);
  assert.match((await run([...url, 'prompt', 'scribe'])).out, /Room rules/);

  const remote = await run(['--url', 'http://example.com', 'agents']);
  assert.equal(remote.code, 1);
  assert.match(remote.err, /localhost/);
  await new Promise((resolve) => server.close(resolve));
});

test('bin/room parses', async () => {
  const checked = await run(['--help']);
  assert.equal(checked.code, 0);
  assert.match(checked.out, /room agents add/);
  const syntax = spawn(process.execPath, ['--check', bin]);
  const code = await new Promise((resolve) => syntax.on('close', resolve));
  assert.equal(code, 0);
});
