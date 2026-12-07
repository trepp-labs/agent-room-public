import { DECK_URL } from '../coordinator/decision-cards.js';
import { ACTIONS, inboxItem, splitId } from './item.js';
import { ROOM_KINDS } from './lane9-room-inbox.js';
import { registerInboxParking, withParkedItems } from './park.js';
import { applyCap, capLine, readCap } from './waiting-cap.js';

// The one inbox: room rows and every source in one list. Contract: docs/inbox-contract.md.
const SOURCE_MS = 2_000;

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

// Only open cards addressed to Warren wait on him.
const waitsOnWarren = (row) => row.kind !== 'decision' || (row.card.status === 'open' && row.card.addressedTo === 'warren');

function fromRoom(row) {
  if (row.kind === 'decision') {
    const { card } = row;
    // A gate stays in the Deck: the card links there and offers no pick.
    const gated = card.gateFlags.length > 0;
    return {
      id: row.id, kind: 'decision', agent: card.from, text: card.prompt, at: card.createdAt, waiting: true,
      actions: gated ? ['open', 'skip'] : ['approve', 'skip'],
      link: gated ? DECK_URL : null,
      detail: { options: card.options, banner: card.banner, gateFlags: card.gateFlags },
    };
  }
  const reply = row.kind === 'message' ? ['edit'] : [];
  return {
    id: row.id, kind: row.kind, agent: row.agentId, text: row.text, at: row.at, threadId: row.threadId,
    actions: row.threadId ? [...reply, 'open', 'skip'] : ['skip'],
  };
}

function collect(source, ctx) {
  let timer;
  return Promise.race([
    Promise.resolve().then(() => source.collect(ctx)),
    new Promise((_, reject) => { timer = setTimeout(reject, SOURCE_MS, new Error(`${source.kind} timed out`)); }),
  ]).finally(() => clearTimeout(timer));
}

// `reply(threadId, text)` posts Warren's words through the room's own message route.
export function createInboxHub({ roomInbox, sources, ctx = {}, dataDir, reply }) {
  const parking = registerInboxParking(ctx.coord, { dataDir, now: ctx.now }, async () => {
    const { items } = await read();
    return roomInbox.list(items).items;
  });
  // Every item, valid and unskipped or not, plus which kinds answered. One bad item or source never empties the list.
  async function read() {
    const health = {};
    const items = [];
    const take = (kind, fields) => {
      try {
        const item = inboxItem(fields);
        if (item.kind !== kind) throw new Error(`a ${kind} source returned ${item.kind}`);
        items.push(item);
      } catch {
        health[kind] = 'error';
      }
    };
    for (const kind of ROOM_KINDS) health[kind] = 'ok';
    for (const row of roomInbox.rows()) if (waitsOnWarren(row)) take(row.kind, fromRoom(row));
    const settled = await Promise.allSettled(sources.map((source) => collect(source, ctx)));
    sources.forEach((source, i) => {
      const { status, value } = settled[i];
      health[source.kind] = 'ok';
      if (status !== 'fulfilled' || !Array.isArray(value)) health[source.kind] = 'error';
      else for (const fields of value) take(source.kind, fields);
    });
    return { items, health };
  }

  async function list() {
    const { items, health } = await read();
    const { items: unskipped, undoToken } = roomInbox.list(items.sort((a, b) => b.at.localeCompare(a.at)));
    const parked = withParkedItems(unskipped, parking?.list() ?? []);
    const parkedIds = new Set(parked.map(({ id }) => id));
    const open = unskipped.filter(({ id }) => !parkedIds.has(id));
    const cap = readCap(dataDir);
    const { active, queued } = applyCap(open, cap);
    const line = capLine({ active, queued, cap });
    for (const source of sources) {
      if (source.quietHealth === true && health[source.kind] === 'ok') delete health[source.kind];
    }
    return { items: active, queued, parked, cap, line, waitingCount: open.filter((item) => item.waiting).length, undoToken, sources: health };
  }

  async function act(body) {
    const { id, action, choice, text } = body ?? {};
    if (typeof id !== 'string' || !ACTIONS.includes(action) ||
      ![choice, text].every((value) => value === undefined || typeof value === 'string')) {
      fail(400, 'id and a known action required');
    }
    const { items, health } = await read();
    const item = roomInbox.list(items).items.find((row) => row.id === id);
    if (!item || parking?.isParked(id)) fail(404, 'no such inbox item');
    if (!item.actions.includes(action)) fail(409, `${action} is not offered on this item`);
    const { kind, sourceId } = splitId(id);
    if (action === 'open') fail(400, 'open is followed in the browser, not posted');
    if (action === 'skip') {
      const listed = Object.keys(health).filter((key) => health[key] === 'ok');
      roomInbox.done({ id }, { rows: items, kinds: listed });
    } else if (kind === 'decision' && action === 'approve') {
      // The same answer the inbox UI sends. A card is Warren's pick, never an approval.
      ctx.coord.answerCard(sourceId, { by: 'warren', choice });
    } else if (kind === 'message' && action === 'edit') {
      if (!text?.trim()) fail(400, 'text required');
      await reply(item.threadId, text);
    } else {
      const source = sources.find((candidate) => candidate.kind === kind);
      if (!source?.act) fail(409, `${action} is not offered on this item`);
      await source.act(ctx, sourceId, action, { choice, text });
    }
    return list();
  }

  return { list, act };
}
