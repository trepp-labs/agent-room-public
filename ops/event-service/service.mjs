import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { dispatch } from './dispatch.mjs';
import { repoPattern } from './events.mjs';
import { poll } from './poll.mjs';
import { openQueue } from './queue.mjs';
import { webhook } from './webhook.mjs';

const repos = new Set((process.env.EVENT_REPOS ?? 'trepp-labs/agent-room').toLowerCase().split(/[\s,]+/).filter(Boolean));
const seconds = Number(process.env.POLL_SECONDS ?? 120);
const port = Number(process.env.WEBHOOK_PORT ?? 9174);
if (!repos.size || [...repos].some((repo) => !repoPattern.test(repo))) throw new Error('Invalid EVENT_REPOS');
if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86400) throw new Error('Invalid POLL_SECONDS');
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid WEBHOOK_PORT');

const queue = openQueue();
const secret = process.env.WEBHOOK_SECRET;
queue.log('startup', null, secret ? 'webhook-secret-set' : 'webhook-secret-unset');
if (secret) webhook(queue, repos, secret).listen(port, '127.0.0.1');

async function pollLoop() {
  while (seconds > 0) {
    await poll(queue, repos);
    await delay(seconds * 1000);
  }
}

async function dispatchLoop() {
  const worker = `${hostname()}:${process.pid}`;
  while (true) {
    if (!(await dispatch(queue, worker))) await delay(1000);
  }
}

await Promise.all([pollLoop(), dispatchLoop()]);
