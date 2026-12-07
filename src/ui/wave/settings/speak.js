// The room's one way to say a line out loud. The default engine is local Kokoro in the seat's
// chosen voice, asked through the room's own origin (POST /api/wave/settings/speak, Accept:
// audio/wav; src/api/extra/wave-settings-voice.js forwards it to Kokoro's POST 127.0.0.1:18793/tts),
// so it never depends on Kokoro allowing CORS. The browser's own voice is the only fallback.
// A native app layer can register its own engine; the last registered engine wins until it
// unregisters.
//   impl = { name: string, speak(text, { seatId, voice, signal }) -> Promise<{ by }?>, cancel?() }

import { fixWaveSizes as wholeWav } from '../../voice-wave.js';

export { wholeWav };

export const SPEAK_URL = '/api/wave/settings/speak';
export const KOKORO_DEFAULT_VOICE = 'af_heart';
// Kokoro v1.0's English voices: the panel's list, and the only ids the page or the room's route
// will ask Kokoro for.
export const KOKORO_VOICES = Object.freeze([
  'af_heart', 'af_alloy', 'af_aoede', 'af_bella', 'af_jessica', 'af_kore', 'af_nicole', 'af_nova', 'af_river',
  'af_sarah', 'af_sky', 'am_adam', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam', 'am_michael', 'am_onyx',
  'am_puck', 'am_santa', 'bf_alice', 'bf_emma', 'bf_isabella', 'bf_lily', 'bm_daniel', 'bm_fable', 'bm_george',
  'bm_lewis',
]);
export const isKokoroVoice = (voice) => typeof voice === 'string' && KOKORO_VOICES.includes(voice);
// A saved voice that is not one of them (an older macOS name such as Rishi, or an id Kokoro does
// not have) reads as af_heart.
export const kokoroVoiceFor = (voice) => (isKokoroVoice(voice) ? voice : KOKORO_DEFAULT_VOICE);
export const DEFAULT_ENGINE = 'Kokoro on this Mac (browser voice when Kokoro is not running)';
export const BROWSER_VOICE = 'the browser voice (Kokoro did not answer)';
// One deadline per chunk, from the request until its last byte has arrived; then the browser reads.
export const KOKORO_ANSWER_MS = 4000;

// Same chunking as lane12-voice.js play(): at most 440 characters, broken on whitespace.
export function chunks(text) {
  return (text.match(/[\s\S]{1,440}(?:\s|$)|[\s\S]{1,440}/gu) ?? []).filter((chunk) => chunk.trim());
}

// Play one WAV on the shared player until it ends; an abort pauses it. The Blob URL is released
// exactly once, however the line ends.
function playWav(page, player, blob, signal) {
  const url = page.URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', stop);
      player.removeEventListener('ended', ended);
      player.removeEventListener('error', failed);
      player.pause();
      // Drop the revoked URL so the next line's load() does not try to fetch it.
      player.removeAttribute?.('src');
      page.URL.revokeObjectURL(url);
      error ? reject(error) : resolve();
    };
    const stop = () => done(signal.reason);
    const ended = () => done();
    const failed = () => done(new Error('The browser could not play the voice audio.'));
    if (signal?.aborted) return stop();
    signal?.addEventListener('abort', stop, { once: true });
    player.addEventListener('ended', ended);
    player.addEventListener('error', failed);
    player.src = url;
    player.play().catch(done);
  });
}

// The browser's own voice, used when the server says to fall back or cannot be reached.
function sayInBrowser(page, text, signal) {
  const synth = page.speechSynthesis;
  if (!synth || typeof page.SpeechSynthesisUtterance !== 'function') throw new Error('No voice is available: Kokoro did not answer and this browser cannot speak.');
  return new Promise((resolve, reject) => {
    const line = new page.SpeechSynthesisUtterance(text);
    const stop = () => { synth.cancel(); reject(signal.reason); };
    if (signal?.aborted) return stop();
    signal?.addEventListener('abort', stop, { once: true });
    line.onend = () => { signal?.removeEventListener('abort', stop); resolve(); };
    line.onerror = (event) => { signal?.removeEventListener('abort', stop); if (!signal?.aborted) reject(new Error(`The browser voice failed (${event.error ?? 'unknown'}).`)); };
    synth.speak(line);
  });
}

// Asks the room for each chunk's audio in the seat's voice and plays it here. No answer, or no
// whole WAV, within the deadline (headers and body), a refusal, something that is not audio, or
// audio the browser cannot play: that chunk is read by the browser's own voice. Resolves { by }
// naming what spoke.
export function kokoroVoice(fetchFn = (...args) => globalThis.fetch(...args), page = globalThis, { url = SPEAK_URL, answerMs = KOKORO_ANSWER_MS } = {}) {
  let player = null;
  // The chunk's WAV bytes, or null when the browser should read it. A person's stop still throws.
  async function download(chunk, seatId, voice, signal) {
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(new Error('Kokoro did not answer in time.')), answerMs);
    const ends = signal ? AbortSignal.any([signal, late.signal]) : late.signal;
    // A body that stalls after its headers is cut at the same deadline, even by a fetch that
    // does not honour the signal while reading.
    const cut = new Promise((_, reject) => ends.addEventListener('abort', () => reject(ends.reason), { once: true }));
    cut.catch(() => {});
    try {
      const response = await Promise.race([fetchFn(url, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'audio/wav' },
        body: JSON.stringify({ ...(seatId ? { agent: seatId } : {}), text: chunk, voice }),
        signal: ends,
      }), cut]);
      const type = response.headers?.get?.('content-type')?.split(';')[0].trim() ?? '';
      const bytes = await Promise.race([response.arrayBuffer(), cut]);
      return response.ok && type === 'audio/wav' ? bytes : null;
    } catch (error) {
      if (signal?.aborted) throw error;
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    name: DEFAULT_ENGINE,
    async speak(text, { seatId, voice, signal } = {}) {
      // One player for every line, touched here while the click that asked for speech is still
      // live: WebKit grants playback per element, so the later play() after the download is allowed.
      // shortcut: the WebKit unlock is by load() in the gesture, checked in Chrome only; verify in
      // Safari or the native app's web view when that layer lands.
      if (!player && typeof page.Audio === 'function') player = new page.Audio();
      player?.load?.();
      const asked = kokoroVoiceFor(voice);
      let browser = false;
      const inBrowser = async (chunk) => { browser = true; await sayInBrowser(page, chunk, signal); };
      for (const chunk of chunks(text)) {
        signal?.throwIfAborted();
        const bytes = await download(chunk, seatId, asked, signal);
        signal?.throwIfAborted();
        let blob = null;
        try {
          if (bytes) blob = new page.Blob([wholeWav(bytes)], { type: 'audio/wav' });
        } catch { blob = null; }
        if (!blob || blob.size <= 44 || !player) { await inBrowser(chunk); continue; }
        try {
          await playWav(page, player, blob, signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          await inBrowser(chunk);
        }
        signal?.throwIfAborted();
      }
      return { by: browser ? BROWSER_VOICE : `Kokoro ${asked}` };
    },
  };
}

// Nothing is ever spoken before a person has pressed a key or clicked in the room (core's gate).
export function createSpeak({
  fallback = kokoroVoice(), onChange = () => {}, voiceFor = () => undefined, mayPlay = () => true,
} = {}) {
  const engines = [];
  let current = null;
  let spokenBy = null;
  const active = () => engines.at(-1) ?? fallback;

  function cancel() {
    const job = current;
    current = null;
    if (!job) return;
    job.controller.abort();
    try { job.engine.cancel?.(); } catch { /* an engine's cancel never breaks the room */ }
  }

  return {
    register(impl) {
      if (!impl || typeof impl.speak !== 'function') throw new TypeError('a speak engine needs speak(text, options)');
      const name = typeof impl.name === 'string' && impl.name.trim() ? impl.name.trim().slice(0, 80) : 'Registered voice';
      const engine = { ...impl, speak: impl.speak.bind(impl), cancel: impl.cancel?.bind(impl), name };
      if (current) cancel();
      engines.push(engine);
      onChange(name);
      return () => {
        const at = engines.indexOf(engine);
        if (at < 0) return;
        if (current?.engine === engine) cancel();
        engines.splice(at, 1);
        onChange(active().name);
      };
    },
    // Resolves true when the line finished; false when it was cancelled, there was nothing to say,
    // or nobody has interacted with the room yet.
    async speak(text, { seatId, voice } = {}) {
      if (typeof text !== 'string' || !text.trim() || !mayPlay()) return false;
      cancel();
      const controller = new AbortController();
      const job = { controller, engine: active() };
      current = job;
      spokenBy = null;
      try {
        const result = await job.engine.speak(text, { seatId, voice: voice ?? voiceFor(seatId), signal: controller.signal });
        spokenBy = typeof result?.by === 'string' && result.by.trim() ? result.by.trim().slice(0, 80) : job.engine.name;
        return !controller.signal.aborted;
      } catch (error) {
        if (controller.signal.aborted) return false;
        throw error;
      } finally {
        if (current === job) current = null;
      }
    },
    cancel,
    engine: () => active().name,
    // What actually read the last finished line (Kokoro and its voice, or the browser).
    spokenBy: () => spokenBy,
    speaking: () => current !== null,
  };
}
