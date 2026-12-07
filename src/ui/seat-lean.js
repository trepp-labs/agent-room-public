// A spoken line leans that sitter four pixels into the room, then settles them back.
// The WT mark and the red trim are on the chair. This hook only marks the seat.

export const SPEAK_LEAN_MS = 420;

const pending = new WeakMap();

function idOf(node) {
  const fromData = node?.dataset?.seat;
  if (typeof fromData === 'string' && fromData) return fromData;
  const attr = node?.getAttribute?.('data-seat');
  return typeof attr === 'string' ? attr : '';
}

function seatNode(root, seatId) {
  if (!root?.querySelectorAll || typeof seatId !== 'string' || seatId === '') return null;
  for (const node of root.querySelectorAll('.tableau-seat')) {
    if (idOf(node) === seatId) return node;
  }
  return null;
}

function release(seat, clearTimer) {
  const timer = pending.get(seat);
  if (timer != null) clearTimer(timer);
  pending.delete(seat);
  seat.classList?.remove('is-speaking');
}

export function leanSpeakingSeat(root, seatId, {
  holdMs = SPEAK_LEAN_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const seat = seatNode(root, seatId);
  if (!seat?.classList) return null;
  release(seat, clearTimer);
  void seat.offsetWidth;
  seat.classList.add('is-speaking');
  const timer = setTimer(() => {
    if (pending.get(seat) !== timer) return;
    pending.delete(seat);
    seat.classList.remove('is-speaking');
  }, holdMs);
  pending.set(seat, timer);
  return seat;
}

export function settleSpeakingSeat(root, seatId, { clearTimer = clearTimeout } = {}) {
  if (!root?.querySelectorAll) return null;
  if (seatId != null) {
    const seat = seatNode(root, seatId);
    if (seat) release(seat, clearTimer);
    return seat;
  }
  for (const seat of root.querySelectorAll('.tableau-seat')) release(seat, clearTimer);
  return null;
}
