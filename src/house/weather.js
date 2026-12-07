// House weather. One reading of the pulls and the corrections already on disk.
// A missing pull file is sun, and this stops. No timer, no fetch, no model.

import fs from 'node:fs';
import path from 'node:path';
import { openSlate } from '../slate/store.js';
import { floodFromCorrections, outcomeOf } from '../weather/sky.js';

const HARD = new Set(['error', 'cancelled', 'canceled', 'timed_out']);
const SOFT = new Set(['fail', 'failed', 'failure']);

export const SUN = { sky: 'sun', word: 'Sun', flood: null };

function word(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function stamp(value) {
  const at = Date.parse(value ?? '');
  return Number.isFinite(at) ? at : 0;
}

function wordFor(sky) {
  switch (sky) {
    case 'sun': return 'Sun';
    case 'cloud': return 'Cloud';
    case 'rain': return 'Rain';
    case 'fog': return 'Fog';
    case 'overcast': return 'Overcast';
    case 'clearing': return 'Clearing';
    case 'gray': return 'Gray';
    default: {
      const unexpected = sky;
      throw new Error(`unknown sky ${unexpected}`);
    }
  }
}

// A failing check is cloud. A broken check — error, cancel, timeout — is rain.
function skyOfPull(pull) {
  if (!pull || typeof pull !== 'object') return null;
  const mark = word(pull.check || pull.conclusion || pull.status || pull.checks);
  if (pull.merged === true || pull.outcome === 'merge') return 'merge';
  if (pull.outcome === 'stall' || pull.stuck === true) return 'stall';
  if (pull.outcome === 'rain' || pull.failed === true || HARD.has(mark)) return 'rain';
  if (pull.outcome === 'fail' || pull.outcome === 'cloud' || SOFT.has(mark)) return 'cloud';
  return null;
}

function pullsFromDocument(raw) {
  if (Array.isArray(raw.pulls)) return raw.pulls;
  const pulls = [];
  const seen = typeof raw.status?.updated_at === 'string' ? raw.status.updated_at : '';
  const stuck = raw.status?.now?.stuck;
  if (Array.isArray(stuck)) {
    for (const row of stuck) {
      if (row && typeof row.title === 'string' && row.title.trim()) pulls.push({ outcome: 'stall', at: seen });
    }
  }
  for (const event of raw.events ?? []) {
    const outcome = outcomeOf(event);
    if (!outcome) continue;
    const data = event?.data && typeof event.data === 'object' ? event.data : {};
    const mark = word(data.conclusion || data.status || data.checks);
    if (outcome === 'merge') pulls.push({ outcome: 'merge', at: event.time });
    else if (HARD.has(mark) || data.failed === true) pulls.push({ outcome: 'rain', at: event.time });
    else pulls.push({ outcome: 'fail', at: event.time, check: mark });
  }
  return pulls;
}

function pullSky(pulls) {
  const ranked = [];
  for (const [index, pull] of (pulls ?? []).entries()) {
    const sky = skyOfPull(pull);
    if (!sky) continue;
    ranked.push({ sky, at: stamp(pull.at), index });
  }
  if (!ranked.length) return { sky: 'sun', word: 'Sun', at: 0, empty: true };
  ranked.sort((a, b) => a.at - b.at || a.index - b.index);
  const latest = ranked.at(-1);
  const sky = latest.sky === 'merge' ? 'sun' : latest.sky === 'stall' ? 'fog' : latest.sky;
  return { sky, word: wordFor(sky), at: latest.at, empty: false };
}

function correctionOpen(row, ids) {
  if (row.landed === false || row.status === 'open' || row.state === 'progress') return true;
  return Boolean(ids) && typeof row.strikes === 'string' && !ids.has(row.strikes);
}

// One open correction is a brief overcast. One that landed is a clearing.
// Two or more that have landed keep a gray cast.
function castFrom(rows, ids) {
  const list = (rows ?? []).filter((row) => row && typeof row.id === 'string');
  if (!list.length) return null;
  const latest = list.at(-1);
  const at = stamp(latest.at);
  if (correctionOpen(latest, ids)) return { sky: 'overcast', word: 'Overcast', at };
  if (list.length >= 2) return { sky: 'gray', word: 'Gray', at };
  return { sky: 'clearing', word: 'Clearing', at };
}

export function houseWeatherFrom({ pulls, corrections, ids } = {}) {
  const pull = pullSky(pulls);
  const cast = castFrom(corrections, ids);
  const flood = floodFromCorrections(corrections);
  if (cast && (pull.empty || cast.at > pull.at)) {
    return { sky: cast.sky, word: cast.word, flood };
  }
  return { sky: pull.sky, word: pull.word, flood };
}

function readPullDocument(dataDir) {
  const file = path.join(dataDir, 'pulls.json');
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (Array.isArray(raw.pulls) || Array.isArray(raw.events) || (raw.status && typeof raw.status === 'object')) {
      return raw;
    }
  } catch {
    return null;
  }
  return null;
}

function readCorrections(dataDir) {
  try {
    const shelves = openSlate({ dataDir }).shelves();
    const ids = new Set();
    for (const group of [shelves.taste, shelves.memory, shelves.claims, shelves.corrections]) {
      for (const row of group ?? []) if (row?.id) ids.add(row.id);
    }
    const flags = new Map();
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'slate.json'), 'utf8'));
      for (const line of parsed?.lines ?? []) {
        if (line?.kind === 'correction' && typeof line.id === 'string') flags.set(line.id, line);
      }
    } catch {
      // The slate file is optional. Seed lines have no corrections.
    }
    const corrections = (shelves.corrections ?? []).map((row) => {
      const flag = flags.get(row.id);
      if (flag && (flag.landed === false || flag.status === 'open' || flag.state === 'progress')) {
        return { ...row, landed: false };
      }
      return row;
    });
    return { corrections, ids };
  } catch {
    return { corrections: [], ids: new Set() };
  }
}

export function readHouseWeather(dataDir) {
  if (!dataDir) return { ...SUN };
  const doc = readPullDocument(dataDir);
  if (!doc) return { ...SUN };
  const { corrections, ids } = readCorrections(dataDir);
  return houseWeatherFrom({ pulls: pullsFromDocument(doc), corrections, ids });
}
