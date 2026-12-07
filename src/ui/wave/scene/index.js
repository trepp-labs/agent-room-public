const POLL_MS = 15_000;
const MAX_DELAY_MS = 120_000;
const REQUEST_MS = 8_000;
const SESSION_ID = /^[\w-]{1,80}$/;

async function readJson(fetcher, url, signal) {
  const response = await fetcher(url, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('Room read failed');
  return response.json();
}

function attachRuns(snapshot, sessions) {
  const last = new Map();
  for (const session of sessions) {
    // The ACP catalog agent ID identifies a provider, even when it matches a seat ID.
    const { seatId, id, state, createdAt } = session ?? {};
    if (typeof seatId !== 'string' || typeof id !== 'string' || !SESSION_ID.test(id) ||
      typeof state !== 'string' || typeof createdAt !== 'string') continue;
    const at = Date.parse(createdAt);
    if (!Number.isFinite(at)) continue;
    const previous = last.get(seatId);
    if (!previous || at > Date.parse(previous.createdAt) || (at === Date.parse(previous.createdAt) && id < previous.id)) {
      last.set(seatId, { id, state, createdAt });
    }
  }
  return { ...snapshot, seats: snapshot.seats.map((seat) => {
    const lastRun = last.get(seat.id);
    if (!lastRun) return seat;
    const action = { id: 'last-run', target: { region: 'acp', href: `#/acp/${lastRun.id}` } };
    return { ...seat, lastRun, actions: [...seat.actions, action] };
  }) };
}

export function createSceneStore({ bus, mode, doc = document, fetcher = globalThis.fetch, timers = globalThis }) {
  let latest = null;
  let seq = 0;
  let failures = 0;
  let pending;
  let timer;
  let stopped = false;
  const canPoll = () => !stopped && !doc.hidden && mode.getMode() === 'place';

  function cancel() {
    timers.clearTimeout(timer);
    timer = undefined;
    const request = pending;
    pending = undefined;
    request?.controller.abort();
  }

  function schedule() {
    if (!canPoll()) return;
    const delay = Math.min(MAX_DELAY_MS, POLL_MS * 2 ** failures);
    timer = timers.setTimeout(() => { if (canPoll()) void refresh(); }, delay);
  }

  async function refresh({ acp = false, demand = false } = {}) {
    if (stopped || doc.hidden || (!demand && !canPoll())) return;
    cancel();
    const mine = ++seq;
    const controller = new AbortController();
    pending = { controller, demand };
    const isCurrent = () => !stopped && !doc.hidden && pending?.controller === controller;
    let deadline;
    const aborted = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    deadline = timers.setTimeout(() => controller.abort(), REQUEST_MS);
    const read = (url) => Promise.race([readJson(fetcher, url, controller.signal), aborted]);
    const runs = acp ? read('/api/acp/sessions').catch(() => null) : null;
    try {
      const snapshot = await read('/api/room-scene');
      if (!Array.isArray(snapshot?.seats) || !Number.isSafeInteger(snapshot.seq)) throw new Error('Invalid room scene');
      const sessions = await runs;
      if (!isCurrent()) return;
      latest = Array.isArray(sessions) ? attachRuns(snapshot, sessions) : snapshot;
      failures = 0;
      bus.emit('scene:update', { snapshot: latest, seq: mine,
        ...(acp && !Array.isArray(sessions) && { error: 'Could not read ACP sessions.' }) });
    } catch {
      if (!isCurrent()) return;
      failures += 1;
      bus.emit('scene:update', { snapshot: latest, seq: mine, error: 'Could not read the room scene.' });
    } finally {
      timers.clearTimeout(deadline);
      if (pending?.controller === controller) {
        pending = undefined;
        controller.abort();
        schedule();
      }
    }
  }

  function visibility() {
    if (doc.hidden) cancel();
    else if (canPoll()) void refresh();
  }
  const off = [
    bus.on('scene:refresh', (detail) => { void refresh({ acp: detail?.acp === true, demand: true }); }),
    bus.on('help:open', () => { void refresh({ demand: true }); }),
    bus.on('mode:change', () => {
      if (canPoll()) {
        if (!pending) void refresh();
      } else if (!pending?.demand || doc.hidden) cancel();
    }),
  ];
  doc.addEventListener('visibilitychange', visibility);
  if (canPoll()) void refresh();
  return {
    latest: () => latest,
    dispose() {
      stopped = true;
      cancel();
      doc.removeEventListener('visibilitychange', visibility);
      for (const remove of off) remove();
    },
  };
}

export default function mount(ctx) {
  const scene = createSceneStore(ctx);
  // Wave core freezes the context passed to lane mounts.
  window.__agentRoomWave = Object.freeze({ ...window.__agentRoomWave, scene: { latest: scene.latest } });
  return scene.dispose;
}
