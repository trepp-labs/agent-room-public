import { readBoardStatus } from '../../api/lane5-asks-health.js';
import { deckUrl, serviceOrigin } from '../../board/read-client.js';

// Open Board asks, read GET-only through ctx.boardClient. Acting on one means opening the Deck.
// Contract: docs/inbox-contract.md.
export const kind = 'board-ask';

const CACHE_MS = 5_000;
const TIMEOUT_MS = 4_000;
// A down Board is asked once per 5 s, not once per inbox read.
const reads = new WeakMap();

function readStatus(boardClient, now) {
  const hit = reads.get(boardClient);
  if (hit && now < hit.expiresAt) return hit.status;
  const status = boardClient.getJson('/api/status', { signal: AbortSignal.timeout(TIMEOUT_MS) });
  reads.set(boardClient, { status, expiresAt: now + CACHE_MS });
  return status;
}

export async function collect({ boardClient, now }) {
  if (!boardClient) return []; // a room built without a Board has no asks to show
  const board = readBoardStatus(await readStatus(boardClient, now()));
  if (!board) throw new Error('Board status is stale or incomplete');
  const link = `${serviceOrigin(deckUrl())}/#asks`;
  return board.asks.map((ask) => ({
    id: `${kind}:${ask.id}`,
    kind,
    text: ask.title,
    at: Number.isFinite(Date.parse(ask.created_at)) ? ask.created_at : board.updatedAt,
    actions: ['open', 'skip'],
    link,
  }));
}
