// The current circle is the live shared thread. This counts the seats in it.
// A thread address is not part of the count.

export function circleSeatIds(seats) {
  const seen = new Set();
  const ids = [];
  for (const seat of seats ?? []) {
    const id = typeof seat === 'string' ? seat.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function circleCountLine(count) {
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  return n === 1 ? '1 seat' : `${n} seats`;
}

// The shared thread's own seats win. Before that thread exists, the circle
// still seats every agent who is not a guest.
export function seatsInCircle(threads, agents) {
  const circle = (threads ?? []).find((thread) => thread?.shared === true && Array.isArray(thread.seats));
  if (circle) return circleSeatIds(circle.seats);
  const roster = (agents ?? [])
    .filter((agent) => agent?.kind !== 'guest' && typeof agent?.id === 'string')
    .map((agent) => agent.id);
  return circleSeatIds(roster);
}
