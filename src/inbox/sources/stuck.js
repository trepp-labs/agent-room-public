import { classifySeats } from '../../house/stuck.js';
import { grokQueueId } from '../../transports/hub.js';
import { openInbox } from '../inbox.js';
import { inboxItem } from '../item.js';

// Seats that look slow, stuck, dead or never started. Contract: docs/inbox-contract.md.
export const kind = 'stuck';

const NUDGE = new Set(['slow', 'stuck', 'never-started']);
const STALE = new Set(['stuck', 'dead']);

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

// listTasks() sweeps expired leases and writes, and collect() must not, so read the store as is.
// Only the fields the classifier needs leave here: never the claim token.
function claimedTasks(coord) {
  return Object.values(coord.state.tasks)
    .filter((task) => task.status === 'claimed' && task.claim)
    .map(({ id, title, status, updatedAt, claim }) => ({
      id, title, status, updatedAt,
      claim: { agent: claim.agent, leasedUntil: new Date(claim.leasedUntil).toISOString() },
    }));
}

// Read only. The state is worked out on each read, so nothing waits on a timer.
function seats(ctx) {
  // A room without a registry has no seats to watch.
  if (!ctx.registry) return [];
  const agents = ctx.registry.list();
  const delivery = openInbox(ctx.dataDir);
  return classifySeats({
    agents,
    tasks: claimedTasks(ctx.coord),
    deliveries: agents.flatMap(({ id }) => [id, grokQueueId(id)]
      .flatMap((queue) => delivery.pending(queue))
      .map((row) => ({ agent: id, at: row.enqueuedAt }))),
    mentions: agents.flatMap(({ id }) => ctx.mentions.list(id).items
      .map((row) => ({ agent: id, at: row.at, ackedAt: row.ackedAt }))),
    now: ctx.now(),
  });
}

function actionsFor({ state }) {
  return [
    ...(NUDGE.has(state) ? ['nudge'] : []),
    ...(STALE.has(state) ? ['release'] : []),
    'skip',
  ];
}

export function collect(ctx) {
  return seats(ctx).filter((seat) => seat.state !== 'ok').map((seat) => inboxItem({
    id: `${kind}:${seat.agent}`,
    kind,
    agent: seat.agent,
    text: seat.reason,
    at: seat.since,
    waiting: false,
    actions: actionsFor(seat),
    detail: { state: seat.state, taskId: seat.taskId },
  }));
}

// Skip belongs to the hub. Here: nudge posts one room-signed mention, release frees a stale claim.
export function act(ctx, sourceId, action) {
  const seat = seats(ctx).find((row) => row.agent === sourceId);
  if (!seat) throw fail(404, 'no such seat');
  if (seat.state === 'ok') throw fail(409, 'seat is not stuck');
  if (action !== 'nudge' && action !== 'release') throw fail(400, `stuck items do not take ${action}`);
  if (!actionsFor(seat).includes(action)) throw fail(409, `a ${seat.state} seat does not take ${action}`);
  if (action === 'nudge') {
    // One key per seat and condition, so repeat taps do not stack. The room never speaks as Warren.
    const mention = ctx.mentions.enqueue(seat.agent, {
      key: `stuck:${seat.agent}:${seat.state}:${seat.since}`,
      from: 'room',
      text: `Check-in from the room: ${seat.reason} Reply with where you are.`,
    });
    return { ok: true, mention };
  }
  try {
    return ctx.coord.releaseStale(seat.taskId, { by: 'warren' });
  } catch (err) {
    throw fail(err.statusCode ?? err.status, err.message);
  }
}
