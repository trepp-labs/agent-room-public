import { HttpError, requiredText } from './errors.js';
import { redactSecrets } from '../transports/redact.js';

// A seat that slipped a step must not retry it until Warren clears the slip.
// The room sees only claim and progress, so the hold is enforced there. A retry loop
// inside a seat's own app is outside the room; the room rules tell the seat to move on.

export const STEP_MAX = 120;
export const UNBLOCK_MAX = 280;

// One redacted line, the same way the coordinator has always cleaned a slip reason.
export function oneLine(value, field, max) {
  const redacted = redactSecrets(requiredText(value, field, max));
  return requiredText(redacted.replace(/\s+/g, ' '), field, max);
}

export function openSlip(task) {
  return task?.status === 'blocked' && task.blockedOn == null && task.slip != null && !task.slip.resolvedAt;
}

// The open slip holding (agent, taskId, step), or null. A slipped task is held for every
// seat and step. A step is also held on other tasks for the seat that slipped it.
export function slipHold(tasks, { agent, taskId, step = null }) {
  const own = Object.hasOwn(tasks, taskId) ? tasks[taskId] : null;
  if (openSlip(own)) return { taskId, ...own.slip };
  if (step == null) return null;
  const key = step.toLowerCase();
  for (const task of Object.values(tasks)) {
    if (openSlip(task) && task.slip.by === agent && task.slip.step?.toLowerCase() === key) {
      return { taskId: task.id, ...task.slip };
    }
  }
  return null;
}

export function refuseHeld(tasks, query) {
  const hold = slipHold(tasks, query);
  if (!hold) return;
  const { taskId, step = null, unblock = null } = hold;
  throw new HttpError(409, `held by an open slip until Warren clears it: ${step ?? hold.reason}`, {
    slip: { taskId, by: hold.by, step, reason: hold.reason, unblock },
  });
}
