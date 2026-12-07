import path from 'node:path';
import { readJson } from '../../durable.js';
import { buildDayRetro } from '../../house/day-retro.js';
import { requireSlateLoopback } from '../../slate/http.js';
import { createSteerQueue } from '../../steer/queue.js';

const LOOPBACK_PEER = new Set(['127.0.0.1', '::ffff:127.0.0.1']);

// GET /api/day-retro: today's retro as facts, read-only and loopback only. Each source is read on
// its own; one that fails becomes "unknown" in the answer instead of failing the whole read.
export default function dayRetro({ dataDir, registry, store, coord, send, now = Date.now }) {
  const steer = createSteerQueue({ dataDir });
  const attempt = (read) => {
    try { return read(); } catch { return null; }
  };
  return {
    name: 'day-retro',
    match(_req, { pathname }) {
      return pathname === '/api/day-retro';
    },
    handle(req, res) {
      try {
        requireSlateLoopback(req);
      } catch (error) {
        return send(res, error.status ?? 403, { error: error.message });
      }
      // The header check above does not see the socket. Read nothing for a non-loopback peer.
      if (!LOOPBACK_PEER.has(req.socket?.remoteAddress)) return send(res, 403, { error: 'loopback required' });
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        return send(res, 405, { error: 'GET only' });
      }
      const state = coord?.state;
      const tasks = attempt(() => (state?.tasks && typeof state.tasks === 'object' ? Object.values(state.tasks) : null));
      const cards = attempt(() => (state?.cards && typeof state.cards === 'object' ? Object.values(state.cards) : null));
      const chats = attempt(() => (Array.isArray(store?.chats) ? store.chats : null));
      const notes = attempt(() => steer.list());
      const words = attempt(() => {
        const file = readJson(path.join(dataDir, 'seat-status.json'), { version: 1, seats: {} });
        return file?.version === 1 && file.seats && typeof file.seats === 'object' ? file.seats : null;
      });
      const agents = attempt(() => registry.list()) ?? [];
      return send(res, 200, buildDayRetro({ agents, tasks, cards, chats, steer: notes, words, now: now() }));
    },
  };
}
