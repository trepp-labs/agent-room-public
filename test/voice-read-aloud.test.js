import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as httpServer } from 'node:http';
import test from 'node:test';
import { createVoiceUI } from '../src/ui/lane12-voice.js';
import { firstByteTimeoutMs, speak } from '../src/voice/kokoro.js';
import { installDom } from './helpers.js';

const HOST = '127.0.0.1';

function stubGlobal(t, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  });
}

function fixture(t) {
  const { add, window } = installDom(t);
  window.isSecureContext = true;
  location.hostname = HOST;
  document.createTextNode = (text) => text;
  const mic = add('button');
  add('span', null, mic).textContent = 'Dictate';
  Object.defineProperty(mic, 'lastChild', { get: () => mic.lastElementChild });
  const status = add('p');
  const controls = add('label');
  const autoRead = add('input', null, controls);
  autoRead.parentElement = controls;
  const dialog = add('dialog');
  dialog.addEventListener = () => {};
  add('button', null, dialog);
  add('a', null, dialog).addEventListener = () => {};
  const composer = add('textarea');
  composer.value = '';
  composer.dispatchEvent = t.mock.fn();
  composer.focus = t.mock.fn();
  return { mic, composer, status, autoRead, dialog };
}

function audioContext(t) {
  const played = [];
  stubGlobal(t, 'AudioContext', class {
    destination = {};
    async resume() {}
    async decodeAudioData(bytes) { return { bytes: bytes.byteLength }; }
    createBufferSource() {
      const source = {
        connect() {},
        start() { played.push(source.buffer); queueMicrotask(() => source.onended?.()); },
        stop() {},
      };
      return source;
    }
  });
  return played;
}

test('Read aloud asks for WAV and plays Kokoro audio in the page', async (t) => {
  const ui = fixture(t);
  const played = audioContext(t);
  const headers = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    headers.push(options.headers);
    return new Response(new Uint8Array(48), { headers: { 'content-type': 'audio/wav' } });
  });
  const voice = createVoiceUI(ui);
  const button = voice.speaker('dot', 'Ready for review');
  await button.onclick();
  assert.equal(headers[0].accept, 'audio/wav');
  assert.deepEqual(played, [{ bytes: 48 }]);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(ui.status.textContent, '');
});

test('Read aloud falls back to browser speech when local Kokoro is unavailable', async (t) => {
  const ui = fixture(t);
  const played = audioContext(t);
  const spoken = [];
  stubGlobal(t, 'SpeechSynthesisUtterance', class { constructor(text) { this.text = text; } });
  stubGlobal(t, 'speechSynthesis', {
    speak(utterance) { spoken.push(utterance.text); queueMicrotask(() => utterance.onend()); },
    cancel() {},
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json(
    { error: 'Local speech is unavailable.', fallback: true }, { status: 503 },
  ));
  const voice = createVoiceUI(ui);
  const button = voice.speaker('dot', 'Ready for review');
  await button.onclick();
  assert.deepEqual(spoken, ['Ready for review']);
  assert.deepEqual(played, []);
  assert.equal(ui.status.textContent, '');
});

test('Kokoro that accepts but never answers gives up after the first-byte timeout', async (t) => {
  assert.equal(firstByteTimeoutMs, 4000);
  const server = httpServer(() => {});
  server.listen(0, HOST);
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://${HOST}:${server.address().port}`;
  const started = Date.now();
  await assert.rejects(speak('Hello there.', { url, firstByteMs: 150 }).next(), /did not answer/);
  assert.ok(Date.now() - started < 2000, 'falls back well before the old 20 s deadline');
});

test('the room answers 503 fallback about 4 s after a silent Kokoro, not 20 s', async (t) => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { createServer } = await import('../src/server.js');
  const silent = httpServer(() => {});
  silent.listen(0, HOST);
  await once(silent, 'listening');
  const dataDir = await mkdtemp(path.join(tmpdir(), 'test-read-aloud-'));
  const room = createServer({
    dataDir,
    voiceOptions: { tempRoot: dataDir, env: { KOKORO_URL: `http://${HOST}:${silent.address().port}` } },
    boardClient: { async getJson() { throw new Error('Board unavailable in voice tests.'); } },
  });
  room.listen(0, HOST);
  await once(room, 'listening');
  t.after(async () => {
    for (const server of [silent, room]) { server.closeAllConnections(); server.close(); }
    await rm(dataDir, { force: true, recursive: true });
  });
  const started = Date.now();
  const response = await fetch(`http://${HOST}:${room.address().port}/api/voice/speak`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'audio/wav' },
    body: JSON.stringify({ agent: 'grok', text: 'Hello there.' }),
  });
  const elapsed = Date.now() - started;
  assert.equal(response.status, 503);
  assert.equal((await response.json()).fallback, true);
  assert.ok(elapsed >= 3500 && elapsed < 6000, `fell back after ${elapsed} ms`);
});

test('a WAV cut off mid-stream is read by browser speech instead of failing', async (t) => {
  const ui = fixture(t);
  const played = audioContext(t);
  const spoken = [];
  stubGlobal(t, 'SpeechSynthesisUtterance', class { constructor(text) { this.text = text; } });
  stubGlobal(t, 'speechSynthesis', {
    speak(utterance) { spoken.push(utterance.text); queueMicrotask(() => utterance.onend()); },
    cancel() {},
  });
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError('network error')); },
  }), { headers: { 'content-type': 'audio/wav' } }));
  const voice = createVoiceUI(ui);
  const button = voice.speaker('dot', 'First. Second.');
  await button.onclick();
  assert.deepEqual(spoken, ['First. Second.']);
  assert.deepEqual(played, []);
  assert.equal(ui.status.textContent, '');
});

test('Kokoro that sends headers but no audio also gives up at the first-byte timeout', async (t) => {
  const server = httpServer((_req, res) => { res.writeHead(200, { 'content-type': 'audio/wav' }); res.flushHeaders(); });
  server.listen(0, HOST);
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const started = Date.now();
  await assert.rejects(speak('Hello there.', { url: `http://${HOST}:${server.address().port}`, firstByteMs: 150 }).next());
  assert.ok(Date.now() - started < 2000);
});
