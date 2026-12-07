import { LINE_LIMIT, VOICE_AGENT, VOICE_PATH } from './house-voice.js';
import { fixWaveSizes } from './voice-wave.js';

export { fixWaveSizes };

// The house voice speaks one short line at a time. The paper is read as a run of those lines.
// Each chunk is one sentence, or a piece of a long sentence cut at a space.
// A single word longer than the line limit is the only thing ever cut mid-word.
const FIT = new RegExp(`[^ ](?:.{0,${LINE_LIMIT - 1}}(?= |$)|.{${LINE_LIMIT - 1}})`, 'g');

export function speechChunks(text) {
  if (typeof text !== 'string') return [];
  return text.replaceAll('\0', ' ').split(/\n|(?<=[.!?…])\s+/)
    .flatMap((sentence) => sentence.replace(/\s+/g, ' ').trim().match(FIT) ?? []);
}

// Resolves when play() finishes, rejects with the abort reason when the signal fires (after stop()).
function untilDone(signal, play, stop) {
  return new Promise((resolve, reject) => {
    const abort = () => { stop(); reject(signal.reason); };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    const done = (fn) => (value) => { signal.removeEventListener('abort', abort); fn(value); };
    play(done(resolve), done(reject));
  });
}

// One audio context for the paper. It is made (and resumed) inside the click, before any await, so the
// browser lets the page play the lines that arrive later.
let context = null;
function unlockAudio() {
  if (!context && typeof globalThis.AudioContext === 'function') context = new AudioContext();
  if (context?.state === 'suspended') context.resume().catch(() => {});
  return context;
}

async function playWave(bytes, audio, signal) {
  const buffer = await audio.decodeAudioData(fixWaveSizes(bytes));
  signal.throwIfAborted();
  const source = audio.createBufferSource();
  source.buffer = buffer;
  source.connect(audio.destination);
  await untilDone(signal, (resolve) => {
    source.onended = resolve;
    source.start();
  }, () => { try { source.stop(); } catch { /* not started */ } });
}

// The browser's own voice. A synth that never reports the end of a line is given up on, so the paper
// does not stay on Stop.
const SPEECH_GRACE_MS = 10000;
const SPEECH_MS_PER_CHARACTER = 120;
function speakInBrowser(text, signal) {
  let timer;
  return untilDone(signal, (resolve, reject) => {
    const finish = (fn) => (value) => { clearTimeout(timer); fn(value); };
    timer = setTimeout(finish(() => { speechSynthesis.cancel(); reject(new Error('The browser voice did not finish the line.')); }),
      SPEECH_GRACE_MS + text.length * SPEECH_MS_PER_CHARACTER);
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.onend = finish(resolve);
    utterance.onerror = (event) => finish(event.error === 'interrupted' || event.error === 'canceled' ? resolve : reject)(new Error(event.error));
    speechSynthesis.speak(utterance);
  }, () => { clearTimeout(timer); speechSynthesis.cancel(); });
}

// The Work signals of the reads in flight. A move into Work aborts them, which ends the line speakLine is playing.
const reads = new Set();

// One line through the same local route the house voice uses. Aborting ends the line in flight.
// The page asks for Kokoro's audio and plays it here. A 204 is an older room that spoke the line itself.
// A 503 means the room has no voice, so the browser's own speech reads the line.
export async function speakLine(text, caller) {
  if (inWork()) return;
  const signal = AbortSignal.any([caller, ...reads]);
  const audio = unlockAudio();
  const response = await fetch(VOICE_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'audio/wav' },
    body: JSON.stringify({ agent: VOICE_AGENT, text }),
    signal,
  });
  if (response.status === 204) return;
  if (audio && response.ok && /^audio\//.test(response.headers.get('content-type') ?? '')) {
    await playWave(await response.arrayBuffer(), audio, signal);
    return;
  }
  if (response.status === 503 && typeof globalThis.speechSynthesis?.speak === 'function') {
    await speakInBrowser(text, signal);
    return;
  }
  throw new Error('Could not read the paper aloud.');
}

// The paper is a place thing: Work starts still and silent. A read never starts at the desk, and one in
// flight ends when the room crosses into Work.
const inWork = () => globalThis.document?.documentElement?.dataset?.roomMode === 'work';
function untilWork(onWork) {
  const root = globalThis.document?.documentElement;
  if (!root || typeof globalThis.MutationObserver !== 'function') return () => {};
  const observer = new MutationObserver(() => { if (inWork()) onWork(); });
  observer.observe(root, { attributes: true, attributeFilter: ['data-room-mode'] });
  return () => observer.disconnect();
}

// Speak the chunks in order. Nothing plays until this is called; a stop speaks no further chunk.
// Returns false when stopped, by the caller or by the move into Work.
export async function readAloud(text, signal, speak = speakLine) {
  if (signal.aborted || inWork()) return false;
  const work = new AbortController();
  const unwatch = untilWork(() => work.abort(new DOMException('The room moved into Work.', 'AbortError')));
  reads.add(work.signal);
  try {
    for (const chunk of speechChunks(text)) {
      if (signal.aborted || work.signal.aborted) return false;
      await speak(chunk, signal);
    }
    return !signal.aborted && !work.signal.aborted;
  } catch (error) {
    if (work.signal.aborted && !signal.aborted) return false;
    throw error;
  } finally {
    unwatch();
    reads.delete(work.signal);
  }
}
