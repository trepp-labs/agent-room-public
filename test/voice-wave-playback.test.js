import assert from 'node:assert/strict';
import test from 'node:test';
import { createVoiceUI } from '../src/ui/lane12-voice.js';
import { installDom } from './helpers.js';

test('Read aloud gives a strict WAV decoder the complete Kokoro reply', async (t) => {
  const { add, window } = installDom(t);
  window.isSecureContext = true;
  location.hostname = '127.0.0.1';
  document.createTextNode = (text) => text;
  const mic = add('button');
  const composer = add('textarea');
  const status = add('p');
  const label = add('label');
  const autoRead = add('input', null, label);
  autoRead.parentElement = label;
  const dialog = add('dialog');
  dialog.addEventListener = () => {};
  add('button', null, dialog);
  add('a', null, dialog).addEventListener = () => {};

  const frames = [101, -202];
  const stream = Buffer.from('52494646ffffffff57415645666d74201000000001000100c05d000080bb00000200100064617461ffffffff650036ff', 'hex');
  t.mock.method(globalThis, 'fetch', async () => new Response(stream, {
    headers: { 'content-type': 'audio/wav' },
  }));
  const audio = [];
  const oldContext = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  t.after(() => {
    if (oldContext) Object.defineProperty(globalThis, 'AudioContext', oldContext);
    else delete globalThis.AudioContext;
  });
  globalThis.AudioContext = class {
    destination = {};
    async resume() {}
    async decodeAudioData(bytes) {
      const view = new DataView(bytes);
      if (view.getUint32(4, true) !== bytes.byteLength - 8 || view.getUint32(40, true) !== bytes.byteLength - 44) {
        throw new Error('Decoder refuses unresolved WAV sizes');
      }
      return [view.getInt16(44, true), view.getInt16(46, true)];
    }
    createBufferSource() {
      return {
        connect() {},
        start() { audio.push(...this.buffer); queueMicrotask(() => this.onended()); },
      };
    }
  };
  const voice = createVoiceUI({ mic, composer, status, autoRead, dialog });
  await voice.speaker('grok', 'The house is open. The brief is on the table.').onclick();
  assert.deepEqual(audio, frames);
  assert.equal(status.textContent, '');
});
