import { requireSlateLoopback } from '../../slate/http.js';
import { inboxParking } from '../../inbox/park.js';

export default function parkRoutes({ coord, bus, readJson, send }) {
  return {
    name: 'park',
    match(req, { pathname }) {
      return (req.method === 'GET' && pathname === '/api/inbox/parked')
        || (req.method === 'POST' && (pathname === '/api/inbox/park' || pathname === '/api/inbox/unpark'));
    },
    async handle(req, res, { pathname }) {
      try {
        requireSlateLoopback(req);
        const parking = inboxParking.get(coord);
        if (req.method === 'GET') return send(res, 200, { parked: await parking.list() });
        const body = await readJson(req).catch((err) => {
          throw Object.assign(err, { statusCode: 400 });
        });
        if (typeof body?.id !== 'string' || !body.id.trim()) return send(res, 400, { error: 'inbox item id required' });
        const action = pathname === '/api/inbox/park' ? 'park' : 'unpark';
        await parking[action](body.id, body.until);
        bus.publish({ type: 'inbox', action });
        return send(res, 200, { ok: true });
      } catch (err) {
        return send(res, err.statusCode ?? err.status ?? 500, { error: err.message });
      }
    },
  };
}
