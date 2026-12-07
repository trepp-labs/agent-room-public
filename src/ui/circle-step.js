// Stepping around the circle is navigation. Next and previous move to the
// neighboring seat or thread. The hash stays inside the house.

const SEAT_ID = /^[a-z][a-z0-9-]*$/;
const THREAD_ID = /^[\w-]+$/;

export function circleKey(key) {
  if (key === 'ArrowRight') return 'next';
  if (key === 'ArrowLeft') return 'previous';
  return null;
}

export function houseHash(kind, id) {
  if (kind === 'seat' && SEAT_ID.test(id)) return `#/agents/${id}`;
  if (kind === 'thread' && THREAD_ID.test(id)) return `#/threads/${id}`;
  return null;
}

function circle(ids) {
  const ring = [];
  const seen = new Set();
  for (const id of ids ?? []) {
    if (typeof id !== 'string' || seen.has(id)) continue;
    seen.add(id);
    ring.push(id);
  }
  return ring;
}

export function neighborId(ids, id, direction) {
  if (direction !== 'next' && direction !== 'previous') return null;
  const ring = circle(ids);
  const index = ring.indexOf(id);
  if (index < 0 || ring.length < 2) return null;
  const step = direction === 'next' ? 1 : -1;
  return ring[(index + step + ring.length) % ring.length];
}

export function circleStep(kind, ids, id, direction) {
  const next = neighborId(ids, id, direction);
  const hash = next ? houseHash(kind, next) : null;
  if (!hash) return null;
  return { kind, id: next, hash };
}
