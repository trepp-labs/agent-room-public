import {
  boardExpiresAt, boardStaleSources, boardUrl as defaultBoard, createReadClient, deckUrl as defaultDeck, hasBoardBlockers,
} from '../board/read-client.js';

const CACHE_MS = 5_000;
const TIMEOUT_MS = 2_000;

export function createNowStrip({
  boardUrl = defaultBoard(),
  deckUrl = defaultDeck(),
  fetcher,
  boardClient,
} = {}) {
  const board = boardClient ?? createReadClient({ base: boardUrl, fetcher, timeoutMs: TIMEOUT_MS });
  const deck = createReadClient({ base: deckUrl, fetcher, timeoutMs: TIMEOUT_MS });
  const links = { deck: deck.origin && `${deck.origin}/#needs-h`, board: board.origin && `${board.origin}/now` };
  let snapshot;
  let expiresAt = 0;

  // Keep a failed request distinct from an incomplete JSON response.
  const read = (client, path, signal) => client.getJson(path, { signal }).catch(() => undefined);

  async function refresh() {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    return Promise.all([
      read(board, '/api/status', signal),
      read(board, '/api/glance', signal),
      read(deck, '/api/deck', signal),
    ]);
  }

  function project([status, glance, approvals]) {
    if (status === undefined && glance === undefined) return { board: null, links, unreachable: 'Board' };
    const now = Date.now();
    const statusExpiry = boardExpiresAt(status, now);
    const glanceExpiry = boardExpiresAt(glance, now);
    const staleSources = boardStaleSources(status);
    const stuck = statusExpiry && staleSources?.length === 0 && hasBoardBlockers(status) ? status.now.stuck.length : null;
    const counts = [status?.needs_you?.count, glance?.needs_you?.count];
    const requests = approvals?.requests;
    const hasRequests = Array.isArray(requests) && requests.every((request) =>
      typeof request?.status === 'string' && request.status.trim());
    // Board counts can already include Deck approvals.
    const needsYou = statusExpiry && glanceExpiry && hasRequests &&
      counts.every((count) => Number.isSafeInteger(count) && count >= 0)
      ? Math.max(requests.filter((request) => request.status === 'pending').length, ...counts) : null;
    return {
      board: { needsYou, stuck, staleSources }, links, updatedAt: status?.updated_at,
      expiresAt: needsYou === null ? statusExpiry : Math.min(statusExpiry, glanceExpiry),
      unreachable: status === undefined ? 'Board status'
        : glance === undefined ? 'Board glance' : approvals === undefined ? 'Deck' : undefined,
      stale: [[status, statusExpiry], [glance, glanceExpiry]].some(([feed, expiry]) =>
        !expiry && feed?.live === true && typeof feed.updated_at === 'string' && Date.parse(feed.updated_at) <= now),
    };
  }

  return function getNowStrip() {
    const now = Date.now();
    if (now >= expiresAt) {
      expiresAt = now + CACHE_MS;
      snapshot = refresh().then((feeds) => ({ feeds, checkedAt: Date.now() }));
    }
    return snapshot.then(({ feeds, checkedAt }) => ({ ...project(feeds), checkedAt }));
  };
}

export function roomInbox(agents, inbox) {
  const items = agents.flatMap(({ id }) => inbox.list(id).items
    .filter((item) => item.unread)
    .map((item) => ({ ...item, agent: id })));
  items.sort((a, b) => b.at.localeCompare(a.at));
  return { unread: items.length, items };
}
