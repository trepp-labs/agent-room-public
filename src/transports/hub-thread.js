// One shared, incrementally synced copy of the hub-ask thread per GitHub client.
//
// A full read of #565 is ~144 comments, two pages and ~0.4 MB. The watcher reads it
// once, then asks only for comments updated since the newest one it holds, as a
// conditional request: GitHub answers 304 (free against the rate limit) until
// something changes. New and edited comments merge into the copy in server order, so
// callers still see the whole thread and verified() keeps its per-sender seq check.
//
// Every caller in the process shares one watcher, so concurrent waits make one request
// at a time (GitHub asks for serial requests), a read younger than maxAgeMs is reused,
// and a token bucket caps real reads at ~1200 an hour whatever the callers ask for.
// 403/429 block reads until Retry-After / x-ratelimit-reset (at least a minute).

const SLACK_MS = 60_000; // re-read the last minute of comments in case of late writes
const FULL_RESYNC_MS = 30 * 60_000; // a periodic full read drops deleted comments
const MIN_GAP_MS = 900; // never two network reads closer than this
const LOW_BUDGET = 200; // x-ratelimit-remaining at which reads slow to LOW_GAP_MS
const LOW_GAP_MS = 30_000;
const BUCKET = { size: 240, refillMs: 3_000 }; // ~1200 reads an hour, bursts of 240
const RATE_BLOCK_MS = 60_000;
const PAGE = 100;

const watchers = new WeakMap();

export function threadWatcher(github, { repo, issue, clock = Date.now }) {
  let byRepo = watchers.get(github);
  if (!byRepo) {
    byRepo = new Map();
    watchers.set(github, byRepo);
  }
  const key = `${repo}#${issue}`;
  let watcher = byRepo.get(key);
  if (!watcher) {
    watcher = createWatcher(github, { repo, issue, clock });
    byRepo.set(key, watcher);
  }
  return watcher;
}

function commentKey(comment) {
  return comment.id ?? comment.node_id ?? comment.html_url ?? `body:${comment.body}`;
}

function isoSeconds(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function createWatcher(github, { repo, issue, clock = Date.now }) {
  let comments = null; // ordered as GitHub returns them
  let positions = new Map();
  let etag = null;
  let etagSince = null;
  let lastFullAt = -Infinity;
  let lastStartedAt = -Infinity;
  let inflight = null;
  let blockedUntil = -Infinity;
  let blockStatus = 0;
  let lowBudget = false;
  let pollIntervalMs = 0;
  let tokens = BUCKET.size;
  let tokensAt = null;
  const stats = { full: 0, since: 0, notModified: 0, cached: 0 };

  const snapshot = () => comments.slice();

  function replaceAll(list) {
    comments = list.slice();
    positions = new Map(comments.map((comment, index) => [commentKey(comment), index]));
  }

  function merge(list) {
    for (const comment of list) {
      const id = commentKey(comment);
      const at = positions.get(id);
      if (at === undefined) {
        positions.set(id, comments.length);
        comments.push(comment);
      } else {
        comments[at] = comment;
      }
    }
  }

  function sinceStamp() {
    let newest = -Infinity;
    for (const comment of comments) {
      const time = Date.parse(comment.updated_at || comment.updatedAt || comment.created_at || '');
      if (Number.isFinite(time) && time > newest) newest = time;
    }
    return Number.isFinite(newest) ? isoSeconds(newest - SLACK_MS) : null;
  }

  function takeToken(now) {
    if (tokensAt === null) tokensAt = now;
    tokens = Math.min(BUCKET.size, tokens + (now - tokensAt) / BUCKET.refillMs);
    tokensAt = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  }

  function noteRate(rate, now) {
    if (!rate) return;
    lowBudget = rate.remaining != null && rate.remaining < LOW_BUDGET;
    // GitHub: when a response carries x-poll-interval, wait at least that long.
    pollIntervalMs = rate.pollIntervalMs || 0;
    if (rate.remaining === 0 && rate.resetAt) blockedUntil = Math.max(blockedUntil, now + Math.max(0, rate.resetAt - rate.now));
  }

  function rateError(now) {
    return Object.assign(new Error('gh api request failed'), {
      status: blockStatus || 429,
      retryAfterMs: Math.max(0, blockedUntil - now),
    });
  }

  async function fetchFull() {
    stats.full += 1;
    const { comments: list } = await github.listComments({ repo, issue });
    replaceAll(list);
    lastFullAt = clock();
    etag = null;
    etagSince = null;
  }

  async function fetchSince() {
    const since = sinceStamp();
    const result = await github.listCommentsSince({ repo, issue, since, etag: since === etagSince ? etag : null });
    noteRate(result.rate, clock());
    if (result.notModified) {
      stats.notModified += 1;
      return;
    }
    stats.since += 1;
    if (result.comments.length >= PAGE) {
      // More changed than one page holds: fall back to a full read.
      await fetchFull();
      return;
    }
    merge(result.comments);
    etag = result.etag || null;
    etagSince = since;
  }

  async function network(startedAt) {
    lastStartedAt = startedAt;
    try {
      const incremental = comments && typeof github.listCommentsSince === 'function'
        && startedAt - lastFullAt < FULL_RESYNC_MS;
      if (incremental) await fetchSince();
      else await fetchFull();
      blockStatus = 0;
      return snapshot();
    } catch (error) {
      if (error.status === 403 || error.status === 429) {
        blockStatus = error.status;
        // GitHub's own Retry-After / x-ratelimit-reset wins; without one, wait a minute.
        blockedUntil = Math.max(blockedUntil, clock() + (error.retryAfterMs || RATE_BLOCK_MS));
      }
      throw error;
    }
  }

  // maxAgeMs: reuse a read that started this recently. fresh: skip the token bucket
  // (used right before a post, which needs the newest seq). woken: a push wake says the
  // thread changed, so skip the minimum gap but still spend a token from the bucket.
  function read(options = {}) {
    const { maxAgeMs = 0, fresh = false, woken = false, clock: callerClock } = options;
    if (callerClock) clock = callerClock;
    const now = clock();
    if (inflight) {
      // Join a read only if it is as fresh as this caller needs; otherwise queue behind
      // it (GitHub asks for serial requests) and read again.
      if (inflight.startedAt >= now - (fresh ? 0 : maxAgeMs)) return inflight.run;
      return inflight.run.catch(() => {}).then(() => read(options));
    }
    if (comments && !fresh && maxAgeMs > 0 && now - lastStartedAt <= maxAgeMs) {
      stats.cached += 1;
      return Promise.resolve(snapshot());
    }
    if (now < blockedUntil) return Promise.reject(rateError(now));
    if (comments && !fresh) {
      const gap = woken ? 0 : Math.max(lowBudget ? LOW_GAP_MS : MIN_GAP_MS, pollIntervalMs);
      if (now - lastStartedAt < gap || !takeToken(now)) {
        stats.cached += 1;
        return Promise.resolve(snapshot());
      }
    }
    const run = network(now);
    const entry = { run, startedAt: now };
    inflight = entry;
    const clear = () => { if (inflight === entry) inflight = null; };
    run.then(clear, clear);
    return run;
  }

  // A comment we just posted is part of the thread; no need to read it back.
  function add(comment) {
    if (comments && comment) merge([comment]);
  }

  return { read, add, stats, get size() { return comments ? comments.length : 0; } };
}
