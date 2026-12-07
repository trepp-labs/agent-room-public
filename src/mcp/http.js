import { randomUUID } from 'node:crypto';
import { INVALID_REQUEST, PARSE_ERROR, PROTOCOL_VERSIONS, error } from './jsonrpc.js';
import { createMcpServer } from './server.js';
import { createTools } from './tools.js';

// Streamable HTTP transport (2025-06-18 basic/transports): POST /mcp, JSON responses, no SSE.
// Guarded against DNS rebinding and CSRF: Host must be a loopback name on the room's own port, and any Origin the same.

const LOCAL_NAMES = ['127.0.0.1', 'localhost', '[::1]'];
const BODY_MAX = 1_000_000;
const SESSIONS_MAX = 1000;

function send(res, status, body, headers = {}) {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    ...(text && { 'content-type': 'application/json; charset=utf-8' }),
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      // Past the limit: answer 413 now and drain the rest unread, so the client sees the 413, not a reset.
      // A client that keeps sending far past it is cut off.
      if (size > BODY_MAX * 8) req.destroy();
      if (size > BODY_MAX) {
        reject(Object.assign(new Error('body too large'), { tooLarge: true }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createMcpHttp({ store, lane, coord, mentions, slate }) {
  const handleMessage = createMcpServer({ tools: createTools({ store, lane, coord, mentions, slate }) });
  const sessions = new Set();

  async function handle(req, res) {
    const { host, origin } = req.headers;
    if (!LOCAL_NAMES.map((name) => `${name}:${req.socket.localPort}`).includes(host)) {
      return send(res, 403, { error: 'host not allowed' });
    }
    // Same origin only: a page on another localhost port is still another site (cross-port CSRF).
    if (origin !== undefined && origin !== `http://${host}`) {
      return send(res, 403, { error: 'origin not allowed' });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only; this server does not open SSE streams' }, { allow: 'POST' });
    // JSON only, so a browser can't reach us with a CORS "simple" (no-preflight) text/plain or form post.
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
      return send(res, 415, { error: 'content-type must be application/json' });
    }
    const version = req.headers['mcp-protocol-version'];
    if (version !== undefined && !PROTOCOL_VERSIONS.includes(version)) {
      return send(res, 400, error(null, INVALID_REQUEST, `Unsupported MCP-Protocol-Version: ${version}`));
    }
    const session = req.headers['mcp-session-id'];
    if (session !== undefined && !sessions.has(session)) return send(res, 404, error(null, INVALID_REQUEST, 'Session not found'));

    let msg;
    try {
      msg = JSON.parse(await readBody(req));
    } catch (err) {
      if (err.tooLarge) return send(res, 413, error(null, INVALID_REQUEST, 'Request body too large'), { connection: 'close' });
      return send(res, 400, error(null, PARSE_ERROR, 'Parse error'));
    }
    // 2025-06-18 dropped JSON-RPC batching.
    if (Array.isArray(msg)) return send(res, 400, error(null, INVALID_REQUEST, 'Batching is not supported'));

    const agent = req.headers['x-room-agent'] || undefined;
    const reply = await handleMessage(msg, { agent, res });
    if (res.writableEnded || res.destroyed) return; // card_wait: the client hung up or the room is closing
    if (!reply) return send(res, 202);
    const headers = {};
    if (msg?.method === 'initialize' && reply.result) {
      const id = randomUUID();
      sessions.add(id);
      if (sessions.size > SESSIONS_MAX) sessions.delete(sessions.values().next().value);
      headers['mcp-session-id'] = id;
    }
    send(res, reply.error?.code === INVALID_REQUEST ? 400 : 200, reply, headers);
  }

  return { handle };
}
