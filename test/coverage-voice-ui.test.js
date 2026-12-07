import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { browserDictation, createVoiceUI } from '../src/ui/lane12-voice.js';
import { installDom } from './helpers.js';

test('Browser dictation waits to stop until recognition starts and trims its transcript', async () => {
  class Recognition {
    static async available(options) {
      assert.deepEqual(options, { langs: ['en-US'], processLocally: true });
      return 'available';
    }
    start() {
      assert.equal(this.lang, 'en-US');
      assert.equal(this.processLocally, true);
      queueMicrotask(() => this.onstart());
    }
    stop() {
      this.onresult({ results: [[{ transcript: '  ready for review  ' }]] });
      this.onend();
    }
  }
  Object.defineProperty(Recognition.prototype, 'processLocally', { value: false, writable: true });
  assert.equal(await browserDictation(Recognition, new AbortController().signal, (stop) => stop()), 'ready for review');
  await assert.rejects(browserDictation(undefined, new AbortController().signal), /installed on-device English pack/);
});

function voiceFixture(t, { local = true } = {}) {
  const { add, window } = installDom(t);
  window.isSecureContext = local;
  location.hostname = '127.0.0.1';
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

function stubGlobal(t, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  });
}

test('Voice controls are hidden outside a secure local page', (t) => {
  const fixture = voiceFixture(t, { local: false });
  const voice = createVoiceUI(fixture);
  assert.equal(fixture.mic.hidden, true);
  assert.equal(fixture.autoRead.parentElement.hidden, true);
  assert.equal(voice.speaker('dot', 'hello'), '');
  assert.equal(voice.callButton({ id: 'dot' }), '');
  assert.equal(voice.prepare(), null);
});

test('Local dictation records audio, appends text, and releases the microphone on success and fallback', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = voiceFixture(t);
  const { mic, status, composer } = fixture;
  let released = 0;
  let fallback = false;
  const requests = [];
  const stream = { getTracks: () => [{ stop: () => { released++; } }] };
  stubGlobal(t, 'navigator', {
    mediaDevices: { getUserMedia: async () => stream },
  });
  stubGlobal(t, 'MediaRecorder', class extends EventTarget {
    mimeType = 'audio/webm';
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      queueMicrotask(() => {
        this.ondataavailable({ data: new Blob(['sample']) });
        this.onstop();
        this.dispatchEvent(new Event('stop'));
      });
    }
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    if (url.endsWith('/status')) return Response.json({ dictation: 'whisper' });
    return fallback ? Response.json({ error: 'Offline', fallback: true }, { status: 503 })
      : Response.json({ text: 'run the tests' });
  });

  createVoiceUI(fixture);
  assert.equal(mic.hidden, false);
  composer.value = 'Please';
  const dictate = async () => {
    const completion = mic.onclick();
    assert.equal(status.textContent, 'Opening microphone…');
    await settle();
    assert.equal(status.textContent, 'Recording locally…');
    assert.equal(mic.textContent, 'Stop');
    await mic.onclick();
    assert.equal(status.textContent, 'Transcribing…');
    await completion;
    assert.equal(mic.textContent, 'Dictate');
    assert.equal(mic.getAttribute('aria-pressed'), 'false');
  };
  await dictate();
  assert.equal(composer.value, 'Please run the tests');
  assert.equal(composer.dispatchEvent.mock.calls[0].arguments[0].type, 'input');
  assert.equal(composer.focus.mock.callCount(), 1);
  assert.equal(status.textContent, '');
  assert.deepEqual(requests.map(({ url }) => url), ['/api/voice/status', '/api/voice/transcribe']);
  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].body.type, 'audio/webm');
  assert.equal(await requests[1].body.text(), 'sample');

  fallback = true;
  await dictate();
  assert.match(status.textContent, /Whisper became unavailable.*use on-device browser speech/);
  assert.equal(composer.value, 'Please run the tests');
  assert.equal(composer.focus.mock.callCount(), 1);
  assert.equal(released, 2);
});

test('Cancelling an unopened recording aborts the read and leaves the draft alone', async (t) => {
  const fixture = voiceFixture(t);
  stubGlobal(t, 'navigator', { mediaDevices: { getUserMedia: t.mock.fn() } });
  let signal;
  t.mock.method(globalThis, 'fetch', (_, options) => {
    signal = options.signal;
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  createVoiceUI(fixture);
  fixture.composer.value = 'Keep this draft';
  const opening = fixture.mic.onclick();
  assert.equal(fixture.mic.textContent, 'Cancel');
  await fixture.mic.onclick();
  await opening;
  assert.equal(signal.aborted, true);
  assert.equal(navigator.mediaDevices.getUserMedia.mock.callCount(), 0);
  assert.equal(fixture.composer.value, 'Keep this draft');
  assert.equal(fixture.status.textContent, '');
  assert.equal(fixture.mic.textContent, 'Dictate');
});

test('Read aloud posts the reply locally, clears its toggle, and reports a failed synthesis', async (t) => {
  const fixture = voiceFixture(t);
  const resume = t.mock.fn(async () => {});
  stubGlobal(t, 'AudioContext', class { resume = resume; });
  let available = true;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    requests.push({ url, method, body: JSON.parse(body) });
    return available ? new Response('audio') : Response.json({ error: 'Voice unavailable' }, { status: 503 });
  });

  const voice = createVoiceUI(fixture);
  assert.equal(fixture.autoRead.parentElement.hidden, false);
  const button = voice.speaker('dot', 'Ready for review');
  const speaking = button.onclick();
  await speaking;
  assert.equal(resume.mock.callCount(), 1);
  assert.deepEqual(requests, [{
    url: '/api/voice/speak', method: 'POST', body: { agent: 'dot', text: 'Ready for review' },
  }]);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(fixture.status.textContent, '');

  available = false;
  await button.onclick();
  assert.equal(fixture.status.textContent, 'Voice unavailable');
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  voice.leave();
  assert.equal(fixture.status.textContent, '');
});
