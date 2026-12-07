// The day's retro, as facts. A pure read over records the room already keeps: coordinator tasks
// and decision cards, live threads, the steer desk and each seat's own last word. It calls no
// model, writes nothing and reaches no network. Anything it cannot read is reported as unknown,
// and a fact it lacks (who finished a task, a link) is null, never guessed.
//
// The house day runs from 06:00 to 06:00 Pacific, so a retro opened at 1:00 AM still reads the
// day that just ended.

import { openSlip } from '../coordinator/slip-hold.js';
import { proofOf } from '../coordinator/proof.js';
import { lineFor } from '../thread/shared.js';
import { redactSecrets } from '../transports/redact.js';

export const HOUSE_TZ = 'America/Los_Angeles';
export const DAY_STARTS_AT = 6;
export const OPEN_CAP = 12;
export const LIST_CAP = 40;

const SEAT_ID = /^[a-z][a-z0-9-]{0,31}$/;
const ID = /^[\w-]{1,80}$/;
const COLOR = /^#[0-9a-f]{6}$/i;
const OPEN = new Set(['claimed', 'ready', 'waiting', 'review']);
// A receipt link is rebuilt from a validated GitHub pull or commit URL in the task's own result,
// and only when it names the same PR or commit the proof reader picked. Query strings and
// fragments never reach the page or the clipboard.
const GITHUB = /https:\/\/github\.com\/([A-Za-z0-9][\w.-]{0,99})\/([\w.-]{1,100})\/(pull|commit)\/([0-9a-f]{7,40}|\d{1,10})(?=$|[^\w/-])/gi;
const rows = (value) => Array.isArray(value) ? value : [];
const values = (value) => value && typeof value === 'object' ? Object.values(value) : [];
const byText = (a, b) => a < b ? -1 : Number(a > b);

export function clean(value, max = 140) {
  const text = redactSecrets(typeof value === 'string' ? value : '')
    .replace(/[a-f0-9]{64,}/gi, '[redacted]')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).toWellFormed().trimEnd()}…` : text;
}

function zoneParts(at, timeZone) {
  const bag = {};
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  for (const { type, value } of format.formatToParts(new Date(at))) bag[type] = Number(value);
  return { year: bag.year, month: bag.month, day: bag.day, hour: bag.hour === 24 ? 0 : bag.hour, minute: bag.minute, second: bag.second };
}

// The UTC instant of a wall-clock time in the zone. Two passes settle the offset across DST.
function zonedInstant(year, month, day, hour, timeZone) {
  const wall = Date.UTC(year, month - 1, day, hour);
  let guess = wall;
  for (let i = 0; i < 2; i += 1) {
    const p = zoneParts(guess, timeZone);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    guess += wall - shown;
  }
  return guess;
}

// The house day that contains `now`: its date (YYYY-MM-DD) and its [start, end) window.
export function houseDay(now, timeZone = HOUSE_TZ) {
  const p = zoneParts(now, timeZone);
  let civil = Date.UTC(p.year, p.month - 1, p.day);
  if (p.hour < DAY_STARTS_AT) civil -= 86_400_000;
  const d = new Date(civil);
  const [year, month, day] = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
  const next = new Date(civil + 86_400_000);
  const start = zonedInstant(year, month, day, DAY_STARTS_AT, timeZone);
  const end = zonedInstant(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), DAY_STARTS_AT, timeZone);
  const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { date, start, end };
}

function instant(value) {
  const at = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(at) ? at : NaN;
}

export function receiptHref(text, proof) {
  if (!proof?.proven || typeof text !== 'string') return null;
  const want = proof.kind === 'pr' ? /^PR #(\d+)$/.exec(proof.evidence)?.[1]
    : proof.kind === 'commit' ? String(proof.evidence).toLowerCase() : null;
  if (!want) return null;
  const found = new Set();
  for (const [, owner, repo, kind, ref] of text.matchAll(GITHUB)) {
    if (owner.endsWith('.') || repo === '.' || repo === '..') continue;
    if (proof.kind === 'pr' && kind === 'pull' && ref === want) found.add(`https://github.com/${owner}/${repo}/pull/${ref}`);
    if (proof.kind === 'commit' && kind === 'commit' && /^[0-9a-f]+$/i.test(ref) &&
      (ref.toLowerCase().startsWith(want) || want.startsWith(ref.toLowerCase()))) {
      found.add(`https://github.com/${owner}/${repo}/commit/${ref.toLowerCase()}`);
    }
  }
  // Two different links for the same reference is ambiguous: show none.
  return found.size === 1 ? [...found][0] : null;
}

function rosterOf(agents) {
  const roster = new Map();
  for (const agent of rows(agents)) {
    if (agent?.kind === 'guest' || typeof agent?.id !== 'string' || !SEAT_ID.test(agent.id)) continue;
    let held = null;
    try { held = lineFor(agent); } catch { held = null; }
    roster.set(agent.id, {
      id: agent.id,
      name: clean(agent.name, 60) || agent.id,
      color: typeof agent.color === 'string' && COLOR.test(agent.color) ? agent.color : null,
      heldLine: held,
    });
  }
  return roster;
}

const seatOf = (roster, id) => (typeof id === 'string' && roster.has(id) ? id : null);

const isoOrNull = (at) => (Number.isFinite(at) ? new Date(at).toISOString() : null);

/**
 * Build the day's retro from what the room already holds.
 * A source passed as null could not be read: its sections and counts come back null (Unknown),
 * never zero. Per-seat task credit is the task's assignee (`agent`); the coordinator does not keep
 * who completed a task once the claim ends, so an unassigned task has no seat.
 * @param {object} input
 * @param {Array} input.agents registry list
 * @param {Array|null} input.tasks coordinator tasks
 * @param {Array|null} input.cards coordinator decision cards
 * @param {Array|null} input.chats every thread, archived ones too, so archiving does not rewrite the day
 * @param {Array|null} input.steer steer desk notes
 * @param {object|null} input.words seat-status rows keyed by seat
 * @param {number} input.now epoch ms
 */
export function buildDayRetro({ agents, tasks, cards, chats, steer, words, now, timeZone = HOUSE_TZ }) {
  const { date, start, end } = houseDay(now, timeZone);
  const inDay = (at) => Number.isFinite(at) && at >= start && at < end && at <= now;
  const roster = rosterOf(agents);
  // Tasks and decision cards are read separately: one can fail while the other answers.
  const sources = {
    tasks: Array.isArray(tasks) ? 'ok' : 'unknown',
    cards: Array.isArray(cards) ? 'ok' : 'unknown',
    threads: Array.isArray(chats) ? 'ok' : 'unknown',
    steer: Array.isArray(steer) ? 'ok' : 'unknown',
    words: words && typeof words === 'object' ? 'ok' : 'unknown',
  };
  const known = (source, value) => (sources[source] === 'ok' ? value : null);
  const seats = new Map([...roster.values()].map((seat) => [seat.id, {
    id: seat.id, name: seat.name, color: seat.color,
    assignedFinished: known('tasks', 0), finishedTitles: [],
    posts: known('threads', 0), threads: known('threads', 0),
    steerPickups: known('steer', 0), word: null,
  }]));

  const finished = [];
  const open = [];
  const failed = [];
  const blocked = [];
  const byCard = new Map();
  const taskList = rows(tasks).filter((task) => typeof task?.id === 'string' && ID.test(task.id));
  for (const task of taskList) {
    const at = instant(task.updatedAt);
    const title = clean(task.title, 120) || 'Untitled task';
    const seat = seatOf(roster, task.agent);
    if (task.status === 'done' && inDay(at)) {
      const proof = proofOf(task);
      const created = instant(task.createdAt);
      finished.push({
        id: task.id, title, seat, at: isoOrNull(at),
        // A link proof is named, never echoed: its URL may carry tokens. Only a validated GitHub
        // pull or commit link reaches the page, as href.
        proof: proof.proven ? { kind: proof.kind, text: proof.kind === 'link' ? 'proof link recorded' : clean(proof.evidence, 120) } : null,
        href: receiptHref(task.result, proof),
        spanMs: Number.isFinite(created) && created <= at ? at - created : null,
      });
      if (seat) {
        const row = seats.get(seat);
        row.assignedFinished += 1;
        if (row.finishedTitles.length < 3) row.finishedTitles.push(title);
      }
    } else if (task.status === 'failed' && inDay(at)) {
      failed.push({ id: task.id, title, seat, at: isoOrNull(at), reason: clean(task.result, 140) || null });
    } else if (OPEN.has(task.status)) {
      const holder = task.status === 'claimed' ? seatOf(roster, task.claim?.agent) ?? seat : seat;
      open.push({ id: task.id, title, seat: holder, status: task.status, at: isoOrNull(at) });
    } else if (task.status === 'blocked') {
      if (typeof task.blockedOn === 'string') {
        const list = byCard.get(task.blockedOn) ?? [];
        list.push(title);
        byCard.set(task.blockedOn, list);
      } else if (openSlip(task)) {
        blocked.push({ id: `slip:${task.id}`, title, seat: seatOf(roster, task.slip.by),
          text: clean(task.slip.reason, 140) || null, at: isoOrNull(instant(task.slip.at)), holds: [], holdsCount: 0 });
      } else {
        blocked.push({ id: `blocked:${task.id}`, title, seat, text: null, at: isoOrNull(at), holds: [], holdsCount: 0 });
      }
    }
  }

  // Waiting on Warren: open decision cards addressed to him, one row each, with the tasks they hold.
  // An open card for anyone else is one Blocked row, with or without held tasks.
  const waiting = [];
  const tasksKnown = sources.tasks === 'ok';
  const held = (id) => {
    const titles = byCard.get(id) ?? [];
    byCard.delete(id);
    return tasksKnown ? { holds: titles.slice(0, 5), holdsCount: titles.length } : { holds: null, holdsCount: null };
  };
  for (const card of rows(cards)) {
    if (card?.status !== 'open' || typeof card.id !== 'string' || !ID.test(card.id)) continue;
    const text = clean(card.prompt, 140) || 'A decision is waiting';
    const at = isoOrNull(instant(card.createdAt));
    if (card.addressedTo === 'warren') {
      waiting.push({ id: `decision:${card.id}`, seat: seatOf(roster, card.from), text, at, ...held(card.id) });
    } else {
      blocked.push({ id: `card:${card.id}`, title: 'Decision', seat: seatOf(roster, card.addressedTo), text, at, ...held(card.id) });
    }
  }
  // Tasks blocked on a card the coordinator does not list (or could not be read) are still blocked.
  for (const [cardId, titles] of byCard) {
    for (const title of titles) blocked.push({ id: `card:${cardId}:${title}`, title, seat: null, text: null, at: null, holds: [], holdsCount: 0 });
  }

  // Threads: each seat's own posts today. Scripted toy lines, error replies, the held line a shared
  // thread stores for an extra seat, and posts by seats outside a room thread are not counted.
  for (const chat of rows(chats)) {
    if (!chat || typeof chat.id !== 'string') continue;
    const room = typeof chat.room === 'string' && chat.room.length > 0;
    const shared = chat.shared === true || room;
    const members = room && Array.isArray(chat.seats) ? new Set(chat.seats) : null;
    const touched = new Set();
    for (const message of rows(chat.messages)) {
      if (message?.role !== 'agent' || !roster.has(message.agent) || message.meta?.toy || message.meta?.error) continue;
      if (typeof message.text !== 'string' || !message.text.trim()) continue;
      if ((members && !members.has(message.agent)) || (!shared && chat.agent !== message.agent)) continue;
      if (shared && message.text === roster.get(message.agent).heldLine) continue;
      if (!inDay(instant(message.at))) continue;
      seats.get(message.agent).posts += 1;
      touched.add(message.agent);
    }
    for (const seat of touched) seats.get(seat).threads += 1;
  }

  // The steer desk keeps the newest 50 pickups per seat: these are recorded pickups.
  for (const note of rows(steer)) {
    const seat = seatOf(roster, note?.agent);
    if (seat && note.state === 'picked-up' && inDay(instant(note.pickedUpAt))) seats.get(seat).steerPickups += 1;
  }

  // Seat status keeps only each seat's last word; it counts when that word was given today.
  for (const row of values(words)) {
    const seat = seatOf(roster, row?.seat);
    const at = instant(row?.at);
    if (!seat || !inDay(at) || typeof row.state !== 'string') continue;
    seats.get(seat).word = { state: clean(row.state, 20), text: clean(row.note, 140) || null, at: isoOrNull(at) };
  }

  const newestFirst = (a, b) => byText(b.at ?? '', a.at ?? '') || byText(a.id, b.id);
  finished.sort(newestFirst);
  failed.sort(newestFirst);
  open.sort(newestFirst);
  blocked.sort(newestFirst);
  waiting.sort((a, b) => byText(a.at ?? '', b.at ?? '') || byText(a.id, b.id));

  // The ship in the bottle: the longest time from creation to completion among today's finished
  // items, over every eligible row. Ties go to the newest.
  let longest = null;
  for (const item of finished) {
    if (item.spanMs === null) continue;
    if (!longest || item.spanMs > longest.spanMs) longest = item;
  }

  const crew = [...seats.values()].map((row) => ({
    ...row,
    contributed: row.assignedFinished > 0 || row.posts > 0 || row.steerPickups > 0 || row.word !== null,
  }));

  const list = (source, items, cap = LIST_CAP) => known(source, items.slice(0, cap));
  const count = (source, items) => known(source, items.length);
  // Blocked mixes tasks and cards: it is Unknown when either could not be read.
  const both = sources.tasks === 'ok' && sources.cards === 'ok';
  return {
    date, timeZone,
    window: { start: new Date(start).toISOString(), end: new Date(end).toISOString() },
    generatedAt: new Date(now).toISOString(),
    finished: list('tasks', finished), finishedCount: count('tasks', finished),
    open: list('tasks', open, OPEN_CAP), openCount: count('tasks', open),
    waiting: list('cards', waiting), waitingCount: count('cards', waiting),
    blocked: both ? blocked.slice(0, LIST_CAP) : null, blockedCount: both ? blocked.length : null,
    failed: list('tasks', failed), failedCount: count('tasks', failed),
    seats: crew,
    longest: known('tasks', longest),
    coins: count('tasks', finished),
    sources,
  };
}
