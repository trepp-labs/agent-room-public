import path from 'node:path';
import { readJson, writeAtomic } from '../durable.js';

export const DEFAULT_CAP = 2;
const SETTINGS_FILE = 'inbox-settings.json';

function validCap(cap) {
  return Number.isInteger(cap) && cap >= 1 && cap <= 10;
}

export function applyCap(items, cap = DEFAULT_CAP) {
  const limit = validCap(cap) ? cap : DEFAULT_CAP;
  const waiting = items.map((item, index) => ({ item, index }))
    .filter(({ item }) => item.waiting === true)
    .sort(({ item: a }, { item: b }) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
  const overflow = waiting.slice(limit);
  const queuedIndexes = new Set(overflow.map(({ index }) => index));
  return {
    active: items.filter((_, index) => !queuedIndexes.has(index)),
    queued: overflow.map(({ item }) => item),
  };
}

export function readCap(dataDir) {
  try {
    const cap = readJson(path.join(dataDir, SETTINGS_FILE), {})?.waitingCap;
    return validCap(cap) ? cap : DEFAULT_CAP;
  } catch {
    return DEFAULT_CAP;
  }
}

export function writeCap(dataDir, cap) {
  if (!validCap(cap)) {
    throw Object.assign(new Error('Waiting cap must be a whole number from 1 to 10.'), { statusCode: 400 });
  }
  const file = path.join(dataDir, SETTINGS_FILE);
  const previous = readJson(file, {});
  const settings = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {};
  writeAtomic(file, JSON.stringify({ ...settings, waitingCap: cap }, null, 2) + '\n');
  return cap;
}

export function capLine({ active, queued, cap }) {
  const waiting = active.filter((item) => item.waiting === true).length;
  if (!waiting) return 'Nobody is waiting on you.';
  const line = waiting === 1 ? '1 seat is waiting on you.' : `${waiting} seats are waiting on you.`;
  if (!queued.length) return line;
  const verb = queued.length === 1 ? 'is' : 'are';
  return `${line} ${queued.length} more ${verb} queued behind your cap of ${cap}.`;
}
