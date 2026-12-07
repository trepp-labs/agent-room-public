import { collectStamps } from '../../coordinator/stamp.js';
import { inboxItem } from '../item.js';

export const kind = 'stale-stamp';
export const enabled = true;
export const quietHealth = true;

export function collect(ctx) {
  return collectStamps(ctx, ctx.now()).filter(({ state }) => state === 'stale').map((stamp) => {
    const subject = stamp.kind === 'rule' ? 'Rule' : 'Plan';
    const verb = stamp.kind === 'rule' ? 'confirmed' : 'updated';
    return inboxItem({
      // Skipping one reminder still lets a later confirmation or edit go stale.
      id: `${kind}:${stamp.kind}:${stamp.id}:${stamp.lastTouchedAt}`,
      kind,
      text: `${subject} '${stamp.name}' was last ${verb} ${stamp.days} days ago`,
      at: new Date(stamp.staleAt).toISOString(),
      waiting: false,
    });
  });
}
