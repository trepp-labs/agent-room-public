import path from 'node:path';
import { readJson, writeAtomic } from '../durable.js';
import { redactSecrets } from '../transports/redact.js';

// Steer without stopping. Warren leaves a one-line note for a seat; the seat picks it up at its
// next step instead of being stopped. A note is words for the seat and nothing more: this module
// answers no card, clears no slip, touches no lease and acts on no inbox item, whatever it says.

export const STEER_MAX = 280;
export const STEER_NOT_APPROVAL = 'A steer note is not an approval. Gates stay on the Deck.';
const PICKED_UP_LIMIT = 50;
const PICKUP_FAILURE = 'The room could not save the pickup.';
const SEAT = /^[A-Za-z0-9_-]{1,80}$/;
const BREAK = /[\u0000-\u001f\u007f\u2028\u2029]/;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function steerText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw fail(400, 'A steer note needs a line.');
  if (BREAK.test(text)) throw fail(400, 'A steer note is one line.');
  if (text.length > STEER_MAX) throw fail(400, `A steer note is limited to ${STEER_MAX} characters.`);
  return redactSecrets(text);
}

const copy = (note) => ({ ...note });

export function createSteerQueue({ dataDir, now = () => Date.now(), isSeat = () => true }) {
  const file = path.join(dataDir, 'steer.json');
  const iso = () => new Date(now()).toISOString();

  function load() {
    const state = readJson(file, { seq: 0, notes: [] });
    if (!state || !Number.isSafeInteger(state.seq) || !Array.isArray(state.notes)) {
      throw fail(500, 'steer store is unreadable');
    }
    return state;
  }

  function save(state) {
    // A batch shares one pickup time. Prefer later entries when timestamps tie.
    const pickedUp = state.notes.filter((note) => note.state === 'picked-up').reverse()
      .sort((a, b) => (b.pickedUpAt ?? '').localeCompare(a.pickedUpAt ?? ''));
    const counts = new Map();
    const expired = new Set();
    for (const note of pickedUp) {
      const count = counts.get(note.agent) ?? 0;
      if (count === PICKED_UP_LIMIT) expired.add(note);
      else counts.set(note.agent, count + 1);
    }
    const notes = state.notes.filter((note) => !expired.has(note));
    writeAtomic(file, JSON.stringify({ ...state, notes }, null, 2));
  }

  function requireSeat(agent) {
    if (typeof agent !== 'string' || !SEAT.test(agent) || !isSeat(agent)) throw fail(404, 'No such seat.');
  }

  function add(agent, text) {
    requireSeat(agent);
    const line = steerText(text);
    const state = load();
    state.seq += 1;
    const note = { id: `steer-${state.seq}`, agent, text: line, state: 'queued', queuedAt: iso() };
    state.notes.push(note);
    save(state);
    return copy(note);
  }

  function list(agent) {
    const { notes } = load();
    return (agent === undefined ? notes : notes.filter((note) => note.agent === agent)).map(copy);
  }

  function findNote(state, agent, id) {
    const index = state.notes.findIndex((note) => note.agent === agent && note.id === id);
    if (index < 0) throw fail(404, 'No such steer note.');
    return index;
  }

  function withdraw(agent, id) {
    requireSeat(agent);
    const state = load();
    const note = state.notes[findNote(state, agent, id)];
    if (note.state === 'picked-up') throw fail(409, 'This note was already delivered.');
    if (note.state !== 'queued') throw fail(409, 'Only queued notes can be withdrawn.');
    Object.assign(note, { state: 'withdrawn', withdrawnAt: iso() });
    save(state);
    return copy(note);
  }

  function retry(agent, id) {
    requireSeat(agent);
    const state = load();
    const index = findNote(state, agent, id);
    const { state: previous, text } = state.notes[index];
    if (previous !== 'failed') throw fail(409, 'Only failed notes can be retried.');
    const note = { id, agent, text, state: 'queued', queuedAt: iso() };
    state.notes.splice(index, 1);
    state.notes.push(note);
    save(state);
    return copy(note);
  }

  // The step boundary: every queued note for this seat, oldest first, is handed over and marked picked up.
  // Its one caller is the coordinator's HTTP claim and progress reply, which carries the text back to the seat.
  function onStepBoundary(agent, stepId) {
    if (typeof agent !== 'string' || !SEAT.test(agent)) return [];
    const state = load();
    const due = state.notes.filter((note) => note.agent === agent && note.state === 'queued');
    if (!due.length) return [];
    const at = iso();
    const step = String(stepId ?? '').slice(0, 200) || null;
    const pickedUp = new Map(due.map((note) => [
      note, { ...note, state: 'picked-up', pickedUpAt: at, stepId: step },
    ]));
    try {
      save({ ...state, notes: state.notes.map((note) => pickedUp.get(note) ?? note) });
    } catch {
      // Nothing was handed over. If the store is writable again, stop these notes
      // from riding another reply until Warren retries them. A persistent write
      // failure propagates to the coordinator and leaves the original file intact.
      for (const note of due) Object.assign(note, { state: 'failed', failedAt: at, failureReason: PICKUP_FAILURE });
      save(state);
      return [];
    }
    return [...pickedUp.values()].map(copy);
  }

  return { file, add, list, withdraw, retry, onStepBoundary };
}
