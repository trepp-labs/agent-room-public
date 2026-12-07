import { createPhone } from './lane12-call.js';
import { beginSpokenLine, restAfterLine } from './seat-rest.js';
import { leanSpeakingSeat, settleSpeakingSeat } from './seat-lean.js';
import { fixWaveSizes } from './voice-wave.js';

const recordingMs = 30_000;

async function requestVoice(endpoint, options) {
  const response = await fetch(`/api/voice/${endpoint}`, options);
  if (response.ok) return response;
  const { error, fallback } = await response.json();
  throw Object.assign(new Error(error), { fallback });
}

async function voiceMode(signal) {
  const response = await requestVoice('status', { signal });
  return (await response.json()).dictation;
}

async function transcribe(audio, signal) {
  const response = await requestVoice('transcribe', { method: 'POST', body: audio, signal });
  return (await response.json()).text;
}

async function microphone(signal) {
  signal.throwIfAborted();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: false },
  });
  if (signal.aborted) {
    stream.getTracks().forEach((track) => track.stop());
    throw signal.reason;
  }
  return stream;
}

async function startRecorder(signal, onStopReady) {
  if (typeof MediaRecorder !== 'function') throw new Error('This browser cannot record microphone audio.');
  const stream = await microphone(signal);
  try {
    signal.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const recorder = new MediaRecorder(stream, { audioBitsPerSecond: 48_000 });
      const chunks = [];
      const stop = () => { if (recorder.state !== 'inactive') recorder.stop(); };
      const abort = () => { stop(); reject(signal.reason); };
      recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = (event) => reject(event.error);
      recorder.onstop = () => resolve(new Blob(chunks, {
        type: recorder.mimeType || chunks[0]?.type,
      }));
      recorder.start();
      const timer = setTimeout(stop, recordingMs);
      signal.addEventListener('abort', abort, { once: true });
      recorder.addEventListener('stop', () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      }, { once: true });
      onStopReady(stop);
    });
  } finally {
    stream.getTracks().forEach((track) => track.stop());
  }
}

export async function browserDictation(Recognition, signal, onStopReady) {
  const error = 'Browser speech needs an installed on-device English pack. Install one in your browser or set WHISPER_MODEL.';
  const options = { langs: ['en-US'], processLocally: true };
  if (typeof Recognition?.available !== 'function' || !('processLocally' in Recognition.prototype)
      || await Recognition.available(options) !== 'available') {
    throw new Error(error);
  }
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const recognition = new Recognition();
    recognition.lang = 'en-US';
    recognition.processLocally = true;
    let text = '';
    let timer;
    let ready = false;
    let stopRequested = false;
    function stop() {
      stopRequested = true;
      if (ready) recognition.stop();
    }
    function finish(err) {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (err) reject(err);
      else resolve(text.trim());
    }
    function abort() {
      recognition.abort();
      finish(signal.reason);
    }
    recognition.onstart = () => {
      ready = true;
      if (stopRequested) stop();
    };
    recognition.onresult = (event) => { text = event.results[0][0].transcript; };
    recognition.onerror = (event) => {
      const messages = { 'not-allowed': 'Allow microphone access in this browser to dictate.', 'language-not-supported': error };
      finish(event.error === 'no-speech' ? null : new Error(messages[event.error] ?? 'On-device browser dictation failed.'));
    };
    recognition.onend = () => finish();
    recognition.start();
    timer = setTimeout(stop, recordingMs);
    signal.addEventListener('abort', abort, { once: true });
    onStopReady(stop);
  });
}

// When local Kokoro is unavailable the server answers 503 {fallback:true};
// the browser's own speech reads the line instead.
function speakInBrowser(text, signal) {
  const synth = globalThis.speechSynthesis;
  if (!synth || typeof globalThis.SpeechSynthesisUtterance !== 'function') {
    return Promise.reject(new Error('Read aloud needs local Kokoro or browser speech.'));
  }
  return new Promise((resolve, reject) => {
    const utterance = new globalThis.SpeechSynthesisUtterance(text);
    const abort = () => { synth.cancel(); resolve(); };
    const done = (err) => {
      signal.removeEventListener('abort', abort);
      if (err) reject(err);
      else resolve();
    };
    utterance.onend = () => done();
    utterance.onerror = (event) => done(['canceled', 'interrupted'].includes(event.error)
      ? null : new Error('Browser speech could not read the line aloud.'));
    signal.addEventListener('abort', abort, { once: true });
    synth.speak(utterance);
  });
}

function createPlayer() {
  let context;
  let playing;

  function stop() {
    if (!playing) return false;
    const current = playing;
    playing = null;
    settleSpeakingSeat(globalThis.document);
    if (current.line) {
      current.line = false;
      restAfterLine(globalThis.document, current.seatId);
    }
    current.controller.abort();
    return true;
  }

  async function unlock() {
    context ??= new AudioContext();
    await context.resume();
  }

  // Kokoro's WAV plays through the unlocked AudioContext; abort stops it.
  async function playWave(response, signal) {
    const bytes = await response.arrayBuffer();
    signal.throwIfAborted();
    context ??= new AudioContext();
    const buffer = await context.decodeAudioData(fixWaveSizes(bytes));
    signal.throwIfAborted();
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    await new Promise((resolve) => {
      const abort = () => { try { source.stop(); } catch {} resolve(); };
      source.onended = () => { signal.removeEventListener('abort', abort); resolve(); };
      signal.addEventListener('abort', abort, { once: true });
      source.start();
    });
  }

  async function play(agent, text, key) {
    stop();
    const seatId = typeof agent === 'string' ? agent : agent?.id;
    const spoken = typeof text === 'string' && text.trim() !== '';
    if (spoken && seatId) leanSpeakingSeat(globalThis.document, seatId);
    const controller = new AbortController();
    const { signal } = controller;
    const current = { controller, key, seatId, line: false };
    playing = current;
    if (spoken && seatId) current.line = Boolean(beginSpokenLine(globalThis.document, seatId));
    key?.setAttribute('aria-pressed', 'true');
    try {
      for (const chunk of text.match(/[\s\S]{1,440}(?:\s|$)|[\s\S]{1,440}/gu) ?? []) {
        if (!chunk.trim()) continue;
        const response = await requestVoice('speak', {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'audio/wav' },
          body: JSON.stringify({ agent, text: chunk }), signal,
        }).catch((err) => {
          if (err.fallback && !signal.aborted) return null;
          throw err;
        });
        if (!response) await speakInBrowser(chunk, signal);
        else if (response.headers.get('content-type')?.split(';')[0].trim() === 'audio/wav') {
          // A WAV cut off mid-stream (Kokoro failed on a later sentence after the
          // 200) or one that will not decode still gets read, by browser speech.
          const played = await playWave(response, signal).then(() => true, (err) => {
            if (signal.aborted) throw err;
            return false;
          });
          if (!played) await speakInBrowser(chunk, signal);
        } else await response.arrayBuffer();
        signal.throwIfAborted();
      }
    } catch (err) {
      if (!signal.aborted) throw err;
    } finally {
      if (playing === current) playing = null;
      if (current.line) {
        current.line = false;
        restAfterLine(globalThis.document, current.seatId);
      }
      if (playing?.key !== key) key?.setAttribute('aria-pressed', 'false');
    }
  }

  return { stop, unlock, play, isPlaying: (key) => playing?.key === key };
}

function voiceButton(icon, label) {
  const button = document.createElement('button');
  const symbol = document.createElement('span');
  symbol.textContent = icon;
  symbol.setAttribute('aria-hidden', 'true');
  button.type = 'button';
  button.className = 'voice-control';
  button.append(symbol, document.createTextNode(label));
  return button;
}

export function createVoiceUI({ mic, composer, status, autoRead, dialog, createChat, streamMessage, onSit, onStand }) {
  const local = window.isSecureContext && location.hostname === '127.0.0.1';
  const canRecord = local && Boolean(navigator.mediaDevices?.getUserMedia);
  const canPlay = local && typeof AudioContext === 'function';
  const player = createPlayer();
  const phone = createPhone({ dialog, player, microphone, voiceMode, transcribe, createChat, streamMessage });
  let dictation;

  mic.hidden = !canRecord;
  autoRead.parentElement.hidden = !canPlay;
  function showStatus(text) { status.textContent = text; }
  function setMic(label, pressed) {
    mic.lastChild.textContent = label;
    mic.setAttribute('aria-pressed', String(pressed));
  }
  function stopDictation() {
    const capture = dictation;
    if (!capture) return;
    dictation = null;
    capture.controller.abort();
    setMic('Dictate', false);
  }
  mic.onclick = async () => {
    if (dictation?.stop) {
      dictation.stop();
      return;
    }
    if (dictation) {
      stopDictation();
      showStatus('');
      return;
    }
    player.stop();
    const controller = new AbortController();
    const { signal } = controller;
    const capture = { controller };
    dictation = capture;
    setMic('Cancel', true);
    showStatus('Opening microphone…');
    function transcribing() {
      capture.stop = null;
      setMic('Cancel', true);
      showStatus('Transcribing…');
    }
    function onStopReady(stop, label) {
      setMic('Stop', true);
      showStatus(label);
      capture.stop = () => {
        transcribing();
        stop();
      };
    }
    try {
      let text;
      if (await voiceMode(signal) === 'whisper') {
        const audio = await startRecorder(signal, (stop) => onStopReady(stop, 'Recording locally…'));
        signal.throwIfAborted();
        transcribing();
        if (audio.size) text = await transcribe(audio, signal);
      } else {
        text = await browserDictation(window.SpeechRecognition ?? window.webkitSpeechRecognition, signal,
          (stop) => onStopReady(stop, 'Listening with on-device browser speech…'));
      }
      signal.throwIfAborted();
      if (text) {
        composer.value += (composer.value && !/\s$/.test(composer.value) ? ' ' : '') + text;
        composer.dispatchEvent(new Event('input', { bubbles: true }));
        composer.focus();
      }
      showStatus(text ? '' : 'No speech recognized.');
    } catch (err) {
      if (!signal.aborted) {
        if (err.fallback) showStatus('Whisper became unavailable. Press Dictate again to use on-device browser speech.');
        else showStatus(err.name === 'NotAllowedError' ? 'Allow microphone access in this browser to dictate.' : err.message);
      }
    } finally {
      if (dictation === capture) {
        dictation = null;
        setMic('Dictate', false);
      }
    }
  };

  autoRead.onchange = () => {
    showStatus('');
    if (autoRead.checked) {
      void player.unlock().catch((err) => {
        autoRead.checked = false;
        showStatus(err.message);
      });
    } else player.stop();
  };

  return {
    speaker(agent, text) {
      if (!canPlay || !text) return '';
      const button = voiceButton('🔊', 'Read aloud');
      button.setAttribute('aria-pressed', 'false');
      button.onclick = async () => {
        if (dictation) return showStatus('Stop dictation before playing a reply.');
        if (player.isPlaying(button)) {
          player.stop();
          return;
        }
        showStatus('');
        try {
          const page = location.hash;
          await player.unlock();
          if (page === location.hash) await player.play(agent, text, button);
        } catch (err) { showStatus(err.message); }
      };
      return button;
    },
    reply(agent, text) {
      if (canPlay && autoRead.checked && !dictation && !dialog.open) {
        void player.play(agent, text).catch((err) => showStatus(err.message));
      }
    },
    callButton(agent, threadId, onEnd, canStart = () => true) {
      if (!canRecord || !canPlay || !agent) return '';
      const button = voiceButton('☎', 'Call');
      button.setAttribute('aria-label', `Call ${agent.name}`);
      button.onclick = () => {
        if (!canStart()) return showStatus('Wait for the current reply before starting a call.');
        stopDictation();
        player.stop();
        const alreadySitting = agent.whereabouts === 'hearth';
        const end = () => {
          if (!alreadySitting) {
            void Promise.resolve(onStand?.(agent)).catch((err) => showStatus(err.message));
          }
          onEnd?.();
        };
        const start = () => { void phone.start(agent, threadId, end); };
        if (alreadySitting || !onSit) {
          start();
          return;
        }
        void Promise.resolve(onSit(agent)).then(start, (err) => {
          showStatus(err.message);
          start();
        });
      };
      return button;
    },
    prepare() {
      if (!canPlay) return null;
      return player.unlock().catch((err) => showStatus(err.message));
    },
    async speak(agent, text) {
      if (!canPlay || typeof agent !== 'string' || typeof text !== 'string' || !text.trim()) return false;
      await player.unlock();
      await player.play(agent, text);
      return true;
    },
    leave() {
      stopDictation();
      phone.close();
      player.stop();
      showStatus('');
    },
  };
}
