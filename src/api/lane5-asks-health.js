import { redactSecrets } from '../transports/redact.js';
import { boardExpiresAt, boardStaleSources, boardUrl, createReadClient, deckUrl, hasBoardAsks, serviceOrigin } from '../board/read-client.js';

const CACHE_MS = 5_000;
const TIMEOUT_MS = 4_000;
const healthStates = new Map([
  ['ok', 'ok'], ['warn', 'degraded'], ['degraded', 'degraded'], ['down', 'down'],
]);

// A fresh, whole Board status with its asks, else null. The one inbox reads asks through this too.
export function readBoardStatus(status) {
  const expiresAt = boardExpiresAt(status);
  const health = healthStates.get(status?.health?.status);
  if (!expiresAt || boardStaleSources(status)?.length !== 0 || !hasBoardAsks(status) ||
    !health || status.health.checked_at !== status.updated_at) return null;
  return { asks: status.asks, health, updatedAt: status.updated_at, expiresAt };
}

function parseBoard(status) {
  const board = readBoardStatus(status);
  if (!board) return null;
  const { asks, ...rest } = board;
  return {
    openAsks: asks.length,
    topAsk: asks[0] ? redactSecrets(asks[0].title).replace(/\s+/g, ' ').trim() : null,
    ...rest,
  };
}

export function createAsksHealth({
  boardBase = boardUrl(),
  deckBase = deckUrl(),
  fetcher,
  boardClient,
} = {}) {
  const client = boardClient ?? createReadClient({ base: boardBase, fetcher, timeoutMs: TIMEOUT_MS });
  const board = client.origin;
  const deck = serviceOrigin(deckBase);
  const links = {
    // Board ask IDs belong to its work ledger. Deck has its own IDs and an Asks anchor.
    asksUrl: deck && `${deck}/#asks`,
    healthUrl: board && `${board}/health`,
  };
  const unavailable = { openAsks: null, topAsk: null, health: 'unknown', ...links };
  let cached;
  let expiresAt = 0;

  async function readBoard() {
    if (!board) return null;
    try {
      return await client.getJson('/api/status', { signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      return null;
    }
  }

  return async () => {
    if (Date.now() >= expiresAt) {
      expiresAt = Date.now() + CACHE_MS;
      cached = readBoard();
    }
    const status = parseBoard(await cached);
    return status ? { ...status, ...links } : unavailable;
  };
}
