import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { createServer, HOST } from '../src/server.js';
import { speak } from '../src/voice/kokoro.js';

function wave(sample) {
  const data = Buffer.from('524946462600000057415645666d74201000000001000100c05d000080bb00000200100064617461020000000000', 'hex');
  data.writeInt16LE(sample, 44);
  return data;
}

async function listen(t, server) {
  server.listen(0, HOST);
  await once(server, 'listening');
  t.after(async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://${HOST}:${server.address().port}`;
}

async function kokoro(t, handler) {
  return listen(t, httpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    handler(req, res, JSON.parse(Buffer.concat(chunks)));
  }));
}

async function room(t, { chats, ...options } = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'test-kokoro-'));
  t.after(() => rm(dataDir, { force: true, recursive: true }));
  if (chats) await writeFile(path.join(dataDir, 'chats.json'), JSON.stringify(chats));
  const base = await listen(t, createServer({
    dataDir, voiceOptions: { tempRoot: dataDir, ...options },
    boardClient: { async getJson() { throw new Error('Board unavailable in voice tests.'); } },
  }));
  return {
    base,
    post(text, { agent = 'grok', accept = 'audio/wav', query = '', signal } = {}) {
      return fetch(`${base}/api/voice/speak${query}`, {
        method: 'POST', signal, headers: { 'content-type': 'application/json', accept },
        body: JSON.stringify({ agent, text }),
      });
    },
  };
}

function responseWave(res, sample) {
  res.writeHead(200, { 'content-type': 'audio/wav' });
  res.end(wave(sample));
}

test('Kokoro requests af_heart for a named seat and flushes the first sentence before the second response', { timeout: 4000 }, async (t) => {
  const calls = [];
  let releaseSecond;
  const second = new Promise((resolve) => { releaseSecond = resolve; });
  const url = await kokoro(t, (req, res, body) => {
    calls.push({ method: req.method, path: req.url, ...body });
    if (calls.length === 1) responseWave(res, 101);
    else releaseSecond(() => responseWave(res, 202));
  });
  const app = await room(t, { env: { KOKORO_URL: url } });
  const response = await app.post('First. Second.', { agent: 'architect' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/wav');
  assert.equal(response.headers.get('transfer-encoding'), 'chunked');
  const reader = response.body.getReader();
  const first = Buffer.from((await reader.read()).value);
  assert.equal(first.toString('ascii', 0, 4), 'RIFF');
  assert.equal(first.readInt16LE(44), 101);
  (await second)();
  assert.equal(Buffer.from((await reader.read()).value).readInt16LE(0), 202);
  assert.equal((await reader.read()).done, true);
  assert.deepEqual(calls, [
    { method: 'POST', path: '/tts', text: 'First.', voice: 'af_heart' },
    { method: 'POST', path: '/tts', text: 'Second.', voice: 'af_heart' },
  ]);
});

test('starting the next sentence requires consuming the first generated chunk', async (t) => {
  const words = [];
  const url = await kokoro(t, (_req, res, { text, voice }) => {
    words.push([text, voice]);
    responseWave(res, 1);
  });
  const chunks = speak('First. Last. 🙂', { url });
  assert.equal((await chunks.next()).value.readInt16LE(44), 1);
  assert.deepEqual(words, [['First.', 'af_heart']]);
  assert.equal((await chunks.next()).value.readInt16LE(0), 1);
  assert.deepEqual(words, [['First.', 'af_heart'], ['Last.', 'af_heart']]);
  assert.equal((await chunks.next()).done, true);
});

test('legacy callers get 204 and query opt-in returns a complete single-sentence WAV', async (t) => {
  const calls = [];
  const url = await kokoro(t, (_req, res, body) => {
    calls.push(body);
    responseWave(res, 37);
  });
  const app = await room(t, { env: { KOKORO_URL: url.replace(HOST, 'localhost') } });
  const legacy = await app.post('Quiet.', { accept: 'audio/wav;q=0, */*' });
  assert.equal(legacy.status, 204);
  assert.equal(await legacy.text(), '');
  assert.deepEqual(calls, []);
  const audio = await app.post('A\tline\x1b.', { accept: '*/*', query: '?audio=1' });
  assert.deepEqual(Buffer.from(await audio.arrayBuffer()), wave(37));
  assert.deepEqual(calls, [{ text: 'A line.', voice: 'af_heart' }]);
});

test('non-loopback origins are refused without dialing them', async () => {
  for (const url of ['http://192.0.2.1', 'http://localhost.example', 'http://127.1', 'http://user@localhost']) {
    await assert.rejects(speak('One.', { url }).next(), /loopback/);
  }
});

test('closed Kokoro port returns browser fallback without spawning a process', async (t) => {
  const closed = httpServer();
  const url = await listen(t, closed);
  await new Promise((resolve) => closed.close(resolve));
  const calls = [];
  const app = await room(t, { env: { KOKORO_URL: url }, run: (...args) => { calls.push(args); } });
  const unavailable = await app.post('One.');
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), {
    fallback: true, reason: 'Local speech is unavailable.', error: 'Local speech is unavailable.',
  });
  assert.deepEqual(calls, []);
});

test('disconnect closes the upstream socket before starting another sentence', { timeout: 4000 }, async (t) => {
  let started;
  let stopped;
  const upstreamStarted = new Promise((resolve) => { started = resolve; });
  const upstreamStopped = new Promise((resolve) => { stopped = resolve; });
  const calls = [];
  const url = await kokoro(t, (_req, res, { text }) => {
    calls.push(text);
    res.once('close', stopped);
    started();
  });
  const app = await room(t, { env: { KOKORO_URL: url } });
  const controller = new AbortController();
  const pending = app.post('First. Second.', { signal: controller.signal });
  await upstreamStarted;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await upstreamStopped;
  assert.deepEqual(calls, ['First.']);
});

test('a later synthesis error terminates the partial stream', { timeout: 4000 }, async (t) => {
  const url = await kokoro(t, (_req, res, { text }) => {
    if (text === 'First.') responseWave(res, 101);
    else res.writeHead(500).end();
  });
  const app = await room(t, { env: { KOKORO_URL: url } });
  const response = await app.post('First. Last.');
  assert.equal(response.status, 200);
  await assert.rejects(response.arrayBuffer());
});

test('speech sources contain no clipboard tool invocation', async () => {
  for (const file of ['../src/api/lane12-voice.js', '../src/voice/kokoro.js']) {
    const source = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\b(?:pbpaste|pbcopy|osascript)\b/);
  }
});

const chrome = process.env.CHROME;

test('Chrome decodes opted-in WAV and sees the Web Speech fallback signal', { skip: !chrome, timeout: 15000 }, async (t) => {
  const profile = await mkdtemp(path.join(tmpdir(), 'voice-chrome-'));
  const url = await kokoro(t, (_req, res, { text }) => {
    if (text === 'Unavailable.') res.writeHead(503).end();
    else responseWave(res, 123);
  });
  const at = '2026-12-05T22:00:00.000Z';
  const app = await room(t, { env: { KOKORO_URL: url }, chats: [{
    id: 'voice-check', agent: 'grok', project: { kind: 'new', name: 'Voice check' }, createdAt: at,
    messages: [
      { id: 'question', role: 'user', at, text: 'Is the room open?' },
      { id: 'answer', role: 'agent', agent: 'grok', at, text: 'The room is open. The house is quiet.' },
    ],
  }] });
  const browser = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--use-mock-keychain', '--password-store=basic',
    '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  await once(browser, 'spawn');
  const stopped = once(browser, 'exit');
  let tab;
  try {
    let devtools;
    for (let i = 0; i < 100 && !devtools; i++) {
      devtools = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0];
      if (!devtools) await delay(50);
    }
    assert.ok(devtools, 'Chrome started its DevTools listener');
    const targets = await fetch(`http://127.0.0.1:${devtools}/json/list`).then((res) => res.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.navigate', { url: app.base + '/#/threads/voice-check' });
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await tab.eval("document.querySelectorAll('#log .msg').length === 2")) break;
      await delay(50);
    }
    assert.equal(await tab.eval("document.querySelectorAll('#log .msg').length"), 2);
    const result = await tab.eval(`(async () => {
      const post = (text, accept) => fetch('/api/voice/speak', {
        method: 'POST', headers: { 'content-type': 'application/json', accept },
        body: JSON.stringify({ agent: 'grok', text }),
      });
      const response = await post('First. Last.', 'audio/wav');
      const bytes = await response.arrayBuffer();
      const header = new DataView(bytes);
      if (header.getUint32(4, true) === 0xffffffff) {
        header.setUint32(4, bytes.byteLength - 8, true);
        header.setUint32(40, bytes.byteLength - 44, true);
      }
      const context = new OfflineAudioContext(1, 2, 24000);
      const decoded = await context.decodeAudioData(bytes);
      const unavailable = await post('Unavailable.', 'audio/wav');
      return {
        status: response.status, type: response.headers.get('content-type'), frames: decoded.length,
        unavailable: unavailable.status, fallback: (await unavailable.json()).fallback,
        legacy: (await post('The room is open.', '*/*')).status,
      };
    })()`);
    assert.deepEqual(result, {
      status: 200, type: 'audio/wav', frames: 2, unavailable: 503, fallback: true, legacy: 204,
    });
  } finally {
    tab?.ws.close();
    browser.kill();
    await stopped;
    await rm(profile, { recursive: true, force: true });
  }
});
