import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { loadRegistry } from '../src/agents/registry.js';
import { resolveVoice } from '../src/api/lane12-voice.js';
import { createServer, HOST } from '../src/server.js';
import { createPhone } from '../src/ui/lane12-call.js';
import { createVad, wavBlob } from '../src/ui/lane12-vad.js';
import { browserDictation } from '../src/ui/lane12-voice.js';

async function start(t, { fail, env, uploadTimeoutMs, run, useDefaultModel, reader = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'room-voice-test-'));
  const tempRoot = path.join(dir, 'tmp');
  const bin = path.join(dir, 'bin');
  await Promise.all([mkdir(tempRoot), mkdir(bin)]);
  const calls = [];
  const executables = Object.fromEntries(['ffmpeg', 'whisper', 'model'].map((file) => [file, path.join(bin, file)]));
  await Promise.all(Object.values(executables).map((file) => writeFile(file, '', { mode: 0o700 })));
  if (reader) await writeFile(path.join(bin, 'read-aloud'), '', { mode: 0o700 });
  const registry = loadRegistry({ dataDir: dir });
  const server = createServer({
    dataDir: dir, registry,
    voiceOptions: {
      env: { PATH: bin, WHISPER_BIN: executables.whisper, WHISPER_MODEL: useDefaultModel ? undefined : executables.model, ...env },
      defaultModelPaths: useDefaultModel ? [executables.model] : undefined,
      readerBin: path.join(bin, 'read-aloud'),
      tempRoot, uploadTimeoutMs,
      async run(file, args, options) {
        const name = path.basename(file);
        calls.push({ name, args, options });
        if (run) return run(name, args, options);
        if (name === fail) throw Object.assign(new Error('internal executable path'), { code: 'ENOENT' });
        if (name === 'ffmpeg') {
          assert.equal(await readFile(args[args.indexOf('-i') + 1], 'utf8'), 'audio bytes');
          await writeFile(args.at(-1), 'converted wave');
        } else if (name === 'whisper') {
          assert.equal(await readFile(args[args.indexOf('-f') + 1], 'utf8'), 'converted wave');
          await writeFile(args.at(-1) + '.txt', ' Status check for Scout.\n');
        } else if (name !== 'read-aloud') {
          throw new Error(`unexpected ${name}`);
        }
      },
    },
  });
  server.listen(0, HOST);
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const port = server.address().port;
  const base = `http://${HOST}:${port}`;
  function call(endpoint, options) { return fetch(`${base}/api/voice/${endpoint}`, options); }
  function audio(body, headers = {}) {
    return call('transcribe', { method: 'POST', headers: { 'content-type': 'audio/webm;codecs=opus', ...headers }, body });
  }
  return { base, port, call, audio, calls, executables, tempRoot };
}

test('Whisper decodes audio, uses bounded execFile argument arrays, and removes the request workspace', async (t) => {
  const room = await start(t);
  assert.deepEqual(await (await room.call('status')).json(), { dictation: 'whisper' });
  const result = await room.audio('audio bytes', { origin: room.base, 'sec-fetch-site': 'same-origin' });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { text: 'Status check for Scout.' });
  assert.match(result.headers.get('cache-control'), /no-store/);
  assert.deepEqual(room.calls.map(({ name }) => name), ['ffmpeg', 'whisper']);
  const [decode, recognize] = room.calls;
  assert.equal(decode.args[decode.args.indexOf('-protocol_whitelist') + 1], 'file');
  assert.equal(decode.args[decode.args.indexOf('-t') + 1], '30');
  assert.equal(decode.args[decode.args.indexOf('-ar') + 1], '16000');
  assert.deepEqual(recognize.args.slice(0, 2), ['-m', room.executables.model]);
  assert.equal(recognize.args[recognize.args.indexOf('-f') + 1], decode.args.at(-1));
  assert.ok(room.calls.every(({ args, options }) =>
    Array.isArray(args) && !options.shell && options.timeout > 0 && options.signal instanceof AbortSignal));
  assert.deepEqual(await readdir(room.tempRoot), []);
});

test('four seats speak the names written for them, and Dot stays on af_heart', async (t) => {
  const room = await start(t, { reader: true });
  const text = '--stop [[slnc 9000]] $()';
  const seats = [
    ['architect', 'Rishi'],
    ['scout', 'Moira'],
    ['steward', 'Karen'],
    ['eggbot', 'Tessa'],
    ['gpt', 'af_heart'],
    ['claude', 'af_heart'],
    ['grok', 'af_heart'],
  ];
  for (const [agent] of seats) {
    const response = await room.call('speak', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent, text }),
    });
    assert.equal(response.status, 204, agent);
    assert.equal(response.headers.get('content-type'), null, agent);
    assert.equal(await response.text(), '', agent);
  }
  assert.deepEqual(room.calls.map(({ name, args }) => [name, args]), seats.map(([, voice]) => ['read-aloud', ['--voice', voice]]));
  for (const spoken of room.calls) {
    assert.equal(spoken.options.input, text);
    assert.equal(spoken.options.shell, undefined);
    assert.ok(spoken.options.timeout > 0);
    assert.ok(spoken.options.signal instanceof AbortSignal);
    assert.ok(!spoken.args.includes('say'));
    assert.ok(!spoken.args.includes('Samantha'));
    assert.ok(!spoken.args.includes(text));
  }
  assert.deepEqual(await readdir(room.tempRoot), []);
  assert.equal(resolveVoice('claude'), 'Alex');
  assert.equal(resolveVoice('gpt'), 'Samantha');
  assert.equal(resolveVoice('architect'), 'Rishi');
  assert.equal(resolveVoice('scout'), 'Moira');
  assert.equal(resolveVoice('steward'), 'Karen');
  assert.equal(resolveVoice('eggbot'), 'Tessa');
  assert.equal(resolveVoice('added-agent'), 'Samantha');
  assert.equal(resolveVoice('constructor'), 'Samantha');
});

test('a missing reader is silence and does not call say', async (t) => {
  const room = await start(t);
  const response = await room.call('speak', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'scout', text: 'The house is open.' }),
  });
  assert.equal(response.status, 204);
  assert.equal(await response.text(), '');
  assert.deepEqual(room.calls, []);
});

test('a reader that is gone when started stays silent and does not call say', async (t) => {
  const room = await start(t, {
    reader: true,
    run() { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); },
  });
  const response = await room.call('speak', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'eggbot', text: 'One line.' }),
  });
  assert.equal(response.status, 204);
  assert.deepEqual(room.calls.map(({ name }) => name), ['read-aloud']);
});

test('a reader failure does not fall back to say', async (t) => {
  const room = await start(t, {
    reader: true,
    run() { throw new Error('kokoro failed'); },
  });
  const response = await room.call('speak', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'steward', text: 'The brief is on the table.' }),
  });
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { error: 'Could not read the line aloud.' });
  assert.deepEqual(room.calls.map(({ name }) => name), ['read-aloud']);
});

test('origin, media type, body size, and upload deadline are enforced before starting the speech processes', async (t) => {
  const room = await start(t, { uploadTimeoutMs: 100 });
  assert.equal((await room.audio('audio bytes', { origin: 'http://127.0.0.1:8844' })).status, 403);
  assert.equal((await room.audio('audio bytes', { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await room.audio('audio bytes', { 'content-type': 'application/octet-stream' })).status, 415);
  assert.equal((await room.audio('')).status, 400);
  function partial(send, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request(`${room.base}/api/voice/transcribe`, {
        method: 'POST', headers: { 'content-type': 'audio/wav', ...headers },
      }, (res) => {
        res.resume();
        res.once('end', () => {
          resolve(res.statusCode);
          req.destroy();
        });
      });
      req.once('error', reject);
      send(req);
    });
  }
  assert.equal(await partial((req) => req.end('audio bytes'), { host: `evil.test:${room.port}` }), 403);
  assert.equal(await partial((req) => req.flushHeaders(), { 'content-length': 2 * 1024 * 1024 + 1 }), 413);
  assert.equal(await partial((req) => {
    req.write(Buffer.alloc(2 * 1024 * 1024), () => req.write('!'));
  }, { 'transfer-encoding': 'chunked' }), 413);
  assert.equal(await partial((req) => req.write('unfinished upload')), 408);
  assert.deepEqual(room.calls, []);
  assert.deepEqual(await readdir(room.tempRoot), []);
});

test('missing Whisper binary or model advertises the on-device browser fallback', async (t) => {
  for (const env of [{ WHISPER_BIN: '/missing-whisper' }, { WHISPER_MODEL: '/missing-model' }]) {
    const room = await start(t, { env });
    assert.deepEqual(await (await room.call('status')).json(), { dictation: 'browser' });
    const missing = await room.audio('audio bytes');
    assert.equal(missing.status, 503);
    assert.deepEqual(await missing.json(), { error: 'Local Whisper is unavailable.', fallback: 'browser' });
    assert.deepEqual(room.calls, []);
  }
});

test('a default-path model with the wrong checksum falls back to browser dictation', async (t) => {
  const room = await start(t, { useDefaultModel: true });
  await writeFile(room.executables.model, 'wrong model contents');
  assert.deepEqual(await (await room.call('status')).json(), { dictation: 'browser' });
  const response = await room.audio('audio bytes');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'Local Whisper is unavailable.', fallback: 'browser' });
  assert.deepEqual(room.calls, []);
});

test('process failure and client disconnect remove audio and release the transcription slot', async (t) => {
  const room = await start(t, { fail: 'whisper' });
  assert.equal((await room.audio('audio bytes')).status, 503);
  assert.deepEqual(await readdir(room.tempRoot), []);

  let running;
  const started = new Promise((resolve) => { running = resolve; });
  let disconnected;
  const aborted = new Promise((resolve) => { disconnected = resolve; });
  let finish;
  const finishRun = new Promise((resolve) => { finish = resolve; });
  const disconnect = await start(t, {
    run: async (_name, _args, { signal }) => {
      running();
      await once(signal, 'abort');
      disconnected();
      await finishRun;
      throw signal.reason;
    },
  });
  const signal = new AbortController();
  const request = disconnect.call('transcribe', {
    method: 'POST', headers: { 'content-type': 'audio/wav' }, body: 'audio bytes', signal: signal.signal,
  });
  await started;
  assert.equal((await disconnect.audio('audio bytes')).status, 429);
  assert.equal((await readdir(disconnect.tempRoot)).length, 1);
  signal.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await aborted;
  try {
    assert.equal((await disconnect.audio('')).status, 400, 'accept a new request while the old process winds down');
    assert.equal((await readdir(disconnect.tempRoot)).length, 1);
  } finally {
    finish();
  }
  for (let checks = 0; checks < 50 && (await readdir(disconnect.tempRoot)).length; checks++) await delay(10);
  assert.equal(disconnect.calls[0].options.signal.aborted, true);
  assert.deepEqual(await readdir(disconnect.tempRoot), []);
  assert.equal((await disconnect.audio('')).status, 400);
});

test('dictation starts Web Speech only with a verified local pack', async () => {
  const signal = new AbortController().signal;
  class Recognition {
    static async available(options) {
      assert.deepEqual(options, { langs: ['en-US'], processLocally: true });
      return 'available';
    }
    get processLocally() { return this.local; }
    set processLocally(value) { this.local = value; }
    start() {
      assert.equal(this.local, true);
      queueMicrotask(() => {
        this.onstart();
        this.onresult({ results: [[{ transcript: 'On-device speech.' }]] });
        this.onend();
      });
    }
  }
  assert.equal(await browserDictation(Recognition, signal, () => {}), 'On-device speech.');
  class PackMissing extends Recognition {
    static async available() { return 'downloadable'; }
    start() { assert.fail('recognition started without an installed local pack'); }
  }
  await assert.rejects(browserDictation(PackMissing, signal, () => {}), /on-device English pack/);
});

test('VAD interrupts at speech onset, commits turns on silence, and suppresses stale replies', async () => {
  const starts = [];
  const turns = [];
  const vad = createVad({ onSpeech: (id) => starts.push(id), onTurn: (id, frames) => turns.push({ id, frames }) });
  const loud = new Float32Array(320).fill(0.08);
  const quiet = new Float32Array(320);
  function push(frame, count) { for (let n = 0; n < count; n++) vad.push(frame); }
  push(quiet, 8);
  vad.push(loud);
  assert.deepEqual(starts, []);
  vad.push(loud);
  assert.deepEqual(starts, [1]);
  assert.equal(vad.canSpeak(1), false);
  push(quiet, 29);
  assert.deepEqual(turns, []);
  vad.push(quiet);
  assert.equal(turns[0].id, 1);
  assert.equal(vad.canSpeak(1), true);
  const wav = wavBlob(turns[0].frames, 16000);
  const buffer = Buffer.from(await wav.arrayBuffer());
  assert.equal(buffer.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buffer.readUInt32LE(24), 16000);
  assert.equal(buffer.readUInt32LE(40), wav.size - 44);
  push(loud, 2);
  assert.deepEqual(starts, [1, 2]);
  assert.equal(vad.canSpeak(1), false);
  push(loud, 998);
  assert.equal(turns[1].frames.length, 1000);
  assert.equal(vad.canSpeak(2), true);
  vad.close();
  push(loud, 2);
  assert.deepEqual(starts, [1, 2]);
  assert.equal(vad.canSpeak(2), false);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

// Drives the real call loop: frames go through the mic worklet port into the VAD, so turn ids are real.
async function phoneCall(t, { threadId, transcribe, createChat }) {
  class El {
    constructor() { this.children = []; this.textContent = ''; this.hidden = false; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren() { this.children = []; }
    addEventListener() {}
  }
  const parts = { h2: new El(), '[role="status"]': new El(), '[role="log"]': new El(), a: new El(), button: new El() };
  const dialog = { open: false, querySelector: (selector) => parts[selector], addEventListener() {}, showModal() { this.open = true; }, close() { this.open = false; } };
  let port;
  globalThis.document = { createElement: () => new El() };
  globalThis.AudioContext = class {
    sampleRate = 16000;
    state = 'running';
    audioWorklet = { addModule: async () => {} };
    async resume() {}
    async close() { this.state = 'closed'; }
    createMediaStreamSource() { return { connect: (node) => node }; }
  };
  globalThis.AudioWorkletNode = class {
    constructor() { port = this.port = { close() {} }; }
    connect() {}
    disconnect() {}
  };
  t.after(() => { delete globalThis.document; delete globalThis.AudioContext; delete globalThis.AudioWorkletNode; });
  const posted = [];
  const phone = createPhone({
    dialog,
    player: { stop: () => false, unlock: async () => {}, play: async () => {} },
    microphone: async () => ({ getTracks: () => [], getAudioTracks: () => [] }),
    voiceMode: async () => 'whisper',
    transcribe, createChat,
    streamMessage: async (id, text, onEvent) => {
      posted.push({ id, text });
      onEvent({ type: 'done', message: { text: '' } });
    },
  });
  await phone.start({ id: 'scout', name: 'Scout' }, threadId);
  t.after(() => phone.close());
  const loud = new Float32Array(320).fill(0.08);
  const quiet = new Float32Array(320);
  const push = (frame, count) => { for (let n = 0; n < count; n++) port.onmessage({ data: frame }); };
  const shown = () => parts['[role="log"]'].children.map((row) => row.children.map((node) => node.textContent).join(': '));
  return { onset: () => push(loud, 2), silence: () => push(quiet, 30), posted, shown };
}

test('a correction spoken during transcription drops the superseded turn and posts promptly', async (t) => {
  const held = deferred();
  const signals = [];
  const texts = [held.promise, Promise.resolve('Make it Thursday.')];
  const call = await phoneCall(t, {
    threadId: 'thread-1',
    // Ignores the abort on purpose: the id check alone must keep the stale text out.
    transcribe: async (_audio, signal) => { signals.push(signal); return texts.shift(); },
    createChat: async () => assert.fail('the call already has a chat'),
  });
  call.onset();
  call.silence();
  await delay(0);
  assert.equal(signals.length, 1);
  call.onset();
  assert.equal(signals[0].aborted, true, 'a fetch-backed transcription stops at once instead of holding the correction');
  call.silence();
  held.resolve('Meet on Wednesday.');
  await delay(10);
  assert.deepEqual(call.posted, [{ id: 'thread-1', text: 'Make it Thursday.' }]);
  assert.deepEqual(call.shown(), ['You: Make it Thursday.']);
});

test('a correction spoken while the call creates its chat drops the superseded turn and reuses the chat', async (t) => {
  const created = deferred();
  let creates = 0;
  const texts = ['Meet on Wednesday.', 'Make it Thursday.'];
  const call = await phoneCall(t, {
    transcribe: async () => texts.shift(),
    createChat: (_agent, signal) => { creates++; assert.equal(signal.aborted, false); return created.promise; },
  });
  call.onset();
  call.silence();
  await delay(0);
  assert.equal(creates, 1);
  call.onset();
  call.silence();
  created.resolve({ id: 'thread-new' });
  await delay(10);
  assert.equal(creates, 1);
  assert.deepEqual(call.posted, [{ id: 'thread-new', text: 'Make it Thursday.' }]);
  assert.deepEqual(call.shown(), ['You: Make it Thursday.']);
});
