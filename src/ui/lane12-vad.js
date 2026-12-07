const frameMs = 20;
const preRollFrames = 6;
const releaseFrames = 30;
const maxFrames = 20_000 / frameMs;

export function createVad({ onSpeech, onTurn }) {
  let before = [];
  let frames = null;
  let consecutive = 0;
  let quiet = 0;
  let noise = 0;
  let turn = 0;
  let closed = false;

  return {
    push(frame) {
      if (closed) return;
      const energy = Math.sqrt(frame.reduce((sum, value) => sum + value * value, 0) / frame.length);
      // shortcut: an energy gate with browser echo cancellation. Use a local speech model if noise triggers calls.
      const voiced = energy > Math.max(0.013, noise * 3);
      if (!frames) {
        before.push(frame);
        if (before.length > preRollFrames) before.shift();
        consecutive = voiced ? consecutive + 1 : 0;
        if (!voiced) noise = noise * 0.95 + energy * 0.05;
        if (consecutive < 2) return;
        frames = before;
        before = [];
        onSpeech(++turn);
        return;
      }
      frames.push(frame);
      quiet = voiced ? 0 : quiet + 1;
      if (quiet < releaseFrames && frames.length < maxFrames) return;
      const utterance = quiet > 10 ? frames.slice(0, frames.length - quiet + 10) : frames;
      frames = null;
      quiet = 0;
      consecutive = 0;
      onTurn(turn, utterance);
    },
    canSpeak(id) {
      return !closed && !frames && turn === id;
    },
    close() {
      closed = true;
      before = [];
      frames = null;
    },
  };
}

export function wavBlob(frames, sampleRate) {
  const samples = frames.reduce((length, frame) => length + frame.length, 0);
  const bytes = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(bytes);
  for (const [offset, tag] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']]) {
    for (let index = 0; index < tag.length; index++) view.setUint8(offset + index, tag.charCodeAt(index));
  }
  view.setUint32(4, bytes.byteLength - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, samples * 2, true);
  let offset = 44;
  for (const frame of frames) {
    for (const value of frame) {
      view.setInt16(offset, Math.max(-1, Math.min(1, value)) * 32767, true);
      offset += 2;
    }
  }
  return new Blob([bytes], { type: 'audio/wav' });
}
