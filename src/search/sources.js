// Reads what search-everything looks through, read only, on each search.
// Slate and Shelf are read from their files the way their own pages read them. Decision cards come
// from coord.listCards(), which does not sweep claims. One-inbox sources are only collected, never
// acted on, and the Board ask source is left out: the palette already reads Board asks, and a
// keystroke must not cost a Board request.

import { createShelf } from '../shelf/shelf.js';
import { openSlate } from '../slate/store.js';
import { SOURCES } from '../inbox/sources/index.js';
import { collectDocs, readQuery, searchEverything } from './everything.js';

export { readQuery };

const LOCAL_SOURCES = SOURCES.filter((source) => source.kind !== 'board-ask');
const NO_MENTIONS = { list: () => ({ items: [] }) };

export function createEverything({
  dataDir, registry, inbox, coord, mentions, store, threads = () => [], now = Date.now,
}) {
  const slate = dataDir ? openSlate({ dataDir }) : null;
  const shelf = dataDir ? createShelf({ dataDir }) : null;
  const unavailable = [];
  // One broken store leaves the others searchable and is named in the reply.
  const attempt = (name, read, fallback) => {
    try {
      return read();
    } catch {
      unavailable.push(name);
      return fallback;
    }
  };

  function read() {
    unavailable.length = 0;
    const agents = attempt('seats', () => registry?.list() ?? [], []);
    const roomRows = attempt('inbox', () => agents.flatMap((agent) => (inbox?.list(agent.id).items ?? [])
      .map((item) => ({
        id: `message:${agent.id}:${item.id}`, kind: 'message', agent: agent.id,
        text: item.text, at: item.at, threadId: item.threadId,
      }))), []);
    const ctx = { coord, registry, store, dataDir, mentions: mentions ?? NO_MENTIONS, now };
    const sourceRows = LOCAL_SOURCES.flatMap((source) => attempt('inbox', () => {
      const rows = source.collect(ctx);
      // Only plain lists count: a source that would wait on the network is skipped.
      return Array.isArray(rows) ? rows : [];
    }, []));
    return {
      agents,
      threads: attempt('messages', () => threads(), []),
      slate: slate ? attempt('slate', () => slate.shelves(), null) : null,
      cards: attempt('decisions', () => coord?.listCards() ?? [], []),
      inbox: [...roomRows, ...sourceRows],
      shelf: shelf ? attempt('shelf', () => shelf.view(), null) : null,
    };
  }

  return {
    search(raw) {
      const query = readQuery(raw);
      // An empty query reads nothing.
      if (!query) return searchEverything([], query);
      const found = searchEverything(collectDocs(read()), query);
      return { ...found, ...(unavailable.length && { unavailable: [...new Set(unavailable)] }) };
    },
  };
}
