import { proofOf } from '../../coordinator/proof.js';
import { requireSlateLoopback } from '../../slate/http.js';

// S3: proof for each done task, for the "proven" / "no proof" chip. GET only.
// Reads the store as is: coord.listTasks() would sweep leases and write.
export default function proof({ send, coord }) {
  return {
    name: 'proof',
    match(req, { pathname }) {
      return req.method === 'GET' && pathname === '/api/proof';
    },
    handle(req, res) {
      requireSlateLoopback(req);
      const tasks = Object.values(coord?.state.tasks ?? {})
        .filter((task) => task.status === 'done')
        .map((task) => ({ id: task.id, title: task.title, ...proofOf(task) }));
      send(res, 200, { tasks });
    },
  };
}
