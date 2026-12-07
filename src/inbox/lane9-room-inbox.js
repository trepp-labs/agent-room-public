import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJson, writeAtomic } from '../durable.js';
import { BANNER } from '../coordinator/decision-cards.js';
import { grokQueueId } from '../transports/hub.js';
import { openInbox } from './inbox.js';

// The kinds this store lists itself. The one inbox (hub.js) adds its sources' rows on skip.
export const ROOM_KINDS = Object.freeze(['message', 'delivery', 'decision']);
const NO_SOURCES = Object.freeze({ rows: [], kinds: [] });

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

export function createRoomInbox({ dataDir, registry, inbox, coordinator }) {
  const file = path.join(dataDir, 'room-inbox.json');
  let completion = readJson(file, { done: [], undo: null });

  function items() {
    const delivery = openInbox(dataDir);
    const rows = registry.list().flatMap((agent) => [
      ...inbox.list(agent.id).items.map((item) => ({
        id: `message:${agent.id}:${item.id}`, kind: 'message', agent: agent.name, agentId: agent.id,
        text: item.text, at: item.at, threadId: item.threadId,
      })),
      ...[agent.id, grokQueueId(agent.id)].flatMap((key) => delivery.pending(key)).map((item) => ({
        id: `delivery:${item.id}`, kind: 'delivery', agent: agent.name, agentId: agent.id,
        text: item.text, at: item.enqueuedAt, threadId: item.meta.chatId ?? null,
      })),
    ]);
    for (const card of coordinator.listCards()) {
      rows.push({
        id: `decision:${card.id}`, kind: 'decision', text: card.prompt, at: card.createdAt,
        card: { ...card, banner: card.banner ?? BANNER },
      });
    }
    return rows.sort((a, b) => b.at.localeCompare(a.at));
  }

  function list(rows = items()) {
    const done = new Set(completion.done);
    return { items: rows.filter((item) => !done.has(item.id)), undoToken: completion.undo?.token ?? null };
  }

  function save(next, rows, kinds) {
    const currentIds = new Set(rows.map((item) => item.id));
    // Forget a skip only once its kind was read and the row is gone; a source that was down keeps its skips.
    const listed = (id) => kinds.includes(id.slice(0, id.indexOf(':')));
    const persisted = { ...next, done: next.done.filter((id) => currentIds.has(id) || !listed(id)) };
    try {
      writeAtomic(file, JSON.stringify(persisted));
    } catch {
      fail(500, 'Could not save inbox changes');
    }
    completion = persisted;
  }

  return {
    rows: items,
    list,
    done(body, sources = NO_SOURCES) {
      if (typeof body?.id !== 'string') fail(400, 'inbox item id required');
      const rows = [...items(), ...sources.rows];
      const kinds = [...ROOM_KINDS, ...sources.kinds];
      if (completion.done.includes(body.id)) return list(rows);
      if (!rows.some((item) => item.id === body.id)) fail(404, 'no such room inbox item');
      save({ done: [...completion.done, body.id], undo: { id: body.id, token: randomUUID() } }, rows, kinds);
      return list(rows);
    },
    undo(body) {
      if (typeof body?.token !== 'string') fail(400, 'inbox undo token required');
      if (completion.undo?.token !== body.token) fail(409, 'This inbox action can no longer be undone');
      const rows = items();
      save({ done: completion.done.filter((id) => id !== completion.undo.id), undo: null }, rows, ROOM_KINDS);
      return list(rows);
    },
  };
}
