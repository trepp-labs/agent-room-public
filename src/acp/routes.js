import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBus, openSse, writeSse } from '../api/events.js';
import { loadCatalog } from './agents.js';
import { createAcpSessions } from './sessions.js';

const UI_DIR = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'ui');
const UI = new Map([
  ['/ui/acp.js', ['acp.js', 'text/javascript; charset=utf-8']],
  ['/ui/acp.css', ['acp.css', 'text/css; charset=utf-8']],
]);
const LOCAL_NAMES = ['127.0.0.1', 'localhost', '[::1]'];

function send(res, code, data) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

// ACP routes run code on this Mac, so a web page must not reach them: JSON-only POSTs force a CORS
// preflight the room never grants, the Host check (room's own port) stops DNS rebinding, and the Origin
// check stops another site, another localhost port included, from opening the SSE stream or posting.
function guard(req) {
  const { host, origin } = req.headers;
  if (!LOCAL_NAMES.map((name) => `${name}:${req.socket.localPort}`).includes(host)) return [403, 'local requests only'];
  // No Origin: a non-browser client (same rule as MCP).
  if (origin !== undefined && origin !== `http://${host}`) return [403, 'origin not allowed'];
  if (req.method === 'POST' && !/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
    return [415, 'content-type must be application/json'];
  }
  return null;
}

export function createAcpRoutes({
  dataDir, readJson, catalog = () => loadCatalog(), lanesEnabled = process.env.ROOM_ACP_LANES === '1', ...options
}) {
  const bus = createBus();
  // In-process listeners (a chat seat on ACP) see the same events the ACP page does.
  const listeners = new Set();
  const publish = (event) => {
    bus.publish(event);
    for (const fn of listeners) {
      try { fn(event); } catch (err) { console.warn(`acp: a listener failed: ${err.message}`); }
    }
  };
  const sessions = createAcpSessions({ dataDir, catalog, publish, ...options });

  async function handle(req, res, url) {
    const { pathname } = url;
    if (req.method === 'GET' && UI.has(pathname)) {
      const [file, type] = UI.get(pathname);
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      fs.createReadStream(path.join(UI_DIR, file)).pipe(res);
      return true;
    }
    if (!pathname.startsWith('/api/acp/')) return false;
    const refused = guard(req);
    if (refused) {
      send(res, refused[0], { error: refused[1] });
      return true;
    }
    const body = req.method === 'POST' ? (await readJson(req)) ?? {} : {};
    const [, , , resource, id, action, cardId] = pathname.split('/');
    const route = `${req.method} ${[resource, id && ':id', action, cardId && ':card'].filter(Boolean).join('/')}`;
    try {
      switch (route) {
        case 'GET events':
          openSse(res);
          writeSse(res, { type: 'ready', at: new Date().toISOString() });
          bus.subscribe(res);
          return true;
        case 'GET agents':
          send(res, 200, catalog().map(({ id: agentId, name, command, installed, install, note }) => (
            { id: agentId, name, command, installed, install, note })));
          return true;
        case 'GET features':
          send(res, 200, { lanes: lanesEnabled });
          return true;
        case 'GET sessions':
          send(res, 200, sessions.list());
          return true;
        case 'POST sessions':
          send(res, 201, await sessions.start(body.agent));
          return true;
        case 'GET sessions/:id':
          send(res, 200, sessions.get(id));
          return true;
        case 'POST sessions/:id/prompt': {
          // The reply streams over /api/acp/events; the turn's end arrives there as a state event.
          sessions.prompt(id, body.text).catch(() => {});
          send(res, 202, { ok: true });
          return true;
        }
        case 'POST sessions/:id/cancel':
          send(res, 200, sessions.cancel(id));
          return true;
        case 'POST sessions/:id/permissions/:card':
          send(res, 200, sessions.answer(id, cardId, body.optionId));
          return true;
        case 'POST sessions/:id/close':
          send(res, 200, await sessions.close(id));
          return true;
        default:
          send(res, 404, { error: 'not found' });
          return true;
      }
    } catch (err) {
      send(res, err.statusCode ?? 500, { error: err.message, ...(err.install ? { install: err.install } : {}) });
      return true;
    }
  }

  const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  return { handle, sessions, subscribe, close: () => sessions.closeAll() };
}
