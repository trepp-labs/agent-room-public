import path from 'node:path';
import { isLive } from '../api/chat-archive.js';
import { boardReadError } from '../api/live-status.js';
import { boardExpiresAt, boardStaleSources, boardUrl, createReadClient, deckUrl, serviceOrigin } from '../board/read-client.js';
import { briefWindow, ledgerEvents } from '../brief/morning-brief.js';
import { proofOf, WINDOW_MS } from '../coordinator/proof.js';
import { claimStale } from '../coordinator/stale-claim.js';
import { openSlip } from '../coordinator/slip-hold.js';
import { readJson } from '../durable.js';
import { splitId } from '../inbox/item.js';
import { createParkStore } from '../inbox/park.js';
import { collect as blockedAsks } from '../inbox/sources/blocked.js';
import { collect as unprovenAsks } from '../inbox/sources/unproven.js';
import { openSlate } from '../slate/store.js';
import { createSteerQueue } from '../steer/queue.js';
import { lineFor } from '../thread/shared.js';
import { pacificDay } from '../toy/slip.js';
import { redactSecrets } from '../transports/redact.js';
import { FLOOD } from '../weather/sky.js';
import { rankNextMoves } from './next-move.js';
import { normalizePaper } from './paper.js';
import { STATES as SEAT_WORDS, STALE_MS as WORD_MS } from './seat-status.js';

const DISCUSSION_MS = 10 * 60_000;
const BOARD_MS = 500;
const FLOOD_PULLS = 10;
const DECISIVE = new Set(['blocked', 'failed']);
const BOARD_ACTIVITY = new Set(['working', 'waiting', 'blocked', 'failed', 'idle']);
const BOARD_STALE = new Set(['Agent activity', 'Activity ledger', 'Board']);
const TASK_ACTIVITY = new Map([
  ['claimed', 'working'], ['ready', 'waiting'], ['waiting', 'waiting'],
  ['review', 'waiting'], ['blocked', 'blocked'], ['failed', 'failed'],
]);
const ID = /^[\w-]{1,80}$/;
const ID_SEAT = /^[a-z][a-z0-9-]{0,31}$/;
const EVENT_ID = /^[\w:.#-]{1,240}$/;
const REPO = /^[\w.-]{1,80}\/[\w.-]{1,100}$/;
const COLOR = /^#[0-9a-f]{6}$/i;
const PR = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,10})(?=$|[^\w-])/i;
const INBOX = { region: 'inbox', href: '#/inbox' };
const threads = (id) => `#/threads/${id}`;
const profile = (id) => ({ region: 'awareness', href: `#/agents/${id}` });
const rows = (value) => Array.isArray(value) ? value : [];
const values = (value) => value && typeof value === 'object' ? Object.values(value) : [];
const byText = (a, b) => a < b ? -1 : Number(a > b);
const iso = (at) => new Date(at).toISOString();

function instant(value, now) {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return at <= now ? at : NaN;
}

function line(value, max = 120) {
  const text = redactSecrets(typeof value === 'string' ? value : '')
    .replace(/[a-f0-9]{64,}/gi, '[redacted]')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).toWellFormed().trimEnd()}…` : text;
}

function evidence(source, text, at, href = null) {
  return { source, text, at: iso(at), href };
}

function newest(map, id, candidate) {
  const previous = map.get(id);
  const at = candidate.sortAt ?? candidate.at;
  const prior = previous?.sortAt ?? previous?.at;
  if (!previous || at > prior || (at === prior && byText(candidate.id, previous.id) < 0)) map.set(id, candidate);
}

function readThreads(chats, roster, now) {
  const discussions = [];
  const unread = [];
  const recentBySeat = new Map();
  const threadBySeat = new Map();
  const seen = new Set();
  for (const chat of rows(chats)) {
    if (!chat || !isLive(chat) || typeof chat.id !== 'string' || !ID.test(chat.id) || seen.has(chat.id)) continue;
    seen.add(chat.id);
    const room = typeof chat.room === 'string' && chat.room.length > 0;
    const shared = chat.shared === true || room;
    const members = room && Array.isArray(chat.seats) ? new Set(chat.seats) : null;
    const posts = new Map();
    const label = line(chat.project?.name, 60) || (chat.shared === true ? 'Shared thread' : 'Room thread');
    for (const message of rows(chat.messages)) {
      if (message?.role !== 'agent' || !roster.has(message.agent) ||
        message.meta?.toy || message.meta?.error || typeof message.text !== 'string' || !message.text.trim() ||
        (members && !members.has(message.agent)) || (!shared && chat.agent !== message.agent)) continue;
      // Held turns for additional seats were stored without a toy tag.
      if (shared && message.text === roster.get(message.agent).heldLine) continue;
      const at = instant(message.at, now);
      if (!Number.isFinite(at)) continue;
      if (at > (posts.get(message.agent) ?? -Infinity)) posts.set(message.agent, at);
    }
    if (!posts.size) continue;
    const target = { region: 'threads', href: threads(chat.id) };
    for (const [seat, at] of posts) newest(threadBySeat, seat, { id: chat.id, at, label, target });
    const at = Math.max(...posts.values());
    if (room && Number.isSafeInteger(chat.unread) && chat.unread > 0) {
      unread.push({ id: chat.id, at, label, target });
    }
    if (!shared) continue;
    const seats = [...posts].filter(([, postAt]) => now - postAt <= DISCUSSION_MS).map(([seat]) => seat).sort();
    if (seats.length < 2) continue;
    const discussion = { threadId: chat.id, seats };
    discussions.push({ discussion, at });
    for (const seat of seats) newest(recentBySeat, seat, {
      id: chat.id, at: posts.get(seat), sortAt: at, label, target, discussion,
    });
  }
  discussions.sort((a, b) => b.at - a.at || byText(a.discussion.threadId, b.discussion.threadId));
  return { discussions: discussions.map(({ discussion }) => discussion), recentBySeat, threadBySeat, unread };
}

function taskClaims(tasks, roster, now) {
  const active = new Map();
  const proofs = new Map();
  const stale = [];
  for (const task of tasks) {
    if (typeof task?.id !== 'string' || !ID.test(task.id)) continue;
    const at = instant(task.updatedAt, now);
    if (!Number.isFinite(at)) continue;
    const { status } = task;
    const seat = status === 'claimed' ? task.claim?.agent : openSlip(task) ? task.slip.by : task.agent;
    if (!roster.has(seat)) continue;
    const label = line(task.title, 60) || 'Room task';
    const target = profile(seat);
    if (status === 'done' && now - at <= WINDOW_MS) {
      const proof = proofOf(task);
      if (proof.proven) newest(proofs, seat, { id: task.id, at, proof });
    }
    const activity = TASK_ACTIVITY.get(status);
    if (!activity) continue;
    if (status === 'claimed') {
      const until = task.claim.leasedUntil;
      const leasedUntil = typeof until === 'number' ? until : instant(until, Infinity);
      if (!Number.isFinite(new Date(leasedUntil).getTime())) continue;
      if (claimStale({ ...task, claim: { leasedUntil: iso(leasedUntil) } }, now)) {
        stale.push({ id: `claim:${task.id}`, name: roster.get(seat).name, at, target,
          evidence: evidence('coordinator', `Stale claim on ${label}`, at) });
        continue;
      }
    }
    if (status === 'failed' && now - at > WORD_MS) continue;
    newest(active, seat, { id: task.id, at, activity,
      group: { key: `task:${task.id}`, kind: 'task', label },
      evidence: evidence('coordinator', `${label} · ${status === 'claimed' ? 'claimed' : activity}`, at, target.href) });
  }
  return { active, proofs, stale };
}

function inboxAsks(items, excluded, now) {
  const deck = serviceOrigin(deckUrl());
  return rows(items).flatMap((item) => {
    const kind = splitId(item?.id)?.kind;
    if (!kind || excluded.has(item.id) || (item.waiting !== true && kind !== 'board-ask')) return [];
    const at = instant(item.at, now);
    const text = line(item.text);
    if (!text || !Number.isFinite(at)) return [];
    const target = kind === 'board-ask' && deck ? { ...INBOX, href: `${deck}/#asks` } : INBOX;
    return [{ id: item.id, seat: item.agent, text, at, target, waiting: item.waiting === true }];
  }).sort((a, b) => a.at - b.at || byText(a.id, b.id));
}

function projectMoments({ asks, cards, tasks, chats, corrections, slips, paper, runs, board, roster, now }) {
  const day = pacificDay(new Date(now));
  const { start } = briefWindow(now, { startHour: 0, endHour: 0 });
  const moments = new Map();
  function add(kind, source, key, at, status, { seat, link, dateOnly = false } = {}) {
    if (typeof key !== 'string' || !EVENT_ID.test(key)) return;
    if (dateOnly ? at !== day : !(instant(at, now) >= start)) return;
    const id = `${source}:${kind}:${key}`;
    const event = { id, at: dateOnly ? null : iso(Date.parse(at)), kind, seat: roster.has(seat) ? seat : null,
      status, source, link: link ?? null, ...(dateOnly && { day }) };
    if (!moments.has(id)) moments.set(id, event);
  }

  for (const ask of asks) {
    add('ask_opened', 'inbox', ask.id, iso(ask.at), 'open', { seat: ask.seat, link: ask.target.href });
  }
  for (const card of cards) {
    if (card?.status !== 'answered' || card.addressedTo !== 'warren') continue;
    if (typeof card.id === 'string' && ID.test(card.id)) {
      add('ask_opened', 'inbox', `decision:${card.id}`, card.createdAt, 'answered', { seat: card.from, link: INBOX.href });
    }
    add('ask_answered', 'coordinator', card.id, card.answeredAt, 'answered', {
      seat: card.from, link: typeof card.sittingId === 'string' && ID.test(card.sittingId) ? threads(card.sittingId) : INBOX.href,
    });
  }
  for (const correction of rows(corrections)) {
    add('correction', 'slate', correction?.id, correction?.at, 'landed', { seat: correction?.by, link: '/slate' });
  }
  for (const slip of rows(slips)) {
    if (slip?.stopped !== true || slip.day !== day || !roster.has(slip.seat) ||
      !['touched', 'left', 'refused'].includes(slip.receipt)) continue;
    add('slip_receipt', 'toy', `${slip.day}:${slip.seat}`, slip.at ?? slip.day, slip.receipt,
      { seat: slip.seat, link: '#/', dateOnly: slip.at == null });
  }
  if (paper?.stopped === true && normalizePaper(paper).passes > 0) {
    add('hearth_pass', 'hearth', `paper:${instant(paper.stoppedAt, now)}`, paper.stoppedAt, 'stopped', { link: '#/' });
  }
  for (const task of tasks) {
    if (task?.status === 'stopped' && task.agent === 'gpt' && roster.has('gpt')) {
      if (typeof task.id !== 'string' || !ID.test(task.id)) continue;
      add('dot_stopped', 'coordinator', `${task.id}:${instant(task.updatedAt, now)}`, task.updatedAt,
        'stopped', { seat: 'gpt', link: '#/agents/gpt' });
    }
  }
  for (const chat of rows(chats)) {
    if (!chat || !isLive(chat) || typeof chat.id !== 'string' || !ID.test(chat.id) || !roster.has('gpt')) continue;
    for (const message of rows(chat.messages)) {
      if (message?.role === 'agent' && message.agent === 'gpt' && message.meta?.toy === 'proof' && !message.streaming) {
        add('dot_stopped', 'thread', message.id, message.at, 'stopped', { seat: 'gpt', link: threads(chat.id) });
      }
    }
  }
  for (const run of rows(runs)) {
    if (typeof run?.id !== 'string' || !ID.test(run.id)) continue;
    for (const event of rows(run.events)) {
      if (event?.kind !== 'state' || event.state !== 'error' || !Number.isSafeInteger(event.seq) || event.seq < 1) continue;
      add('run_failed', 'acp', `${run.id}:${event.seq}`, event.at, 'failed', { link: `#/acp/${run.id}` });
    }
  }

  for (const row of rows(board.ledger)) {
    const { kind, data, subject } = row ?? {};
    const link = typeof subject?.repo === 'string' && REPO.test(subject.repo) &&
      Number.isSafeInteger(subject.pr) && subject.pr > 0
      ? `https://github.com/${subject.repo}/pull/${subject.pr}` : board.href;
    const meta = { seat: row?.actor?.seat, link };
    if (kind === 'github.pr' && data?.merged === true) add('merge', 'board-ledger', row.id, row.time, 'merged', meta);
    if (kind === 'run.end' && ['fail', 'failed'].includes(data?.verdict)) {
      add('run_failed', 'board-ledger', row.id, row.time, 'failed', meta);
    }
  }
  const status = board.prStatus;
  const health = status?.health;
  for (const incident of rows(health?.incidents)) {
    if (typeof incident?.key !== 'string' || !incident.key.startsWith('ci-red:') ||
      !['fixing', 'stuck', 'fixed'].includes(incident.state)) continue;
    const state = incident.state === 'fixed' ? 'fixed' :
      boardStaleSources(status)?.includes('GitHub checks') ? 'unconfirmed' : 'failed';
    add('check_failed', 'board-health', `${incident.key}:${incident.since ?? incident.at}`,
      incident.since ?? incident.at, state, { link: board.href });
  }
  let untimedStalls = 0;
  for (const finding of rows(health?.findings)) {
    if (typeof finding?.key === 'string' && finding.key.startsWith('pr-stalled:') && finding.level === 'warn') {
      const at = finding.since ?? finding.at;
      if (instant(at, now) >= start) {
        add('pr_stalled', 'board-health', `${finding.key}:${Date.parse(at)}`, at, 'stalled', { link: board.href });
      }
      else untimedStalls++;
    }
  }
  const events = [...moments.values()].sort((a, b) => byText(b.at ?? '', a.at ?? '') || byText(a.id, b.id));
  const open = status?.pace?.open;
  const openPulls = Number.isSafeInteger(open) && open >= 0 ? open : null;
  return { events, weather: sceneWeather(events, openPulls, board, untimedStalls) };
}

function sceneWeather(events, openPulls, board, untimedStalls) {
  const corrections = events.filter(({ kind }) => kind === 'correction').length;
  const reasons = events.flatMap((event) => {
    const { id: eventId, kind, source, status, at } = event;
    if (!board.prStatus && source.startsWith('board-')) return [];
    const detail = {
      merge: ['sun', 'A pull request merged.'],
      check_failed: status === 'failed' && ['rain', 'A check failed.'],
      pr_stalled: ['fog', 'The Board reported a stalled pull request.'],
      correction: corrections >= 2 ? ['gray', `${corrections} corrections landed today.`] : ['clearing', 'A correction landed.'],
    }[kind];
    return detail ? [{ kind, eventId, at, sky: detail[0], text: detail[1] }] : [];
  });
  reasons.sort((a, b) => byText(b.at, a.at));
  if (untimedStalls > 0) reasons.push({ kind: 'pr_stalled', sky: 'fog',
    text: `${untimedStalls} stalled pull ${untimedStalls === 1 ? 'request' : 'requests'} on the Board.` });
  const sky = reasons[0]?.sky ?? null;
  const flood = openPulls !== null && openPulls >= FLOOD_PULLS ? FLOOD : null;
  return { sky, word: sky && `${sky[0].toUpperCase()}${sky.slice(1)}`, flood, openPulls, reasons: [
    ...(flood ? [{ kind: 'flash_flood', text: `${openPulls} pull requests are open on the Board.` }] : []),
    ...(!board.prStatus ? [{ kind: 'board_unavailable', text: 'Current Board pull activity is unavailable.' }] :
      board.ledgerComplete === false ? [{ kind: 'board_partial', text: 'The Board ledger could not cover the full day.' }] : []),
    ...reasons.slice(0, 12).map(({ kind, eventId, text }) => ({ kind, ...(eventId && { eventId }), text })),
  ] };
}

function boardSeats(board, roster, now) {
  const activity = new Map();
  const { snapshot, href, state } = board;
  const publishedAt = instant(snapshot?.updated_at, now);
  if (!Number.isFinite(publishedAt)) return activity;
  for (const row of rows(snapshot?.agents)) {
    // Profile aliases and worker-family prefixes do not identify a room seat.
    if (!roster.has(row?.who) || (!BOARD_ACTIVITY.has(row.state) && row.state !== 'stale')) continue;
    const at = instant(row.since, now);
    if (!Number.isFinite(at)) continue;
    const text = line(row.what);
    const pull = PR.exec(text);
    const number = pull && Number(pull[2]);
    const group = number && { key: `pr:${pull[1].toLowerCase()}#${number}`, kind: 'pr', label: `PR #${number}` };
    const current = state === 'ok' && row.state !== 'stale';
    newest(activity, row.who, { id: `${row.state}:${text}`, at, publishedAt,
      activity: current ? row.state : 'unknown', group: current && group ? group : null,
      evidence: evidence('board', text || `Board reported ${row.state}`, at, href) });
  }
  return activity;
}

function chooseActivity(candidates, currentDiscussion) {
  candidates.sort((a, b) => b.at - a.at);
  const signal = candidates[0];
  if (currentDiscussion && !DECISIVE.has(signal?.activity)) return { activity: 'discussing' };
  return signal ?? { activity: 'unknown' };
}

export function projectRoomScene({ agents, chats, tasks = [], cards = [], words, steer, mentions, excluded = new Set(),
  inboxItems, corrections, slips, paper, runs, board = { state: 'down', ageMs: null }, now, seq }) {
  const roster = new Map(rows(agents).filter((agent) =>
    agent?.kind !== 'guest' && typeof agent?.id === 'string' && ID_SEAT.test(agent.id)).map((agent) =>
    [agent.id, { id: agent.id, name: line(agent.name, 120) || agent.id,
      color: typeof agent.color === 'string' && COLOR.test(agent.color) ? agent.color : null,
      heldLine: lineFor(agent) }]));
  const { discussions, recentBySeat, threadBySeat, unread } = readThreads(chats, roster, now);
  const { active, proofs, stale } = taskClaims(tasks, roster, now);
  const asks = inboxAsks(inboxItems, excluded, now);
  const waiting = asks.filter((ask) => ask.waiting);
  const askBySeat = new Map();
  for (const ask of waiting) if (!askBySeat.has(ask.seat)) askBySeat.set(ask.seat, ask);
  const boardBySeat = boardSeats(board, roster, now);
  const steerBySeat = new Map();
  const messageBySeat = new Map();
  for (const note of rows(steer)) {
    if (note?.state !== 'queued' || typeof note.id !== 'string' || !roster.has(note.agent)) continue;
    const at = instant(note.queuedAt, now);
    if (Number.isFinite(at)) newest(steerBySeat, note.agent, { id: note.id, at });
  }
  for (const message of rows(mentions)) {
    if (!roster.has(message?.seat) || typeof message.id !== 'string') continue;
    const at = instant(message.at, now);
    if (Number.isFinite(at)) newest(messageBySeat, message.seat, { id: message.id, at });
  }

  const groups = new Map();
  const problems = [];
  const seats = [];
  for (const seat of roster.values()) {
    const { id, name, color } = seat;
    const actions = [{ id: 'steer', seatId: id, target: { region: 'steer', action: 'open-steer' } }];
    const candidates = [];
    const observed = [];
    const freshness = {};
    function observe(item, timestamp = Date.parse(item.at)) {
      observed.push(item);
      freshness[item.source] = Math.min(freshness[item.source] ?? Infinity, now - timestamp);
    }
    const task = active.get(id);
    if (task) {
      candidates.push(task);
      observe(task.evidence, task.at);
    }
    const word = Object.hasOwn(words ?? {}, id) ? words[id] : null;
    const at = instant(word?.at, now);
    if (word?.seat === id && SEAT_WORDS.includes(word.state) && Number.isFinite(at)) {
      const old = now - at > WORD_MS;
      const item = evidence('seat-status', line(word.note) || word.state, at, profile(id).href);
      observe(item, at);
      if (old) stale.push({ id: `word:${id}`, name, at, target: profile(id),
        evidence: evidence('seat-status', `Last word from ${name} was over 30 minutes ago`, at) });
      else candidates.push({ at, activity: word.state === 'done' ? 'idle' : word.state, evidence: item });
    }
    const reading = boardBySeat.get(id);
    if (reading) {
      observe(reading.evidence, reading.publishedAt);
      if (reading.activity !== 'unknown') candidates.push(reading);
    }
    const discussing = recentBySeat.get(id);
    const thread = discussing ?? threadBySeat.get(id);
    if (thread) {
      observe(evidence('thread', `Posted in ${thread.label}`, thread.at, thread.target.href), thread.at);
      actions.push({ id: 'open-thread', threadId: thread.id, target: thread.target });
    }
    const queued = steerBySeat.get(id);
    if (queued) observe(evidence('steer', 'Steer note queued', queued.at), queued.at);
    const message = messageBySeat.get(id);
    if (message) observe(evidence('inbox', 'Warren has a message waiting for this seat', message.at, INBOX.href), message.at);
    const ask = askBySeat.get(id);
    if (ask) {
      const item = evidence('inbox', ask.text, ask.at, ask.target.href);
      observe(item, ask.at);
      actions.push({ id: 'inbox-ask', itemId: ask.id, target: ask.target });
    }
    const proof = proofs.get(id);
    if (proof) {
      const text = proof.proof.kind === 'link' ? 'Proof link recorded' : line(proof.proof.evidence);
      observe(evidence('proof', text, proof.at), proof.at);
      actions.push({ id: 'proof', taskId: proof.id, text, target: { region: 'conversation', action: 'show-proof' } });
    }
    const signal = chooseActivity(candidates, discussing);
    if (DECISIVE.has(signal.activity)) {
      problems.push({ id, name, activity: signal.activity, at: signal.at, evidence: signal.evidence, target: profile(id) });
    }
    const group = discussing ? { key: `thread:${discussing.id}`, kind: 'thread', label: discussing.label } :
      signal.group ?? null;
    if (group) {
      if (!groups.has(group.key)) groups.set(group.key, { ...group, seats: [] });
      groups.get(group.key).seats.push(id);
    }
    observed.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || byText(a.source, b.source));
    seats.push({ id, name, color, activity: signal.activity, group, discussing: discussing?.discussion ?? null,
      evidence: observed.slice(0, 3), freshness, actions, lastRun: null });
  }

  const nextMoves = rankNextMoves({ asks: waiting, problems, stale, unread, boardSetup: board.setup });
  const moments = projectMoments({ asks, cards, tasks, chats, corrections, slips, paper, runs, board, roster, now });
  return { seq, generatedAt: iso(now), seats, groups: [...groups.values()].filter(({ seats }) => seats.length >= 2),
    discussions, nextMoves, ...moments, sources: { board: { state: board.state, ageMs: board.ageMs } } };
}

function createBoardScene(board, now) {
  const origin = serviceOrigin(board.origin);
  const href = origin && `${origin}/now`;
  let lastGood;
  let ledger = [];
  let inFlight;

  function view(state, snapshot, setup, prStatus = null, ledgerComplete = null) {
    const at = instant(snapshot?.updated_at, now());
    return { state, snapshot, href, ageMs: Number.isFinite(at) ? now() - at : null, setup, ledger, prStatus, ledgerComplete };
  }

  async function refresh() {
    if (!origin) return view('unconfigured', null, {
      why: 'Check the room’s Board URL setting.', target: { region: 'awareness', action: 'none' },
    });
    let timer;
    const controller = new AbortController();
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new DOMException('Board deadline', 'TimeoutError');
          controller.abort(error);
          reject(error);
        }, BOARD_MS);
      });
      const read = (path) => {
        controller.signal.throwIfAborted();
        return Promise.race([board.getJson(path, { signal: controller.signal }), deadline]);
      };
      const snapshot = await read('/api/status');
      if (!Array.isArray(snapshot?.agents)) throw new Error('Invalid Board status');
      const stale = boardStaleSources(snapshot);
      const fresh = boardExpiresAt(snapshot, now()) !== null && stale !== null && !stale.includes('Board');
      const prStatus = fresh && !stale.includes('GitHub') ? snapshot : null;
      let ledgerComplete = snapshot.v === 2 ? false : null;
      if (snapshot.v === 2 && fresh && !stale.includes('Activity ledger')) {
        try {
          const handoff = await read('/api/handoff');
          if (Number.isSafeInteger(handoff?.seq) && handoff.seq >= 0) {
            const window = briefWindow(now(), { startHour: 0, endHour: 0 });
            const result = await ledgerEvents(read, handoff.seq, window);
            ledger = result.events;
            ledgerComplete = result.complete;
          }
        } catch { /* Keep the captured events when the ledger misses the deadline. */ }
      }
      const current = fresh && !stale.some((source) => BOARD_STALE.has(source));
      if (current) {
        lastGood = snapshot;
        return view('ok', snapshot, undefined, prStatus, ledgerComplete);
      }
      const hasTime = Number.isFinite(instant(snapshot.updated_at, now()));
      return view(lastGood || hasTime ? 'stale' : 'down', lastGood ?? (hasTime ? snapshot : null), undefined, prStatus, ledgerComplete);
    } catch (error) {
      const message = boardReadError(error);
      if (/^Board answered HTTP (401|403)$/.test(message)) {
        lastGood = null;
        ledger = [];
        return view('unconfigured', null, { why: 'The Board refused access.', target: { region: 'awareness', href } });
      }
      return view(lastGood ? 'stale' : 'down', lastGood);
    } finally {
      clearTimeout(timer);
    }
  }

  return () => {
    inFlight ??= refresh().finally(() => { inFlight = undefined; });
    return inFlight;
  };
}

function safeRead(read, fallback) {
  try { return read() ?? fallback; } catch { return fallback; }
}

export function createRoomScene({ dataDir, registry, store, inbox, coord,
  boardClient = createReadClient({ base: boardUrl() }), now = Date.now }) {
  const readBoard = createBoardScene(boardClient, now);
  const readSteer = createSteerQueue({ dataDir });
  const parking = createParkStore({ dataDir, now });
  const slate = openSlate({ dataDir });
  let seq = 0;
  return async (local) => {
    const [board, room] = await Promise.all([readBoard(), local]);
    const agents = registry.list();
    const mentions = agents.flatMap(({ id, kind }) => kind === 'guest' ? [] :
      rows(safeRead(() => inbox?.list(id)?.items, [])).filter((item) => item?.unread === true && item.from === 'warren')
        .map((item) => ({ id: item.id, at: item.at, seat: id })));
    const state = safeRead(() => readJson(path.join(dataDir, 'seat-status.json'), {}), {});
    const excluded = new Set(parking.list().map(({ id }) => id));
    const inboxItems = room?.inboxItems ?? [];
    if (room?.localOnly) {
      const done = safeRead(() => readJson(path.join(dataDir, 'room-inbox.json'), {})?.done, []);
      for (const id of rows(done)) excluded.add(id);
      const ctx = { coord, registry, store, now };
      inboxItems.push(...safeRead(() => blockedAsks(ctx), []), ...safeRead(() => unprovenAsks(ctx), []));
    }
    const corrections = safeRead(() => slate.shelves().corrections, []);
    const slips = safeRead(() => readJson(path.join(dataDir, 'toy-slips.json'), {})?.slips, []);
    const paper = safeRead(() => readJson(path.join(dataDir, 'house.json'), {})?.paper, null);
    return projectRoomScene({ agents, chats: store?.chats, tasks: values(coord?.state?.tasks),
      cards: values(coord?.state?.cards), words: state.version === 1 ? state.seats : {},
      steer: safeRead(() => readSteer.list(), []), mentions, excluded, board,
      inboxItems, runs: room?.runs, corrections, slips, paper, now: now(), seq: ++seq });
  };
}
