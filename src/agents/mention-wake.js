import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJson, writeAtomic } from '../durable.js';

// Lane 6: mention wake queue.
// One durable queue of @mentions per agent, in {dataDir}/mention-queue.json.
// Pull only: the room never calls out to an agent's seat. A local agent wakes by long-polling
// wait() (HTTP: POST /api/agents/:id/mentions/wait, CLI: room wait --mentions <id>).
// wait() leases each due row to exactly one caller. The row stays leased until the agent acks it.
// If the lease runs out first, the next wait() gets it again (at-least-once). Acked rows never return.

export const MAX_WAIT_MS = 60_000;
export const MAX_ROWS = 200;

function fail(code, message) {
  return Object.assign(new Error(message), { statusCode: code });
}

export function createMentionQueue({ dataDir, leaseMs = 60_000, onChange = () => {} }) {
  const file = path.join(dataDir, 'mention-queue.json');
  const state = readJson(file, { version: 1, agents: {} });
  if (state?.version !== 1 || !state.agents || typeof state.agents !== 'object') {
    throw new Error('mention queue is unreadable');
  }
  const waiters = new Map();

  const save = (next = state) => writeAtomic(file, JSON.stringify(next));
  const rows = (agentId) => (state.agents[agentId] ??= []);
  const due = (row, at) => row.status === 'queued' || (row.status === 'delivered' && row.leaseUntil <= at);
  const emit = (agentId, row) => onChange({ type: 'mention', agentId, item: { ...row } });
  const poke = (agentId) => {
    for (const wakeUp of waiters.get(agentId) ?? []) wakeUp();
  };

  function enqueue(agentId, { key, threadId = null, from = 'warren', text = '', inboxId = null }) {
    if (typeof key !== 'string' || !key) throw fail(400, 'key required');
    const list = rows(agentId);
    const existing = list.find((row) => row.key === key);
    if (existing) return { ...existing };
    const row = {
      id: randomUUID(),
      key,
      threadId,
      from,
      text: String(text),
      inboxId,
      status: 'queued',
      at: new Date().toISOString(),
      attempts: 0,
      leaseUntil: null,
      ackedAt: null,
    };
    list.push(row);
    if (list.length > MAX_ROWS) {
      // Like the inbox, a seat that never pulls keeps only its newest mentions. Acked rows go first.
      const drop = new Set([...list.filter((item) => item.status === 'acked'), ...list.filter((item) => item.status !== 'acked')]
        .slice(0, list.length - MAX_ROWS));
      state.agents[agentId] = list.filter((item) => !drop.has(item));
    }
    save();
    emit(agentId, row);
    poke(agentId);
    return { ...row };
  }

  // Lease every due row to this caller. Synchronous, so two waiters never get the same row.
  function take(agentId) {
    const at = Date.now();
    const got = rows(agentId).filter((row) => due(row, at));
    for (const row of got) {
      row.status = 'delivered';
      row.attempts += 1;
      row.leaseUntil = at + leaseMs;
    }
    if (got.length) {
      save();
      for (const row of got) emit(agentId, row);
    }
    return got.map((row) => ({ ...row }));
  }

  // Resolves with leased rows, or [] when timeoutMs passes. Never polls: it sleeps until an
  // enqueue for this agent, the earliest lease expiry, the deadline, or the abort signal.
  async function wait(agentId, { timeoutMs = 25_000, signal } = {}) {
    const deadline = Date.now() + Math.min(Math.max(0, Number(timeoutMs) || 0), MAX_WAIT_MS);
    for (;;) {
      // A caller who hung up must not lease rows: they would hide for a full lease.
      if (signal?.aborted) return [];
      const got = take(agentId);
      if (got.length || Date.now() >= deadline) return got;
      const leases = rows(agentId).filter((row) => row.status === 'delivered').map((row) => row.leaseUntil);
      const until = Math.min(deadline, ...leases);
      await new Promise((resolve) => {
        const set = waiters.get(agentId) ?? new Set();
        waiters.set(agentId, set);
        const done = () => {
          clearTimeout(timer);
          set.delete(done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, Math.max(0, until - Date.now()));
        set.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
  }

  function ack(agentId, id) {
    const row = rows(agentId).find((item) => item.id === id);
    if (!row) throw fail(404, 'no such mention');
    if (row.status === 'acked') return { ...row };
    if (row.status !== 'delivered') throw fail(409, 'mention has not been delivered');
    row.status = 'acked';
    row.leaseUntil = null;
    row.ackedAt = new Date().toISOString();
    save();
    emit(agentId, row);
    return { ...row };
  }

  function list(agentId) {
    const items = rows(agentId).map((row) => ({ ...row })).reverse();
    return { agent: agentId, open: items.filter((row) => row.status !== 'acked').length, items };
  }

  function removeThread(threadId) {
    const agents = { ...state.agents };
    let changed = false;
    for (const [agentId, list] of Object.entries(agents)) {
      const kept = list.filter((row) => row.threadId !== threadId);
      if (kept.length === list.length) continue;
      agents[agentId] = kept;
      changed = true;
    }
    if (!changed) return;
    save({ ...state, agents });
    state.agents = agents;
  }

  return { enqueue, take, wait, ack, list, removeThread, leaseMs };
}
