import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Morning brief (lane 8): one read-only summary of the overnight window from the Board,
// plus the room's own inbox. The room only GETs the Board; approvals stay on the Deck.
// The night clerk is three lines on that brief: landed, open, still disagreed.
// Landed and open come from the Board read and from leases and cards already on disk.
// Still disagreed is the hearth paper's split when that paper has no winning line.
// The brief only reads the paper already on the house page. A missing paper, or one with an outcome, leaves the line blank.

import {
  BOARD_URL, DECK_URL, boardExpiresAt, boardStaleSources, boardUrl, createReadClient, deckUrl,
  hasBoardAsks, hasBoardBlockers,
} from '../board/read-client.js';
import { normalizePaper } from '../house/paper.js';

export { BOARD_URL, DECK_URL };
const CARD_JS = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'morning-brief.js'));
const LEDGER_PAGE = 500; // the Board returns at most 500 events per page
const MAX_LEDGER_PAGES = 20;
const CARD_LIMIT = 5;
const LINE_CAP = 5;
// A lease still in the room. Done work is landed, and these have not landed.
const OPEN_LEASE = new Set(['waiting', 'ready', 'claimed', 'review', 'blocked']);

// Offset of `tz` from UTC at instant `ms`, in ms.
function offset(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(ms);
  const p = Object.fromEntries(parts.map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

// UTC ms of wall-clock y-m-d hour:00 in `tz` (second pass settles DST edges).
function wallClock(y, m, d, hour, tz) {
  const guess = Date.UTC(y, m, d, hour);
  return guess - offset(guess - offset(guess, tz), tz);
}

// The latest window [start, end) that has already started at `now`. Default 6 PM to 7 AM.
// If `now` is inside it, `end` is still in the future and the brief covers "so far".
export function briefWindow(now = Date.now(), { startHour = 18, endHour = 7, tz = 'America/Los_Angeles' } = {}) {
  const local = new Date(now + offset(now, tz));
  const [y, m, d] = [local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()];
  const back = startHour >= endHour ? 1 : 0; // the window crosses midnight (or is a full day)
  for (const day of [d + 1, d, d - 1]) {
    const end = wallClock(y, m, day, endHour, tz);
    const start = wallClock(y, m, day - back, startHour, tz);
    if (start <= now) return { start, end, tz, startHour, endHour };
  }
  throw new Error('no window'); // unreachable: yesterday's window always started before now
}

const ms = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : NaN;
};
const inWindow = (iso, w) => ms(iso) >= w.start && ms(iso) < w.end;
const safeUrl = (url, prefix) => (typeof url === 'string' && url.startsWith(prefix) ? url : null);
const REPO = /^[\w.-]+\/[\w.-]+$/;

export function createBoardReader({ base, fetchImpl, timeoutMs = 4000, ttlMs = 30_000, maxEntries = 64 }) {
  const cache = new Map();
  const { getJson: get } = createReadClient({ base, fetcher: fetchImpl, timeoutMs, ttlMs, cache, maxEntries });
  get.size = () => cache.size;
  return get;
}

// Walk the ledger back from the newest sequence until it reaches events seen before the window.
const LEDGER_BATCH = 3; // backward pages read at once; at most LEDGER_BATCH - 1 extra GETs per build (refs #25)

export async function ledgerEvents(get, newest, window) {
  async function readPage(since) {
    const page = await get(`/api/ledger?since=${since}`);
    if (!Array.isArray(page?.events) || page.events.length > LEDGER_PAGE ||
      page.next !== since + page.events.length || !Number.isSafeInteger(page.next) ||
      !page.events.every((event, i) => event?.seq === since + i + 1 && Number.isFinite(ms(event.seen ?? event.time)))) {
      throw new Error('Invalid Board ledger page');
    }
    return page;
  }

  // The forward catch-up and the backward walk are independent, so they run at the same time.
  async function forward() {
    const events = [];
    for (let since = newest, i = 0; i < 4; i += 1) { // events added after the handoff snapshot
      const page = await readPage(since);
      if (!page.events.length) return { events, caughtUp: true };
      events.push(...page.events);
      since = page.next;
    }
    return { events, caughtUp: false };
  }

  async function backward() {
    const events = [];
    // Page i covers (newest - (i+1)*LEDGER_PAGE, newest - i*LEDGER_PAGE], so the next few pages can be read ahead.
    const pageAt = (i) => {
      const top = newest - i * LEDGER_PAGE;
      const since = Math.max(0, top - LEDGER_PAGE);
      return { top, since, read: readPage(since) };
    };
    for (let i = 0; i < MAX_LEDGER_PAGES;) {
      const batch = [];
      for (let j = 0; j < LEDGER_BATCH && i + j < MAX_LEDGER_PAGES; j += 1) {
        const next = pageAt(i + j);
        batch.push(next);
        if (next.since === 0) break;
      }
      // Read-ahead pages past the stopping point are discarded; they must not fail the brief.
      for (const { read } of batch.slice(1)) read.catch(() => {});
      for (const { top, since, read } of batch) {
        const page = await read;
        if (page.next < top) return { events, complete: false };
        const rows = page.events.filter((e) => e.seq <= top);
        events.push(...rows);
        if (since === 0 || ms(rows[0].seen ?? rows[0].time) < window.start) return { events, complete: true };
      }
      i += batch.length;
    }
    return { events, complete: false };
  }

  const [ahead, behind] = await Promise.all([forward(), backward()]);
  // Same order as before: newest catch-up first, then the backward walk.
  return { events: [...ahead.events, ...behind.events], complete: behind.complete && ahead.caughtUp };
}

export function summarize({
  status, handoff, ledger, inbox, window, board, deck, now = Date.now(), tasks = [], cards = [], paper = null, ruleChanged = false,
}) {
  const needs = status?.needs_you;
  const expiresAt = boardExpiresAt(status, now);
  const boardOk = Boolean(expiresAt) && boardStaleSources(status)?.length === 0 &&
    hasBoardBlockers(status) && hasBoardAsks(status) && status.asks.every((ask) => Number.isFinite(ms(ask.created_at))) &&
    Number.isSafeInteger(needs?.count) && needs.count >= 0 && Array.isArray(needs.items) &&
    needs.items.every((item) => item && typeof item === 'object');
  const brief = {
    window: { start: new Date(window.start).toISOString(), end: new Date(window.end).toISOString(),
      tz: window.tz, startHour: window.startHour, endHour: window.endHour },
    links: { board: `${board}/away`, now: `${board}/now`, deck: `${deck}/` },
    board: { ok: boardOk, live: status?.live ?? null, updatedAt: status?.updated_at ?? null, expiresAt },
    merges: null,
    stuck: null,
    asks: null,
    needsYou: null,
    handoff: null,
    inbox,
  };

  if (ledger) {
    const titles = new Map(Array.isArray(status?.also_done) ? status.also_done.map((row) => [row?.at, row?.what]) : []);
    const seen = new Set();
    const items = [];
    for (const e of ledger.events) {
      if (e.kind !== 'github.pr' || !e.data?.merged || !inWindow(e.time, window)) continue;
      const repo = e.subject?.repo;
      const key = `${repo}#${e.subject?.pr}`;
      if (seen.has(key) || !REPO.test(repo ?? '') || !Number.isInteger(e.subject?.pr)) continue;
      seen.add(key);
      items.push({ repo, pr: e.subject.pr, at: e.time, title: titles.get(e.time) ?? null,
        url: `https://github.com/${repo}/pull/${e.subject.pr}` });
    }
    items.sort((a, b) => ms(b.at) - ms(a.at));
    brief.merges = { count: items.length, complete: boardOk && ledger.complete, items };
  }

  if (boardOk) {
    const stuck = status.now.stuck;
    brief.stuck = {
      count: stuck.length,
      items: stuck.map((s) => ({ pr: s.pr ?? null, title: s.title ?? s.label ?? '', detail: s.detail ?? '',
        url: safeUrl(s.url, 'https://github.com/') })),
    };
    const asks = status.asks;
    brief.asks = {
      count: asks.length,
      newCount: asks.filter((a) => inWindow(a.created_at, window)).length,
      items: asks.map((a) => ({ id: a.id, title: a.title, createdAt: a.created_at, new: inWindow(a.created_at, window),
        done: a.done ?? 0, total: a.total ?? 0 })),
    };
    // The Board's approve links are `/approve#<id>`; the same hash opens that card on the Deck.
    const deckLink = (u) => {
      const hash = typeof u === 'string' && u.match(/^\/approve(#[\w-]+)?$/)?.[1];
      return `${deck}/${hash ?? ''}`;
    };
    brief.needsYou = {
      count: needs.count,
      url: deckLink(needs.approve_url),
      items: needs.items.map((n) => ({ pr: n.pr ?? null, title: n.title ?? n.question ?? '', url: deckLink(n.approve_url ?? n.url) })),
    };
  }

  if (handoff) {
    brief.handoff = {
      openAsks: handoff.open_asks?.length ?? 0,
      owners: Object.entries(handoff.owners ?? {}).map(([task, seat]) => ({ task, seat })),
      watchers: (handoff.watchers ?? []).filter((w) => REPO.test(w.repo ?? '') && Number.isInteger(w.pr))
        .map((w) => ({ repo: w.repo, pr: w.pr, url: `https://github.com/${w.repo}/pull/${w.pr}` })),
      outstanding: handoff.outstanding_action_ids?.length ?? 0,
    };
  }
  brief.lines = clerkLines({
    merges: brief.merges, stuck: brief.stuck, asks: brief.asks, needsYou: brief.needsYou,
    inbox: brief.inbox, ledger, window, tasks, cards, paper, ruleChanged,
  });
  return brief;
}

// A question never joins the three lines. The pull number stays when a title is one.
function clip(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text || text.includes('?')) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function take(items, seen, item) {
  if (!item.label || seen.has(item.key)) return;
  seen.add(item.key);
  items.push(item);
}

function phrase(items, known, empty) {
  items.sort((a, b) => (Number.isFinite(b.at) ? b.at : -Infinity) - (Number.isFinite(a.at) ? a.at : -Infinity));
  if (!items.length) return known ? empty : '';
  const shown = items.slice(0, LINE_CAP).map((item) => item.label);
  const extra = items.length - shown.length;
  if (extra > 0) shown.push(`+${extra} more`);
  return shown.join(' · ');
}

function shortRepo(repo, pr) {
  const name = typeof repo === 'string' ? repo.split('/')[1] : '';
  return name ? `${name}#${pr}` : `#${pr}`;
}

// A split with no winning line is still disagreed. The house stores that line as the outcome.
// Anything else, including a missing paper, is a blank line.
function disagreedLine(paper) {
  if (!paper || typeof paper !== 'object' || Array.isArray(paper)) return '';
  const split = clip(paper.split, 160);
  const winning = clip(paper.outcome, 160) || clip(paper.winning, 160);
  if (!split || winning) return '';
  return split;
}

// Three lines, and no fourth. `known` is a finished Board read: only then may a line say nothing.
export function clerkLines({
  merges, stuck, asks, needsYou, inbox, ledger, window, tasks = [], cards = [], paper = null, ruleChanged = false,
}) {
  const seen = new Set();
  const landed = [];
  const open = [];
  for (const merge of merges?.items ?? []) {
    take(landed, seen, {
      label: clip(merge.title, 80) || shortRepo(merge.repo, merge.pr),
      at: ms(merge.at),
      key: `pr:${merge.pr}`,
    });
  }
  for (const task of tasks) {
    const name = clip(task?.title, 80);
    if (!name || task.status !== 'done' || !inWindow(task.updatedAt, window)) continue;
    take(landed, seen, { label: name, at: ms(task.updatedAt), key: `task:${task.id ?? name}` });
  }
  for (const card of cards) {
    const name = clip(card?.prompt, 80);
    if (!name || card.status !== 'answered' || !inWindow(card.answeredAt, window)) continue;
    take(landed, seen, { label: name, at: ms(card.answeredAt), key: `card:${card.id ?? name}` });
  }
  const pulls = new Set();
  for (const event of ledger?.events ?? []) {
    if (event?.kind !== 'github.pr' || event.data?.merged || !inWindow(event.time, window)) continue;
    const pr = event.subject?.pr;
    const repo = event.subject?.repo;
    if (!Number.isInteger(pr) || !REPO.test(repo ?? '') || seen.has(`pr:${pr}`) || pulls.has(pr)) continue;
    pulls.add(pr);
    take(open, seen, { label: shortRepo(repo, pr), at: ms(event.time), key: `pr:${pr}` });
  }
  for (const item of stuck?.items ?? []) {
    const name = clip(item.title, 80) || (Number.isInteger(item.pr) ? `#${item.pr}` : '');
    take(open, seen, {
      label: name,
      at: NaN,
      key: Number.isInteger(item.pr) ? `pr:${item.pr}` : `stuck:${name}`,
    });
  }
  for (const ask of asks?.items ?? []) {
    const name = clip(ask.title, 80);
    take(open, seen, { label: name, at: ms(ask.createdAt), key: `ask:${ask.id ?? name}` });
  }
  for (const need of needsYou?.items ?? []) {
    const name = clip(need.title, 80) || (Number.isInteger(need.pr) ? `#${need.pr}` : '');
    take(open, seen, {
      label: name,
      at: NaN,
      key: Number.isInteger(need.pr) ? `pr:${need.pr}` : `need:${name}`,
    });
  }
  for (const item of inbox?.items ?? []) {
    const name = clip(item.text, 80);
    take(open, seen, { label: name, at: ms(item.at), key: `inbox:${item.at}:${name}` });
  }
  for (const task of tasks) {
    const name = clip(task?.title, 80);
    if (!name || !OPEN_LEASE.has(task.status)) continue;
    take(open, seen, { label: name, at: ms(task.updatedAt), key: `task:${task.id ?? name}` });
  }
  for (const card of cards) {
    const name = clip(card?.prompt, 80);
    if (!name || card.status !== 'open') continue;
    take(open, seen, { label: name, at: ms(card.createdAt), key: `card:${card.id ?? name}` });
  }
  const known = merges?.complete === true;
  return {
    landed: phrase(landed, known, 'Nothing landed.'),
    open: phrase(open, known, 'Nothing open.'),
    disagreed: disagreedLine(paper),
    ruleChanged: ruleChanged === true,
  };
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function listed(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.values(value);
}

// The paper already on the page, in the shape the house shows. A missing file stays missing.
function paperOnPage(house) {
  if (!house || typeof house !== 'object' || Array.isArray(house)) return null;
  const raw = house.paper;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const paper = normalizePaper(raw);
  if (typeof raw.winning === 'string') paper.winning = raw.winning;
  return paper;
}

// Leases and cards are already in coordinator.json. The hearth paper is the one in house.json, read and never written.
function roomRecord(dataDir, window) {
  if (!dataDir) return { tasks: [], cards: [], paper: null };
  const saved = readJsonFile(path.join(dataDir, 'coordinator.json'));
  const changes = readJsonFile(path.join(dataDir, 'standing-rules.json'))?.changes;
  return {
    tasks: listed(saved?.tasks),
    cards: listed(saved?.cards),
    paper: paperOnPage(readJsonFile(path.join(dataDir, 'house.json'))),
    ruleChanged: Array.isArray(changes) && changes.some((change) =>
      typeof change?.paperId === 'string' && change.paperId.startsWith('stopped:') &&
      typeof change.at === 'string' && inWindow(change.at, window)),
  };
}

function roomInbox(registry, box, window) {
  if (!registry || !box) return null;
  const items = [];
  let unread = 0;
  for (const agent of registry.list()) {
    const list = box.list(agent.id);
    unread += list.unread;
    for (const item of list.items) {
      if (inWindow(item.at, window)) {
        items.push({ agent: agent.id, from: item.from, text: String(item.text).slice(0, 160), at: item.at,
          unread: Boolean(item.unread), threadId: item.threadId });
      }
    }
  }
  items.sort((a, b) => ms(b.at) - ms(a.at));
  return { count: items.length, unread, items };
}

function cardView(brief) {
  const { window: { start, end, tz }, links, board, merges, stuck, asks, needsYou, handoff, inbox } = brief;
  const watchers = handoff?.watchers.slice(0, CARD_LIMIT);
  return {
    window: { start, end, tz },
    links,
    board,
    merges: merges && { ...merges, items: merges.items.slice(0, CARD_LIMIT) },
    stuck: stuck && { ...stuck, items: stuck.items.slice(0, CARD_LIMIT) },
    asks: asks && {
      count: asks.count,
      newCount: asks.newCount,
      items: asks.items.slice(-CARD_LIMIT).map(({ id, title, new: isNew }) => ({ id, title, new: isNew })),
    },
    needsYou: needsYou && { count: needsYou.count, url: needsYou.url },
    handoff: handoff && {
      openAsks: handoff.openAsks,
      outstanding: handoff.outstanding,
      ownerCount: handoff.owners.length,
      itemCount: handoff.owners.length + handoff.watchers.length,
      watchers,
      owners: handoff.owners.slice(0, CARD_LIMIT - watchers.length),
    },
    inbox: inbox && {
      count: inbox.count,
      unread: inbox.unread,
      items: inbox.items.slice(0, CARD_LIMIT).map(({ agent, text, threadId }) => ({ agent, text, threadId })),
    },
    lines: brief.lines,
  };
}

const hour = (value, fallback) => {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 23) throw Object.assign(new Error('hours must be integers 0-23'), { statusCode: 400 });
  return n;
};

export function createMorningBrief({
  registry, inbox, env = process.env, fetchImpl, now = () => Date.now(), boardClient, dataDir,
} = {}) {
  const board = boardUrl(env).replace(/\/+$/, '');
  const deck = deckUrl(env).replace(/\/+$/, '');
  const tz = env.MORNING_BRIEF_TZ || 'America/Los_Angeles';
  const startHour = hour(env.MORNING_BRIEF_START, 18);
  const endHour = hour(env.MORNING_BRIEF_END, 7);
  const get = boardClient?.getJson ?? createBoardReader({ base: board, fetchImpl });
  const quiet = (promise) => promise.catch(() => null);
  const inflight = new Map(); // one Board walk per window at a time, however many tabs load the brief

  function boardData(window) {
    const key = `${window.start}-${window.end}`;
    if (!inflight.has(key)) {
      inflight.set(key, (async () => {
        const [status, handoff] = await Promise.all([quiet(get('/api/status')), quiet(get('/api/handoff'))]);
        const ledger = Number.isSafeInteger(handoff?.seq) && handoff.seq >= 0
          ? await quiet(ledgerEvents(get, handoff.seq, window)) : null;
        return { status, handoff, ledger };
      })().finally(() => inflight.delete(key)));
    }
    return inflight.get(key);
  }

  const windowFor = (query = new URLSearchParams()) => briefWindow(now(), {
    tz, startHour: hour(query.get('start'), startHour), endHour: hour(query.get('end'), endHour),
  });

  let lastSummary = null;
  async function build(query) {
    const window = windowFor(query);
    const data = await boardData(window);
    const summary = summarize({
      ...data, inbox: roomInbox(registry, inbox, window), window, board, deck, now: now(), ...roomRecord(dataDir, window),
    });
    lastSummary = summary;
    return summary;
  }

  return {
    build,
    last: () => lastSummary,
    warm: () => boardData(windowFor()),
    boardCacheSize: get.size,
    async handle(req, res, url) {
      if (req.method !== 'GET') return false;
      if (url.pathname === '/ui/morning-brief.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
        res.end(CARD_JS);
        return true;
      }
      if (url.pathname !== '/api/morning-brief') return false;
      const brief = await build(url.searchParams);
      const body = JSON.stringify(url.searchParams.get('view') === 'card' ? cardView(brief) : brief);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
      return true;
    },
  };
}
