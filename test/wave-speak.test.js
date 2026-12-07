import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  BROWSER_VOICE, chunks, createSpeak, DEFAULT_ENGINE, KOKORO_VOICES, kokoroVoice, kokoroVoiceFor, SPEAK_URL, wholeWav,
} from '../src/ui/wave/settings/speak.js';

function fakeFetch(status = 200, body = {}) {
  const calls = [];
  const fetchFn = async (url, options) => {
    calls.push({ url, ...options, body: JSON.parse(options.body) });
    return {
      ok: status < 400, status,
      json: async () => body,
      arrayBuffer: async () => new ArrayBuffer(4),
    };
  };
  return { calls, fetchFn };
}

// A fake engine whose lines finish only when the test says so, and which honors abort.
function fakeEngine(name = 'Kokoro on this Mac') {
  const lines = [];
  const engine = {
    name,
    cancelled: 0,
    speak(text, options) {
      return new Promise((resolve, reject) => {
        const line = { text, options, done: resolve };
        lines.push(line);
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    },
    cancel() { engine.cancelled += 1; },
  };
  return { engine, lines };
}

test('chunking matches lane12-voice.js Read aloud exactly', () => {
  const lane12 = readFileSync(new URL('../src/ui/lane12-voice.js', import.meta.url), 'utf8');
  const source = readFileSync(new URL('../src/ui/wave/settings/speak.js', import.meta.url), 'utf8');
  const pattern = '/[\\s\\S]{1,440}(?:\\s|$)|[\\s\\S]{1,440}/gu';
  assert.ok(lane12.includes(pattern), 'lane12 still chunks with the same pattern');
  assert.ok(source.includes(pattern));
  assert.deepEqual(chunks('a\n\n  \nb'), ['a\n\n  \nb']);
  assert.deepEqual(chunks(''), []);
});

test('a registered engine takes over, receives text, seat and voice, and unregistering restores the room voice', async () => {
  const { calls, fetchFn } = fakeFetch();
  const changes = [];
  const speak = createSpeak({ fallback: kokoroVoice(fetchFn), onChange: (name) => changes.push(name) });
  const { engine, lines } = fakeEngine();
  const off = speak.register(engine);
  assert.equal(speak.engine(), 'Kokoro on this Mac');
  const said = speak.speak('Shelf landed.', { seatId: 'scout', voice: 'af_heart' });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, 'Shelf landed.');
  assert.equal(lines[0].options.seatId, 'scout');
  assert.equal(lines[0].options.voice, 'af_heart');
  lines[0].done();
  assert.equal(await said, true);
  off();
  off();
  assert.equal(speak.engine(), DEFAULT_ENGINE);
  assert.deepEqual(changes, ['Kokoro on this Mac', DEFAULT_ENGINE]);
  assert.equal(calls.length, 0);
  assert.throws(() => speak.register({ name: 'no speak' }), TypeError);
  assert.equal(speak.register({ speak: async () => {} }) && speak.engine(), 'Registered voice');
});

test('cancel stops the line, calls the engine cancel, and resolves false', async () => {
  const speak = createSpeak({ fallback: kokoroVoice(fakeFetch().fetchFn) });
  const { engine, lines } = fakeEngine();
  speak.register(engine);
  const said = speak.speak('A long line');
  assert.equal(speak.speaking(), true);
  speak.cancel();
  assert.equal(await said, false);
  assert.equal(lines[0].options.signal.aborted, true);
  assert.equal(engine.cancelled, 1);
  assert.equal(speak.speaking(), false);
  speak.cancel();
  assert.equal(engine.cancelled, 1, 'cancel with nothing playing does nothing');
});

test('rapid A then B then stop: A is cut, B starts, stop cuts B, and a late finish from A changes nothing', async () => {
  const speak = createSpeak({ fallback: kokoroVoice(fakeFetch().fetchFn) });
  const { engine, lines } = fakeEngine();
  speak.register(engine);
  const a = speak.speak('A');
  const b = speak.speak('B');
  assert.equal(await a, false);
  assert.equal(lines[0].options.signal.aborted, true);
  assert.equal(lines[1].options.signal.aborted, false);
  lines[0].done();
  assert.equal(speak.speaking(), true, 'B is still the current line');
  speak.cancel();
  assert.equal(await b, false);
  assert.equal(engine.cancelled, 2);
});

test('unregistering the engine that is speaking cancels its line', async () => {
  const speak = createSpeak({ fallback: kokoroVoice(fakeFetch().fetchFn) });
  const { engine } = fakeEngine();
  const off = speak.register(engine);
  const said = speak.speak('line');
  off();
  assert.equal(await said, false);
  assert.equal(speak.engine(), DEFAULT_ENGINE);
});

// A page stand-in: Audio that "plays" until the test ends it, Blob URLs, and the browser voice.
function fakePage() {
  const page = { played: [], revoked: [], spoken: [], cancelled: 0, players: [] };
  page.URL = { createObjectURL: (blob) => `blob:${page.played.length}:${blob.size}`, revokeObjectURL: (url) => page.revoked.push(url) };
  page.Audio = class {
    constructor() { this.src = ''; this.paused = true; this.listeners = {}; page.players.push(this); }
    removeEventListener(type) { delete this.listeners[type]; }
    removeAttribute(name) { if (name === 'src') this.src = ''; }
    load() { page.loads = (page.loads ?? 0) + 1; }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    play() { this.paused = false; page.played.push(this.src); return Promise.resolve(); }
    pause() { this.paused = true; }
    end() { this.listeners.ended?.(); }
  };
  page.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  page.Blob = class { constructor(parts) { this.size = parts.reduce((sum, part) => sum + part.byteLength, 0); } };
  page.speechSynthesis = {
    speak(line) { page.spoken.push(line.text); queueMicrotask(() => line.onend?.()); },
    cancel() { page.cancelled += 1; },
  };
  return page;
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('the room voice asks for audio/wav, plays what comes back here, and frees the Blob URL', async () => {
  const page = fakePage();
  const calls = [];
  const fetchFn = async (url, options) => {
    calls.push(options.headers);
    return { ok: true, status: 200, headers: { get: () => 'audio/wav' }, arrayBuffer: async () => new ArrayBuffer(9600) };
  };
  const speak = createSpeak({ fallback: kokoroVoice(fetchFn, page) });
  const said = speak.speak('Shelf landed.', { seatId: 'scout' });
  await tick();
  assert.deepEqual(calls, [{ 'content-type': 'application/json', accept: 'audio/wav' }]);
  assert.equal(page.played.length, 1);
  page.players[0].end();
  assert.equal(await said, true);
  assert.deepEqual(page.revoked, [page.played[0]]);
  assert.equal(page.players[0].src, '', 'the revoked URL is dropped so the next load() fetches nothing');
});

test('a second click (cancel) stops the WAV mid-line and frees it', async () => {
  const page = fakePage();
  const fetchFn = async () => ({ ok: true, status: 200, headers: { get: () => 'audio/wav' }, arrayBuffer: async () => new ArrayBuffer(100) });
  const speak = createSpeak({ fallback: kokoroVoice(fetchFn, page) });
  const said = speak.speak('A long reply');
  await tick();
  assert.equal(page.players[0].paused, false);
  speak.cancel();
  assert.equal(await said, false);
  assert.equal(page.players[0].paused, true);
  assert.equal(page.revoked.length, 1);
});

const wav = (bytes = 9600) => ({ ok: true, status: 200, headers: { get: () => 'audio/wav' }, arrayBuffer: async () => new ArrayBuffer(bytes) });

test('the default engine asks the room (same origin) for each chunk in order, in the seat’s Kokoro voice, as audio/wav', async () => {
  const page = fakePage();
  page.Audio.prototype.play = function play() { page.played.push(this.src); queueMicrotask(() => this.end()); return Promise.resolve(); };
  const calls = [];
  const fetchFn = async (url, options) => { calls.push({ url, ...options, body: JSON.parse(options.body) }); return wav(); };
  const speak = createSpeak({ fallback: kokoroVoice(fetchFn, page), voiceFor: (seat) => ({ architect: 'af_bella', old: 'Rishi' })[seat] });
  assert.equal(SPEAK_URL, '/api/wave/settings/speak');
  assert.equal(speak.engine(), DEFAULT_ENGINE);
  assert.equal(DEFAULT_ENGINE, 'Kokoro on this Mac (browser voice when Kokoro is not running)');
  const text = `${'word '.repeat(100)}end`; // 503 characters: two chunks
  assert.equal(await speak.speak(text, { seatId: 'architect' }), true);
  assert.deepEqual(calls.map((call) => [call.url, call.method, call.headers.accept, call.headers['content-type'], call.body.agent, call.body.voice]),
    [[SPEAK_URL, 'POST', 'audio/wav', 'application/json', 'architect', 'af_bella'], [SPEAK_URL, 'POST', 'audio/wav', 'application/json', 'architect', 'af_bella']]);
  assert.equal(calls.map((call) => call.body.text).join(''), text);
  assert.equal(speak.spokenBy(), 'Kokoro af_bella');
  assert.equal(page.played.length, 2);
  // No override, or one saved before Kokoro (a macOS name), reads as af_heart.
  await speak.speak('Two.', { seatId: 'scout' });
  await speak.speak('Three.', { seatId: 'old' });
  assert.deepEqual(calls.slice(2).map((call) => call.body.voice), ['af_heart', 'af_heart']);
  assert.equal(kokoroVoiceFor('bm_george'), 'bm_george');
  assert.ok(KOKORO_VOICES.includes('af_heart') && KOKORO_VOICES.includes('af_bella'));
});

test('Kokoro refusing, not running, too slow or not sending audio: the browser reads the line, and the result says so', async () => {
  for (const fetchFn of [
    async () => ({ ok: false, status: 500, headers: { get: () => 'application/json' }, arrayBuffer: async () => new ArrayBuffer(2) }),
    async () => ({ ok: false, status: 422, headers: { get: () => 'application/json' }, arrayBuffer: async () => new ArrayBuffer(2) }),
    async () => { throw new TypeError('Failed to fetch'); },
    async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, arrayBuffer: async () => new ArrayBuffer(2) }),
    async () => wav(20),
    (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  ]) {
    const page = fakePage();
    const speak = createSpeak({ fallback: kokoroVoice(fetchFn, page, { answerMs: 20 }) });
    assert.equal(await speak.speak('Fight stopped.', { seatId: 'steward' }), true);
    assert.deepEqual(page.spoken, ['Fight stopped.']);
    assert.equal(speak.spokenBy(), BROWSER_VOICE);
  }
  const mute = { ...fakePage(), speechSynthesis: undefined };
  await assert.rejects(createSpeak({ fallback: kokoroVoice(async () => { throw new TypeError('offline'); }, mute) }).speak('x'), /this browser cannot speak/);
  const quiet = createSpeak({ fallback: kokoroVoice(async () => wav(), fakePage()) });
  assert.equal(await quiet.speak('   '), false);
  assert.equal(await quiet.speak(42), false);
  assert.equal(quiet.speaking(), false);
});

test('nothing is spoken before a person has clicked or pressed a key in the room', async () => {
  const { calls, fetchFn } = fakeFetch();
  let interacted = false;
  const speak = createSpeak({ fallback: kokoroVoice(fetchFn, fakePage()), mayPlay: () => interacted });
  assert.equal(await speak.speak('Auto-read reply'), false);
  assert.equal(calls.length, 0);
  interacted = true;
  assert.equal(await speak.speak('Auto-read reply'), true);
  assert.equal(calls.length, 1);
});

test('a download cut off midway falls back to the browser voice; one shared player is primed in the gesture', async () => {
  const page = fakePage();
  const fetchFn = async () => ({ ok: true, status: 200, headers: { get: () => 'audio/wav' }, arrayBuffer: async () => { throw new TypeError('network error'); } });
  const speak = createSpeak({ fallback: kokoroVoice(fetchFn, page) });
  const said = speak.speak('Dot stopped.');
  assert.equal(page.loads, 1, 'the player is touched before the first await, inside the click');
  assert.equal(await said, true);
  assert.deepEqual(page.spoken, ['Dot stopped.']);
  await speak.speak('Again.');
  assert.equal(page.players.length, 1, 'one player for every line');
});

test('an abort that also rejects play() frees the Blob URL once', async () => {
  const page = fakePage();
  page.Audio.prototype.play = function play() { this.paused = false; page.played.push(this.src); return new Promise((_, reject) => { this.rejectPlay = reject; }); };
  const fetchFn = async () => ({ ok: true, status: 200, headers: { get: () => 'audio/wav' }, arrayBuffer: async () => new ArrayBuffer(100) });
  const speak = createSpeak({ fallback: kokoroVoice(fetchFn, page) });
  const said = speak.speak('line');
  await tick();
  speak.cancel();
  page.players[0].rejectPlay(new Error('AbortError: play() interrupted by pause()'));
  assert.equal(await said, false);
  await tick();
  assert.equal(page.revoked.length, 1);
});

test('a streamed WAV gets its real RIFF and data sizes before it plays (docs/voice.md)', () => {
  const buffer = new ArrayBuffer(144);
  const view = new DataView(buffer);
  view.setUint32(4, 0xffffffff, true);
  view.setUint32(40, 0xffffffff, true);
  wholeWav(buffer);
  assert.deepEqual([view.getUint32(4, true), view.getUint32(40, true)], [136, 100]);
  const sized = new ArrayBuffer(144);
  new DataView(sized).setUint32(4, 999, true);
  assert.equal(new DataView(wholeWav(sized)).getUint32(4, true), 999, 'a WAV with real sizes is left alone');
});
