import { redactSecrets } from '../transports/redact.js';
import { boardUrl, createReadClient, deckUrl, serviceOrigin } from '../board/read-client.js';

const SEATS = {
  claude: { label: 'Claude seats', aliases: ['claude', 'claude-hub', 'claude-session', 'claude-subagent'] },
  gpt: { label: 'Codex seats', aliases: ['codex', 'codex-sol', 'codex-astra', 'gpt', 'chatgpt-dot'] },
  grok: { label: 'Grok seats', aliases: ['grok', 'grok-bot', 'top-dawg'] },
};
const STATUS_SOURCES = ['Agent activity', 'Activity ledger', 'Board'];
const CACHE_MS = 5_000;
const TIMEOUT_MS = 3_000;
const STALE_MS = 120_000; // The Board publishes roughly once a minute.
const SKEW_MS = 60_000; // A publish time further ahead of our clock than this proves nothing.

function seatId(label) {
  const seat = label.toLowerCase().trim().replace(/^t3-/, '');
  return Object.keys(SEATS).find((id) => SEATS[id].aliases.includes(seat));
}

function text(value) {
  return redactSecrets(typeof value === 'string' ? value : '').trim();
}

function timestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

export function projectLiveStatus(snapshot, now) {
  const build = snapshot?.now?.build;
  if (!Array.isArray(snapshot?.agents) || !Array.isArray(build?.rows)) {
    throw new Error('Invalid Board status');
  }
  const updatedAt = timestamp(snapshot.updated_at);
  const agents = Object.fromEntries(Object.entries(SEATS).map(([id, { label }]) => [
    id, { label, activity: [], builds: [] },
  ]));
  for (const row of snapshot.agents) {
    const id = seatId(text(row?.who).split(/\s+/, 1)[0]);
    if (!id) continue;
    agents[id].activity.push({
      task: text(row.what),
      state: text(row.state) || 'unknown',
      since: timestamp(row.since),
    });
  }
  // Newest first, but a row with no time, or one more than SKEW_MS ahead, never outranks a usable one:
  // the awareness view keeps only the first row per seat.
  const usable = (row) => row.since !== null && Date.parse(row.since) <= now + SKEW_MS;
  for (const { activity } of Object.values(agents)) {
    activity.sort((a, b) => (usable(b) - usable(a)) || ((Date.parse(b.since) || 0) - (Date.parse(a.since) || 0)));
  }
  let unassignedBuilds = 0;
  for (const row of build.rows) {
    const title = text(row?.title);
    const id = row?.kind === 'building' && seatId(title.split(' · ', 1)[0]);
    if (id) agents[id].builds.push(title);
    else unassignedBuilds++;
  }
  const reportedStale = Array.isArray(snapshot.now.stale) ? snapshot.now.stale : [];
  const staleSources = STATUS_SOURCES.filter((source) => reportedStale.includes(source));
  const age = now - Date.parse(updatedAt);
  const stale = !updatedAt || age >= STALE_MS || age < -SKEW_MS || snapshot.live !== true
    || staleSources.length > 0;
  return {
    agents, updatedAt, stale, staleSources, unassignedBuilds,
    moreBuilds: Number.isSafeInteger(build.more) && build.more > 0 ? build.more : 0,
  };
}

// One plain line on why the Board read failed. No URL, header or body text: just the kind of failure.
export function boardReadError(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return `Board did not answer within ${TIMEOUT_MS / 1000} s`;
  const status = /^HTTP (\d{3})$/.exec(err?.message ?? '')?.[1];
  if (status) return `Board answered HTTP ${status}`;
  if (err instanceof SyntaxError || err?.message === 'Invalid Board status') return 'Board sent a status the room cannot read';
  if (err?.cause?.code === 'ECONNREFUSED') return 'Board refused the connection';
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(err?.cause?.code)) return 'Board host not found';
  return 'Board could not be reached';
}

export function createLiveStatus({
  board = boardUrl(),
  deck = deckUrl(),
  fetcher,
  now = Date.now,
  boardClient,
} = {}) {
  const client = boardClient ?? createReadClient({ base: board, fetcher, now, timeoutMs: TIMEOUT_MS });
  const boardOrigin = client.origin;
  const deckOrigin = serviceOrigin(deck);
  const links = {
    board: boardOrigin && `${boardOrigin}/now`,
    deck: deckOrigin && `${deckOrigin}/`,
  };
  let lastGood = null;
  let result;
  let expiresAt = 0;
  let inFlight;

  async function refresh() {
    try {
      const snapshot = await client.getJson('/api/status', { signal: AbortSignal.timeout(TIMEOUT_MS) });
      // fetchedAt: when the room last read the Board. updatedAt stays the Board's own publish time.
      lastGood = { ...projectLiveStatus(snapshot, now()), fetchedAt: new Date(now()).toISOString() };
      result = { ...lastGood, links, reachable: true };
    } catch (err) {
      result = { ...lastGood, links, reachable: false, stale: true, error: boardReadError(err) };
    }
    expiresAt = now() + CACHE_MS;
  }

  return async () => {
    if (result && now() < expiresAt) return result;
    inFlight ??= refresh().finally(() => { inFlight = undefined; });
    await inFlight;
    return result;
  };
}

export function compactLiveStatus(status, profile) {
  if (!status.agents) return status;
  return {
    ...status,
    agents: Object.fromEntries(Object.entries(status.agents).map(([id, { label, activity, builds }]) => [id, id === profile
      ? { label, activity, builds }
      : { label, activity: activity.slice(0, 1), activityCount: activity.length, buildCount: builds.length }])),
  };
}
