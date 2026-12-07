// Crossing sounds. Silent until the first trusted press, silent in a hidden tab, and silent in
// work. Files sit next to this module; see docs/sounds-LICENSES.md.

export const SOUNDS = Object.freeze({
  door: { file: 'door.mp3', setting: 'sound', gain: 0.8, needsInput: true },
  step: { file: 'step.mp3', setting: 'sound', gain: 1, needsInput: true },
  pad: { file: 'pad.mp3', setting: 'music', gain: 0.6, needsInput: true },
  chime: { file: 'chime.mp3', setting: 'sound', gain: 0.7 },
});

export const MASTER_GAIN = 0.25;
export const INPUT_WINDOW_MS = 1500;
// A cue whose file took longer than this to load is stale and dropped.
export const STALE_MS = 400;

// A crossing sound needs a press in the last moment, so a view that changes by itself stays quiet.
export function mayPlay(name, { unlocked, enabled, mode, hidden, sinceInput = Infinity }) {
  const sound = SOUNDS[name];
  if (!sound || !unlocked || hidden || !enabled) return false;
  if (mode === 'work') return false;
  return !sound.needsInput || sinceInput <= INPUT_WINDOW_MS;
}

export function createSound({ settings, mode, win = globalThis.window, base = new URL('./', import.meta.url) }) {
  const doc = win.document;
  let audio = null;
  let master = null;
  let lastInput = -Infinity;
  const buffers = new Map();
  const latest = new Map();
  const voices = new Set();
  const now = () => win.performance.now();

  const noteInput = (event) => { if (event.isTrusted) lastInput = now(); };
  win.addEventListener('pointerdown', noteInput, true);
  win.addEventListener('keydown', noteInput, true);

  const allowed = (name) => mayPlay(name, {
    unlocked: settings.userHasInteracted(),
    enabled: settings.get(SOUNDS[name]?.setting) === true,
    mode: mode.getMode(),
    hidden: doc.hidden,
    sinceInput: now() - lastInput,
  });

  function load(name) {
    if (!buffers.has(name)) {
      const decoded = win.fetch(new URL(SOUNDS[name].file, base))
        .then((res) => { if (!res.ok) throw new Error(`sound ${name}: ${res.status}`); return res.arrayBuffer(); })
        .then((bytes) => audio.decodeAudioData(bytes));
      decoded.catch(() => buffers.delete(name));
      buffers.set(name, decoded);
    }
    return buffers.get(name);
  }

  async function play(name) {
    if (!allowed(name)) return false;
    const issued = now();
    // One voice per sound: a newer cue supersedes one still loading and replaces one still sounding.
    const token = (latest.get(name) ?? 0) + 1;
    latest.set(name, token);
    const Context = win.AudioContext ?? win.webkitAudioContext;
    if (!Context) return false;
    if (!audio) {
      audio = new Context();
      master = audio.createGain();
      master.gain.value = MASTER_GAIN;
      master.connect(audio.destination);
    }
    try {
      if (audio.state === 'suspended') await audio.resume();
      const buffer = await load(name);
      // Mode, settings or visibility may have changed while the file loaded.
      if (latest.get(name) !== token || !allowed(name) || now() - issued > STALE_MS) return false;
      // One cue per move: a move cue (step, door, pad) replaces any move cue still sounding.
      stop((other) => other !== name && !(SOUNDS[name].needsInput && SOUNDS[other].needsInput));
      const source = audio.createBufferSource();
      const gain = audio.createGain();
      gain.gain.value = SOUNDS[name].gain;
      source.buffer = buffer;
      source.connect(gain).connect(master);
      const voice = { name, source };
      voices.add(voice);
      source.onended = () => voices.delete(voice);
      source.start();
      return true;
    } catch {
      return false;
    }
  }

  function stop(keep = () => false) {
    for (const voice of voices) {
      if (keep(voice.name)) continue;
      try { voice.source.stop(); } catch { /* already stopped */ }
      voices.delete(voice);
    }
  }

  doc.addEventListener('visibilitychange', () => {
    if (!doc.hidden) return;
    stop();
    void audio?.suspend().catch(() => {});
  });
  settings.subscribe(({ key, value }) => {
    if (value !== false) return;
    if (key === 'sound') stop((name) => SOUNDS[name].setting !== 'sound');
    if (key === 'music') stop((name) => SOUNDS[name].setting !== 'music');
  });

  return {
    play,
    // Work is silent: entering it stops every voice.
    quiet: () => stop(),
    stop,
    playing: () => [...voices].map((voice) => voice.name),
  };
}
