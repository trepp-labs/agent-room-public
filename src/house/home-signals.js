import { openSlip } from '../coordinator/slip-hold.js';

// Read the same task state as the blocked inbox. The coordinator's task queries sweep leases.
export function homeSignals(coord) {
  const handoffs = new Map();
  const slips = new Map();
  for (const task of Object.values(coord?.state.tasks ?? {})) {
    // Review and Done record work handed back by the assigned seat.
    if (task.agent && (task.status === 'review' || task.status === 'done')) {
      const at = Date.parse(task.updatedAt);
      if (at > (handoffs.get(task.agent) ?? -Infinity)) handoffs.set(task.agent, at);
    }
    if (openSlip(task)) {
      const previous = slips.get(task.slip.by);
      if (!previous || task.slip.at > previous.at) slips.set(task.slip.by, task.slip);
    }
  }

  return (seatId) => {
    const handoff = handoffs.get(seatId);
    const slip = slips.get(seatId);
    return {
      lastHandoffAt: handoff === undefined ? null : new Date(handoff).toISOString(),
      blocked: { is: slip !== undefined, why: slip?.reason ?? null },
    };
  };
}
