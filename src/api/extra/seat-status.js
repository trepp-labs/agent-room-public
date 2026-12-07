import { createSeatStatus } from '../../house/seat-status.js';
import { requireSlateLoopback } from '../../slate/http.js';

// GET reads every seat's own last word and writes nothing. POST records one, for the local UI and CLI.
export default function seatStatus({ dataDir, registry, readJson, send }) {
  const isSeat = (id) => {
    const agent = registry.get(id);
    return Boolean(agent) && agent.kind !== 'guest';
  };
  const status = createSeatStatus({ dataDir, isSeat });
  return {
    name: 'seat-status',
    match(_req, { pathname }) {
      return pathname === '/api/seat-status';
    },
    async handle(req, res) {
      try {
        requireSlateLoopback(req);
      } catch (err) {
        // The guard's HttpError carries .status; the server's catch-all reads only .statusCode.
        return send(res, err.status ?? 403, { error: err.message });
      }
      if (req.method === 'GET') return send(res, 200, { seats: status.view() });
      if (req.method === 'POST') return send(res, 200, { status: status.record(await readJson(req)) });
      res.setHeader('allow', 'GET, POST');
      return send(res, 405, { error: 'GET or POST only' });
    },
  };
}
