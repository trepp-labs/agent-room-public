// A spoken line holds that sitter out of rest. When the line ends, the sitter
// returns. The WT mark and the red trim are on the chair. This only marks the seat.

export const REST_MS = 480;

function seatIdOf(node) {
  const fromData = node?.dataset?.seat;
  if (typeof fromData === 'string' && fromData) return fromData;
  const attr = node?.getAttribute?.('data-seat');
  return typeof attr === 'string' ? attr : '';
}

function findSeat(root, seatId) {
  if (!root?.querySelectorAll || typeof seatId !== 'string' || seatId === '') return null;
  for (const node of root.querySelectorAll('.tableau-seat')) {
    if (seatIdOf(node) === seatId) return node;
  }
  return null;
}

function seatsOf(root, seatId) {
  if (!root?.querySelectorAll) return [];
  if (seatId == null) return [...root.querySelectorAll('.tableau-seat')];
  const seat = findSeat(root, seatId);
  return seat ? [seat] : [];
}

function markRest(seat) {
  seat.style?.setProperty?.('--seat-rest', `${REST_MS}ms`);
}

export function beginSpokenLine(root, seatId) {
  const seat = findSeat(root, seatId);
  if (!seat?.classList) return null;
  markRest(seat);
  seat.classList.remove('is-line');
  void seat.offsetWidth;
  seat.classList.add('is-line');
  seat.removeAttribute?.('data-rest');
  return seat;
}

export function restAfterLine(root, seatId) {
  if (!root?.querySelectorAll) return null;
  let rested = null;
  for (const seat of seatsOf(root, seatId)) {
    if (!seat.classList?.contains('is-line')) continue;
    markRest(seat);
    seat.classList.remove('is-line');
    seat.setAttribute('data-rest', 'true');
    rested = seat;
  }
  return seatId == null ? null : rested;
}
