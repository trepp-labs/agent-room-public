import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gzip, gzipSync } from 'node:zlib';
import { requireSlateLoopback } from '../slate/http.js';
import { loadRegistry } from '../agents/registry.js';
import { createInbox } from '../agents/inbox.js';
import { createInboxSettle } from '../agents/inbox-settle.js';
import { findMentions } from '../agents/mentions.js';
import { redactSecrets } from '../transports/redact.js';
import { VERDICT_LINE, lineFor, presentChat, speakersFor, tellFor, toyFor, verdictWriter } from '../thread/shared.js';
import { roomSeats, roomSpeakers } from '../thread/rooms.js';
import {
  askIdFor, groupPrompt, groupRealDefault, groupTimeoutMs, isGroup, runWithTimeout, seatFromAsk, verdictText,
} from '../thread/group-turn.js';
import { createDebates } from '../debate/engine.js';
import { isDebateOpener, parseOpener } from '../debate/seats.js';
import { findDelivery, findSavedReply } from './lane11-delivery.js';
import { createBus, openSse, writeSse } from './events.js';
import { compactPalette, createBoardReader, createPalette } from './lane4-palette.js';
import { createEverything, readQuery } from '../search/sources.js';
import { compactLiveStatus, createLiveStatus } from './live-status.js';
import { createNowStrip, roomInbox } from './now-strip.js';
import { serveSeatGlance } from './seat-glance.js';
import { createAsksHealth } from './lane5-asks-health.js';
import { createChatArchive, isLive } from './chat-archive.js';
import { createReplay } from './lane7-replay-strip.js';
import { createStandingRules } from '../house/standing-rules.js';
import { homeSignals } from '../house/home-signals.js';
import { readFinishedFight as readPlaceholder } from '../hearth/paper-placeholder.js';
import { readJson as readStoredJson } from '../durable.js';
import { loadExtraRoutes } from './extra-routes.js';

export function readHousePaper({ dataDir }) {
  const paper = readStoredJson(path.join(dataDir, 'house.json'), null)?.paper ?? readPlaceholder({ dataDir });
  if (typeof paper.outcome === 'string' && (typeof paper.winning !== 'string' || !paper.winning.trim())) {
    return { ...paper, winning: paper.outcome };
  }
  return paper;
}

// Panels the entrance shows. Unfinished panels stay out of the UI until they are real.
export const PANELS = [
  {
    id: 'room',
    title: 'Room',
    status: 'live',
    note: 'Who is here right now.',
  },
  {
    id: 'coordinator',
    title: 'Coordinator',
    status: 'live',
    note: 'Claims, dependencies, and handoffs.',
  },
];

const UI_FILES = new Map([
  ['/', 'index.html'],
  ['/favicon.svg', 'logo-mark.svg'],
  ['/ui/seat-status.js', 'seat-status.js'],
  ['/ui/seat-status.css', 'seat-status.css'],
  ['/ui/proof-chip.js', 'proof-chip.js'],
  ['/ui/proof-chip.css', 'proof-chip.css'],
  ['/ui/park.js', 'park.js'],
  ['/ui/park.css', 'park.css'],
  ['/side-by-side', 'side-by-side.html'],
  ['/ui/side-by-side.js', 'side-by-side.js'],
  ['/ui/side-by-side-core.js', 'side-by-side-core.js'],
  ['/ui/side-by-side.css', 'side-by-side.css'],
  ['/sign-in', 'sign-in.html'],
  ['/ui/logo-mark.svg', 'logo-mark.svg'],
  ['/ui/app.css', 'app.css'],
  ['/ui/house-hours.css', 'house-hours.css'],
  ['/ui/house-hours.js', 'house-hours.js'],
  ['/ui/hearth-paper.css', 'hearth-paper.css'],
  ['/ui/hearth-paper.js', 'hearth-paper.js'],
  ['/ui/while-away.js', 'while-away.js'],
  ['/ui/while-away-speech.js', 'while-away-speech.js'],
  ['/ui/while-away.css', 'while-away.css'],
  ['/ui/fight-stopped.css', 'fight-stopped.css'],
  ['/ui/fight-stopped.js', 'fight-stopped.js'],
  ['/ui/house-weather.js', 'house-weather.js'],
  ['/ui/house-weather.css', 'house-weather.css'],
  ['/ui/house-voice.js', 'house-voice.js'],
  ['/ui/morning-line.js', 'morning-line.js'],
  ['/ui/cockpit-tokens.css', 'cockpit-tokens.css'],
  ['/ui/app.js', 'app.js'],
  ['/ui/roster.js', 'roster.js'],
  ['/ui/seat-glance.js', 'seat-glance.js'],
  ['/ui/app-core.js', 'app-core.js'],
  ['/ui/poll-loop.js', 'poll-loop.js'],
  ['/ui/widget-state.js', 'widget-state.js'],
  ['/ui/cockpit-a11y.css', 'cockpit-a11y.css'],
  ['/ui/lane11-instant.js', 'lane11-instant.js'],
  ['/ui/lane10-expiring-claims.js', 'lane10-expiring-claims.js'],
  ['/ui/mention-wake.js', 'mention-wake.js'],
  ['/ui/lane4-palette.js', 'lane4-palette.js'],
  ['/ui/lane4-palette.css', 'lane4-palette.css'],
  ['/ui/search-everything.js', 'search-everything.js'],
  ['/ui/live-status.js', 'live-status.js'],
  ['/ui/live-status.css', 'live-status.css'],
  ['/ui/now-strip.js', 'now-strip.js'],
  ['/ui/now-strip.css', 'now-strip.css'],
  ['/ui/inbox-count.js', 'inbox-count.js'],
  ['/ui/keys.js', 'keys.js'],
  ['/ui/lane9-inbox.js', 'lane9-inbox.js'],
  ['/ui/lane9-inbox.css', 'lane9-inbox.css'],
  ['/ui/lane5-asks-health.css', 'lane5-asks-health.css'],
  ['/ui/lane5-asks-health.js', 'lane5-asks-health.js'],
  ['/ui/mcp-flow.js', 'mcp-flow.js'],
  ['/ui/mcp-flow.css', 'mcp-flow.css'],
  ['/ui/chat-archive.js', 'chat-archive.js'],
  ['/ui/chat-archive.css', 'chat-archive.css'],
  ['/ui/lane7-replay-strip.js', 'lane7-replay-strip.js'],
  ['/ui/lane7-replay-strip.css', 'lane7-replay-strip.css'],
  ['/ui/lane12-voice.js', 'lane12-voice.js'],
  ['/ui/voice-wave.js', 'voice-wave.js'],
  ['/ui/lane12-call.js', 'lane12-call.js'],
  ['/ui/lane12-vad.js', 'lane12-vad.js'],
  ['/ui/lane12-mic-worklet.js', 'lane12-mic-worklet.js'],
  ['/ui/lane12-voice.css', 'lane12-voice.css'],
  ['/ui/house-light.js', 'house-light.js'],
  ['/ui/house-glance.js', 'house-glance.js'],
  ['/ui/circle-join.js', 'circle-join.js'],
  ['/ui/circle-count.js', 'circle-count.js'],
  ['/ui/circle-seats.js', 'circle-seats.js'],
  ['/ui/house-hearth-night.js', 'house-hearth-night.js'],
  ['/ui/sitting-card.js', 'sitting-card.js'],
  ['/ui/sitting-handoff.js', 'sitting-handoff.js'],
  ['/ui/house-hearth-night.css', 'house-hearth-night.css'],
  ['/ui/hearth-pulse.js', 'hearth-pulse.js'],
  ['/ui/hearth-pulse.css', 'hearth-pulse.css'],
  ['/ui/condition-sheet.css', 'condition-sheet.css'],
  ['/ui/office-strip.js', 'office-strip.js'],
  ['/ui/office-strip.css', 'office-strip.css'],
  ['/ui/shelf.js', 'shelf.js'],
  ['/ui/shelf.css', 'shelf.css'],
  ['/ui/steer.js', 'steer.js'],
  ['/ui/steer.css', 'steer.css'],
  ['/ui/local-notice.js', 'local-notice.js'],
  ['/ui/toy-slip.js', 'toy-slip.js'],
  ['/ui/toy-slip.css', 'toy-slip.css'],
  ['/ui/table-lease.js', 'table-lease.js'],
  ['/ui/table-lease.css', 'table-lease.css'],
  ['/ui/tableau.js', 'tableau.js'],
  ['/ui/tableau.css', 'tableau.css'],
  ['/ui/window-flood.css', 'window-flood.css'],
  ['/ui/hearth-settle.js', 'hearth-settle.js'],
  ['/ui/hearth-settle.css', 'hearth-settle.css'],
  ['/ui/fit.css', 'fit.css'],
  ['/ui/mobile.css', 'mobile.css'],
  ['/ui/seat-breath.css', 'seat-breath.css'],
  ['/ui/seat-rest.js', 'seat-rest.js'],
  ['/ui/seat-rest.css', 'seat-rest.css'],
  ['/ui/seat-lean.js', 'seat-lean.js'],
  ['/ui/seat-lean.css', 'seat-lean.css'],
  ['/ui/window-light.css', 'window-light.css'],
  ['/ui/shared-thread.js', 'shared-thread.js'],
  ['/ui/circle-presence.js', 'circle-presence.js'],
  ['/ui/circle-presence.css', 'circle-presence.css'],
  ['/ui/circle-empty.js', 'circle-empty.js'],
  ['/ui/circle-empty.css', 'circle-empty.css'],
  ['/ui/circle-open.js', 'circle-open.js'],
  ['/ui/circle-open.css', 'circle-open.css'],
  ['/ui/room-threads.js', 'room-threads.js'],
  ['/ui/fade-banner.js', 'fade-banner.js'],
  ['/ui/weather.js', 'weather.js'],
  ['/ui/banner-layers.js', 'banner-layers.js'],
  ['/ui/banner-layers.css', 'banner-layers.css'],
  ['/ui/evening-visit.js', 'evening-visit.js'],
  ['/ui/evening-visit.css', 'evening-visit.css'],
  ['/ui/comm-ground.js', 'comm-ground.js'],
  ['/ui/comm-ground.css', 'comm-ground.css'],
  ['/ui/conversation-space.css', 'conversation-space.css'],
  ['/ui/chat-visuals.css', 'chat-visuals.css'],
  ['/ui/chat-visuals.js', 'chat-visuals.js'],
  ['/ui/doorway.js', 'doorway.js'],
  ['/ui/doorway.css', 'doorway.css'],
  ['/ui/door-shut.js', 'door-shut.js'],
  ['/ui/circle-step.js', 'circle-step.js'],
  ['/ui/send-error.js', 'send-error.js'],
  ['/ui/artifact-room.js', 'artifact-room.js'],
  ['/ui/artifact-room.css', 'artifact-room.css'],
  ['/ui/stay.js', 'stay.js'],
  ['/ui/stay.css', 'stay.css'],
  ['/ui/transition-frames.js', 'transition-frames.js'],
  ['/ui/transition-frames.css', 'transition-frames.css'],
  ['/ui/seat-line.js', 'seat-line.js'],
  ['/ui/circle-close.js', 'circle-close.js'],
  ['/ui/circle-close.css', 'circle-close.css'],
  ['/ui/seat-presence.js', 'seat-presence.js'],
  ['/ui/seat-presence.css', 'seat-presence.css'],
  ['/ui/circle-ring.js', 'circle-ring.js'],
  ['/ui/circle-ring.css', 'circle-ring.css'],
  ['/ui/pops/raven.jpg', 'pops/raven.jpg'],
  ['/ui/pops/rooster.jpg', 'pops/rooster.jpg'],
  ['/ui/pops/mark.jpg', 'pops/mark.jpg'],
  ['/ui/pops/silence.jpg', 'pops/silence.jpg'],
  ['/ui/pops/lanes.jpg', 'pops/lanes.jpg'],
  ['/ui/pops/bug.jpg', 'pops/bug.jpg'],
  ['/ui/pops/snake.jpg', 'pops/snake.jpg'],
]);

const UI_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.jpg', 'image/jpeg'],
  ['.svg', 'image/svg+xml'],
]);

function fail(code, message) {
  const error = new Error(message);
  error.statusCode = code;
  throw error;
}

function acceptsGzip(req) {
  const encodings = req?.headers?.['accept-encoding']?.toLowerCase().split(',') ?? [];
  let wildcard = false;
  for (const entry of encodings) {
    const [coding, ...params] = entry.trim().split(';');
    const quality = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
    const allowed = quality === undefined || Number(quality.slice(2)) > 0;
    if (coding.trim() === 'gzip') return allowed;
    if (coding.trim() === '*') wildcard = allowed;
  }
  return wildcard;
}

function uiRepresentation(body) {
  const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
  return { body, etag };
}

function send(res, code, data) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    vary: 'accept-encoding',
  };
  const body = JSON.stringify(data);
  if (Buffer.byteLength(body ?? '') > 1024 && acceptsGzip(res.req)) {
    gzip(body, (error, compressed) => {
      if (!error) headers['content-encoding'] = 'gzip';
      res.writeHead(code, headers);
      res.end(error ? body : compressed);
    });
    return;
  }
  res.writeHead(code, headers);
  res.end(body);
}

function projectsOf(chats, shape) {
  const map = new Map();
  for (const chat of chats) {
    if (chat.room) continue;
    const key = chat.project.kind === 'folder' ? `folder:${chat.project.path}` : `${chat.project.kind}:${chat.project.name}`;
    if (!map.has(key)) {
      map.set(key, {
        id: key,
        kind: chat.project.kind,
        name: chat.project.name,
        path: chat.project.path ?? null,
        threads: [],
      });
    }
    map.get(key).threads.push(shape(chat));
  }
  return [...map.values()];
}

function tokenize(chunk) {
  return chunk.split(/(\s+)/).filter((part) => part.length > 0);
}

function paceMs() {
  const raw = process.env.ROOM_PACE_MS;
  if (raw === undefined || raw === '') return 12;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 12;
}

function delay(ms, signal) {
  if (!ms) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('aborted'), { aborted: true }));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createLaneA({
  dataDir, store, registry, readJson, inbox, root, board, boardClient, replay = createReplay({ boardClient }), mentions, coord,
  readFinishedFight = readHousePaper,
  groupReal = groupRealDefault(), groupTimeout = groupTimeoutMs(),
}) {
  const reg = registry ?? loadRegistry({ dataDir });
  const box = inbox ?? createInbox(dataDir);
  const bus = createBus();
  const activeReplies = new Set();
  const palette = createPalette(board ?? createBoardReader({ boardClient }));
  const liveStatus = createLiveStatus({ boardClient });
  const getNowStrip = createNowStrip({ boardClient });
  const uiRoot = path.join(root, 'src', 'ui');
  const uiCache = new Map();
  const asksHealth = createAsksHealth({ boardClient });
  const inboxSettle = createInboxSettle({ box, bus, dataDir, store });
  inboxSettle.heal(reg.list().map((agent) => agent.id));
  const chatArchive = createChatArchive({ dataDir, store, box, bus, mentions });
  const standingRules = createStandingRules({ dataDir });
  // Real debates: seats argue through their transports, a third-vendor judge writes the verdict,
  // and only Warren's yes on its card saves it as a standing decision (src/debate/engine.js).
  const debates = createDebates({
    dataDir, registry: reg, coord,
    post: { pushAgent: (...args) => pushAgent(...args), pushUser: (...args) => pushUser(...args) },
    findChat: (id) => liveChats().find((chat) => (id ? chat.id === id : chat.room === 'debate')) ?? null,
    publish: (event) => bus.publish(event),
  });
  const extraRoutes = loadExtraRoutes({ dataDir, store, registry: reg, inbox: box, readJson, send, bus, boardClient, mentions, coord, debates });
  const liveChats = () => store.chats.filter(isLive);
  const seatIds = () => reg.list().filter((agent) => agent.kind !== 'guest').map((agent) => agent.id);
  const everything = createEverything({ dataDir, registry: reg, inbox: box, coord, mentions, store,
    threads: () => liveChats().map((chat) => ({ chat, title: shapeThread(chat).title })) });

  function shapeThread(chat) {
    const shared = chat.shared === true;
    const room = typeof chat.room === 'string';
    return {
      id: chat.id,
      agent: shared || room ? null : chat.agent,
      ...(shared && { shared: true, seats: seatIds() }),
      ...(room && {
        room: chat.room,
        mentionOnly: true,
        seats: roomSeats(chat, seatIds()),
        unread: chat.unread ?? 0,
      }),
      project: chat.project,
      createdAt: chat.createdAt,
      count: chat.messages.length,
      title: shared ? 'Shared thread' : chat.project.name,
    };
  }

  const threadsFor = (agentId) => liveChats()
    .filter((chat) => chat.agent === agentId || (Array.isArray(chat.seats) && chat.seats.includes(agentId)))
    .map(({ messages, ...chat }) => ({ ...chat, count: messages.length }));

  function noteUserMessage(chat, message) {
    const agents = reg.list().filter((agent) => agent.kind !== 'guest');
    const mentioned = new Set(findMentions(message.text, agents));
    const targets = new Set([chat.agent, ...mentioned]);
    for (const agentId of targets) {
      const seat = reg.get(agentId);
      if (!seat || seat.kind === 'guest') continue;
      const item = box.enqueue(agentId, {
        threadId: chat.id,
        from: 'warren',
        text: redactSecrets(message.text),
        reason: agentId === chat.agent ? 'assigned' : 'mention',
        key: `${chat.id}:${message.id}:${agentId}`,
      });
      bus.publish({ type: 'inbox', agentId, item });
      if (item.reason === 'mention') {
        mentions?.enqueue(agentId, { key: item.key, threadId: item.threadId, from: item.from, text: item.text, inboxId: item.id });
      }
    }
    publishMessage(chat, message);
  }

  function publishMessage(chat, message) {
    bus.publish({ type: 'thread', thread: shapeThread(chat) });
    bus.publish({ type: 'message', threadId: chat.id, message });
  }

  function noteAgentMessage(chat, message) {
    publishMessage(chat, message);
  }

  function saveMessage(chat, message) {
    chat.messages.push(message);
    try {
      store.save();
    } catch (error) {
      chat.messages.pop();
      throw error;
    }
  }

  function pushUser(chat, text, clientId, quiet = false) {
    const message = { id: randomUUID(), role: 'user', text: redactSecrets(text), at: new Date().toISOString() };
    if (clientId !== undefined) message.clientId = clientId;
    saveMessage(chat, message);
    if (quiet) publishMessage(chat, message);
    else noteUserMessage(chat, message);
    return message;
  }

  function pushAgent(chat, text, meta, id = randomUUID(), replyTo, fields = {}) {
    const tell = fields.tell || undefined;
    const message = {
      id,
      role: 'agent',
      agent: fields.agent ?? chat.agent,
      text: redactSecrets(text),
      at: new Date().toISOString(),
      ...(tell && { tell }),
      ...(meta && { meta }),
    };
    if (replyTo) message.replyTo = replyTo;
    if (chat.room) chat.unread = (chat.unread ?? 0) + 1;
    saveMessage(chat, message);
    noteAgentMessage(chat, message);
    return message;
  }

  // One yes/no per verdict line. Confirming it records Warren's pick and grants nothing.
  function ensureVerdictCard(chat) {
    if (!coord) return;
    const lines = chat.messages.filter((message) => message.meta?.toy === 'verdict');
    if (!lines.length) return;
    const cards = coord.listCards().filter((card) => card.sittingId === chat.id && card.prompt === VERDICT_LINE);
    if (cards.length >= lines.length) return;
    const line = lines[lines.length - 1];
    coord.openCard(
      { kind: 'yesno', prompt: VERDICT_LINE, from: line.agent, addressedTo: 'warren' },
      { sittingId: chat.id },
    );
  }

  // "Debate: question @one vs @two" in the debate room starts a real debate instead of a group turn.
  // The arguments and the verdict arrive in the thread as each seat answers.
  function debateTurn(chat, text, clientId) {
    const existing = findDelivery(chat, clientId, text, fail);
    if (existing) return { user: existing, ids: [], verdict: false };
    const draft = debates.prepare({ ...parseOpener(text, reg.list()), chatId: chat.id });
    const user = pushUser(chat, text, clientId, true);
    debates.launch(draft, user.id);
    return { user, ids: [], verdict: false };
  }

  // Group threads (shared and standing). Warren's message pulls seats by mention, by @all inside the
  // thread's seats, or all of them when "everyone responds" is on. Each pulled seat with a transport
  // gets its own real turn, all at once. A seat with no transport gets the written stand-in line,
  // marked canned. Seat replies never pull anyone. No room inbox row and no mention queue.
  const groupTurns = new Map();
  const groupSeatIds = (chat) => (chat.shared === true ? seatIds() : roomSeats(chat, seatIds()));
  const hasTransport = (id) => typeof reg.hasReply === 'function' && reg.hasReply(id);

  function publishTurn(chat, user, seat, status, extra = {}) {
    const event = { type: 'turn', threadId: chat.id, replyTo: user.id, agent: seat, status, ...extra };
    bus.publish(event);
    return event;
  }

  function seatAnswer(chat, user, seat) {
    return chat.messages.find((message) => message.role === 'agent' && message.replyTo === user.id
      && message.agent === seat && !message.meta?.error);
  }

  // Written lines: the verdict, or the seat's stand-in. Same text as before, now marked canned.
  function cannedLine(chat, user, seat, verdict) {
    const agent = reg.get(seat);
    if (verdict) {
      return pushAgent(chat, VERDICT_LINE, { toy: 'verdict', canned: true }, randomUUID(), user.id, {
        agent: seat, tell: tellFor(seat),
      });
    }
    const toy = toyFor(seat);
    return pushAgent(chat, lineFor(agent), { ...(toy && { toy }), canned: true }, randomUUID(), user.id, {
      agent: seat, tell: tellFor(seat),
    });
  }

  // One seat's real turn. Joined, not repeated, if the same message is retried while it runs.
  function seatTurn(chat, user, seat, { seats, verdict, onEvent }) {
    const key = askIdFor(user.id, seat);
    if (groupTurns.has(key)) return groupTurns.get(key);
    const agents = reg.list();
    const names = new Map(agents.map((agent) => [agent.id, agent.name]));
    const prompt = groupPrompt({ chat, user, seat, seats, names, verdict });
    const replyId = randomUUID();
    const send = (event) => {
      bus.publish(event);
      onEvent?.(event);
    };
    let stored;
    let replyMeta;
    let seq = 0;
    let acc = '';
    const onReply = (message) => { stored = message; };
    const { outcome, late } = runWithTimeout(async (signal) => {
      for await (const chunk of reg.iterateReply(seat, {
        chat, text: prompt, ask: user.text, messageId: key, signal,
        group: { threadId: chat.id, seats: [...seats], verdict },
        onHubReply: onReply, onDotReply: onReply, getDotTurn, deliverDotReply,
        onReplyMeta: (meta) => { replyMeta = meta; },
      })) {
        if (typeof chunk !== 'string') throw new Error('reply chunks must be strings');
        if (!chunk) continue;
        acc += chunk;
        // After a timeout the answer is still kept for the late line, but no more draft tokens go out.
        if (!signal.aborted) send({ type: 'token', threadId: chat.id, replyId, agent: seat, seq: seq++, text: chunk });
      }
      return acc;
    }, { timeoutMs: groupTimeout });

    const save = (text, meta) => {
      if (acc && stored) send({ type: 'reply.discard', threadId: chat.id, replyId });
      if (stored) return stored;
      if (!store.chats.includes(chat)) return null;
      const body = verdict ? verdictText(text) : text;
      return pushAgent(chat, body, { ...(verdict && { toy: 'verdict' }), ...replyMeta, ...meta }, replyId, user.id, {
        agent: seat, tell: tellFor(seat),
      });
    };
    const failLine = (text, meta) => {
      if (acc) send({ type: 'reply.discard', threadId: chat.id, replyId });
      if (!store.chats.includes(chat)) return null;
      return pushAgent(chat, String(text).slice(0, 500), { error: true, ...meta }, randomUUID(), user.id, { agent: seat });
    };

    const turn = outcome.then((result) => {
      const name = names.get(seat) ?? seat;
      const ms = Math.round(result.ms);
      let message = null;
      let status = result.status;
      try {
        if (status === 'answered') {
          if (!stored && !String(result.value ?? '').trim()) {
            status = 'failed';
            message = failLine(`${name} returned an empty reply.`);
          } else if (!stored && replyMeta?.error) {
            // The transport's disconnect note is not an answer, and never a verdict.
            status = 'failed';
            message = failLine(result.value, replyMeta);
          } else {
            message = save(result.value);
          }
        } else if (status === 'timeout') {
          message = failLine(`${name} did not answer within ${Math.round(groupTimeout / 1000)} s.`, { timeout: true });
          // A late answer still lands in the thread, marked late, unless the transport already saved it.
          late.then((after) => {
            if (after.status !== 'answered' || !String(after.value ?? '').trim()) return;
            if (seatAnswer(chat, user, seat)) return;
            try {
              const message = save(after.value, { late: true });
              if (message) send(publishTurn(chat, user, seat, 'answered', { late: true, ms: Math.round(after.ms), messageId: message.id }));
            } catch { /* the store refused; the timeout line stands */ }
          });
        } else {
          message = stored ? save('') : failLine(result.error?.message || String(result.error ?? 'transport failed'));
          if (stored) status = 'answered';
        }
      } catch (error) {
        status = 'failed';
        message = null;
        result.error = error;
      }
      if (verdict && message && status === 'answered') ensureVerdictCard(chat);
      publishTurn(chat, user, seat, status, { ms, ...(message && { messageId: message.id }) });
      return { seat, status, message, ms };
    }).finally(() => {
      // Keep the key until a timed-out call really ends, so a retry never runs the seat twice.
      late.finally(() => groupTurns.delete(key));
    });
    groupTurns.set(key, turn);
    return turn;
  }

  // Saves Warren's line, then answers it. Canned seats answer at once, in order; real seats all start
  // together and each answer is reported as it lands. A retried message reuses answers already saved.
  function startGroupTurn(chat, text, clientId, speakersOf) {
    if (chat.room === 'debate' && isDebateOpener(text)) return debateTurn(chat, text, clientId);
    const existing = findDelivery(chat, clientId, text, fail);
    const source = existing ? existing.text : text;
    const writerId = verdictWriter(source, reg.list());
    let ids = writerId ? [writerId] : speakersOf(source);
    if (!writerId && !ids.length && coord?.room?.().everyoneResponds) ids = groupSeatIds(chat);
    const user = existing ?? pushUser(chat, text, clientId, true);
    return { user, ids, verdict: Boolean(writerId) };
  }

  function runGroupTurn(chat, { user, ids, verdict }, onEvent = () => {}) {
    const real = groupReal && !coord?.room?.().killed;
    const pending = [];
    for (const seat of ids) {
      const saved = seatAnswer(chat, user, seat);
      if (saved) {
        onEvent({ type: 'message', message: saved });
        continue;
      }
      if (!real || !hasTransport(seat)) {
        const message = cannedLine(chat, user, seat, verdict);
        if (verdict) ensureVerdictCard(chat);
        onEvent({ type: 'message', message });
        continue;
      }
      const thinking = { type: 'turn', threadId: chat.id, replyTo: user.id, agent: seat, status: 'thinking' };
      onEvent(groupTurns.has(askIdFor(user.id, seat)) ? thinking : publishTurn(chat, user, seat, 'thinking'));
      pending.push(seatTurn(chat, user, seat, { seats: ids, verdict, onEvent }).then((result) => {
        onEvent({ type: 'turn', threadId: chat.id, replyTo: user.id, agent: seat, status: result.status, ms: result.ms,
          ...(result.message && { messageId: result.message.id }) });
        if (result.message) onEvent({ type: 'message', message: result.message });
        return result;
      }));
    }
    return Promise.allSettled(pending);
  }

  async function postHeld(chat, body, speakersOf) {
    const plan = startGroupTurn(chat, requireText(body), body.clientId, speakersOf);
    await runGroupTurn(chat, plan);
    return presentChat(chat, seatIds());
  }

  async function streamHeld(res, chat, body, speakersOf) {
    const plan = startGroupTurn(chat, requireText(body), body.clientId, speakersOf);
    openSse(res);
    const alive = () => !res.writableEnded && !res.destroyed;
    writeSse(res, { type: 'open', threadId: chat.id });
    if (plan.user.clientId) writeSse(res, { type: 'accepted', message: plan.user });
    // Leaving the stream does not stop the seats. Their answers still land in the thread.
    await runGroupTurn(chat, plan, (event) => { if (alive()) writeSse(res, event); });
    if (alive()) {
      writeSse(res, { type: 'done', thread: shapeThread(chat) });
      res.end();
    }
  }

  const sharedSpeakers = (text) => speakersFor(text, reg.list());
  const roomSpeakerIds = (chat) => (text) => roomSpeakers(text, reg.list(), roomSeats(chat, seatIds()));

  // A failed turn leaves a visible note in the chat and clears only its own inbox row.
  // If this turn's ask got queued (retry or restart recovery will answer it), the turn has not failed yet.
  function noteFailure(chat, userMessage, error) {
    if (inboxSettle.ownAskPending(chat, userMessage)) return;
    pushAgent(chat, String(error?.message || error).slice(0, 500), { error: true });
    inboxSettle.settleTurn(chat, chat.agent, userMessage.id);
  }

  // A turn that ended here clears its own row, unless its ask got queued and a late reply is still due.
  function finishTurn(chat, userMessage) {
    if (!inboxSettle.ownAskPending(chat, userMessage)) inboxSettle.settleTurn(chat, chat.agent, userMessage.id);
  }

  // In a group thread the ask id names the seat and Warren's message, so a reply (live or late) lands as that seat's.
  function groupFields(chat, askId) {
    const ask = isGroup(chat) ? seatFromAsk(askId) : null;
    if (!ask) return { fields: {} };
    // The seat asked to write the verdict: its reply is the verdict line, however it arrives
    // (inside the group turn or late, from the pending watch), so it is tagged when it is saved.
    const asking = chat.messages.find((message) => message.id === ask.messageId);
    const verdict = Boolean(asking) && verdictWriter(asking.text, reg.list()) === ask.seat;
    return { replyTo: ask.messageId, fields: { agent: ask.seat, tell: tellFor(ask.seat) }, verdict };
  }

  // A transport saves a group seat's reply itself; a verdict gets the same rule line and tag as
  // one the group turn saves, and opens Warren's yes/no card.
  function pushTransportReply(chat, askId, text, meta) {
    const { replyTo, fields, verdict } = groupFields(chat, askId);
    const message = pushAgent(chat, verdict ? verdictText(text) : text, { ...(verdict && { toy: 'verdict' }), ...meta },
      randomUUID(), replyTo, fields);
    if (verdict) ensureVerdictCard(chat);
    return message;
  }

  function deliverHubReply({ chatId, text, askId, seq }) {
    const chat = store.chats.find((item) => item.id === chatId);
    if (!chat) return;
    const message = chat.messages.find((item) => item.meta?.hubReply?.askId === askId)
      ?? pushTransportReply(chat, askId, text, { hubReply: { askId, seq } });
    if (!isGroup(chat)) inboxSettle.settleHub(chat, message, askId);
    return message;
  }

  function getDotTurn(chatId, askId) {
    const chat = store.chats.find((item) => item.id === chatId && (item.agent === 'gpt' || isGroup(item)));
    const reply = chat?.messages.find((message) => message.meta?.dotReply?.askId === askId);
    return { chat, reply };
  }

  function deliverDotReply({ chatId, text, askId }) {
    const { chat, reply } = getDotTurn(chatId, askId);
    if (!chat) return;
    const message = reply ?? pushTransportReply(chat, askId, text, { dotReply: { askId } });
    if (!isGroup(chat)) inboxSettle.settleTurn(chat, 'gpt', askId);
    return message;
  }

  function requireText(body) {
    if (typeof body?.text !== 'string' || !body.text.trim()) fail(400, 'text required');
    return body.text.trim();
  }

  async function writeStream(res, chat, user, signal) {
    const threadId = chat.id;
    const replyId = randomUUID();
    let seq = 0;
    let acc = '';
    let error;
    let storedReply;
    let replyMeta; // only the transport sets it (attach.js disconnect marker), never reply text
    const alive = () => !signal.aborted && !res.writableEnded && !res.destroyed;
    const onReply = (message) => { storedReply = message; };
    try {
      for await (const chunk of reg.iterateReply(chat.agent, {
        chat, text: user.text, messageId: user.id, signal,
        onHubReply: onReply, onDotReply: onReply, getDotTurn, deliverDotReply,
        onReplyMeta: (meta) => { replyMeta = meta; },
      })) {
        if (!alive()) break;
        if (typeof chunk !== 'string') fail(400, 'reply chunks must be strings');
        if (!chunk) continue;
        const parts = user.clientId ? [chunk] : tokenize(chunk);
        for (const part of parts) {
          if (!alive()) break;
          const event = { type: 'token', threadId, replyId, agent: chat.agent, seq: seq++, text: part };
          acc += part;
          writeSse(res, event);
          bus.publish(event);
          if (!user.clientId && seq > 1) await delay(paceMs(), signal);
        }
      }
    } catch (err) {
      // A reply the transport already stored stands even if the stream then failed.
      if (!storedReply) error = err;
    }
    let message = storedReply;
    let saveError;
    if (storedReply && acc) {
      // The stored reply replaces the streamed draft.
      bus.publish({ type: 'reply.discard', threadId, replyId });
      if (alive()) writeSse(res, { type: 'reply.discard', threadId, replyId });
    } else if (!storedReply && (acc || (!error && !signal.aborted))) {
      try {
        message = pushAgent(chat, acc, replyMeta, replyId, user.clientId && user.id);
      } catch (err) {
        bus.publish({ type: 'reply.discard', threadId, replyId });
        if (alive()) writeSse(res, { type: 'reply.discard', threadId, replyId });
        saveError = err;
      }
    }
    if (saveError) error = saveError;
    else if (error && !error.aborted && !signal.aborted) noteFailure(chat, user, error);
    // Warren left the stream or the turn finished: settle unless a late reply is still due.
    else finishTurn(chat, user);
    if (alive()) {
      if (error) {
        if (!error.aborted) writeSse(res, { type: 'error', error: error.message });
      } else if (message) {
        writeSse(res, { type: 'done', message, thread: shapeThread(chat) });
      }
      res.end();
    }
  }

  async function streamChat(req, res, chat, body = undefined) {
    body ??= await readJson(req);
    if (chat.shared === true) return streamHeld(res, chat, body, sharedSpeakers);
    if (chat.room) return streamHeld(res, chat, body, roomSpeakerIds(chat));
    if (!store.chats.includes(chat)) fail(404, 'no such chat');
    const text = requireText(body);
    if (!reg.get(chat.agent)) fail(400, `unknown agent: ${chat.agent}`);
    const existing = findDelivery(chat, body.clientId, text, fail);
    const user = existing ?? pushUser(chat, text, body.clientId);
    openSse(res);
    writeSse(res, { type: 'open', threadId: chat.id });
    if (user.clientId) writeSse(res, { type: 'accepted', message: user });
    const message = existing && findSavedReply(chat, user.id);
    if (message || activeReplies.has(user.id)) {
      if (message) writeSse(res, { type: 'done', message, thread: shapeThread(chat) });
      res.end();
      return;
    }
    const controller = new AbortController();
    const onClose = () => controller.abort();
    res.on('close', onClose);
    activeReplies.add(user.id);
    try {
      await writeStream(res, chat, user, controller.signal);
    } finally {
      activeReplies.delete(user.id);
      res.removeListener('close', onClose);
    }
  }

  async function postMessage(req, res, chat) {
    const body = await readJson(req);
    if (String(req.headers.accept ?? '').includes('text/event-stream')) {
      if (chat.shared === true) return streamHeld(res, chat, body, sharedSpeakers);
      if (chat.room) return streamHeld(res, chat, body, roomSpeakerIds(chat));
      return streamChat(req, res, chat, body);
    }
    send(res, 200, await postText(chat, body));
  }

  // One non-streaming turn from Warren: saves his message, runs the reply, and returns the thread.
  // The one inbox's edit (src/inbox/hub.js) posts through this too.
  async function postText(chat, body) {
    if (chat.shared === true) return postHeld(chat, body, sharedSpeakers);
    if (chat.room) return postHeld(chat, body, roomSpeakerIds(chat));
    if (!store.chats.includes(chat)) fail(404, 'no such chat');
    const text = requireText(body);
    if (!reg.get(chat.agent)) fail(400, `unknown agent: ${chat.agent}`);
    const userMessage = pushUser(chat, text);
    let storedReply;
    let replyMeta;
    const onReply = (message) => { storedReply = message; };
    try {
      const reply = await reg.completeReply(chat.agent, {
        chat, text, messageId: userMessage.id, onHubReply: onReply, onDotReply: onReply, getDotTurn, deliverDotReply,
        onReplyMeta: (meta) => { replyMeta = meta; },
      });
      if (!storedReply) pushAgent(chat, reply, replyMeta);
      finishTurn(chat, userMessage);
    } catch (error) {
      if (!storedReply) {
        noteFailure(chat, userMessage, error);
        throw error;
      }
    }
    return chat;
  }

  function home() {
    const agents = reg.list();
    const signalsFor = homeSignals(coord);
    return {
      title: 'Agent Room',
      agents: agents.map((agent) => ({ ...agent, ...signalsFor(agent.id) })),
      projects: projectsOf(liveChats(), shapeThread),
      threads: liveChats().map(shapeThread),
      grades: reg.gradesPublic(),
      panels: PANELS,
      presence: agents.map((agent) => ({
        id: agent.id,
        presence: agent.presence,
        whereabouts: agent.whereabouts,
        unread: box.list(agent.id).unread,
      })),
    };
  }

  function search(query) {
    const needle = query.trim().toLowerCase();
    const threads = liveChats().map(shapeThread);
    const projects = projectsOf(liveChats(), shapeThread);
    if (!needle) return { agents: [], projects: [], threads: [] };
    return {
      agents: reg.list().filter((agent) =>
        `${agent.name} ${agent.role} ${agent.tag} ${agent.id}`.toLowerCase().includes(needle)),
      projects: projects.filter((project) =>
        `${project.name} ${project.path ?? ''}`.toLowerCase().includes(needle)),
      threads: threads.filter((thread) =>
        `${thread.title} ${thread.agent ?? ''} ${thread.room ?? ''} ${thread.shared ? 'shared' : ''}`.toLowerCase().includes(needle)),
    };
  }

  function serveUi(req, res, name) {
    const file = path.join(uiRoot, name);
    const type = UI_TYPES.get(path.extname(name));
    if (name === 'sign-in.html') {
      // The sign-in page names the operator and must stay out of the browser cache.
      const body = fs.readFileSync(file);
      res.writeHead(200, {
        'content-type': type,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(body);
      return;
    }
    const { mtimeMs, size } = fs.statSync(file);
    let cached = uiCache.get(name);
    if (cached?.mtimeMs !== mtimeMs || cached.size !== size) {
      cached = { mtimeMs, size, identity: uiRepresentation(fs.readFileSync(file)) };
      uiCache.set(name, cached);
    }
    const compressed = type.startsWith('text/') && acceptsGzip(req);
    if (compressed) cached.gzip ??= uiRepresentation(gzipSync(cached.identity.body));
    const { body, etag } = compressed ? cached.gzip : cached.identity;
    const headers = {
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      vary: 'accept-encoding',
      etag,
    };
    const match = req.headers?.['if-none-match'];
    if (match?.trim() === '*' || match?.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    headers['content-type'] = type;
    headers['content-length'] = body.length;
    if (compressed) headers['content-encoding'] = 'gzip';
    res.writeHead(200, headers);
    res.end(body);
  }

  async function dispatch(req, res, url) {
    const { pathname } = url;
    if (pathname === '/api/seat-glance') {
      serveSeatGlance(req, res, { reg, coord, dataDir, mentions, send });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/now-strip') {
      send(res, 200, await getNowStrip());
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/now-strip/inbox') {
      send(res, 200, roomInbox(reg.list(), box));
      return true;
    }
    if (req.method === 'GET' && UI_FILES.has(pathname)) {
      serveUi(req, res, UI_FILES.get(pathname));
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/asks-health') {
      send(res, 200, await asksHealth());
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/home') {
      send(res, 200, home());
      return true;
    }
    if (pathname === '/api/agent-live-status') {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        fail(405, 'GET required');
      }
      const status = await liveStatus();
      send(res, 200, url.searchParams.get('view') === 'awareness'
        ? compactLiveStatus(status, url.searchParams.get('agent')) : status);
      return true;
    }
    // Standing rules are local only. A change reads the hearth paper here; the request body is never the paper.
    const standing = pathname.match(/^\/api\/standing-rules(?:\/([^/]+))?$/);
    if (standing && ((req.method === 'GET' && !standing[1]) || (req.method === 'POST' && standing[1]))) {
      try {
        requireSlateLoopback(req);
      } catch (err) {
        send(res, err.status, { error: err.message });
        return true;
      }
      if (req.method === 'GET') {
        send(res, 200, standingRules.read());
        return true;
      }
      send(res, 200, standingRules.changeFromPaper(standing[1], readFinishedFight({ dataDir })));
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/panels') {
      send(res, 200, { panels: PANELS });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/grades') {
      send(res, 200, reg.gradesPublic());
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/presence') {
      send(res, 200, reg.list().map((agent) => ({
        id: agent.id,
        name: agent.name,
        presence: agent.presence,
        whereabouts: agent.whereabouts,
        appearance: agent.appearance,
      })));
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/projects') {
      send(res, 200, projectsOf(liveChats(), shapeThread));
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/search') {
      const q = readQuery(url.searchParams.get('q')); // trimmed; 400 past 200 characters
      // agents/projects/threads stay as they were for bin/room; results/board are the palette's typed view.
      const room = { agents: reg.list(), threads: liveChats().map(shapeThread) };
      const result = await palette.search(q, room);
      // `everything`: messages, Slate, decisions, inbox, Shelf and seats (src/search/). The compact view adds it on ?with=everything.
      const found = url.searchParams.get('view') !== 'palette' || url.searchParams.get('with') === 'everything' ? { everything: everything.search(q) } : {};
      send(res, 200, url.searchParams.get('view') === 'palette' ? { ...compactPalette(result), ...found } : { ...search(q), ...result, ...found });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/events') {
      openSse(res);
      writeSse(res, { type: 'ready', at: new Date().toISOString() });
      bus.subscribe(res);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/agents') {
      send(res, 200, reg.list());
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/agents') {
      const profile = reg.add(await readJson(req));
      bus.publish({ type: 'agent', agent: profile });
      send(res, 201, profile);
      return true;
    }

    const ack = pathname.match(/^\/api\/agents\/([a-z][a-z0-9-]*)\/inbox\/([\w-]+)\/ack$/);
    if (ack && req.method === 'POST') {
      if (!reg.get(ack[1])) fail(404, `unknown agent: ${ack[1]}`);
      const item = box.ack(ack[1], ack[2]);
      if (!item) fail(404, 'no such inbox item');
      bus.publish({ type: 'inbox', agentId: ack[1], item });
      send(res, 200, item);
      return true;
    }

    const agentPath = pathname.match(/^\/api\/agents\/([a-z][a-z0-9-]*)(?:\/(inbox|threads|prompt|presence|join|replay))?$/);
    if (agentPath) {
      const id = agentPath[1];
      const sub = agentPath[2];
      const agent = reg.get(id);
      if (!agent) fail(404, `unknown agent: ${id}`);
      if (!sub && req.method === 'GET') {
        send(res, 200, agent);
        return true;
      }
      if (sub === 'replay' && req.method === 'GET') {
        const data = await replay(id);
        send(res, data.error ? 503 : 200, data);
        return true;
      }
      if (sub === 'inbox' && req.method === 'GET') {
        send(res, 200, { agent: id, ...box.list(id) });
        return true;
      }
      if (sub === 'threads' && req.method === 'GET') {
        send(res, 200, threadsFor(id));
        return true;
      }
      if (sub === 'prompt' && req.method === 'GET') {
        if (agent.kind === 'guest') fail(400, `${id} is a guest and has no login`);
        try {
          requireSlateLoopback(req);
        } catch (err) {
          send(res, err.status, { error: err.message });
          return true;
        }
        send(res, 200, { id, systemPrompt: reg.join(id).systemPrompt });
        return true;
      }
      if (sub === 'join' && req.method === 'POST') {
        if (agent.kind === 'guest') fail(400, `${id} is a guest and has no login`);
        const joined = reg.join(id);
        send(res, 200, { id: joined.id, ok: joined.ok });
        return true;
      }
      if (sub === 'presence' && req.method === 'POST') {
        const updated = reg.setPresence(id, await readJson(req));
        bus.publish({ type: 'presence', agent: id, presence: updated.presence });
        send(res, 200, updated);
        return true;
      }
      return false;
    }

    if (req.method === 'GET' && pathname === '/api/chats') {
      let list = url.searchParams.get('archived') === '1' ? store.chats.filter((chat) => !isLive(chat)) : liveChats();
      const agent = url.searchParams.get('agent');
      const project = url.searchParams.get('project');
      if (agent) list = list.filter((chat) => chat.agent === agent);
      if (project) {
        list = list.filter((chat) => chat.project.name === project || chat.project.path === project);
      }
      send(res, 200, list.map(({ messages, ...chat }) => ({ ...chat, count: messages.length })));
      return true;
    }

    if (await chatArchive.handle(req, res, url)) return true;

    const stream = pathname.match(/^\/api\/chats\/([\w-]+)\/stream$/);
    if (stream && req.method === 'POST') {
      const chat = store.chats.find((item) => item.id === stream[1]);
      if (!chat) fail(404, 'no such chat');
      await streamChat(req, res, chat);
      return true;
    }

    return false;
  }

  return {
    registry: reg,
    inbox: box,
    bus,
    noteUserMessage,
    noteAgentMessage,
    markRead(chat) {
      if (!chat?.room || (chat.unread ?? 0) === 0) return chat;
      chat.unread = 0;
      store.save();
      bus.publish({ type: 'thread', thread: shapeThread(chat) });
      return chat;
    },
    deliverHubReply,
    deliverDotReply,
    getDotTurn,
    debates,
    postMessage,
    postText,
    async handle(req, res, url) {
      return dispatch(req, res, url);
    },
    async handleExtra(req, res, url) {
      const route = extraRoutes.find((entry) => entry.match(req, url));
      if (!route) return false;
      await route.handle(req, res, url);
      return true;
    },
  };
}
