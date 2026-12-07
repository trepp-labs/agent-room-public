// The room's only path to the Board and the Deck: read JSON with GET. There is no write method on
// purpose; approvals, passkeys and the merge gate stay on the Deck.

export const BOARD_URL = 'https://board.example.ts.net:8446';
export const DECK_URL = 'https://board.example.ts.net:8447';

// ROOM_* is the documented name; *_BASE_URL is what lanes 5 and 7 first shipped with.
export const boardUrl = (env = process.env) => env.ROOM_BOARD_URL || env.BOARD_BASE_URL || BOARD_URL;
export const deckUrl = (env = process.env) => env.ROOM_DECK_URL || env.DECK_BASE_URL || DECK_URL;

export function boardExpiresAt(snapshot, now = Date.now()) {
  const published = typeof snapshot?.updated_at === 'string' ? Date.parse(snapshot.updated_at) : NaN;
  const expires = published + 120_000; // The Board publishes about once a minute.
  return snapshot?.live === true && published <= now && now < expires ? expires : null;
}

export function boardStaleSources(snapshot) {
  const stale = snapshot?.now?.stale;
  return Array.isArray(stale) && stale.every((source) => typeof source === 'string' && source.trim()) ? stale : null;
}

export function hasBoardAsks(snapshot) {
  return Array.isArray(snapshot?.asks) && snapshot.asks.every((row) =>
    typeof row?.id === 'string' && row.id.trim() && typeof row.title === 'string' && row.title.trim());
}

export function hasBoardBlockers(snapshot) {
  return Array.isArray(snapshot?.now?.stuck) && snapshot.now.stuck.every((row) =>
    typeof row?.title === 'string' && row.title.trim());
}

// The origin of an http(s) URL without credentials, else null.
export function serviceOrigin(value) {
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.origin;
  } catch { /* invalid URL */ }
  return null;
}

export function createReadClient({
  base,
  fetcher = (...args) => globalThis.fetch(...args),
  timeoutMs = 3_000,
  ttlMs = 8_000,
  now = () => Date.now(),
  cache = new Map(),
  maxEntries = 64,
} = {}) {
  const origin = serviceOrigin(base);
  const pending = new Map();

  async function read(href) {
    const response = await fetcher(href, {
      method: 'GET',
      redirect: 'error',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel?.();
      throw new Error(`HTTP ${response.status}`);
    }
    const data = await response.json();
    const at = now();
    for (const [key, hit] of cache) if (hit.expiresAt <= at) cache.delete(key);
    if (ttlMs > 0) cache.set(href, { data, expiresAt: at + ttlMs });
    while (cache.size && cache.size > maxEntries) cache.delete(cache.keys().next().value);
    return data;
  }

  return Object.freeze({
    origin,
    async getJson(path, { signal } = {}) {
      if (!origin) throw new Error('Board or Deck URL must be http(s) without credentials');
      const url = new URL(path, origin);
      if (url.origin !== origin || url.username || url.password) throw new Error('Board or Deck path must stay on its origin without credentials');
      url.hash = '';
      const href = url.href;
      signal?.throwIfAborted();
      const hit = cache.get(href);
      if (hit && hit.expiresAt > now()) return hit.data;
      if (!pending.has(href)) pending.set(href, read(href).finally(() => pending.delete(href)));
      const request = pending.get(href);
      if (!signal) return request;

      // A caller's deadline ends its wait without aborting the shared request.
      let abort;
      try {
        return await Promise.race([request, new Promise((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
        })]);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    },
  });
}
