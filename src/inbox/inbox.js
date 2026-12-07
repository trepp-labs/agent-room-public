import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJson, writeAtomic } from '../durable.js';
import { nextInboxDelay } from '../transports/backoff.js';
import { redactSecrets } from '../transports/redact.js';

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const cache = new Map();

function defaultSchedule(fn, ms) {
  const timer = setTimeout(fn, ms);
  if (typeof timer.unref === 'function') timer.unref();
  return () => clearTimeout(timer);
}

export function openInbox(dataDir, options = {}) {
  const key = path.resolve(dataDir);
  const existing = cache.get(key);
  if (existing && !existing.closed) return existing;
  const inbox = createInbox(key, options);
  cache.set(key, inbox);
  return inbox;
}

export function closeInbox(dataDir) {
  const key = path.resolve(dataDir);
  const inbox = cache.get(key);
  if (inbox) inbox.close();
  cache.delete(key);
}

function createInbox(dataDir, { now = () => new Date().toISOString(), schedule = defaultSchedule } = {}) {
  // Lane A's UI inbox owns dataDir/inbox.json. This queue is the delivery log.
  const file = path.join(dataDir, 'delivery-queue.json');
  let state = readJson(file, { version: 1, agents: {}, messages: [] });
  if (!state || state.version !== 1 || !Array.isArray(state.messages) || !state.agents) {
    throw new Error('inbox store is unreadable');
  }
  const handlers = new Map();
  const timers = new Map();
  const chains = new Map();
  const lifetime = new AbortController();
  let closed = false;

  const save = () => writeAtomic(file, JSON.stringify(state));
  const agent = (id) => {
    if (!state.agents[id]) state.agents[id] = { awake: false, attempt: 0 };
    return state.agents[id];
  };
  const pending = (agentId) => state.messages.filter((message) => message.agentId === agentId && message.status === 'pending');
  const snapshot = (message) => ({ ...message, meta: { ...message.meta } });

  function cancelTimer(agentId) {
    const cancel = timers.get(agentId);
    if (cancel) cancel();
    timers.delete(agentId);
  }

  function scheduleRetry(agentId, handler) {
    if (!agent(agentId).awake || closed) return;
    cancelTimer(agentId);
    agent(agentId).attempt += 1;
    save();
    const delay = nextInboxDelay(agent(agentId).attempt);
    timers.set(agentId, schedule(() => wake(agentId, handler, { fromTimer: true }).catch(() => {}), delay));
  }

  async function flush(agentId, handler) {
    if (!agent(agentId).awake || closed) return;
    for (const message of pending(agentId)) {
      if (!state.messages.includes(message)) continue; // dropped with its chat mid-flush
      message.attempts += 1;
      save();
      try {
        const result = await handler(snapshot(message));
        if (closed) return;
        if (result && result.handled === false) continue;
        message.status = 'done';
        agent(agentId).attempt = 0;
        save();
      } catch (error) {
        scheduleRetry(agentId, handler);
        throw error;
      }
    }
    if (!pending(agentId).length) {
      agent(agentId).attempt = 0;
      cancelTimer(agentId);
      save();
    }
  }

  function wake(agentId, handler, { fromTimer = false } = {}) {
    if (closed) return Promise.reject(new Error('inbox is closed'));
    if (typeof agentId !== 'string' || !ID.test(agentId)) throw new Error('invalid agent id');
    if (typeof handler !== 'function') throw new Error('wake handler required');
    if (fromTimer && !agent(agentId).awake) return Promise.resolve();
    handlers.set(agentId, handler);
    agent(agentId).awake = true;
    save();
    const run = (chains.get(agentId) ?? Promise.resolve()).then(() => flush(agentId, handler));
    chains.set(agentId, run.catch(() => {}));
    return run;
  }

  function enqueue({ agentId, id = randomUUID(), text, meta = {}, autoWake = true }) {
    if (closed) throw new Error('inbox is closed');
    if (typeof agentId !== 'string' || !ID.test(agentId)) throw new Error('invalid agent id');
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('invalid message id');
    if (typeof text !== 'string' || !text.trim()) throw new Error('text required');
    if (text.length > 8000) throw new Error('text is too long');
    const existing = state.messages.find((message) => message.id === id);
    if (existing) return snapshot(existing);
    const message = {
      id,
      agentId,
      text: redactSecrets(text.trim()),
      meta,
      status: 'pending',
      enqueuedAt: now(),
      attempts: 0,
    };
    state.messages.push(message);
    agent(agentId);
    save();
    if (autoWake && agent(agentId).awake && handlers.has(agentId)) {
      wake(agentId, handlers.get(agentId)).catch(() => {});
    }
    return snapshot(message);
  }

  function ack(agentId, messageId) {
    const message = state.messages.find((item) => item.id === messageId && item.agentId === agentId);
    if (!message) throw new Error('no such message');
    if (message.status === 'done') return snapshot(message);
    if (message.attempts < 1) throw new Error('message has not been delivered');
    message.status = 'done';
    save();
    if (!pending(agentId).length) cancelTimer(agentId);
    return snapshot(message);
  }

  // A deleted chat takes its undelivered work with it, so no transport answers into it.
  function dropChat(chatId) {
    const kept = state.messages.filter((message) => !(message.status === 'pending' && message.meta?.chatId === chatId));
    const dropped = state.messages.length - kept.length;
    if (dropped) {
      state.messages = kept;
      save();
    }
    return dropped;
  }

  function sleep(agentId) {
    agent(agentId).awake = false;
    cancelTimer(agentId);
    save();
  }

  function close() {
    closed = true;
    lifetime.abort();
    for (const cancel of timers.values()) cancel();
    timers.clear();
    handlers.clear();
  }

  return {
    enqueue,
    wake,
    sleep,
    ack,
    dropChat,
    pending: (agentId) => pending(agentId).map(snapshot),
    get: (id) => {
      const message = state.messages.find((item) => item.id === id);
      return message ? snapshot(message) : undefined;
    },
    close,
    signal: lifetime.signal,
    get closed() {
      return closed;
    },
  };
}
