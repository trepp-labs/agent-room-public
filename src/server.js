import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadRegistry } from './agents/registry.js';
import { createLaneA, readHousePaper } from './api/routes.js';
import { isLive } from './api/chat-archive.js';
import { presentChat } from './thread/shared.js';
import { ensureRooms } from './thread/rooms.js';
import { closeHubAgent, createGrokAgent, createHubAgent } from './transports/hub.js';
import { createHubWakeRoute, WAKE_PATH } from './transports/hub-push.js';
import { attachTransports, createDotTransport } from './transports/attach.js';
import { createCoordinator } from './coordinator/index.js';
import { createMentionQueue } from './agents/mention-wake.js';
import { createMentionRoutes } from './api/mention-wake-routes.js';
import { createMorningBrief } from './brief/morning-brief.js';
import { createHouseHours } from './house/hours.js';
import { createAwayPaper, stampAwayPaper } from './house/while-away-route.js';
import { createCircleJoin } from './circle/join.js';
import { createToySlip } from './toy/slip.js';
import { createShelf } from './shelf/shelf.js';
import { createSteer } from './steer/http.js';
import { createNotice } from './notice/line.js';
import { createSittingCards } from './api/sitting-cards.js';
import { stampMorning } from './ui/morning-screen.js';
import { stampMorningLine } from './ui/morning-line.js';
import { readWatchReport, stampWatcher } from './house/watcher.js';
import { readCondition, stampCondition } from './house/condition.js';
import { createMcpHttp } from './mcp/http.js';
import { createSlateHttp } from './slate/http.js';
import { openSlate } from './slate/store.js';
import { createRoomInbox } from './inbox/lane9-room-inbox.js';
import { createInboxHub } from './inbox/hub.js';
import { SOURCES } from './inbox/sources/index.js';
import { readCap, writeCap } from './inbox/waiting-cap.js';
import { requireSlateLoopback } from './slate/http.js';
import { createVoice } from './api/lane12-voice.js';
import { boardUrl, createReadClient } from './board/read-client.js';
import { createAcpRoutes } from './acp/routes.js';
import { createNowStrip } from './api/now-strip.js';
import { countDebates, projectHouseGlance } from './house/glance.js';
import { createWeather } from './weather/read.js';
import { requireLoopback } from './loopback.js';
import { openChatStore } from './chat-store.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// The room is local until there is a login. Do not bind any other interface.
export const HOST = '127.0.0.1';

// shortcut: one JSON file rewritten on every change; fine for one user, move to SQLite when chats grow.
// The rewrite reuses each unchanged chat's encoded text, so a new line costs one chat, not the room.
const openStore = openChatStore;

// The page shell, read again only when the file changes on disk (an edit while the room runs).
const INDEX = path.join(ROOT, 'src', 'ui', 'index.html');
let indexCache;
function readIndex() {
  const { mtimeMs, size } = fs.statSync(INDEX);
  if (indexCache?.mtimeMs !== mtimeMs || indexCache.size !== size) {
    indexCache = { mtimeMs, size, html: fs.readFileSync(INDEX, 'utf8') };
  }
  return indexCache.html;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1e6) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('invalid JSON')); }
    });
  });
}

function projectFrom(input) {
  if (input?.kind === 'new' && typeof input.name === 'string' && input.name.trim()) {
    return { kind: 'new', name: input.name.trim() };
  }
  if (input?.kind === 'folder' && typeof input.path === 'string' && input.path.trim()) {
    const folder = path.resolve(input.path.trim());
    // Only check the folder exists; the room never reads its contents.
    if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`not a folder: ${folder}`);
    return { kind: 'folder', name: path.basename(folder), path: folder };
  }
  throw new Error('project must be {kind:"new",name} or {kind:"folder",path}');
}

export function createServer({
  dataDir = path.join(ROOT, 'data'),
  planPath,
  registry,
  inbox,
  coordinatorNow,
  leaseTimers,
  board,
  boardClient: givenBoard,
  hub,
  grok,
  dot,
  replay,
  warmBoard = false,
  voiceOptions,
  acp: acpOptions,
  readFinishedFight = readHousePaper,
  groupReal,
  groupTimeout,
} = {}) {
  const store = openStore(dataDir);
  if (ensureRooms(store.chats).length) store.save();
  const reg = registry ?? loadRegistry({ dataDir, env: dot?.env });
  const coordinator = createCoordinator({ dataDir, registry: reg, now: coordinatorNow, leaseTimers });
  // One GET-only Board client for the whole room: lanes share its in-flight reads and short cache.
  const boardClient = givenBoard ?? createReadClient({ base: boardUrl(), timeoutMs: 4_000 });
  let lane;
  const mentions = createMentionQueue({
    dataDir,
    leaseMs: Number(process.env.ROOM_MENTION_LEASE_MS) || undefined,
    onChange: (event) => lane?.bus.publish(event),
  });
  lane = createLaneA({
    dataDir, store, registry: reg, readJson, inbox, root: ROOT, replay, board, boardClient, mentions, coord: coordinator.coord, readFinishedFight,
    groupReal, groupTimeout,
  });
  const mentionRoutes = createMentionRoutes({ mentions, registry: reg, inbox: lane.inbox, bus: lane.bus, readJson });
  // Before the seats: a seat on AGENT_ROOM_SEAT_TRANSPORT_<seat>=acp shares these sessions and the ACP page's cards.
  const acp = createAcpRoutes({ dataDir, readJson, ...acpOptions });
  const claude = registry ? null : createHubAgent({
    ...hub, dataDir, deliverReply: lane.deliverHubReply,
  });
  const grokBot = registry ? null : createGrokAgent({
    ...grok, dataDir, deliverReply: lane.deliverHubReply,
  });
  // Push wake for hub-ask #565: off until a token exists; it only cuts a reply poll's sleep short.
  const hubWake = claude ? createHubWakeRoute({ dataDir, env: hub?.env }) : null;
  let wakeDot;
  if (claude) {
    const gpt = createDotTransport({
      ...dot, dataDir, getTurn: lane.getDotTurn, deliverReply: lane.deliverDotReply,
    });
    attachTransports(reg, { dataDir, claude, gpt, grok: grokBot, acp });
    wakeDot = gpt.recover;
  }
  const brief = createMorningBrief({ registry: reg, inbox: lane.inbox, boardClient, dataDir });
  const getNowStrip = createNowStrip({ boardClient });
  // The ledger walk can take a while. The glance still answers with local seats if the Board is slow.
  const boardMarks = () => {
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(resolve, 2000, null); });
    return Promise.race([
      Promise.all([
        getNowStrip().catch(() => null),
        brief.build().catch(() => null),
      ]).then((value) => { clearTimeout(timer); return value; }),
      deadline,
    ]);
  };
  const house = createHouseHours({ dataDir, readJson });
  const awayPaper = createAwayPaper({ dataDir, coord: coordinator.coord, registry: reg, mentions, now: coordinatorNow });
  const shelf = createShelf({ dataDir, readJson });
  const steer = createSteer({ dataDir, registry: reg, readJson, now: coordinatorNow });
  coordinator.setStepHook(steer.onStepBoundary);
  const noticeLine = createNotice({ dataDir, readJson });
  const roomInbox = createRoomInbox({ dataDir, registry: reg, inbox: lane.inbox, coordinator });
  const inboxHub = createInboxHub({
    roomInbox,
    sources: SOURCES,
    dataDir,
    ctx: { coord: coordinator.coord, registry: reg, store, dataDir, mentions, boardClient, now: () => Date.now(),
      planPath: planPath && fs.existsSync(planPath) ? planPath : undefined },
    // Warren's edit is the thread's own non-streaming turn, with every check typing there has.
    // shortcut: in a one-seat chat this waits for the seat's reply, as typing there does; stream it if that drags.
    async reply(threadId, text) {
      const chat = find(threadId);
      if (!chat) throw Object.assign(new Error('no such chat'), { statusCode: 404 });
      if (!isLive(chat)) throw Object.assign(new Error('that thread is archived'), { statusCode: 409 });
      await lane.postText(chat, { text });
    },
  });
  const slip = createToySlip({
    dataDir, registry: reg, coord: coordinator.coord, roomInbox, readJson,
  });
  const sitting = createSittingCards({ coord: coordinator.coord });
  const voice = createVoice({ ...voiceOptions, registry: reg });
  function openShared() {
    const seats = reg.list().filter((agent) => agent.kind !== 'guest').map((agent) => agent.id);
    const existing = store.chats.find((chat) => chat.shared === true && isLive(chat));
    if (existing) return { chat: existing, created: false, seats };
    const chat = {
      id: randomUUID(),
      shared: true,
      agent: null,
      project: { kind: 'shared', name: 'Shared thread' },
      createdAt: new Date().toISOString(),
      messages: [],
    };
    store.chats.unshift(chat);
    store.save();
    const thread = presentChat(chat, seats);
    lane.bus.publish({ type: 'thread', thread: { ...thread, count: 0, title: 'Shared thread' } });
    return { chat, created: true, seats };
  }
  const circleJoin = createCircleJoin({
    dataDir,
    readJson,
    currentCircle() {
      const chat = store.chats.find((item) => item.shared === true && isLive(item));
      return chat ? { id: chat.id } : null;
    },
    ensureCircle() {
      return { id: openShared().chat.id };
    },
  });
  const find = (id) => store.chats.find((chat) => chat.id === id);
  const slate = openSlate({ dataDir });
  const weather = createWeather({ slate, getJson: (path) => boardClient.getJson(path) });
  const slateHttp = createSlateHttp({ slate, registry: reg, readFinishedFight });
  const mcp = createMcpHttp({ store, lane, coord: coordinator.coord, mentions, slate });
  // Card events also ride the room's own stream, so the Flow view needs no second EventSource per tab.
  coordinator.coord.subs.add((event) => {
    if (event.type.startsWith('card.')) lane.bus.publish({ type: 'card', event: event.type, card: event.card });
  });
  const send = (res, code, data) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  };

  // Let the shared guard return the same JSON refusal for missing and invalid Host headers.
  const server = http.createServer({ requireHostHeader: false }, async (req, res) => {
    let url;
    try {
      requireLoopback(req);
      url = new URL(req.url, `http://${HOST}`);
    } catch (err) {
      return send(res, err.status ?? 400, { error: err.code === 'ERR_INVALID_URL' ? 'invalid request URL' : err.message });
    }
    const { pathname } = url;
    try {
      if (hubWake && pathname === WAKE_PATH) return hubWake.handle(req, res, send);
      if (awayPaper(req, res, url, send)) return;
      if (pathname === '/api/house-glance' && req.method === 'GET') {
        const board = await boardMarks();
        const blockers = board?.[0]?.board ? board[0].board.stuck : null;
        const merges = board?.[1]?.merges?.complete === true ? board[1].merges.count : null;
        return send(res, 200, projectHouseGlance({
          agents: reg.list(),
          debates: countDebates(store.chats),
          blockers,
          merges,
        }));
      }
      if (pathname === '/api/room-inbox' && req.method === 'GET') {
        return send(res, 200, roomInbox.list());
      }
      if (req.method === 'POST' && ['/api/room-inbox/done', '/api/room-inbox/undo'].includes(pathname)) {
        const body = await readJson(req);
        const result = pathname.endsWith('/undo') ? roomInbox.undo(body) : roomInbox.done(body);
        return send(res, 200, result);
      }
      const inboxRoute = {
        'GET /api/inbox': () => inboxHub.list(),
        'POST /api/inbox/act': async () => inboxHub.act(await readJson(req)),
        'GET /api/inbox/settings': () => ({ waitingCap: readCap(dataDir) }),
        'POST /api/inbox/settings': async () => {
          writeCap(dataDir, (await readJson(req)).waitingCap);
          return { waitingCap: readCap(dataDir) };
        },
      }[`${req.method} ${pathname}`];
      if (inboxRoute) {
        try {
          if (req.method === 'POST') requireSlateLoopback(req);
          return send(res, 200, await inboxRoute());
        } catch (err) {
          return send(res, err.statusCode ?? err.status ?? 400, { error: err.message });
        }
      }
      if (pathname === '/coordinator' || pathname.startsWith('/api/coordinator')) {
        await coordinator.handle(req, res);
        return;
      }
      if (pathname === '/slate' || pathname === '/api/slate' || pathname.startsWith('/api/slate/')) {
        await slateHttp.handle(req, res);
        return;
      }
      if (pathname === '/mcp') {
        await mcp.handle(req, res);
        return;
      }
      if (await mentionRoutes(req, res, url)) return;
      if (await acp.handle(req, res, url)) return;
      if (req.method === 'GET' && pathname === '/') {
        let html = readIndex();
        try {
          const now = new Date();
          const seen = house.view({}, now);
          html = stampMorning(html, { now, briefPlace: seen.brief.place, seat: reg.get('grok') });
          html = stampMorningLine(html, { now });
          html = stampWatcher(html, readWatchReport(dataDir));
          html = stampCondition(html, readCondition({ dataDir, agents: reg.list(), chats: store.chats }));
          html = stampAwayPaper(html);
        } catch (err) {
          console.warn('Morning screen unavailable; serving Home:', err.code ?? err.name);
        }
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(html);
        return;
      }
      if (await lane.handle(req, res, url)) return;
      const read = pathname.match(/^\/api\/chats\/([\w-]+)\/read$/);
      if (read && req.method === 'POST') {
        const chat = find(read[1]);
        if (!chat) return send(res, 404, { error: 'no such chat' });
        if (!chat.room) return send(res, 400, { error: 'that chat has no unread count' });
        lane.markRead(chat);
        return send(res, 200, presentChat(chat, reg.list().map((agent) => agent.id)));
      }
      if (req.method === 'GET' && pathname === '/api/weather') {
        return send(res, 200, await weather.build());
      }
      if (await brief.handle(req, res, url)) return;
      if (await shelf.handle(req, res, url)) return;
      if (await steer.handle(req, res, url)) return;
      if (await noticeLine.handle(req, res, url)) return;
      if (await house.handle(req, res, url)) return;
      if (await circleJoin.handle(req, res, url)) return;
      if (await slip.handle(req, res, url)) return;
      if (await voice.handle(req, res, url)) return;
      if (req.method === 'GET' && pathname === '/api/agents') {
        return send(res, 200, reg.list());
      }
      if (req.method === 'GET' && pathname === '/api/chats') {
        return send(res, 200, store.chats.map(({ messages, ...chat }) => ({ ...chat, count: messages.length })));
      }
      if (req.method === 'POST' && pathname === '/api/chats') {
        const body = await readJson(req);
        if (body?.shared === true) {
          if (body.agent !== undefined) return send(res, 400, { error: 'a shared thread has no single agent' });
          const { chat, created, seats } = openShared();
          return send(res, created ? 201 : 200, presentChat(chat, seats));
        }
        const profile = reg.get(body.agent);
        if (!profile) return send(res, 400, { error: `unknown agent: ${body.agent}` });
        if (profile.kind === 'guest') return send(res, 400, { error: `${body.agent} is a guest and has no login` });
        const chat = {
          id: randomUUID(),
          agent: body.agent,
          project: projectFrom(body.project),
          createdAt: new Date().toISOString(),
          messages: [],
        };
        store.chats.unshift(chat);
        store.save();
        const { messages, ...summary } = chat;
        lane.bus.publish({ type: 'thread', thread: { ...summary, count: messages.length, title: chat.project.name } });
        return send(res, 201, chat);
      }
      const sittingMatch = pathname.match(/^\/api\/chats\/([\w-]+)\/cards(?:\/([\w-]+)\/answer)?$/);
      if (sittingMatch) {
        const chat = find(sittingMatch[1]);
        try {
          if (req.method === 'GET' && !sittingMatch[2]) return send(res, 200, sitting.list(chat));
          if (req.method === 'POST' && !sittingMatch[2]) return send(res, 201, sitting.open(chat, await readJson(req)));
          if (req.method === 'POST' && sittingMatch[2]) {
            return send(res, 200, sitting.answer(chat, sittingMatch[2], await readJson(req)));
          }
          return send(res, 405, { error: 'method not allowed' });
        } catch (err) {
          const status = err.statusCode || err.status || 400;
          return send(res, status, { error: err.message, ...(err.fields ?? {}) });
        }
      }
      const match = pathname.match(/^\/api\/chats\/([\w-]+)(\/messages)?$/);
      const chat = match && find(match[1]);
      if (match && !chat) return send(res, 404, { error: 'no such chat' });
      if (req.method === 'GET' && match && !match[2]) {
        return send(res, 200, presentChat(chat, reg.list().map((agent) => agent.id)));
      }
      if (req.method === 'POST' && match?.[2]) {
        await lane.postMessage(req, res, chat);
        return;
      }
      if (await lane.handleExtra(req, res, url)) return;
      send(res, 404, { error: 'not found' });
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      send(res, err.statusCode || 400, { error: err.message });
    }
  });

  server.keepAliveTimeout = 15_000;
  if (warmBoard) server.once('listening', () => { void Promise.resolve().then(brief.warm).catch(() => {}); });
  // SSE clients sit idle until a real event. Leave the socket alone; do not time it out.
  server.requestTimeout = 0;
  server.timeout = 0;
  const close = server.close;
  server.close = function (...args) {
    // Coordinator SSE has to end before the HTTP close callback can run.
    coordinator.close();
    lane.debates.close();
    acp.close(); // every shutdown ends the coding agents, whatever transports this server has
    return close.apply(this, args);
  };
  if (claude) {
    server.wakeHub = () => claude.wake();
    server.on('listening', () => {
      wakeDot?.().catch(() => console.warn('codex-cli could not recover pending replies'));
      grokBot.wake().catch(() => console.warn('grok-bot could not recover pending replies'));
      server.wakeHub().catch(() => console.warn('hub-ask could not recover pending replies'));
    });
    server.on('close', () => {
      hubWake.gate.close();
      closeHubAgent(dataDir);
    });
  }
  server.registry = reg;
  server.inbox = lane.inbox;
  server.coord = coordinator.coord;
  server.mentions = mentions;
  server.debates = lane.debates;
  // The Hub and Grok transports' save path, so a test can deliver a reply the way they do.
  server.deliverHubReply = lane.deliverHubReply;
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 4310;
  const dataDir = process.env.DATA_DIR || path.join(ROOT, 'data');
  createServer({ dataDir, warmBoard: true, planPath: path.join(ROOT, 'PLAN.md') }).listen(port, HOST, () => {
    console.log(`Agent Room on http://${HOST}:${port}`);
  });
}
