// The stuck detector: one state per seat, so Warren steps in only where it matters.
// It joins what the room already keeps: claims and their heartbeats in the coordinator,
// pending wakes in the delivery queue, the mention queue, and seat presence.
// Pure. No I/O and no timers: the caller reads the room and passes `now`.
import { STUCK_MS, claimStale } from '../coordinator/stale-claim.js';

export { STUCK_MS, claimStale };

const MINUTE = 60_000;

// The heartbeat is task.updatedAt, which renew and progress both move. STUCK_MS (20 minutes)
// lives with the release rule in src/coordinator/stale-claim.js.
//
// SLOW_MS: on the default 5-minute lease a seat renews at least twice in 10 minutes or loses
// the claim, so 10 quiet minutes on a longer lease is already out of pattern.
export const SLOW_MS = 10 * MINUTE;
// DEAD_MS: the coordinator caps a lease at 60 minutes and drops it when it runs out, so a live
// claim never goes 60 minutes without a heartbeat. 45 minutes still fires on a 60-minute lease.
export const DEAD_MS = 45 * MINUTE;
// NEVER_STARTED_MS: a mention long-poll waits at most a minute and deliveries retry on backoff,
// so a wake still unanswered after 10 minutes is many missed pickups, not a slow turn.
export const NEVER_STARTED_MS = 10 * MINUTE;

// Worst last. One item per seat: the worst state wins.
export const STATES = Object.freeze(['ok', 'slow', 'never-started', 'stuck', 'dead']);

const rank = (state) => STATES.indexOf(state);
const iso = (ms) => new Date(ms).toISOString();

function minutes(ms) {
  const count = Math.floor(ms / MINUTE);
  return `${count} minute${count === 1 ? '' : 's'}`;
}

function title(task) {
  const text = String(task.title ?? task.id).replace(/\s+/g, ' ').trim();
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

function claimFinding(name, task, now) {
  const beat = Date.parse(task.updatedAt);
  const quiet = now - beat;
  const what = `'${title(task)}'`;
  // The coordinator sweeps a lease that ran out, so this shows only between sweeps.
  if (Date.parse(task.claim.leasedUntil) <= now) {
    return { state: 'stuck', since: Date.parse(task.claim.leasedUntil), task, reason: `${name}'s lease on ${what} has run out.` };
  }
  if (quiet >= STUCK_MS) {
    return { state: 'stuck', since: beat, task, reason: `${name} has held ${what} for ${minutes(quiet)} without a heartbeat.` };
  }
  if (quiet >= SLOW_MS) {
    return { state: 'slow', since: beat, task, reason: `${name} has been quiet on ${what} for ${minutes(quiet)}.` };
  }
  return { state: 'ok', since: beat, task };
}

// tasks: public coordinator tasks. deliveries: pending wakes as { agent, at }.
// mentions: mention rows as { agent, at, ackedAt }. agents: registry profiles. now: epoch ms.
// Returns one row per agent: { agent, state, reason, since, taskId }.
export function classifySeats({ tasks = [], deliveries = [], mentions = [], agents = [], now }) {
  return agents.map((agent) => {
    const name = agent.name || agent.id;
    const held = tasks.filter((task) => task.status === 'claimed' && task.claim?.agent === agent.id);
    const seat = (finding) => ({
      agent: agent.id,
      state: finding.state,
      reason: finding.reason ?? null,
      since: Number.isFinite(finding.since) ? iso(finding.since) : null,
      taskId: finding.task?.id ?? null,
    });

    if (held.length) {
      // Worst claim first, then the one quiet longest.
      const worst = held.map((task) => claimFinding(name, task, now))
        .sort((a, b) => rank(b.state) - rank(a.state) || a.since - b.since)[0];
      const signs = [
        ...held.map((task) => Date.parse(task.updatedAt)),
        ...mentions.filter((row) => row.agent === agent.id && row.ackedAt).map((row) => Date.parse(row.ackedAt)),
      ].filter(Number.isFinite);
      const lastSign = Math.max(...signs);
      if (signs.length && now - lastSign >= DEAD_MS && agent.presence?.status !== 'online') {
        return seat({
          state: 'dead', since: lastSign, task: worst.task,
          reason: `${name} has shown no sign of life for ${minutes(now - lastSign)} and still holds '${title(worst.task)}'.`,
        });
      }
      return seat(worst);
    }

    // A seat with no claim that leaves a wake unanswered never started.
    const woke = [
      ...deliveries.filter((row) => row.agent === agent.id),
      ...mentions.filter((row) => row.agent === agent.id && !row.ackedAt),
    ].map((row) => Date.parse(row.at)).filter(Number.isFinite);
    const first = Math.min(...woke);
    if (now - first >= NEVER_STARTED_MS) {
      return seat({
        state: 'never-started', since: first,
        reason: `${name} was woken ${minutes(now - first)} ago and has not started.`,
      });
    }
    return seat({ state: 'ok' });
  });
}
