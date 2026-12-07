// Lane 6: HTTP for the mention wake queue (src/agents/mention-wake.js).
//   GET  /api/agents/:id/mentions            list the queue
//   POST /api/agents/:id/mentions/wait       long-poll; body { timeoutMs } (max 60000)
//   POST /api/agents/:id/mentions/:mid/ack   the agent handled it

function send(res, code, data) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function fail(code, message) {
  throw Object.assign(new Error(message), { statusCode: code });
}

export function createMentionRoutes({ mentions, registry, inbox, bus, readJson }) {
  return async function handle(req, res, url) {
    const match = url.pathname.match(/^\/api\/agents\/([a-z][a-z0-9-]*)\/mentions(?:\/(wait)|\/([\w-]+)\/(ack))?$/);
    if (!match) return false;
    const [, agentId, waitPath, mentionId, ackPath] = match;
    if (!registry.get(agentId)) fail(404, `unknown agent: ${agentId}`);

    if (!waitPath && !ackPath && req.method === 'GET') {
      send(res, 200, mentions.list(agentId));
      return true;
    }
    if (waitPath && req.method === 'POST') {
      const body = await readJson(req);
      const controller = new AbortController();
      const onClose = () => controller.abort();
      res.on('close', onClose);
      try {
        // A row leased to a caller who hung up comes back when its lease runs out.
        const items = await mentions.wait(agentId, { timeoutMs: body.timeoutMs ?? 25_000, signal: controller.signal });
        if (!res.destroyed) send(res, 200, { agent: agentId, leaseMs: mentions.leaseMs, items });
      } finally {
        res.removeListener('close', onClose);
      }
      return true;
    }
    if (ackPath && req.method === 'POST') {
      const item = mentions.ack(agentId, mentionId);
      // The mention is handled, so it is no longer unread in the visible inbox either.
      const read = item.inboxId ? inbox.ack(agentId, item.inboxId) : undefined;
      if (read) bus.publish({ type: 'inbox', agentId, item: read });
      send(res, 200, item);
      return true;
    }
    fail(405, 'method not allowed');
  };
}
