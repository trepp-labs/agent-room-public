import { requireSlateLoopback } from '../slate/http.js';
import { STEER_MAX, STEER_NOT_APPROVAL, createSteerQueue } from './queue.js';

// Loopback routes for steer notes.
//   GET  /api/steer          every seat with its waiting and recent notes (the room page)
//   GET  /api/steer/<seat>   that seat's notes, oldest first (a seat reads what it picked up)
//   POST /api/steer/<seat>   { text } queues one note for that seat's next step
//   POST /api/steer/<seat>/<note>/withdraw or /retry   {} changes one note locally
// Nothing here posts, wakes a seat or calls a model.

const LATEST = 3;
const actionable = (note) => note.state === 'queued' || note.state === 'failed';

function send(res, code, data) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

export function createSteer({ dataDir, registry, readJson, now }) {
  const seats = () => registry.list().filter((agent) => agent.kind !== 'guest');
  const isSeat = (id) => seats().some((agent) => agent.id === id);
  const queue = createSteerQueue({ dataDir, now, isSeat });

  function view() {
    const notes = queue.list();
    return {
      banner: STEER_NOT_APPROVAL,
      max: STEER_MAX,
      seats: seats().map((agent) => {
        const own = notes.filter((note) => note.agent === agent.id);
        const recent = new Set(own.filter((note) => !actionable(note)).slice(-LATEST));
        return {
          id: agent.id,
          name: agent.name ?? agent.id,
          notes: own.filter((note) => actionable(note) || recent.has(note)),
        };
      }),
    };
  }

  async function handle(req, res, url) {
    const match = url.pathname.match(/^\/api\/steer(?:\/([A-Za-z0-9_-]{1,80})(?:\/([A-Za-z0-9_-]{1,80})\/(withdraw|retry))?)?$/);
    if (!match) return false;
    try {
      requireSlateLoopback(req);
      const [, agent, id, action] = match;
      if (req.method === 'GET' && !action) {
        if (agent && !isSeat(agent)) send(res, 404, { error: 'No such seat.' });
        else send(res, 200, agent ? { agent, banner: STEER_NOT_APPROVAL, notes: queue.list(agent) } : view());
      } else if (req.method === 'POST' && agent) {
        if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
          send(res, 415, { error: 'content-type must be application/json' });
        } else {
          const body = await readJson(req);
          const note = action ? queue[action](agent, id) : queue.add(agent, body?.text);
          send(res, action ? 200 : 201, { note, ...view() });
        }
      } else {
        res.setHeader('allow', action ? 'POST' : agent ? 'GET, POST' : 'GET');
        send(res, 405, { error: 'method not allowed' });
      }
    } catch (err) {
      send(res, err.statusCode ?? err.status ?? 400, { error: err.message });
    }
    return true;
  }

  return { handle, queue, onStepBoundary: queue.onStepBoundary };
}
