// Regression guards for #268 (Read aloud plays Kokoro WAV, falls back to browser speech in ~4 s).
// voice-read-aloud.test.js covers the happy paths; these pin the edges a later change could break:
// Stop during a pending request, long replies split into chunks, and the first-byte timer
// applying to the first sentence only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as httpServer } from 'node:http';
import test from 'node:test';
import { createVoiceUI } from '../src/ui/lane12-voice.js';
import { speak } from '../src/voice/kokoro.js';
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

function browserSpeech(t, { hold = false } = {}) {
  const spoken = [];
  const synth = {
    cancelled: 0,
    speak(utterance) {
      spoken.push(utterance.text);
      synth.current = utterance;
      if (!hold) queueMicrotask(() => utterance.onend());
    },
    cancel() { synth.cancelled += 1; },
  };
  stubGlobal(t, 'SpeechSynthesisUtterance', class { constructor(text) { this.text = text; } });
  stubGlobal(t, 'speechSynthesis', synth);
  return { spoken, synth };
}

const fallback = () => Response.json({ error: 'Local speech is unavailable.', fallback: true }, { status: 503 });
const wav = (n = 48) => new Response(new Uint8Array(n), { headers: { 'content-type': 'audio/wav' } });
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('Stop while Kokoro is still thinking: a late 503 fallback starts no browser speech', async (t) => {
  const ui = fixture(t);
  const played = audioContext(t);
  const { spoken } = browserSpeech(t);
  let answer;
  // The fetch ignores the abort signal, the worst case: the reply still lands after Stop.
  t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => { answer = resolve; }));
  const voice = createVoiceUI(ui);
  const button = voice.speaker('dot', 'Ready for review');
  const reading = button.onclick();
  await tick();
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  await button.onclick(); // the same key again is Stop
  answer(fallback());
  await reading;
  await tick();
  assert.deepEqual(spoken, [], 'browser speech must not start after Stop');
  assert.deepEqual(played, []);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(ui.status.textContent, '');
});

test('Stop during browser speech cancels it and releases the key', async (t) => {
  const ui = fixture(t);
  audioContext(t);
  const { spoken, synth } = browserSpeech(t, { hold: true });
  t.mock.method(globalThis, 'fetch', async () => fallback());
  const voice = createVoiceUI(ui);
  const button = voice.speaker('dot', 'Ready for review');
  const reading = button.onclick();
  for (let i = 0; i < 20 && spoken.length === 0; i += 1) await tick();
  assert.deepEqual(spoken, ['Ready for review']);
  await button.onclick();
  await reading;
  assert.equal(synth.cancelled, 1);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
});

test('a long reply is read chunk by chunk, each chunk choosing Kokoro or browser speech on its own', async (t) => {
  const ui = fixture(t);
  const played = audioContext(t);
  const { spoken } = browserSpeech(t);
  const sentence = 'The review is in and the branch is ready to merge after one more pass. ';
  const text = sentence.repeat(14).trim(); // about 1000 characters: three chunks of at most 440
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    bodies.push(JSON.parse(options.body).text);
    return bodies.length === 2 ? fallback() : wav(bodies.length * 10);
  });
  const voice = createVoiceUI(ui);
  const button = voice.speaker('dot', text);
  await button.onclick();
  assert.equal(bodies.length, 3);
  for (const body of bodies) assert.ok(body.length <= 441, `chunk of ${body.length} characters`);
  assert.equal(bodies.join('').replace(/\s+/g, ' ').trim(), text.replace(/\s+/g, ' '), 'no words lost or repeated');
  assert.deepEqual(played, [{ bytes: 10 }, { bytes: 30 }]);
  assert.deepEqual(spoken, [bodies[1]]);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
});

test('an error that is not a fallback is shown, not read by browser speech', async (t) => {
  const ui = fixture(t);
  audioContext(t);
  const { spoken } = browserSpeech(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'Unknown seat.' }, { status: 400 }));
  const voice = createVoiceUI(ui);
  const button = voice.speaker('dot', 'Ready for review');
  await button.onclick();
  assert.deepEqual(spoken, []);
  assert.equal(ui.status.textContent, 'Unknown seat.');
  assert.equal(button.getAttribute('aria-pressed'), 'false');
});

// --- Kokoro timing, against a stub Kokoro on loopback ---------------------

function wave(sample) {
  const data = Buffer.from('524946462600000057415645666d74201000000001000100c05d000080bb00000200100064617461020000000000', 'hex');
  data.writeInt16LE(sample, 44);
  return data;
}

async function kokoro(t, handler) {
  let calls = 0;
  const server = httpServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    calls += 1;
    handler(calls, res);
  });
  server.listen(0, HOST);
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://${HOST}:${server.address().port}`;
}

async function collect(iterator) {
  const parts = [];
  for await (const part of iterator) parts.push(part);
  return parts;
}

test('the short first-byte timeout covers the first sentence only; a slower later sentence still plays', async (t) => {
  const firstByteMs = 600;
  const url = await kokoro(t, (call, res) => {
    const reply = () => { res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(wave(call)); };
    if (call === 1) reply();
    else setTimeout(reply, firstByteMs * 3);
  });
  const parts = await collect(speak('First sentence here. Second sentence here.', { url, firstByteMs }));
  assert.equal(parts.length, 2, 'both sentences arrived');
  assert.equal(parts[1].readInt16LE(0), 2);
});

test('the first-byte timer stops at the first audio byte, so a slow but streaming Kokoro is not cut', async (t) => {
  const firstByteMs = 600;
  const url = await kokoro(t, (_call, res) => {
    const audio = wave(7);
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.write(audio.subarray(0, 20));
    setTimeout(() => res.end(audio.subarray(20)), firstByteMs * 3);
  });
  const [part] = await collect(speak('Only one sentence.', { url, firstByteMs }));
  assert.equal(part.length, 46);
  assert.equal(part.readInt16LE(44), 7);
});

test('a first sentence slower than the first-byte timeout gives up, even when later ones would be fast', async (t) => {
  const firstByteMs = 150;
  const url = await kokoro(t, (call, res) => {
    const reply = () => { res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(wave(call)); };
    // cleared after the test, or this reply would hold the file open 3 s after its last test
    if (call === 1) { const late = setTimeout(reply, 3000); t.after(() => clearTimeout(late)); }
    else reply();
  });
  const started = Date.now();
  await assert.rejects(collect(speak('First sentence here. Second sentence here.', { url, firstByteMs })), /did not answer/);
  assert.ok(Date.now() - started < 2500, 'gave up at the first-byte timeout, before the slow reply landed');
});
