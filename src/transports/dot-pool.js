// Lane F1: one lane per chat keeps a chat's turns in order; one shared slot count caps codex processes.
// The default is the clamp's top, 4: a codex turn spends nearly all its time waiting on the model, not
// on this machine's CPU, so a fifth chat is the first that has to wait for another chat's turn.

export function dotConcurrency(env) {
  const raw = String(env.AGENT_ROOM_DOT_CONCURRENCY ?? '').trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isInteger(value) ? Math.min(4, Math.max(1, value)) : 4;
}

export function createDotPool(limit) {
  const lanes = new Map();
  const waiting = [];
  let active = 0;

  async function slot(fn) {
    if (active < limit) active += 1;
    else await new Promise((resolve) => waiting.push(resolve));
    try {
      return await fn();
    } finally {
      // Hand the slot straight to the next waiter so the count never dips below the limit while work waits.
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  }

  // A rejected turn also rejects the turns queued behind it in that chat, so they retry in order.
  function lane(key, task) {
    const run = (lanes.get(key) ?? Promise.resolve()).then(task);
    lanes.set(key, run);
    const clear = () => {
      if (lanes.get(key) === run) lanes.delete(key);
    };
    run.then(clear, clear);
    return run;
  }

  return { slot, lane };
}
