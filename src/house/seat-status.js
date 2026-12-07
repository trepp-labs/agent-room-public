import path from 'node:path';
import { readJson, writeAtomic } from '../durable.js';
import { redactSecrets } from '../transports/redact.js';
import { HOUSE_TZ } from '../ui/house-light.js';

// A seat's own word on what it is doing: one line, the latest only. Recording it wakes no seat,
// calls no model and posts nowhere. Staleness is worked out on read, so nothing runs on a timer.

export const STATES = ['working', 'waiting', 'blocked', 'idle', 'done'];
export const NOTE_MAX = 140;
export const STALE_MS = 30 * 60_000;
const SEAT = /^[A-Za-z0-9_-]{1,80}$/;
const char = (code) => String.fromCharCode(code);
const span = (from, to) => `${char(from)}-${char(to)}`;
// Built from code points so no invisible character sits in this file.
const BREAKS = new RegExp(`[${[9, 10, 11, 12, 13, 0x85, 0x2028, 0x2029].map(char).join('')}]+`, 'g');
const HIDDEN = new RegExp(`[${span(0, 0x1f)}${span(0x7f, 0x9f)}${span(0x200b, 0x200f)}${span(0x202a, 0x202e)}${span(0x2066, 0x2069)}${char(0xfeff)}]`, 'g');

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

// Plain text on one line: breaks become spaces, other control and direction marks go.
export function cleanNote(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw fail(400, 'A status note is text.');
  const text = value.replace(BREAKS, ' ').replace(HIDDEN, '')
    .replace(/ {2,}/g, ' ').trim();
  if (text.length > NOTE_MAX) throw fail(400, `A status note is limited to ${NOTE_MAX} characters.`);
  return redactSecrets(text);
}

function houseTime(at, now) {
  const day = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: HOUSE_TZ, dateStyle: 'short' }).format(ms);
  const sameDay = day(at) === day(now);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: HOUSE_TZ, hour: 'numeric', minute: '2-digit', ...(!sameDay && { month: 'short', day: 'numeric' }),
  }).format(at);
}

export function viewRow(row, now) {
  const at = Date.parse(row.at);
  const age = Math.max(0, now - at);
  const stale = age > STALE_MS;
  const label = stale ? `no word since ${houseTime(at, now)}` : row.note || row.state;
  return { ...row, stale, age, label };
}

export function createSeatStatus({ dataDir, isSeat = () => true, now = () => Date.now() }) {
  const file = path.join(dataDir, 'seat-status.json');

  function load() {
    const state = readJson(file, { version: 1, seats: {} });
    if (state?.version !== 1 || !state.seats || typeof state.seats !== 'object') {
      throw fail(500, 'seat status store is unreadable');
    }
    return state;
  }

  function record(input) {
    const { seat, state, note } = input && typeof input === 'object' ? input : {};
    if (typeof seat !== 'string' || !SEAT.test(seat) || !isSeat(seat)) throw fail(404, 'No such seat.');
    if (!STATES.includes(state)) throw fail(400, `A seat status is one of: ${STATES.join(', ')}.`);
    const row = { seat, state, note: cleanNote(note), at: new Date(now()).toISOString() };
    const store = load();
    store.seats[seat] = row;
    writeAtomic(file, JSON.stringify(store, null, 2) + '\n');
    return { ...row };
  }

  // Read only: a seat that has left the registry drops out of the view but stays in the file.
  function view(at = now()) {
    return Object.values(load().seats).filter((row) => isSeat(row.seat))
      .sort((a, b) => a.seat.localeCompare(b.seat)).map((row) => viewRow(row, at));
  }

  return { file, record, view };
}
