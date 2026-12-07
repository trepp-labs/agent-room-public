import { randomUUID } from 'node:crypto';
import { briefRun, openSideBySide, presentRun, snippet } from '../../house/side-by-side.js';
import { requireSlateLoopback } from '../../slate/http.js';
import { MAX_SEATS, MIN_SEATS, TASK_MAX } from '../../ui/side-by-side-core.js';
import { openSse, writeSse } from '../events.js';

// Side by side: Warren sends one task to several seats at once and compares the answers.
//
//   POST /api/side-by-side        { text, seats: [id, ...] }  -> SSE: open, seat.start, token,
//                                 seat.done | seat.error, done. The run keeps going if the page closes.
//   GET  /api/side-by-side        recent runs (brief). ?id=<run> for one whole run.
//   POST /api/side-by-side/pick   { run, seat }  marks Warren's pick (seat null clears it).
//   POST /api/side-by-side/stop   { run }  stops the seats still answering.
//
// Each seat answers in a chat of its own, so every transport (hub asks, Dot's queue) works as in
// a normal chat and a late reply lands where the run can read it. Those chats start archived to
// keep the sidebar quiet; the picked one is restored, so the winner sits in the chat list ready
// to carry on. A pick is a local record only. It never approves, spends, posts or contacts anyone,
// and it grants no gate (SPEC.md §8).

export const MAX_ACTIVE_RUNS = 3;

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

export function readTask(body, registry) {
  if (typeof body?.text !== 'string' || !body.text.trim()) fail(400, 'text required');
  const text = body.text.trim();
  if (text.length > TASK_MAX) fail(400, `text is longer than ${TASK_MAX} characters`);
  if (!Array.isArray(body.seats)) fail(400, 'seats must be a list of seat ids');
  const seats = [...new Set(body.seats)];
  if (seats.length !== body.seats.length) fail(400, 'a seat is listed twice');
  if (seats.length < MIN_SEATS || seats.length > MAX_SEATS) fail(400, `pick ${MIN_SEATS} to ${MAX_SEATS} seats`);
  const profiles = seats.map((id) => {
    if (typeof id !== 'string') fail(400, 'seat ids are strings');
    const profile = registry.get(id);
    if (!profile) fail(400, `unknown agent: ${id}`);
    if (profile.kind === 'guest') fail(400, `${id} is a guest and has no login`);
    return profile;
  });
  return { text, profiles };
}

export default function sideBySide({ dataDir, store, registry, readJson, send, bus }) {
  if (!dataDir || !store || !registry) return null;
  const active = new Map();
  let runs;
  const book = () => {
    runs ??= openSideBySide({ dataDir, isActive: (id) => active.has(id) });
    return runs;
  };

  function present(run) {
    return presentRun(run, run.lanes.map((lane) => store.chats.find((chat) => chat.id === lane.chatId)).filter(Boolean));
  }

  async function body(req) {
    try {
      return await readJson(req);
    } catch (error) {
      fail(400, error.message);
    }
  }

  function openLaneChat(profile, text, at) {
    const ask = { id: randomUUID(), role: 'user', text, at };
    const chat = {
      id: randomUUID(),
      agent: profile.id,
      project: { kind: 'new', name: `Side by side: ${snippet(text, 40)}` },
      createdAt: at,
      archivedAt: at,
      sideBySide: { picked: false },
      messages: [ask],
    };
    return { chat, ask };
  }

  async function runLane(run, lane, chat, ask, signal, emit) {
    const started = Date.now();
    book().lane(run.id, lane.seat, { status: 'running', startedAt: new Date(started).toISOString() });
    emit({ type: 'seat.start', seat: lane.seat, at: new Date(started).toISOString() });
    let acc = '';
    let stored;
    let replyMeta;
    const onReply = (message) => { if (message) stored = message; };
    try {
      for await (const chunk of registry.iterateReply(lane.seat, {
        chat, text: ask.text, messageId: ask.id, signal,
        onHubReply: onReply, onDotReply: onReply,
        onReplyMeta: (meta) => { replyMeta = meta; },
      })) {
        if (signal.aborted) break;
        if (typeof chunk !== 'string') throw new Error('reply chunks must be strings');
        if (!chunk) continue;
        acc += chunk;
        emit({ type: 'token', seat: lane.seat, text: chunk });
      }
      if (signal.aborted && !stored) throw Object.assign(new Error('Stopped before the answer finished.'), { stopped: true });
      // A transport that saved its own reply (hub, Dot) already put it in the chat.
      const text = stored?.text ?? acc;
      if (!stored) {
        chat.messages.push({
          id: randomUUID(), role: 'agent', agent: lane.seat, text, at: new Date().toISOString(),
          ...(replyMeta && { meta: replyMeta }),
        });
        store.save();
      }
      const ms = Date.now() - started;
      book().lane(run.id, lane.seat, { status: 'done', text, ms });
      emit({ type: 'seat.done', seat: lane.seat, text, ms });
    } catch (error) {
      const ms = Date.now() - started;
      const stopped = Boolean(error?.stopped || error?.aborted || signal.aborted);
      const message = stopped ? 'Stopped before the answer finished.' : String(error?.message || 'The seat did not answer.');
      book().lane(run.id, lane.seat, { status: stopped ? 'stopped' : 'failed', error: message, text: acc, ms });
      emit({ type: 'seat.error', seat: lane.seat, error: message, stopped, ms });
    }
  }

  async function start(req, res) {
    const { text, profiles } = readTask(await body(req), registry);
    if (active.size >= MAX_ACTIVE_RUNS) fail(429, `${MAX_ACTIVE_RUNS} side by side runs are already going; wait for one to finish`);
    const at = new Date().toISOString();
    const opened = profiles.map((profile) => ({ profile, ...openLaneChat(profile, text, at) }));
    store.chats.unshift(...opened.map(({ chat }) => chat));
    try {
      store.save();
    } catch (error) {
      for (const { chat } of opened) store.chats.splice(store.chats.indexOf(chat), 1);
      throw error;
    }
    const run = book().create({
      text,
      lanes: opened.map(({ profile, chat, ask }) => ({
        seat: profile.id, name: profile.name, color: profile.color ?? profile.appearance?.color ?? null,
        chatId: chat.id, askId: ask.id,
      })),
    });
    for (const { chat } of opened) chat.sideBySide.runId = run.id;
    const controller = new AbortController();
    active.set(run.id, controller);

    openSse(res);
    let open = true;
    res.on('close', () => { open = false; });
    // The run outlives the page: closing the tab stops the stream, not the seats.
    const emit = (event) => {
      if (open && !res.writableEnded && !res.destroyed) writeSse(res, { ...event, runId: run.id });
    };
    emit({ type: 'open', run: present(run) });
    try {
      await Promise.all(opened.map(({ chat, ask }, index) => runLane(run, run.lanes[index], chat, ask, controller.signal, emit)));
      book().finish(run.id);
      const shown = present(run);
      emit({ type: 'done', summary: shown.summary, finishedAt: shown.finishedAt });
      bus?.publish?.({ type: 'side-by-side', action: 'finished', runId: run.id });
    } finally {
      active.delete(run.id);
      if (!res.writableEnded) res.end();
    }
  }

  function pick(input) {
    const run = book().get(String(input?.run ?? ''));
    if (!run) fail(404, 'no such run');
    const seat = input.seat ?? null;
    if (seat !== null) {
      const lane = run.lanes.find((row) => row.seat === seat);
      if (!lane) fail(400, `${seat} is not in this run`);
      const shown = present(run).lanes.find((row) => row.seat === seat);
      if (shown.status !== 'done') fail(409, 'only a finished answer can be picked');
    }
    const before = run.pick?.seat ?? null;
    const chatOf = (id) => store.chats.find((chat) => chat.id === run.lanes.find((lane) => lane.seat === id)?.chatId);
    const changes = [];
    if (before && before !== seat) {
      const old = chatOf(before);
      if (old && !old.archivedAt) {
        old.archivedAt = new Date().toISOString();
        old.sideBySide = { ...old.sideBySide, picked: false };
        changes.push(['archived', old]);
      }
    }
    if (seat) {
      const chat = chatOf(seat);
      if (chat) {
        chat.sideBySide = { ...chat.sideBySide, picked: true };
        if (chat.archivedAt) {
          delete chat.archivedAt;
          changes.push(['restored', chat]);
        }
      }
    }
    store.save();
    book().pick(run.id, seat);
    for (const [action, chat] of changes) bus?.publish?.({ type: 'chat', action, chatId: chat.id });
    return present(run);
  }

  return {
    name: 'side-by-side',
    match(req, { pathname }) {
      return (pathname === '/api/side-by-side' && (req.method === 'GET' || req.method === 'POST'))
        || (req.method === 'POST' && (pathname === '/api/side-by-side/pick' || pathname === '/api/side-by-side/stop'));
    },
    async handle(req, res, url) {
      try {
        requireSlateLoopback(req);
        const { pathname } = url;
        if (req.method === 'GET') {
          const id = url.searchParams.get('id');
          if (id) {
            const run = book().get(id);
            if (!run) return send(res, 404, { error: 'no such run' });
            return send(res, 200, { run: present(run), running: active.has(run.id) });
          }
          return send(res, 200, { runs: book().list().map(briefRun), limits: { min: MIN_SEATS, max: MAX_SEATS, text: TASK_MAX } });
        }
        if (pathname === '/api/side-by-side') return await start(req, res);
        const input = await body(req);
        if (pathname === '/api/side-by-side/pick') return send(res, 200, { run: pick(input) });
        const controller = active.get(String(input?.run ?? ''));
        if (!controller) return send(res, 409, { error: 'that run is not answering' });
        controller.abort();
        return send(res, 200, { ok: true });
      } catch (error) {
        if (res.headersSent) {
          if (!res.writableEnded) {
            writeSse(res, { type: 'error', error: error.message });
            res.end();
          }
          return undefined;
        }
        return send(res, error.statusCode ?? error.status ?? 500, { error: error.message });
      }
    },
  };
}
