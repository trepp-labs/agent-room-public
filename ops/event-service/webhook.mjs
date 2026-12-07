import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { enqueue, recordVerdict } from './events.mjs';
import { requiredChecksGreen } from './poll.mjs';

async function receive(queue, repos, event, payload, id, read) {
  const repo = payload.repository?.full_name?.toLowerCase();
  const suite = payload.check_suite;
  const review = event === 'check_suite' && payload.action === 'completed' && suite?.conclusion === 'success'
    && repos.has(repo) && suite.pull_requests?.some((pr) => pr.head?.sha === suite.head_sha)
    && await requiredChecksGreen(repo, suite.head_sha, read);
  return queue.deliver(id, () => {
    if (review) return suite.pull_requests.filter((pr) => pr.head?.sha === suite.head_sha)
      .map((pr) => enqueue(queue, repos, 'review', repo, pr.number, suite.head_sha)).filter(Boolean);
    let key;
    if (event === 'pull_request' && ['opened', 'edited', 'reopened', 'synchronize'].includes(payload.action)) {
      key = recordVerdict(queue, repos, repo, payload.number, payload.pull_request?.body);
    }
    if (event === 'issue_comment' && ['created', 'edited'].includes(payload.action) && payload.issue?.pull_request) {
      key = recordVerdict(queue, repos, repo, payload.issue.number, payload.comment?.body);
    }
    return key ? [key] : [];
  });
}

export function webhook(queue, repos, secret, { read } = {}) {
  if (!secret) throw new Error('WEBHOOK_SECRET is required for webhook reception');
  let rejected = 0;
  let logAfter = 0;
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const reply = (status, decision, key = null) => {
      if (status === 401) {
        rejected++;
        if (Date.now() < logAfter) return res.writeHead(status).end();
        decision = `${decision}:${rejected}`;
        rejected = 0;
        logAfter = Date.now() + 60_000;
      }
      queue.log('webhook', key, decision);
      res.writeHead(status).end();
    };
    if (req.method !== 'POST' || req.url !== '/github') return reply(404, 'route-not-found');
    const id = req.headers['x-github-delivery'];
    const signature = /^sha256=([a-f0-9]{64})$/i.exec(req.headers['x-hub-signature-256'] ?? '');
    if (!signature) return reply(401, 'bad-signature');
    if (!/^[a-zA-Z0-9-]{1,100}$/.test(id ?? '')) return reply(400, 'missing-delivery');
    try {
      const body = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 1024 * 1024) {
          res.setHeader('Connection', 'close');
          return reply(413, 'payload-too-large');
        }
        body.push(chunk);
      }
      const raw = Buffer.concat(body);
      const expected = createHmac('sha256', secret).update(raw).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature[1], 'hex'))) return reply(401, 'bad-signature');
      let payload;
      try {
        payload = JSON.parse(raw);
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error();
      } catch {
        return reply(400, 'bad-json');
      }
      if (queue.delivered(id)) return reply(202, 'duplicate-delivery');
      const result = await receive(queue, repos, req.headers['x-github-event'], payload, id, read);
      for (const key of result.keys) queue.log('webhook', key, 'enqueued');
      return reply(202, result.fresh ? 'accepted' : 'duplicate-delivery');
    } catch {
      return reply(503, 'delivery-failed');
    }
  });
}
