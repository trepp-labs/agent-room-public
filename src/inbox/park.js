import path from 'node:path';
import { readJson, writeAtomic } from '../durable.js';

const MAX_PARKED = 50;
const HOUSE_TIME = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric', month: 'numeric', day: 'numeric', timeZoneName: 'longOffset',
});
const ISO_INSTANT = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function houseParts(now) {
  return Object.fromEntries(HOUSE_TIME.formatToParts(now).map(({ type, value }) => [type, value]));
}

function houseOffset(now) {
  const zone = houseParts(now).timeZoneName;
  const hours = Number(zone.slice(3, 6));
  const minutes = Number(zone.slice(7)) * (zone[3] === '-' ? -1 : 1);
  return (hours * 60 + minutes) * 60_000;
}

function parseIsoInstant(value) {
  const match = typeof value === 'string' && ISO_INSTANT.exec(value);
  if (match) {
    const day = new Date(match[1]);
    if (Number.isFinite(+day) && day.toISOString().slice(0, 10) === match[1]) return Date.parse(value);
  }
  return NaN;
}

function returnTime(until, now) {
  if (['today', 'tomorrow', 'monday'].includes(until)) {
    const { year, month, day } = houseParts(now);
    const midnight = Date.UTC(+year, month - 1, +day);
    const weekday = new Date(midnight).getUTCDay();
    const days = { today: 0, tomorrow: 1, monday: (8 - weekday) % 7 || 7 };
    const wall = Date.UTC(+year, month - 1, Number(day) + days[until], until === 'today' ? 17 : 8);
    // Recheck the offset at the target instant in case a clock change falls between now and then.
    return wall - houseOffset(wall - houseOffset(wall));
  }

  return parseIsoInstant(until);
}

function latestReturn(at) {
  const limit = new Date(at);
  const month = limit.getUTCMonth();
  limit.setUTCFullYear(limit.getUTCFullYear() + 1);
  // A leap-day anniversary returns on February 28 in a non-leap year.
  if (limit.getUTCMonth() !== month) limit.setUTCDate(0);
  return limit.getTime();
}

export function createParkStore({ dataDir, now = Date.now }) {
  const file = path.join(dataDir, 'inbox-parked.json');
  function read() {
    try {
      const rows = readJson(file, []);
      if (!Array.isArray(rows)) return [];
      return rows.filter((row) => typeof row?.id === 'string' && row.id.trim()
        && Number.isFinite(parseIsoInstant(row.until)));
    } catch {
      return [];
    }
  }
  function save(rows) {
    try {
      writeAtomic(file, JSON.stringify(rows, null, 2) + '\n');
    } catch {
      fail(500, 'Could not save parked items');
    }
  }

  function list(at = now()) {
    return read().filter((row) => Date.parse(row.until) > at)
      .sort((a, b) => Date.parse(a.until) - Date.parse(b.until) || a.id.localeCompare(b.id));
  }

  return {
    list,
    isParked(id, at = now()) {
      return list(at).some((row) => row.id === id);
    },
    park(id, until) {
      const at = now();
      const back = returnTime(until, at);
      if (!Number.isFinite(back)) fail(400, 'Choose a preset or enter an ISO date and time with a time zone.');
      if (back <= at) fail(400, 'Choose a time in the future.');
      if (back > latestReturn(at)) fail(400, 'Choose a time no more than one year from now.');
      const remaining = list(at).filter((row) => row.id !== id);
      if (remaining.length >= MAX_PARKED) fail(409, 'Unpark an item first. Up to 50 items can be parked.');
      const row = { id, until: new Date(back).toISOString(), at: new Date(at).toISOString() };
      save([...remaining, row]);
      return row;
    },
    unpark(id) {
      const parked = list();
      if (!parked.some((row) => row.id === id)) fail(404, 'no such parked item');
      save(parked.filter((row) => row.id !== id));
    },
  };
}

export function withParkedItems(items, parked) {
  const byId = new Map(items.map((item) => [item.id, item]));
  return parked.map((row) => ({ ...row, text: byId.get(row.id)?.text ?? null }));
}

// Extra routes are loaded before the hub. Resolve its parking actions when the request arrives.
export const inboxParking = new WeakMap();

export function registerInboxParking(coord, options, readCurrentItems) {
  if (!options.dataDir) return null;
  const parking = createParkStore(options);
  if (coord) inboxParking.set(coord, {
    async list() {
      if (!parking.list().length) return [];
      const items = await readCurrentItems();
      return withParkedItems(items, parking.list());
    },
    async park(id, until) {
      const items = await readCurrentItems();
      if (!items.some((item) => item.id === id)) fail(404, 'no such inbox item');
      return parking.park(id, until);
    },
    unpark: parking.unpark,
  });
  return parking;
}
