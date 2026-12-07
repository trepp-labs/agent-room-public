// The count of seats in the current circle, painted in the room.
// It does not open a thread address.

import { circleCountLine, seatsInCircle } from './circle-seats.js';

export function paintCircleCount(root, threads, agents) {
  const node = root?.querySelector?.('#circle-count');
  if (!node) return null;
  const count = seatsInCircle(threads, agents).length;
  node.textContent = circleCountLine(count);
  node.setAttribute('data-circle-count', String(count));
  node.title = 'Seats in this circle';
  return node;
}
