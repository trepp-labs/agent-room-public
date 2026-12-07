// GitHub has no push channel for issue comments, so a reply watch polls. It never
// tight-loops and it stops when nothing is waiting. An optional push wake (hub-push.js)
// cuts a sleep short; this schedule is the fallback.
const HUB_BASE_MS = 60_000;
const HUB_CAP_MS = 10 * 60_000;

// Legacy doubling schedule, kept for callers that still pace on a previous delay.
export function nextHubDelay(previous, status, cap = HUB_CAP_MS) {
  const current = previous || HUB_BASE_MS;
  if (status === 403 || status === 429) return Math.min(cap, current * 4);
  if (!previous) return HUB_BASE_MS;
  return Math.min(cap, previous * 2);
}

// Fast reply watch. A reply usually lands within a few minutes of the ask, so the
// watch looks every second at first and stretches as the ask ages. Most looks are
// conditional reads that GitHub answers 304, which do not count against the rate
// limit; the thread watcher also caps real reads with a token bucket.
// [age of the newest waiting ask (ms), delay (ms)]
export const HUB_POLL_STEPS = Object.freeze([
  [180_000, 1_000],
  [600_000, 2_000],
  [1_800_000, 3_000],
  [3_600_000, 10_000],
]);
export const HUB_MIN_DELAY_MS = 1_000;
const HUB_IDLE_MS = 60_000;

export function hubPollDelay(ageMs, { status = 0, strikes = 1, retryAfterMs = 0, cap = HUB_CAP_MS } = {}) {
  if (status === 403 || status === 429) {
    // GitHub: wait at least a minute (or what Retry-After / x-ratelimit-reset says),
    // then back off exponentially while the limit keeps answering.
    const backoff = HUB_BASE_MS * 4 ** Math.max(0, strikes - 1);
    return Math.max(HUB_MIN_DELAY_MS, Math.min(cap, Math.max(backoff, retryAfterMs)));
  }
  const age = Number.isFinite(ageMs) && ageMs > 0 ? ageMs : 0;
  const step = HUB_POLL_STEPS.find(([until]) => age < until);
  return Math.max(HUB_MIN_DELAY_MS, Math.min(cap, step ? step[1] : HUB_IDLE_MS));
}

// Local retry after a failed delivery. Idle agents do not schedule this.
const INBOX_BASE_MS = 1_000;
const INBOX_CAP_MS = 60_000;

export function nextInboxDelay(attempt) {
  const n = Math.max(1, attempt);
  return Math.min(INBOX_CAP_MS, INBOX_BASE_MS * 2 ** (n - 1));
}
