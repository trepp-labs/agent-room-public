// Push bus. Subscribers wait on the socket. Nothing polls and nothing ticks while idle.

export function createBus() {
  const clients = new Set();
  return {
    get size() {
      return clients.size;
    },
    publish(event) {
      if (!clients.size) return;
      const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
      for (const res of clients) res.write(payload);
    },
    subscribe(res) {
      clients.add(res);
      res.on('close', () => clients.delete(res));
    },
  };
}

export function writeSse(res, event) {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

export function openSse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'x-content-type-options': 'nosniff',
  });
  res.flushHeaders?.();
  res.socket?.setNoDelay?.(true);
  // Ask browsers to wait before reconnecting. This is not a poll.
  res.write('retry: 20000\n\n');
}
