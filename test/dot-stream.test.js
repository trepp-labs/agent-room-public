// The Codex CLI Dot streams agent text as `codex exec --json` prints it, delivers on turn.completed,
// never shows a secret that the saved reply would redact, and falls back when codex has no --json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST, createServer } from '../src/server.js';
import { createCodexEventReader } from '../src/transports/codex-events.js';
import { createRedactingStream, redactSecrets } from '../src/transports/redact.js';

process.env.ROOM_PACE_MS = '0';
const fixture = fileURLToPath(new URL('./fixtures/fake-codex-json.cjs', import.meta.url));

async function room(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-dot-stream-'));
  const env = {
    HOME: dir, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', LANG: 'C',
    AGENT_ROOM_DOT_CODEX_BIN: fixture, ...overrides,
  };
  const server = createServer({ dataDir: dir, dot: { env }, hub: { env: {} } });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const post = (url, body, headers = {}) => fetch(base + url, {
    method: 'POST', signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const chat = async () => '/api/chats/' + (await (await post('/api/chats', { agent: 'gpt', project: { kind: 'new', name: 'demo' } })).json()).id;
  const calls = () => fs.readFileSync(path.join(dir, 'json-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  // One streamed send as the UI makes it. Each event carries the ms since the POST.
  async function stream(url, text) {
    const started = Date.now();
    const response = await post(url + '/stream', { text, clientId: crypto.randomUUID() });
    assert.equal(response.status, 200);
    const events = [];
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += Buffer.from(chunk).toString();
      let end;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (data) events.push({ at: Date.now() - started, ...JSON.parse(data) });
      }
    }
    return events;
  }
  return { dir, chat, calls, stream, post };
}

test('Dot streams agent text before the turn ends, then the saved reply replaces the draft', async (t) => {
  const r = await room(t);
  const url = await r.chat();
  const events = await r.stream(url, 'stream');
  const tokens = events.filter((event) => event.type === 'token');
  const done = events.find((event) => event.type === 'done');
  assert.ok(tokens.length >= 2, 'more than one live chunk');
  assert.equal(tokens.map((event) => event.text).join(''), 'Hello there, friend. Done.');
  // The first words show while codex is still working (the fixture waits 400 ms before finishing).
  assert.ok(done.at - tokens[0].at >= 250, `first text at ${tokens[0].at} ms, done at ${done.at} ms`);
  assert.equal(done.message.text, 'Hello there, friend. Done.');
  assert.deepEqual(done.message.meta, { dotReply: { askId: events.find((event) => event.type === 'accepted').message.id } });
  assert.ok(events.some((event) => event.type === 'reply.discard'));
  assert.ok(r.calls()[0].args.includes('--json'));
  for (const flag of ['--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check']) {
    assert.ok(r.calls()[0].args.includes(flag), flag);
  }
  assert.deepEqual(r.calls()[0].args.slice(0, 3), ['--ask-for-approval', 'never', 'exec']);
  assert.equal(r.calls()[0].args[r.calls()[0].args.indexOf('--sandbox') + 1], 'read-only');
});

test('a secret split across codex events never reaches the live stream', async (t) => {
  const r = await room(t);
  const url = await r.chat();
  const events = await r.stream(url, 'secret');
  const raw = JSON.stringify(events);
  assert.doesNotMatch(raw, /ghp_x/);
  const tokens = events.filter((event) => event.type === 'token');
  assert.ok(tokens.length >= 1);
  assert.match(tokens[0].text, /^key /);
  assert.equal(events.find((event) => event.type === 'done').message.text, 'key [redacted: possible secret] and more text');
});

test('every agent message shows live; the saved reply is the last one, as codex -o writes it', async (t) => {
  const r = await room(t);
  const url = await r.chat();
  const events = await r.stream(url, 'multi');
  const live = events.filter((event) => event.type === 'token').map((event) => event.text).join('');
  assert.equal(live, 'Checking the room.\n\nFinal answer.');
  assert.equal(events.find((event) => event.type === 'done').message.text, 'Final answer.');
});

test('the reply is delivered on turn.completed without waiting for codex to exit', async (t) => {
  const r = await room(t);
  const url = await r.chat();
  const started = Date.now();
  const response = await r.post(url + '/messages', { text: 'linger' });
  const { messages } = await response.json();
  assert.ok(Date.now() - started < 2500, `took ${Date.now() - started} ms`);
  assert.equal(messages.at(-1).text, 'Quick answer.');
  const pid = Number(fs.readFileSync(path.join(r.dir, 'linger-pid'), 'utf8'));
  // Still running: the room did not wait for it, and stops it after a grace period or on shutdown.
  assert.doesNotThrow(() => process.kill(pid, 0));
});

test('a codex without --json is retried once without it and not asked again', async (t) => {
  const r = await room(t);
  const url = await r.chat();
  const first = await (await r.post(url + '/messages', { text: 'nojson' })).json();
  assert.equal(first.messages.at(-1).text, 'plain answer');
  const second = await (await r.post(url + '/messages', { text: 'nojson' })).json();
  assert.equal(second.messages.at(-1).text, 'plain answer');
  assert.deepEqual(r.calls().map((call) => call.args.includes('--json')), [true, false, false]);
});

test('AGENT_ROOM_DOT_CODEX_JSON=0 and AGENT_ROOM_DOT_CODEX_EFFORT shape the argv', async (t) => {
  const r = await room(t, { AGENT_ROOM_DOT_CODEX_JSON: '0', AGENT_ROOM_DOT_CODEX_EFFORT: 'low' });
  const url = await r.chat();
  const { messages } = await (await r.post(url + '/messages', { text: 'hello' })).json();
  assert.equal(messages.at(-1).text, 'Dot answer');
  const { args } = r.calls()[0];
  assert.equal(args.includes('--json'), false);
  assert.deepEqual(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2), ['-c', 'model_reasoning_effort="low"']);

  const other = await room(t, { AGENT_ROOM_DOT_CODEX_EFFORT: 'low"; sandbox_mode="danger-full-access' });
  await other.post(await other.chat() + '/messages', { text: 'hello' });
  assert.equal(other.calls()[0].args.includes('-c'), false);
});

test('event reader: current and legacy shapes, junk lines, and an overlong line', () => {
  const seen = [];
  let final;
  const reader = createCodexEventReader({ onText: (text) => seen.push(text), onTurnDone: (text) => { final = text; } });
  reader.write('{"type":"thread.started"}\nWARNING: not json\n{"msg":{"type":"agent_message_delta","delta":"Hel"}}\n{"msg":');
  reader.write('{"type":"agent_message_delta","delta":"lo"}}\n');
  reader.write(JSON.stringify({ msg: { type: 'agent_message', message: 'Hello!' } }) + '\n');
  reader.write('x'.repeat(1024 * 1024 + 10));
  reader.write('still the long line\n{"type":"item.started","item":{"id":"i1","type":"agent_message","text":""}}\n');
  reader.write('{"type":"item.updated","item":{"id":"i1","type":"agent_message","text":"Sec"}}\n');
  reader.write('{"type":"item.completed","item":{"id":"i1","type":"reasoning","text":"hidden"}}\n');
  reader.write('{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"Second."}}\n');
  assert.equal(final, undefined);
  reader.write('{"type":"turn.completed","usage":{}}');
  reader.end();
  assert.deepEqual(seen, ['Hel', 'lo', '!', '\n\nSec', 'ond.']);
  assert.equal(final, 'Second.');
  assert.equal(reader.done, true);
});

test('redacting stream: any split of any text shows only what redactSecrets shows for the whole', () => {
  const parts = ['ghp_' + 'a'.repeat(25), 'sk-' + 'B9'.repeat(12), 'xoxb-abc-def-ghij-k', 'sk-short', 'ghp_', '_', '-', 'A1', ' ', '\n', 'word',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----', '-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----',
    '-----BEGIN CERTIFICATE-----', 'Authorization: Bearer ', 'authorization:', 'Bearer', 'bearer\n', 'abc.DEF-123~x='];
  let seed = 7;
  const random = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let n = 0; n < 5000; n++) {
    let full = '';
    for (let i = 1 + random(10); i > 0; i--) full += parts[random(parts.length)];
    const want = redactSecrets(full);
    const s = createRedactingStream();
    let out = '';
    for (let at = 0; at < full.length;) {
      const step = 1 + random(7);
      out += s.push(full.slice(at, at + step));
      assert.ok(want.startsWith(out), JSON.stringify({ full, out }));
      at += step;
    }
    assert.equal(out + s.end(), want);
  }
});

test('redacting stream: a bearer header split before its token never shows the token', () => {
  const token = 'abcDEF123.opaque-credential';
  const want = redactSecrets(`curl -H "Authorization: Bearer ${token}" done`);
  assert.ok(!want.includes(token));
  for (const chunks of [
    ['curl -H "Authorization: Bearer ', `${token}" done`],
    ['curl -H "Authorization: ', 'Bearer ', token, '" done'],
    ['curl -H "Authorization:', ' Bea', 'rer', '\n', token, '" done'],
  ]) {
    const s = createRedactingStream();
    let out = '';
    for (const chunk of chunks) {
      out += s.push(chunk);
      assert.ok(!out.includes(token), JSON.stringify({ chunks, out }));
    }
    assert.equal(out + s.end(), want);
  }
});
