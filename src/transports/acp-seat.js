import { createAcpSessions, parentOf, redact } from '../acp/sessions.js';

// A chat seat answered straight from a local coding agent over ACP, never through a GitHub issue.
// One warm ACP session per chat, reused across turns; reply text streams to the chat as the agent writes it.
// Opt-in per seat: AGENT_ROOM_SEAT_TRANSPORT_<seat>=acp. See docs/transports.md.
//
// Permission requests are the ACP page's cards, from the same sessions object: nothing here answers one,
// so a write is never auto-approved. A card left open times out as a reject, as on the ACP page.

const DEFAULT_IDLE_MS = 10 * 60_000;
const HISTORY_MESSAGES = 12;
const HISTORY_BYTES = 12 * 1024;
const LINE_BYTES = 1024;

function seatVar(env, name, seatId) {
  return env[`${name}_${seatId}`] ?? env[`${name}_${seatId.toUpperCase()}`];
}

// null keeps the seat on its default transport. Anything but `acp` is the default.
export function seatTransportConfig(seatId, env = process.env) {
  const kind = String(seatVar(env, 'AGENT_ROOM_SEAT_TRANSPORT', seatId) ?? '').trim().toLowerCase();
  if (kind !== 'acp') return null;
  const idle = Number(env.AGENT_ROOM_SEAT_ACP_IDLE_MS);
  return {
    kind: 'acp',
    acpAgent: String(seatVar(env, 'AGENT_ROOM_SEAT_ACP_AGENT', seatId) ?? seatId).trim() || seatId,
    idleMs: env.AGENT_ROOM_SEAT_ACP_IDLE_MS !== undefined && env.AGENT_ROOM_SEAT_ACP_IDLE_MS !== '' && Number.isFinite(idle) && idle >= 0
      ? idle : DEFAULT_IDLE_MS,
    spare: env.AGENT_ROOM_SEAT_ACP_SPARE !== '0',
  };
}

// The sessions object and an in-process event feed. The server passes the ACP routes' own, so seat
// sessions and their permission cards show on the ACP page; this one is for callers without a server.
export function createSeatAcpHost({ dataDir, env = process.env, ...options }) {
  const listeners = new Set();
  const sessions = createAcpSessions({
    dataDir, env, ...options,
    publish: (event) => { for (const fn of listeners) fn(event); },
  });
  return {
    sessions,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close: () => sessions.closeAll(),
  };
}

const SPARES = new WeakMap(); // host -> Map(ACP agent id -> Promise<session id>)

function clip(text, bytes) {
  const buffer = Buffer.from(text);
  return buffer.length <= bytes ? text : `${buffer.subarray(0, bytes - 4).toString().replace(/�$/, '')} […]`;
}

// A new session knows nothing of the chat, so its first prompt carries the recent messages once.
// Warm turns send only Warren's new text: the agent keeps the conversation itself.
export function firstPrompt({ chat, messageId, text, name }) {
  const messages = Array.isArray(chat?.messages) ? chat.messages : [];
  const at = messages.findIndex((message) => message.id === messageId);
  const earlier = (at < 0 ? [] : messages.slice(Math.max(0, at - HISTORY_MESSAGES), at))
    .filter((message) => typeof message.text === 'string' && message.text.trim() && !message.meta?.error);
  const preamble = `You are ${name}, a seat in Warren's Agent Room chat. Answer in plain text.`;
  const current = `\n\nWarren:\n${clip(redact(text), 8 * 1024)}`;
  let context = '';
  for (const message of earlier.reverse()) {
    const who = message.role === 'user' ? 'Warren' : message.agent || name;
    const line = `\n${who}: ${clip(redact(message.text), LINE_BYTES)}`;
    if (Buffer.byteLength(line + context) > HISTORY_BYTES) break;
    context = line + context;
  }
  return context ? `${preamble}\n\nEarlier in this chat:${context}${current}` : `${preamble}${current}`;
}

function permissionNote(card, name, sessionId) {
  const what = typeof card.toolCall?.title === 'string' && card.toolCall.title.trim() ? `"${card.toolCall.title.trim()}"` : 'use a tool';
  return `\n\n[${name} is asking to ${what}. Answer on the ACP agents page (#/acp/${sessionId}). No answer in time means no.]\n\n`;
}

export function createAcpSeat({
  seatId, acpAgent = seatId, host, idleMs = DEFAULT_IDLE_MS, spare = false, log = console.warn,
}) {
  if (!host?.sessions || typeof host.subscribe !== 'function') throw new Error('acp seat needs a sessions host');
  const { sessions, subscribe } = host;
  const chats = new Map(); // chat id -> { id, tail, busy, timer }
  // Seats on the same ACP agent share one spare, so five Grok Bot seats on one agent keep one idle process, not five.
  if (!SPARES.has(host)) SPARES.set(host, new Map());
  const pool = SPARES.get(host);

  const alive = (id) => {
    const state = id ? sessions.state(id) : null;
    return Boolean(state) && state !== 'error' && state !== 'closed';
  };

  async function open(title) {
    try {
      return (await sessions.start(acpAgent, { title })).id;
    } catch (err) {
      throw new Error(err.install ? `${err.message}. Install: ${err.install}` : err.message);
    }
  }

  // One started session waits for the next new chat, so even a first turn finds a warm agent.
  function warm() {
    if (!spare || pool.has(acpAgent)) return;
    const started = open(`Seat spare · ${acpAgent}`);
    pool.set(acpAgent, started);
    started.catch((err) => {
      if (pool.get(acpAgent) === started) pool.delete(acpAgent);
      log(`acp seat ${seatId}: the warm spare did not start: ${redact(err.message)}`);
    });
  }

  async function claimSpare() {
    const started = pool.get(acpAgent);
    if (!started) return null;
    pool.delete(acpAgent);
    const id = await started.catch(() => null);
    warm(); // the next new chat gets one too
    return alive(id) ? id : null;
  }

  function idleClose(key, rec) {
    clearTimeout(rec.timer);
    if (!idleMs || rec.busy) return;
    rec.timer = setTimeout(() => {
      if (rec.busy || chats.get(key) !== rec) return;
      chats.delete(key);
      if (rec.id) sessions.close(rec.id).catch(() => {});
    }, idleMs);
    rec.timer.unref?.();
  }

  async function reply({ chat, text, agent, signal, messageId }) {
    const key = chat?.id ?? '';
    const name = agent?.name ?? seatId;
    let rec = chats.get(key);
    if (!rec) {
      rec = { id: null, tail: Promise.resolve(), busy: 0, timer: null };
      chats.set(key, rec);
    }
    clearTimeout(rec.timer);
    rec.busy += 1;
    // One turn at a time per chat: the session takes no prompt while it is working.
    const before = rec.tail;
    let release;
    rec.tail = new Promise((resolve) => { release = resolve; });
    const done = () => {
      rec.busy -= 1;
      release();
      idleClose(key, rec);
    };

    let off = () => {};
    try {
      await before;
      if (signal?.aborted) {
        done();
        return (async function* nothing() {})();
      }
      let fresh = false;
      if (!alive(rec.id)) {
        const title = `Seat ${seatId} · ${chat?.project?.name ?? 'chat'}`;
        const spareId = await claimSpare();
        if (spareId) sessions.setTitle(spareId, title);
        rec.id = spareId ?? await open(title);
        fresh = true;
      }
      const id = rec.id;
      const queue = [];
      let wake = null;
      const put = (chunk) => {
        queue.push(chunk);
        wake?.();
        wake = null;
      };
      off = subscribe((event) => {
        if (event.session !== id) return;
        if (event.kind === 'update') {
          const u = event.update;
          // Only the root agent's reply goes to the chat; thoughts, tools and sub-agents stay on the ACP page.
          if (u?.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string' && !parentOf(u)) put(u.content.text);
        } else if (event.kind === 'permission' && event.card?.status === 'open') {
          put(permissionNote(event.card, name, id));
        }
      });
      const prompt = fresh ? firstPrompt({ chat, messageId, text, name }) : text;
      const outcome = { ended: false, error: null };
      const turn = sessions.prompt(id, prompt);
      const onAbort = () => { try { sessions.cancel(id); } catch { /* already over */ } };
      signal?.addEventListener('abort', onAbort, { once: true });
      turn.then(() => {}, (err) => { outcome.error = err; }).finally(() => {
        outcome.ended = true;
        signal?.removeEventListener('abort', onAbort);
        off();
        wake?.();
        wake = null;
        done();
      });
      return (async function* stream() {
        let finished = false;
        try {
          for (;;) {
            while (queue.length) yield queue.shift();
            if (outcome.ended) break;
            await new Promise((resolve) => { wake = resolve; });
          }
          finished = true;
          if (outcome.error) throw new Error(redact(outcome.error.message));
        } finally {
          // The room stopped reading (Warren left, or the stream broke): end the agent's turn too.
          if (!finished && !outcome.ended) onAbort();
        }
      })();
    } catch (err) {
      off();
      done();
      throw err;
    }
  }

  return {
    id: seatId,
    reply,
    warm,
    // Seat bookkeeping, for tests and the bench: which ACP session serves which chat.
    sessionOf: (chatId) => chats.get(chatId)?.id ?? null,
    async close() {
      const ids = [...chats.values()].map((rec) => {
        clearTimeout(rec.timer);
        return rec.id;
      });
      chats.clear();
      const started = spare ? pool.get(acpAgent) : null;
      if (started) pool.delete(acpAgent);
      const spareId = started ? await started.catch(() => null) : null;
      await Promise.all([...ids, spareId].filter(Boolean).map((id) => sessions.close(id).catch(() => {})));
    },
  };
}
