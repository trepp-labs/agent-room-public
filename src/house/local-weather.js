// The room's two weathers, read on the server.
// roomSky: Warren's metaphor sky from the Board's pulls and the slate's corrections. No evidence is no sky, never sun.
// liveWeather: the real sky outside, from Open-Meteo (free, no key). The one outbound call in the product.
//   It runs only when the page asks (the liveWeather setting is off by default) and a place was set explicitly:
//   the latitude and longitude Warren typed in Settings, or ROOM_WEATHER_LAT and ROOM_WEATHER_LON on the server.
//   It sends two coarse numbers, nothing else, and waits at most 2 s. Without a location it stays a fixed "clear" and never calls out.

import fs from 'node:fs';
import path from 'node:path';
import { createReadClient } from '../board/read-client.js';
import { openSlate } from '../slate/store.js';
import { houseWeatherFrom } from './weather.js';
import { floodFromCorrections, outcomeOf } from '../weather/sky.js';

export const OPEN_METEO = 'https://api.open-meteo.com/v1/forecast';
export const LIVE_TTL_MS = 15 * 60_000;
export const LIVE_TIMEOUT_MS = 2_000;
export const SKY_TTL_MS = 60_000;
const BOARD_TIMEOUT_MS = 1_500;
const STALE_AFTER_MS = 60 * 60_000;
const present = (reading) => ({ ...reading, at: new Date(reading.at).toISOString() });
const HARD = new Set(['error', 'cancelled', 'canceled', 'timed_out']);

// WMO weather interpretation codes, as Open-Meteo reports them.
export function liveKind(code) {
  if (!Number.isInteger(code) || code < 0) return null;
  if (code <= 1) return 'clear';
  if (code <= 3) return 'cloud';
  if (code === 45 || code === 48) return 'fog';
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return 'rain';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (code >= 95 && code <= 99) return 'storm';
  return null;
}

// Two decimals is about a kilometre: enough for the sky, not an address.
export function coarsePlace(latText, lonText) {
  const raw = [latText, lonText];
  if (raw.some((value) => typeof value !== 'string' || !value.trim())) return null;
  const [lat, lon] = raw.map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat: Math.round(lat * 100) / 100, lon: Math.round(lon * 100) / 100 };
}

// The operator's explicit setting on the server. There is no IP or browser geolocation anywhere.
export function coarseLocation(env = process.env) {
  return coarsePlace(env.ROOM_WEATHER_LAT, env.ROOM_WEATHER_LON);
}

const PLACES_MAX = 4;

// The shared read client: GET only, no redirects, locked to Open-Meteo's origin, 2 s deadline. Caching is ours (failures too).
// read(place) uses the place Warren typed in Settings when the page sends one, else the server's setting.
export function createLiveWeather({ env = process.env, fetcher, now = () => Date.now() } = {}) {
  const fixed = coarseLocation(env);
  const client = createReadClient({ base: new URL(OPEN_METEO).origin, timeoutMs: LIVE_TIMEOUT_MS, ttlMs: 0, ...(fetcher ? { fetcher } : {}) });
  const places = new Map();

  // A place is forgotten only after its 15 minutes are up, so no place is asked twice inside one window.
  // Full of fresh places: null, and the caller gets the fallback without a call.
  function stateFor(where) {
    const key = `${where.lat},${where.lon}`;
    let state = places.get(key);
    if (!state) {
      if (places.size >= PLACES_MAX) {
        for (const [old, held] of places) {
          if (!held.pending && (!held.cached || held.cached.expiresAt <= now())) places.delete(old);
        }
      }
      if (places.size >= PLACES_MAX) return null;
      state = { where, cached: null, lastGood: null, pending: null };
      places.set(key, state);
    }
    return state;
  }

  async function fetchOnce(state) {
    const { where } = state;
    const url = new URL(OPEN_METEO);
    url.searchParams.set('latitude', String(where.lat));
    url.searchParams.set('longitude', String(where.lon));
    url.searchParams.set('current', 'weather_code');
    try {
      const body = await client.getJson(`${url.pathname}${url.search}`);
      const weather = liveKind(body?.current?.weather_code);
      if (!weather) throw new Error('no weather code');
      state.lastGood = { source: 'live', weather, at: now() };
      return present(state.lastGood);
    } catch {
      // A missed read keeps the last real sky for an hour. With none, the static fallback, marked as one.
      const { lastGood } = state;
      if (lastGood && now() - lastGood.at < STALE_AFTER_MS) return { ...present(lastGood), stale: true };
      return { source: 'fallback', weather: 'clear', reason: 'unavailable' };
    }
  }

  return {
    location: fixed,
    async read(place = null) {
      const where = place ?? fixed;
      if (!where) return { source: 'fallback', weather: 'clear', reason: 'no location' };
      const state = stateFor(where);
      if (!state) return { source: 'fallback', weather: 'clear', reason: 'too many places' };
      if (state.cached && state.cached.expiresAt > now()) return state.cached.value;
      if (!state.pending) {
        // Failures are cached too, so a dead network is asked at most once per 15 minutes per place.
        state.pending = fetchOnce(state).then((value) => {
          state.cached = { value, expiresAt: now() + LIVE_TTL_MS };
          return value;
        }).finally(() => { state.pending = null; });
      }
      return state.pending;
    },
  };
}

function pullsFrom(status, events) {
  const pulls = [];
  const seen = typeof status?.updated_at === 'string' ? status.updated_at : '';
  for (const row of Array.isArray(status?.now?.stuck) ? status.now.stuck : []) {
    if (typeof row?.title === 'string' && row.title.trim()) pulls.push({ outcome: 'stall', at: seen });
  }
  for (const event of events) {
    const outcome = outcomeOf(event);
    if (!outcome) continue;
    const mark = String(event.data?.conclusion || event.data?.status || '').trim().toLowerCase();
    // A failing check is cloud; a broken one (error, cancel, timeout) is rain.
    pulls.push({ outcome: outcome === 'merge' ? 'merge' : HARD.has(mark) ? 'rain' : 'fail', at: event.time });
  }
  return pulls;
}

// The shelf drops lifecycle fields, so an open correction is read back from the file, as the house reader does.
// shortcut: mirrors readCorrections in house/weather.js (not exported); import it once that file exports it.
function openFlags(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'slate.json'), 'utf8'));
    const open = (line) => line.landed === false || line.status === 'open' || line.state === 'progress';
    return new Set((parsed?.lines ?? []).filter((line) => line?.kind === 'correction' && open(line)).map((line) => line.id));
  } catch {
    return new Set();
  }
}

// null when the slate cannot be read: that is not the same as no corrections.
function corrections(dataDir) {
  try {
    const shelves = openSlate({ dataDir }).shelves();
    const ids = new Set(Object.values(shelves).flat().map((row) => row?.id).filter(Boolean));
    const open = openFlags(dataDir);
    const rows = (shelves.corrections ?? []).map((row) => (open.has(row.id) ? { ...row, landed: false } : row));
    return { corrections: rows, ids };
  } catch {
    return null;
  }
}

// Warren's flood rule alone (two corrections, then one that strikes a correction), from the slate, with no Board read.
// The scene store's sky has its own flood rule (open pulls); the room shows the advisory when either holds.
export function readCorrectionFlood(dataDir) {
  const read = dataDir ? corrections(dataDir) : { corrections: [] };
  // An unreadable slate is not a dry day: the page keeps what it showed.
  if (!read) return { slate: 'unreadable' };
  return { flood: floodFromCorrections(read.corrections) };
}

// One reading of the metaphor sky. Board down and no corrections: sky null, which the room shows as no weather.
export function createRoomSky({ boardClient, dataDir, now = () => Date.now() } = {}) {
  let cached = null;
  let pending = null;
  let lastFlood = null;
  const quiet = async (path) => {
    try {
      return await boardClient?.getJson(path, { signal: AbortSignal.timeout(BOARD_TIMEOUT_MS) }) ?? null;
    } catch {
      return null;
    }
  };

  async function build() {
    const [status, handoff] = await Promise.all([quiet('/api/status'), quiet('/api/handoff')]);
    let events = [];
    if (Number.isSafeInteger(handoff?.seq) && handoff.seq >= 0) {
      const page = await quiet(`/api/ledger?since=${Math.max(0, handoff.seq - 500)}`);
      if (Array.isArray(page?.events)) events = page.events;
    }
    const pulls = pullsFrom(status, events);
    const board = status || handoff ? 'up' : 'down';
    const read = dataDir ? corrections(dataDir) : { corrections: [], ids: new Set() };
    const slate = read ?? { corrections: [], ids: new Set() };
    // An unreadable slate keeps the last flood: the water drops only on a reading that says so.
    const keep = read ? {} : { flood: lastFlood, slate: 'unreadable' };
    if (!pulls.length && !slate.corrections.length) {
      return { sky: null, word: 'Unknown', flood: null, board, ...keep };
    }
    return { ...houseWeatherFrom({ pulls, ...slate }), board, ...keep };
  }

  return {
    async read() {
      if (cached && cached.expiresAt > now()) return cached.value;
      if (!pending) {
        pending = build().then((value) => {
          lastFlood = value.flood;
          cached = { value, expiresAt: now() + SKY_TTL_MS };
          return value;
        }).finally(() => { pending = null; });
      }
      return pending;
    },
  };
}
