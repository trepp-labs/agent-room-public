// Example extra route. Files starting with an underscore are skipped.
import { requireSlateLoopback } from '../../slate/http.js';

export default function example({ send }) {
  return {
    name: 'example',
    match(req, { pathname }) {
      return req.method === 'POST' && pathname === '/api/extra-example';
    },
    handle(req, res) {
      requireSlateLoopback(req);
      send(res, 200, { ok: true });
    },
  };
}
