import { statSync } from 'node:fs';
import { createStandingRules } from '../house/standing-rules.js';

const DAY_MS = 86_400_000;
const THRESHOLDS = new Map([
  ['rule', { aging: 30, stale: 60 }],
  ['plan', { aging: 7, stale: 14 }],
]);
export function stampFor({ lastTouchedAt, kind }, now) {
  const limits = THRESHOLDS.get(kind);
  if (!limits) throw new RangeError('unknown stamp kind');
  const elapsed = new Date(now) - new Date(lastTouchedAt);
  if (lastTouchedAt == null || now == null || !Number.isFinite(elapsed)) {
    throw new RangeError('stamp needs valid dates');
  }
  const days = Math.max(0, Math.floor(elapsed / DAY_MS));
  const state = days >= limits.stale ? 'stale' : days >= limits.aging ? 'aging' : 'fresh';
  return { state, days };
}

export function collectStamps({ dataDir, planPath }, now) {
  const rules = dataDir ? createStandingRules({ dataDir }).read().rules : {};
  const inputs = Object.entries(rules).map(([id, { at }]) => ({
    kind: 'rule', id, name: id, lastTouchedAt: Date.parse(at),
  }));
  const plan = planPath && statSync(planPath, { throwIfNoEntry: false });
  if (plan?.isFile()) {
    inputs.push({ kind: 'plan', id: 'agent-room', name: 'Agent Room', lastTouchedAt: plan.mtime.getTime() });
  }
  return inputs
    .filter(({ lastTouchedAt }) => Number.isFinite(lastTouchedAt))
    .map((input) => ({
      ...input,
      ...stampFor(input, now),
      staleAt: input.lastTouchedAt + THRESHOLDS.get(input.kind).stale * DAY_MS,
    }));
}
