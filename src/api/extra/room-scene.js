import { IncomingMessage } from 'node:http';
import { createReadClient } from '../../board/read-client.js';
import { createRoomScene } from '../../house/room-scene.js';
import { requireSlateLoopback } from '../../slate/http.js';

const MAX_BYTES = 40_000;
const ENDED_RUN_LIMIT = 8;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

async function readRoom(port, endedRuns) {
  const client = createReadClient({ base: `http://127.0.0.1:${port}`, timeoutMs: 500, ttlMs: 0 });
  const signal = AbortSignal.timeout(500);
  async function get(path) {
    try {
      return await client.getJson(path, { signal });
    } catch { /* Expired or unavailable local data stays unknown. */ }
    return null;
  }

  async function readRuns() {
    const sessions = await get('/api/acp/sessions');
    if (!Array.isArray(sessions)) return [];
    const ended = sessions.filter((row) => typeof row?.id === 'string' && /^[\w-]{1,80}$/.test(row.id) &&
      ['error', 'closed'].includes(row.state)).reverse().slice(0, ENDED_RUN_LIMIT);
    const activeIds = new Set(ended.map(({ id }) => id));
    for (const id of endedRuns.keys()) if (!activeIds.has(id)) endedRuns.delete(id);
    async function detail(id) {
      if (endedRuns.has(id)) return endedRuns.get(id);
      const info = await get(`/api/acp/sessions/${id}`);
      if (info?.id !== id || !Array.isArray(info.events)) return null;
      const run = { id, events: info.events.filter((event) => event?.kind === 'state' && event.state === 'error')
        .map(({ kind, state, seq, at }) => ({ kind, state, seq, at })) };
      endedRuns.set(id, run);
      return run;
    }
    const details = [];
    for (let i = 0; i < ended.length && !signal.aborted; i += 4) {
      details.push(...await Promise.all(ended.slice(i, i + 4).map(({ id }) => detail(id))));
    }
    return details;
  }

  const unified = get('/api/inbox');
  const room = get('/api/room-inbox');
  const [runs, inbox] = await Promise.all([readRuns(), unified]);
  if (Array.isArray(inbox?.items) && Array.isArray(inbox.queued)) {
    return { runs, inboxItems: [...inbox.items, ...inbox.queued] };
  }
  // The unified Inbox can still be collecting its Board source after the scene's deadline.
  const local = await room;
  const inboxItems = (Array.isArray(local?.items) ? local.items : []).flatMap((row) => {
    const card = row?.card;
    return row?.kind === 'decision' && card?.status === 'open' && card.addressedTo === 'warren'
      ? [{ id: row.id, kind: row.kind, agent: card.from, text: card.prompt, at: card.createdAt, waiting: true }] : [];
  });
  return { runs, inboxItems, localOnly: true };
}

function fit(snapshot) {
  const selected = new Set(snapshot.seats.flatMap(({ discussing }) => discussing ? [discussing.threadId] : []));
  const discussions = snapshot.discussions;
  const moves = snapshot.nextMoves;
  const events = snapshot.events;
  snapshot.discussions = discussions.filter(({ threadId }) => selected.has(threadId));
  snapshot.nextMoves = moves.slice(0, 1);
  snapshot.events = [];
  let budget = MAX_BYTES - bytes(snapshot);
  if (budget < 0) return false;

  function append(list, additions) {
    for (const item of additions) {
      const size = Number(list.length > 0) + bytes(item);
      if (size > budget) break;
      list.push(item);
      budget -= size;
    }
  }
  append(snapshot.events, events);
  append(snapshot.nextMoves, moves.slice(1));
  append(snapshot.discussions, discussions.filter(({ threadId }) => !selected.has(threadId)));
  const included = new Set(snapshot.events.map(({ id }) => id));
  for (const reason of snapshot.weather.reasons) {
    if (reason.eventId && !included.has(reason.eventId)) delete reason.eventId;
  }
  return true;
}

export default function roomScene(ctx) {
  const read = createRoomScene(ctx);
  const endedRuns = new Map();
  return {
    name: 'room-scene',
    match(_req, { pathname }) {
      return pathname === '/api/room-scene';
    },
    async handle(req, res) {
      try {
        requireSlateLoopback(req);
      } catch (error) {
        return ctx.send(res, error.status, { error: error.message });
      }
      if (req.socket.remoteAddress !== '127.0.0.1') {
        return ctx.send(res, 403, { error: 'loopback required' });
      }
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return ctx.send(res, 405, { error: 'method not allowed' });
      }
      const port = req.socket.localPort;
      const snapshot = await read(req instanceof IncomingMessage ? readRoom(port, endedRuns) : undefined);
      if (!fit(snapshot)) return ctx.send(res, 503, { error: 'room scene exceeds the snapshot limit' });
      return ctx.send(res, 200, snapshot);
    },
  };
}
