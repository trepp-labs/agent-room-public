import { projectSeatGlance } from '../house/seat-glance.js';
import { openInbox } from '../inbox/inbox.js';
import { requireSlateLoopback } from '../slate/http.js';
import { grokQueueId } from '../transports/hub.js';

export function serveSeatGlance(req, res, { reg, coord, dataDir, mentions, send }) {
  try {
    requireSlateLoopback(req);
  } catch (err) {
    return send(res, err.status, { error: err.message });
  }
  if (req.socket.remoteAddress !== '127.0.0.1') {
    return send(res, 403, { error: 'loopback required' });
  }
  if (req.method !== 'GET') {
    res.setHeader('allow', 'GET');
    return send(res, 405, { error: 'GET required' });
  }

  const agents = reg.list().filter(({ kind }) => kind !== 'guest');
  const delivery = openInbox(dataDir);
  // Reading the store directly avoids the lease sweep in listTasks().
  const tasks = Object.values(coord.state.tasks)
    .filter((task) => task.status === 'claimed' && task.claim)
    .map(({ id, title, status, updatedAt, claim }) => ({
      id, title, status, updatedAt,
      claim: { agent: claim.agent, leasedUntil: new Date(claim.leasedUntil).toISOString() },
    }));
  const deliveries = agents.flatMap(({ id }) => [id, grokQueueId(id)]
    .flatMap((queue) => delivery.pending(queue))
    .map(({ enqueuedAt }) => ({ agent: id, at: enqueuedAt })));
  const queuedMentions = agents.flatMap(({ id }) => mentions.list(id).items
    .map(({ at, ackedAt }) => ({ agent: id, at, ackedAt })));
  send(res, 200, { seats: projectSeatGlance({ agents, tasks, deliveries, mentions: queuedMentions, now: coord.now() }) });
}
