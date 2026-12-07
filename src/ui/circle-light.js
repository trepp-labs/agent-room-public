// The lamp and the window follow the house hour. The strip follows the current circle.
// The hour is the Pacific clock the house already keeps. The circle is the thread
// the door already calls a circle. This reads both. It does not paint, and it does not open the door.

import { adeOf } from './doorway.js';
import { pacificClock, phaseOf } from './house-hours.js';

function levels(phase) {
  switch (phase) {
    case 'morning':
      return { lampLevel: 'bright', windowLevel: 'bright' };
    case 'afternoon':
      return { lampLevel: 'warm', windowLevel: 'warm' };
    case 'last-light':
      return { lampLevel: 'dim', windowLevel: 'dim' };
    case 'night':
      return { lampLevel: 'dark', windowLevel: 'dark' };
    default: {
      const unexpected = phase;
      throw new Error(`unknown house phase ${unexpected}`);
    }
  }
}

function circleId(hash) {
  if (adeOf(hash) !== 'circle') return '';
  return String(hash).slice('#/threads/'.length);
}

function seated(circle) {
  const seats = Array.isArray(circle) ? circle : circle?.seats;
  if (!Array.isArray(seats)) return [];
  return seats.filter((seat) => typeof seat === 'string' && seat.trim() !== '');
}

// A strip is empty when this hash is not a circle, when the circle named here is a different one,
// or when that circle has no seat.
export function stripEmpty(hash, circle) {
  const id = circleId(hash);
  if (!id) return true;
  if (circle && typeof circle === 'object' && !Array.isArray(circle) && circle.id != null && circle.id !== id) {
    return true;
  }
  return seated(circle).length === 0;
}

export function readCircleLight({ now = new Date(), hash = '', circle = null } = {}) {
  const clock = pacificClock(now);
  const phase = phaseOf(clock.hour, clock.minute);
  return {
    ...levels(phase),
    stripEmpty: stripEmpty(hash, circle),
  };
}
