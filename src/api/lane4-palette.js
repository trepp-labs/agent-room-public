// Lane 4: typed results for the command palette (GET /api/search).
// The room only READS the Board: one GET to /api/status, short timeout, short cache.
// Asks and stuck PRs only link out to the Deck, the Board and GitHub; nothing here approves or merges.

import {
  BOARD_URL, DECK_URL, boardExpiresAt, boardStaleSources, boardUrl as defaultBoard, createReadClient,
  deckUrl as defaultDeck, hasBoardAsks, hasBoardBlockers, serviceOrigin,
} from '../board/read-client.js';

export { BOARD_URL, DECK_URL };

const TYPE_ORDER = { bot: 0, thread: 1, ask: 2, pr: 3 };
const LIMIT = 50;

function baseUrl(raw) {
  const origin = serviceOrigin(raw);
  if (!origin) throw new Error(`board/deck url must be http(s): ${raw}`);
  return origin;
}

export function createBoardReader({
  boardUrl = defaultBoard(),
  deckUrl = defaultDeck(),
  fetch,
  ttlMs = 5_000,
  timeoutMs = 2_500,
  now = Date.now,
  boardClient,
} = {}) {
  const board = baseUrl(boardUrl);
  const deck = baseUrl(deckUrl);
  const client = boardClient ?? createReadClient({ base: board, fetcher: fetch, timeoutMs, ttlMs, now });
  let cached = null;
  let pending = null;

  async function load() {
    try {
      // GET only: the Deck and the merge gate own every write.
      const data = await client.getJson('/api/status', { signal: AbortSignal.timeout(timeoutMs) });
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: `Board unreachable (${err.cause?.code || err.message})` };
    }
  }

  return {
    board,
    deck,
    // Failures are cached too, so a dead Board costs one timeout per ttl, not one per keystroke.
    async status() {
      if (!cached || now() - cached.at >= ttlMs) {
        pending ??= load().then((value) => {
          cached = { at: now(), value };
          pending = null;
        });
        await pending;
      }
      const result = cached.value;
      if (!result.ok) return result;
      const { data } = result;
      const expiresAt = boardExpiresAt(data, now());
      if (!expiresAt || boardStaleSources(data)?.length !== 0
        || !hasBoardAsks(data) || !hasBoardBlockers(data)) {
        return { ok: false, error: 'Board status unknown' };
      }
      return { ...result, expiresAt };
    },
  };
}

// Subsequence match with bonuses for contiguous runs, word starts and a plain substring hit.
// Returns null when the needle does not match.
export function fuzzyScore(needle, hay) {
  const n = needle.trim().toLowerCase();
  const h = String(hay ?? '').toLowerCase();
  if (!n) return 0;
  const at = h.indexOf(n);
  if (at >= 0) {
    const wordStart = at === 0 || /[^a-z0-9]/.test(h[at - 1]);
    return 1000 + (wordStart ? 200 : 0) - Math.min(at, 100);
  }
  let score = 0;
  let from = 0;
  let prev = -2;
  for (const ch of n) {
    if (/\s/.test(ch)) continue;
    const i = h.indexOf(ch, from);
    if (i < 0) return null;
    score += 10;
    if (i === prev + 1) score += 15;
    if (i === 0 || /[^a-z0-9]/.test(h[i - 1])) score += 20;
    score -= Math.min(i - from, 10);
    prev = i;
    from = i + 1;
  }
  return score;
}

const GITHUB_PR = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const DECK_ASK = /^ask-[0-9a-f]{16}$/;

export function boardItems(status, { board, deck }) {
  const data = status?.ok ? status.data : null;
  if (!data) return [];
  const asks = Array.isArray(data.asks) ? data.asks : [];
  const stuck = Array.isArray(data.now?.stuck) ? data.now.stuck : [];
  const items = [];
  for (const ask of asks) {
    if (!ask || typeof ask.id !== 'string' || typeof ask.title !== 'string') continue;
    const progress = ask.total ? ` · ${ask.done}/${ask.total}` : '';
    items.push({
      type: 'ask',
      id: ask.id,
      title: ask.title,
      detail: `Board ask ${ask.id}${progress} · answer on the Deck`,
      // The Deck deep-links only its own ask ids (#ask-<16 hex>); Board ask ids open the Deck's list.
      target: DECK_ASK.test(ask.id) ? `${deck}/#${ask.id}` : `${deck}/`,
      external: true,
      search: `${ask.title} ${ask.id} ask`,
    });
  }
  for (const pr of stuck) {
    if (!pr || !Number.isInteger(pr.pr)) continue;
    const url = typeof pr.url === 'string' && GITHUB_PR.test(pr.url) ? pr.url : null;
    const repo = url ? url.split('/')[4] : '';
    const reason = Array.isArray(pr.gate_reasons) && pr.gate_reasons[0]?.name;
    items.push({
      type: 'pr',
      id: `${repo}#${pr.pr}`,
      title: `${repo}#${pr.pr} ${pr.title ?? ''}`.trim(),
      detail: [pr.kind, pr.detail, reason].filter((part) => typeof part === 'string' && part).join(' · '),
      target: url ?? `${board}/now`,
      external: true,
      links: [{ label: 'Board /now', url: `${board}/now` }],
      search: `${repo} ${pr.pr} #${pr.pr} ${pr.title ?? ''} stuck pr`,
    });
  }
  return items;
}

export function roomItems({ agents, threads }) {
  const names = new Map(agents.map((agent) => [agent.id, agent.name]));
  return [
    ...agents.map((agent) => ({
      type: 'bot',
      id: agent.id,
      title: agent.name,
      detail: [agent.role, agent.presence?.status].filter(Boolean).join(' · '),
      target: `#/agents/${agent.id}`,
      external: false,
      search: `${agent.name} ${agent.id} ${agent.tag ?? ''} ${agent.role ?? ''}`,
    })),
    ...threads.map((thread) => ({
      type: 'thread',
      id: thread.id,
      title: thread.title,
      detail: thread.room
        ? `${thread.title} · ${thread.unread ?? 0} unread`
        : thread.shared
          ? `Everyone seated · ${thread.count} ${thread.count === 1 ? 'message' : 'messages'}`
          : `${names.get(thread.agent) ?? thread.agent} · ${thread.count} ${thread.count === 1 ? 'message' : 'messages'}`,
      target: `#/threads/${thread.id}`,
      external: false,
      search: thread.room
        ? `${thread.title} ${thread.room}`
        : thread.shared
          ? `${thread.title} shared`
          : `${thread.title} ${thread.project?.path ?? ''} ${names.get(thread.agent) ?? ''} ${thread.agent}`,
    })),
  ];
}

export function rank(items, query) {
  const perType = {};
  // Empty query: every row ties at 0, so cap each type or many threads push the Board items past LIMIT.
  const fits = ({ item }) => query.trim() || (perType[item.type] = (perType[item.type] ?? 0) + 1) <= LIMIT / 4;
  return items
    .map((item) => ({ item, score: fuzzyScore(query, item.search) }))
    .filter((row) => row.score !== null)
    .sort((a, b) => b.score - a.score
      || TYPE_ORDER[a.item.type] - TYPE_ORDER[b.item.type]
      || a.item.title.localeCompare(b.item.title))
    .filter(fits)
    .slice(0, LIMIT)
    .map(({ item: { search, ...item } }) => item);
}

export function createPalette(reader = createBoardReader()) {
  return {
    async search(query, room) {
      const status = await reader.status();
      const items = [...roomItems(room), ...boardItems(status, reader)];
      return {
        results: rank(items, query),
        board: status.ok
          ? { ok: true, url: reader.board, deck: reader.deck, updatedAt: status.data.updated_at,
              expiresAt: status.expiresAt }
          : { ok: false, url: reader.board, deck: reader.deck, error: status.error },
      };
    },
  };
}

export function compactPalette({ results, board }) {
  return {
    results: results.map(({ type, title, detail, target, external, links }) => ({
      type, title, detail, target, external, links: links?.map(({ url }) => ({ url })),
    })),
    board: { ok: board.ok, updatedAt: board.updatedAt, expiresAt: board.expiresAt },
  };
}
