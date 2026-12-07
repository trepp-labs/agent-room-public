// A seat on a claim renews its lease or posts progress, and both move task.updatedAt.
// That stamp is the heartbeat.
// STUCK_MS: twice the stuck detector's slow mark (src/house/stuck.js). The seat holds a long
// lease and has stopped using it.
export const STUCK_MS = 20 * 60_000;

// The one rule for a claim Warren may free: its lease ran out, or its heartbeat is STUCK_MS old.
// The stuck detector offers release by it, and the coordinator checks it again before releasing.
// Takes a public task (ISO stamps). A missing stamp parses to NaN and never counts.
export function claimStale(task, now) {
  if (task?.status !== 'claimed' || !task.claim) return false;
  return Date.parse(task.claim.leasedUntil) <= now || now - Date.parse(task.updatedAt) >= STUCK_MS;
}
