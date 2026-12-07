import { formatAge, setWidgetState } from './widget-state.js';
import { registerPoll } from './poll-loop.js';

const $ = (id) => document.getElementById(id);
const formatter = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
});
let snapshot;
// Seat words from GET /api/seat-status: a Map by seat, null when the read failed, undefined before the first read.
let words;
let reread = () => {};
let rereading = false;
const rendered = new WeakMap();

export const CARD_STATES = ['working', 'waiting', 'blocked', 'idle', 'unreachable', 'unknown'];
const STATE_WORD = { working: 'Working', waiting: 'Waiting', blocked: 'Blocked', idle: 'Idle', unreachable: 'Unreachable', unknown: 'Unknown', loading: 'Loading' };
// Seat words and Board rows both map onto the card's states. A state not listed here establishes nothing.
const TO_STATE = { working: 'working', building: 'working', active: 'working', running: 'working', waiting: 'waiting', review: 'waiting', blocked: 'blocked', idle: 'idle', done: 'idle' };
export const ANNOUNCE_MS = 10_000;

// Seat ids the Board projection covers (SEATS in src/api/live-status.js; a test keeps them equal).
// Known before the first read, so loading cards can hold the Board block's space.
export const BOARD_SEATS = ['claude', 'gpt', 'grok'];
// A time more than a minute ahead of this clock is not evidence of anything.
const SKEW_MS = 60_000;

function pastTime(value, now) {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(at) && at <= now + SKEW_MS ? at : null;
}

const capital = (text) => text[0].toUpperCase() + text.slice(1);

// Pure: what one seat's card says, from the room's two reads only. A fresh, dated word from the seat
// wins, then a live, dated Board row with a known state. A failed read this seat depends on makes it
// unreachable. With no usable fresh evidence the card says Unknown: never Working, never an error.
// (Registry presence is static config, so it is not evidence either.)
export function seatCard(agent, { snapshot: board, words: said, now = Date.now() } = {}) {
  const covered = BOARD_SEATS.includes(agent.id);
  const boardBlock = covered ? boardView(agent.id, board, now) : null;
  if (!board || (said === undefined && agent.kind === 'agent')) return { state: 'loading', board: boardBlock };
  const word = said?.get(agent.id);
  const wordAt = pastTime(word?.at, now);
  const fresh = Boolean(word && !word.stale && wordAt !== null && TO_STATE[word.state]);
  const errors = [];
  // A Board failure is this seat's problem only if the Board covers the seat (known before any read)
  // and the seat has no fresh word of its own. Seats the Board never covers are not affected.
  if (!board.reachable && !fresh && covered) errors.push(board.error || 'Board could not be read');
  if (said === null && agent.kind === 'agent') errors.push('Seat words could not be read');
  let state;
  if (fresh) state = TO_STATE[word.state];
  else if (boardBlock?.usable && TO_STATE[boardBlock.rowState]) state = TO_STATE[boardBlock.rowState];
  else if (errors.length) state = 'unreachable';
  else state = 'unknown';
  const times = [wordAt, Date.parse(boardBlock?.activeAt)].filter(Number.isFinite);
  const lastActiveAt = times.length ? Math.min(now, Math.max(...times)) : null;
  // The seat's own note is shown exactly as written; only the room's own phrases are capitalized.
  let line;
  if (word && wordAt === null) line = 'Seat word has no usable time';
  else if (word) line = word.stale || !word.note ? capital(String(word.label || word.state || 'no word from this seat yet')) : word.note;
  else line = agent.kind === 'guest' ? 'Guests do not post a seat word' : 'No word from this seat yet';
  return {
    state,
    stale: Boolean(word?.stale),
    line,
    active: lastActiveAt === null ? 'No activity seen yet' : `Last active ${formatAge(now - lastActiveAt)}`,
    lastActiveAt: lastActiveAt === null ? null : new Date(lastActiveAt).toISOString(),
    error: errors.join(' · '),
    board: boardBlock,
  };
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function time(at) {
  const node = element('time', formatter.format(new Date(at)));
  node.dateTime = at;
  return node;
}

function sourceLabelOf(board) {
  if (!board) return 'Loading Board activity…';
  if (!board.reachable) return 'Board unreachable';
  if (!board.stale) return 'Board live';
  return ['Board data stale', ...(board.staleSources ?? [])].join(' · ');
}
const sourceLabel = () => sourceLabelOf(snapshot);

// Pure: the Board block for one seat, and the only reading of a Board row anywhere in the UI.
// Its badge says how fresh the Board's word is (Live, Stale, No usable time), never a seat state,
// so it cannot contradict the pill; the pill takes a Board row only when `usable` is true.
export function boardView(id, board, now = Date.now(), compact = true) {
  const status = board?.agents?.[id];
  const latest = status?.activity?.[0];
  const live = Boolean(board?.reachable && !board.stale);
  const rowAt = pastTime(latest?.since, now);
  const rowStale = latest?.state?.toLowerCase() === 'stale';
  let badge = null;
  if (status && (!live || rowStale)) badge = 'Stale';
  else if (latest) badge = rowAt === null ? 'No usable time' : 'Live';
  const count = status?.activityCount ?? status?.activity?.length ?? 0;
  const builds = status?.buildCount ?? status?.builds?.length ?? 0;
  let work;
  if (latest) work = latest.task || 'Task details unavailable';
  // Feed phrases, not seat states: a card's only state word is its pill.
  else if (!board) work = 'Loading Board activity…';
  else if (!board.reachable) work = 'No Board data: the read failed';
  else work = status ? 'No activity row from Board' : 'No Board seat mapping';
  const usable = Boolean(live && latest && !rowStale && rowAt !== null);
  return {
    seat: status ? `Board · ${status.label}` : null,
    badge,
    work,
    more: compact && latest && count > 1 ? `+${count - 1} Board activity rows` : null,
    build: status ? (builds ? `${builds} build ${builds === 1 ? 'row' : 'rows'} on the Board` : 'No matching build rows shown') : null,
    activeAt: rowAt === null ? null : new Date(Math.min(now, rowAt)).toISOString(),
    usable,
    rowState: usable ? latest.state.toLowerCase() : null,
    // The seat profile has no pill, so it also shows what the Board reported, beside the freshness
    // badge: the current row's raw state, and each earlier row's state and usable time.
    reported: !compact && latest && !rowStale ? `Reported: ${latest.state}` : null,
    buildRows: compact ? [] : [...(status?.builds ?? [])],
    history: compact ? [] : (status?.activity ?? []).slice(1).map((row) => ({
      task: row.task || 'Task details unavailable',
      state: row.state,
      at: pastTime(row.since, now) === null ? null : row.since,
    })),
  };
}

function patchNode(node, next) {
  if (node.isEqualNode(next)) return;
  if (node.nodeType === Node.TEXT_NODE) {
    node.data = next.data;
    return;
  }
  for (const { name } of [...node.attributes]) {
    if (!next.hasAttribute(name)) node.removeAttribute(name);
  }
  for (const { name, value } of next.attributes) {
    if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }
  const children = [...node.childNodes];
  const incoming = [...next.childNodes];
  for (const [index, child] of incoming.entries()) {
    const current = children[index];
    if (!current) node.append(child);
    else if (current.nodeName !== child.nodeName) current.replaceWith(child);
    else patchNode(current, child);
  }
  for (const child of children.slice(incoming.length)) child.remove();
}

// Draws a Board block from boardView() only, in the Awareness card and on the seat profile.
function renderBot(root, view, profile) {
  const key = JSON.stringify([view, profile ? [sourceLabel(), snapshot?.updatedAt] : null]);
  if (rendered.get(root) === key) return;
  rendered.set(root, key);
  const otherWork = root.querySelector('.live-status-other-work');
  const detail = [];
  if (view.seat) detail.push(element('p', view.seat, 'live-status-meta live-status-seat'));
  if (view.badge) {
    const badges = element('div', null, 'live-status-badges');
    if (view.reported) badges.append(element('span', view.reported, 'live-status-badge'));
    badges.append(element('span', view.badge, view.badge === 'Live' ? 'live-status-badge' : 'live-status-badge live-status-stale'));
    detail.push(badges);
  }
  const work = [element('p', view.work, 'live-status-work')];
  if (view.more) work.push(element('p', view.more, 'live-status-meta live-status-more'));
  if (!profile) detail.push(...work);
  if (view.build) detail.push(element('p', view.build, 'live-status-build'));
  const updated = element('p', view.activeAt ? 'Latest activity · ' : 'Latest activity time unavailable', 'live-status-meta live-status-updated');
  if (view.activeAt) updated.append(time(view.activeAt));
  detail.push(updated);

  if (profile) {
    const source = element('p', sourceLabel(), 'live-status-source');
    if (snapshot?.updatedAt) source.append(' · Snapshot ', time(snapshot.updatedAt));
    detail.unshift(source);
    detail.push(...work);
    if (view.buildRows.length) {
      const list = element('ul', null, 'live-status-details live-status-build-rows');
      list.append(...view.buildRows.map((title) => element('li', title)));
      detail.push(list);
    }
    if (view.history.length) {
      const older = element('details', null, 'live-status-other-work');
      older.open = Boolean(otherWork?.open);
      const summary = element('summary', `Other Board activity (${view.history.length})`);
      const list = element('ul', null, 'live-status-details');
      for (const row of view.history) {
        const item = element('li', row.task);
        const meta = element('p', `Reported: ${row.state} · ${row.at ? '' : 'No usable time'}`, 'live-status-meta');
        if (row.at) meta.append(time(row.at));
        item.append(meta);
        list.append(item);
      }
      older.append(summary, list);
      detail.push(older);
    }
  }
  // className is the DOM key, so no two top-level lines may share one.
  const wanted = new Set(detail.map((node) => node.className));
  const existing = new Map();
  for (const node of [...root.children]) {
    if (wanted.has(node.className)) existing.set(node.className, node);
    else node.remove();
  }
  let cursor = root.firstElementChild;
  for (const next of detail) {
    const node = existing.get(next.className);
    if (node) patchNode(node, next);
    if ((node ?? next) !== cursor) root.insertBefore(node ?? next, cursor);
    cursor = (node ?? next).nextElementSibling;
  }
}

function widgetOpts(empty) {
  const message = sourceLabel();
  if (!snapshot) return { state: 'loading', message };
  if (!snapshot.reachable) return { state: 'error', message, updatedAt: snapshot.fetchedAt };
  // The Board says its own data is old: show the Board's publish time, not our read time.
  if (snapshot.stale) return { state: 'stale', message, updatedAt: snapshot.updatedAt };
  return {
    state: empty ? 'empty' : 'ok',
    message: empty ? 'No seats in the room yet.' : message,
    updatedAt: snapshot.fetchedAt,
    intervalMs: 15_000,
  };
}

const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
function setAttr(node, name, value) {
  if (value === null) node.removeAttribute(name);
  else if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}

// Built once per seat and then only updated, so a focused Retry keeps its focus across polls.
function buildCard(agent) {
  const card = element('li', null, 'live-status-card agent-card');
  card.dataset.agent = agent.id;
  card.setAttribute('role', 'group');
  card.setAttribute('aria-labelledby', `agent-card-${agent.id}`);
  card.setAttribute('tabindex', '-1');
  const head = element('div', null, 'agent-card-head');
  const avatar = element('span', null, 'avatar agent-card-avatar');
  avatar.setAttribute('aria-hidden', 'true');
  const name = element('h3', null, 'agent-card-name');
  name.id = `agent-card-${agent.id}`;
  head.append(avatar, name, element('span', null, 'agent-card-pill'));
  const error = element('div', null, 'agent-card-error');
  const retry = element('button', 'Retry', 'agent-card-retry');
  retry.setAttribute('type', 'button');
  retry.onclick = () => reread();
  error.append(element('p', null, 'agent-card-reason'), retry);
  // The note area sits above the Board block: the Board block stays the card's last child.
  card.append(head, element('p', null, 'agent-card-word'), element('p', null, 'agent-card-active'), error,
    buildSteer(card, agent.id), element('div', null, 'live-status-body'));
  return card;
}

// One card, drawn only from its view-model (seatCard()). The list and the tests both use this.
export function drawCard(agent, view, card = buildCard(agent)) {
  paintCard(card, agent, view);
  return card;
}

function paintCard(card, agent, view) {
  const [head, word, active, error] = card.children;
  const [avatar, name, pill] = head.children;
  setText(name, agent.name);
  setText(avatar, agent.avatar || agent.initials || '');
  for (const [node, prop, value] of [[card, '--agent', agent.color], [avatar, '--agent', agent.color], [avatar, '--ink', agent.appearance?.ink]]) {
    if (value && node.style.getPropertyValue(prop) !== value) node.style.setProperty(prop, value);
  }
  setAttr(card, 'data-state', view.state);
  setAttr(card, 'data-stale', view.stale ? 'true' : null);
  setAttr(card, 'aria-busy', view.state === 'loading' ? 'true' : null);
  setAttr(pill, 'data-state', view.state);
  setText(pill, STATE_WORD[view.state]);
  setText(word, view.line ?? '');
  setText(active, view.active ?? '');
  setAttr(active, 'title', view.lastActiveAt ? formatter.format(new Date(view.lastActiveAt)) : null);
  const [reason, retry] = error.children;
  setText(reason, view.error ?? '');
  setText(retry, rereading ? 'Retrying…' : 'Retry');
  setAttr(retry, 'aria-disabled', rereading ? 'true' : null);
  // The row keeps its space either way (visibility, not display), so nothing below moves.
  const shown = Boolean(view.error);
  // A Retry that worked hides itself; keep keyboard focus on the card instead of dropping it to the page.
  if (!shown && error.hasAttribute('data-shown') && error.contains?.(document.activeElement)) card.focus?.();
  setAttr(error, 'data-shown', shown ? 'true' : null);
  // The Board block only shows for seats the Board covers. It is there from the first paint, loading
  // included, with its space held, so nothing below it moves when the Board answers.
  const body = card.lastElementChild;
  const noBoard = !view.board;
  setAttr(card, 'data-board', noBoard ? null : 'true');
  if (body.hidden !== noBoard) body.hidden = noBoard;
  if (view.board) renderBot(body, view.board);
  noteSeats.set(agent.id, { agent, state: view.state, card });
  paintSteer(card);
}

// Steer notes from the card. It uses the room's steer queue exactly as the steer desk does:
// GET /api/steer to read, POST /api/steer/<seat> { text } to queue one note. The card's one write is
// Warren's Send: Withdraw and Retry of a saved note stay on the Steer desk. Nothing here wakes a
// seat, calls a model or posts on its own. The banner and the length limit come only from the
// queue: no note can be typed until it answers.
export const NOTE_TIMEOUT_MS = 8_000;
// Like ANNOUNCE_MS, but a note's outcome answers Warren's own click, so it waits at most this long.
export const NOTE_ANNOUNCE_MS = 1_500;
const NOTE_ROWS = 3;
const NOTE_TZ = 'America/Los_Angeles'; // HOUSE_TZ in house-hours.js
const AWAY = new Set(['unreachable', 'unknown']);
// The queue's rules from the last good read: { banner, max }.
let steerRules;
let steerFailed = false;
// One record per note, keyed by note id, in queue order. A full read replaces them; a Send adds
// only its own note, and only if the card knows nothing newer about it.
let noteRows = new Map();
// A read is applied only if no Send was in flight at any point while it ran (`sendsStarted` and
// `sendsLanded` unchanged, none pending), and only if it is newer than the last read applied.
let sendsPending = 0;
let sendsStarted = 0;
let sendsLanded = 0;
let readTick = 0;
let readAt = 0;
const noteSeats = new Map(); // seat id -> { agent, state, card }
// Composer state per seat: { sending, result, unsure }. Only that seat's Send changes it. `unsure` is
// true while a Send's outcome is unknown: that draft stays locked and cannot be sent again until
// Warren discards it. The queue is never used to confirm it: a matching row cannot prove which
// request made it (another client may have left the same words).
const composer = new Map();
const noteHeard = new Map(); // note id -> last state seen
// Ids the room returned to this card's own successful Send: only these are "your note". A row seen
// only in the queue may be another client's, so its pickup is announced neutrally.
const ownNotes = new Set();
const composerOf = (id) => composer.get(id) ?? composer.set(id, { sending: false, result: null, unsure: null }).get(id);

// The queue's refusals before it saves anything (steerText and requireSeat in src/steer/queue.js).
// Only these are a definite "Not sent"; any other answer may have come after the note was saved.
const REFUSED = /^(A steer note needs a line\.|A steer note is one line\.|A steer note is limited to \d+ characters\.|No such seat\.)$/;

// One write to the steer queue: 'sent' with the room's own note back, 'refused' for a recognized
// validation error, and otherwise 'unsure' (timeout, broken connection, 5xx, unreadable answer).
export async function steerWrite(path, body, fetcher = fetch) {
  let response;
  try {
    response = await fetcher(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(NOTE_TIMEOUT_MS),
    });
  } catch {
    return { outcome: 'unsure' };
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const reason = typeof data?.error === 'string' ? data.error : '';
    return [400, 404].includes(response.status) && REFUSED.test(reason) ? { outcome: 'refused', reason } : { outcome: 'unsure' };
  }
  if (!data?.note?.id) return { outcome: 'unsure' };
  return { outcome: 'sent', note: data.note };
}

// Pure: one note in plain words, as the queue reports it.
export function noteWords(note, name, away = false) {
  switch (note.state) {
    case 'picked-up': {
      const at = Date.parse(note.pickedUpAt);
      const time = Number.isFinite(at)
        ? ` ${new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: NOTE_TZ }).format(at)} PT` : '';
      return { icon: '✓', words: `Picked up${time}${note.stepId ? ` · ${note.stepId}` : ''}` };
    }
    case 'withdrawn': return { icon: '⊘', words: 'Withdrawn' };
    case 'failed': return { icon: '!', words: `Not sent · ${note.failureReason || 'The room could not hand it over.'}` };
    default: return { icon: '◷', words: away ? `In the queue until ${name} is back · not seen yet` : `Waiting for ${name}` };
  }
}

// Spoken outcomes, at most one region update per NOTE_ANNOUNCE_MS; lines inside the window are joined.
let sayQueue = [];
let saidAt = -Infinity;
let sayTimer = null;
function say(card, text) {
  sayQueue.push(text);
  if (sayTimer) return;
  sayTimer = setTimeout(() => {
    sayTimer = null;
    const section = card.closest?.('section');
    let region = section?.querySelector('.agent-card-note-announce');
    if (section && !region) {
      region = element('p', null, 'agent-card-note-announce');
      region.setAttribute('role', 'status');
      section.append(region);
    }
    if (region) region.textContent = sayQueue.join(' ');
    sayQueue = [];
    saidAt = Date.now();
  }, Math.max(0, saidAt + NOTE_ANNOUNCE_MS - Date.now()));
}

// The queue's own rules: a view without them is not a view the card can show or write against.
const usableView = (view) => Array.isArray(view?.seats) && typeof view.banner === 'string' && view.banner.trim() !== ''
  && Number.isSafeInteger(view.max) && view.max > 0;

const paintAll = () => { for (const { card } of noteSeats.values()) paintSteer(card); };

// Reads the whole queue. It replaces the records only if no Send overlapped it and it is the newest
// read; otherwise it is dropped and the next poll reconciles. A failed or unreadable answer keeps
// what is shown; with nothing shown yet, the cards say the queue did not answer.
export async function readSteer() {
  const tick = ++readTick;
  const started = sendsStarted;
  const landed = sendsLanded;
  const quiet = sendsPending === 0;
  let view = null;
  try {
    const response = await fetch('/api/steer', { signal: AbortSignal.timeout(5_000) });
    if (response.ok) view = await response.json();
  } catch {
    view = null;
  }
  if (!usableView(view)) {
    if (!steerRules) {
      steerFailed = true;
      paintAll();
    }
    return;
  }
  if (!quiet || sendsPending || started !== sendsStarted || landed !== sendsLanded || tick <= readAt) return;
  readAt = tick;
  steerRules = { banner: view.banner, max: view.max };
  steerFailed = false;
  noteRows = new Map(view.seats.flatMap((seat) => (Array.isArray(seat.notes) ? seat.notes : []))
    .filter((note) => note?.id).map((note) => [note.id, note]));
  paintAll();
}

// The notes have their own poll, started by the first seat card: not in the card refresh, whose
// reads stay the Board's and the seats' own. Only a page that can report its visibility polls
// (the poll loop pauses while the tab is hidden), so a bare DOM without one never reads.
let steerPolling = false;
function watchSteer() {
  if (steerPolling || typeof document.visibilityState !== 'string') return;
  steerPolling = true;
  registerPoll(readSteer, 15_000);
}

function button(text, className, type = 'button') {
  const node = element('button', text, className);
  node.setAttribute('type', type);
  return node;
}

const deskOf = new WeakMap(); // card -> its Steer desk link
const focusIn = (node) => Boolean(document.activeElement && node.contains?.(document.activeElement));

function buildSteer(card, id) {
  const box = element('div', null, 'agent-card-steer');
  const open = button(null, 'agent-card-note-open');
  const icon = element('span', '✎', 'agent-card-note-icon');
  icon.setAttribute('aria-hidden', 'true');
  open.append(icon, element('span', 'Leave a note'));
  open.setAttribute('aria-expanded', 'false');
  open.setAttribute('aria-controls', `agent-card-note-${id}`);
  const form = element('form', null, 'agent-card-composer');
  form.id = `agent-card-note-${id}`;
  form.hidden = true;
  form.setAttribute('autocomplete', 'off');
  const label = element('label', null, 'agent-card-note-label');
  label.setAttribute('for', `agent-card-note-text-${id}`);
  const text = element('textarea', null, 'agent-card-note-text');
  text.id = `agent-card-note-text-${id}`;
  text.setAttribute('name', 'text');
  text.setAttribute('rows', '2');
  text.setAttribute('aria-describedby', `agent-card-note-hint-${id} agent-card-note-count-${id}`);
  const count = element('p', null, 'agent-card-note-count');
  count.id = `agent-card-note-count-${id}`;
  const hint = element('p', null, 'agent-card-note-hint');
  hint.id = `agent-card-note-hint-${id}`;
  const banner = element('p', null, 'agent-card-note-banner');
  const actions = element('div', null, 'agent-card-note-actions');
  const send = button('Send', 'agent-card-note-send', 'submit');
  const cancel = button('Cancel', 'agent-card-note-cancel');
  actions.append(send, cancel);
  form.append(label, text, count, hint, banner, actions);
  const result = element('p', null, 'agent-card-note-result');
  // Inside the "Not sure it arrived" line: the Steer desk is where Warren checks before sending again.
  const desk = button('Steer desk', 'agent-card-note-desk');
  deskOf.set(card, desk);
  // The notes box holds the same space before, during and after every read.
  const notes = element('div', null, 'agent-card-notes-box');
  notes.append(element('p', null, 'agent-card-notes-empty'), element('ul', null, 'agent-card-notes'));
  box.append(open, form, result, notes);
  watchSteer();

  // Focus goes back to the button only if it is still in this composer: never pulled from elsewhere.
  const close = () => {
    const inside = focusIn(form);
    form.hidden = true;
    open.setAttribute('aria-expanded', 'false');
    if (inside) open.focus?.();
  };
  // A change Warren did not just ask for (a Send that answers later) keeps the boxes that were on
  // screen, unseen, until his next click or key: the composer if it was open (data-hold-form) and the
  // outcome line if it was showing (data-hold-result), each on its own, so a composer he already
  // closed is not reopened and nothing in or below the card moves on its own (see live-status.css).
  const release = () => {
    box.removeAttribute('data-hold-form');
    box.removeAttribute('data-hold-result');
  };
  const holdShown = () => {
    if (!form.hidden) box.setAttribute('data-hold-form', 'true');
    if (!result.hidden) box.setAttribute('data-hold-result', 'true');
    for (const type of ['pointerdown', 'keydown']) document.addEventListener?.(type, release, { capture: true, once: true });
    if (!form.hidden) close();
  };
  const discard = () => {
    const state = composerOf(id);
    state.unsure = null;
    state.result = null;
    text.value = '';
    paintSteer(card);
    text.focus?.();
  };
  desk.onclick = () => {
    const steerDesk = document.getElementById('steer');
    if (!steerDesk) {
      location.hash = '#/';
      return;
    }
    steerDesk.scrollIntoView?.({ block: 'start' });
    document.getElementById(`steer-${id}`)?.focus?.({ preventScroll: true });
  };
  open.onclick = async () => {
    release();
    if (!form.hidden) return close();
    if (!steerRules) {
      // No rules from the queue yet: ask now, and open only if Warren is still on this button.
      await readSteer();
      if (!steerRules || (document.activeElement && document.activeElement !== open && document.activeElement !== document.body)) return;
    }
    form.hidden = false;
    open.setAttribute('aria-expanded', 'true');
    paintSteer(card);
    text.focus?.();
  };
  // While a Send's outcome is unknown the second button discards that draft instead of closing.
  cancel.onclick = () => (composerOf(id).unsure ? discard() : close());
  form.onkeydown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && event.target === text) {
      event.preventDefault();
      submit();
    }
  };
  text.oninput = () => paintSteer(card);
  form.onsubmit = (event) => {
    event?.preventDefault();
    submit();
  };

  // The room answered this card's own request with its note: clear the draft and show the note.
  function landed(note, draft) {
    const state = composerOf(id);
    const name = noteSeats.get(id)?.agent.name ?? id;
    state.result = null;
    state.unsure = null;
    if (text.value === draft) text.value = '';
    // A Send's answer is the note's first state: it never replaces anything newer the card knows.
    if (!noteRows.has(note.id)) noteRows.set(note.id, note);
    noteHeard.set(note.id, noteHeard.get(note.id) ?? note.state);
    ownNotes.add(note.id);
    say(card, `Note for ${name}: ${noteWords(noteRows.get(note.id), name, AWAY.has(noteSeats.get(id)?.state)).words}.`);
    holdShown();
    paintSteer(card);
  }

  async function submit() {
    const state = composerOf(id);
    // An unknown outcome locks this draft: no second copy until Warren discards it.
    if (state.sending || state.unsure || !steerRules) return;
    const draft = text.value ?? '';
    // The queue takes one line; line breaks and control characters become spaces.
    const line = draft.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
    const name = noteSeats.get(id)?.agent.name ?? id;
    if (!line) {
      state.result = { kind: 'empty', text: 'Write the note first.' };
      paintSteer(card);
      text.focus?.();
      return;
    }
    state.sending = true;
    state.result = { kind: 'sending', text: `Sending to ${name}…` };
    sendsPending += 1;
    sendsStarted += 1;
    paintSteer(card);
    const reply = await steerWrite(`/api/steer/${encodeURIComponent(id)}`, { text: line });
    sendsPending -= 1;
    sendsLanded += 1;
    state.sending = false;
    if (reply.outcome === 'sent') {
      landed(reply.note, draft);
      return;
    }
    if (reply.outcome === 'refused') {
      state.result = { kind: 'refused', text: `Not sent · ${reply.reason}` };
    } else {
      state.result = { kind: 'unsure', text: 'Not sure it arrived: check the Steer desk before sending again. Sending again can create a duplicate note.' };
      state.unsure = true;
    }
    say(card, `Note for ${name}: ${state.result.text}`);
    paintSteer(card);
    if (state.unsure) readSteer();
  }
  return box;
}

// Paints the note area from the note records and this card's own composer state. Built nodes are
// only updated, so a poll never drops focus or the draft. Note rows are read-only.
function paintSteer(card) {
  const seat = noteSeats.get(card.dataset.agent);
  const box = card.querySelector('.agent-card-steer');
  if (!seat || !box) return;
  const { agent, state } = seat;
  const steerable = agent.kind === 'agent';
  if (box.hidden !== !steerable) box.hidden = !steerable;
  if (!steerable) return;
  const own = composerOf(agent.id);
  const away = AWAY.has(state);
  const name = agent.name ?? agent.id;
  const [open, form, result, notesBox] = box.children;
  const [empty, list] = notesBox.children;
  const [label, text, count, hint, banner, actions] = form.children;
  const [send] = actions.children;
  // Until the queue answers there is no limit or banner to show, so nothing can be typed or sent.
  const ready = Boolean(steerRules);
  setText(label, `Note for ${name}`);
  if (ready && text.maxLength !== steerRules.max) text.maxLength = steerRules.max;
  text.disabled = !ready;
  // Sending, or an unknown outcome: this draft is fixed until it is seen in the queue or discarded.
  text.readOnly = own.sending || Boolean(own.unsure);
  setText(count, ready ? `${(text.value ?? '').length} / ${steerRules.max}` : '');
  setText(hint, `${away
    ? `The room cannot ${state === 'unreachable' ? 'reach' : 'tell the state of'} ${name} right now. The note waits in the queue until ${name} is back; nothing shows it was seen.`
    : `${name} reads it on its next step. Nothing wakes ${name} now.`} To withdraw or resend a note, use the Steer desk.`);
  setText(banner, ready ? steerRules.banner : '');
  setText(send, own.sending ? 'Sending…' : 'Send');
  setAttr(send, 'aria-disabled', own.sending || own.unsure || !ready ? 'true' : null);
  setText(actions.children[1], own.unsure ? 'Discard draft' : 'Cancel');
  setAttr(open, 'aria-label', `Leave a note for ${name}`);
  setAttr(open, 'aria-disabled', ready ? null : 'true');
  const said = own.result?.text ?? '';
  // If the Steer desk link had focus and the line changes, focus lands on the card's note button,
  // never on the page body.
  const focusedInResult = focusIn(result);
  if (result.getAttribute('data-said') !== said) {
    result.setAttribute('data-said', said);
    // The Steer desk link sits inside the line, so the warning takes no extra row.
    if (own.result?.kind === 'unsure') result.replaceChildren('Not sure it arrived: check the ', deskOf.get(card), ' before sending again. Sending again can create a duplicate note.');
    else result.textContent = said;
  }
  setAttr(result, 'title', said || null);
  setAttr(result, 'data-kind', own.result?.kind ?? null);
  result.hidden = !own.result;
  if (focusedInResult && (result.hidden || !focusIn(result))) open.focus?.();

  const notes = [...noteRows.values()].filter((note) => note.agent === agent.id).slice(-NOTE_ROWS);
  let quiet = '';
  if (!ready) quiet = steerFailed ? 'The steer queue did not answer. Notes can be left once it does.' : 'Reading notes…';
  else if (!notes.length) quiet = `No notes for ${name} yet.`;
  setText(empty, quiet);
  empty.hidden = !quiet;
  const items = new Map([...list.children].map((item) => [item.dataset.id, item]));
  let cursor = list.firstElementChild;
  for (const note of notes) {
    const { icon, words } = noteWords(note, name, away);
    if (noteHeard.get(note.id) === 'queued' && note.state === 'picked-up') {
      say(card, ownNotes.has(note.id) ? `${name} picked up your note.` : `A note for ${name} was picked up.`);
    }
    noteHeard.set(note.id, note.state);
    const key = JSON.stringify([words, note.text]);
    let item = items.get(note.id);
    items.delete(note.id);
    if (!item) {
      item = element('li', null, 'agent-card-note');
      item.dataset.id = note.id;
    }
    if (item.dataset.key !== key) {
      item.dataset.key = key;
      setAttr(item, 'data-state', note.state);
      // Each row is one line of status and one of text; the full words stay on hover and for readers.
      setAttr(item, 'title', `${words} · ${note.text}`);
      const status = element('p', null, 'agent-card-note-status');
      const mark = element('span', icon);
      mark.setAttribute('aria-hidden', 'true');
      status.append(mark, ` ${words}`);
      item.replaceChildren(status, element('p', note.text, 'agent-card-note-said'));
    }
    if (item !== cursor) list.insertBefore(item, cursor);
    cursor = item.nextElementSibling;
  }
  for (const item of items.values()) item.remove();
  setAttr(list, 'aria-label', `Latest notes for ${name}`);
}

// State changes are spoken politely, at most once per ANNOUNCE_MS. Changes inside the quiet
// window wait for the next render (every poll), so nothing needs its own timer.
const heard = new Map();
const pending = new Map();
let lastSpoken = -Infinity;
function hear(agent, state) {
  if (state === 'loading') return;
  const before = heard.get(agent.id);
  heard.set(agent.id, state);
  if (before && before !== state) pending.set(agent.id, `${agent.name} is ${STATE_WORD[state].toLowerCase()}`);
}

function announce(section, now) {
  if (!pending.size || now - lastSpoken < ANNOUNCE_MS) return;
  let region = section?.querySelector('.agent-card-announce');
  if (!region && section) {
    region = element('p', null, 'agent-card-announce');
    region.setAttribute('aria-live', 'polite');
    section.append(region);
  }
  if (!region) return;
  region.textContent = `${[...pending.values()].join('. ')}.`;
  pending.clear();
  lastSpoken = now;
}

export function renderAwareness(agents) {
  const source = $('live-status-source');
  const section = source.closest('section');
  setWidgetState(section, widgetOpts(!agents.length));
  source.classList.toggle('live-status-stale', Boolean(snapshot?.stale));
  for (const key of ['board', 'deck']) {
    const link = $(`live-status-${key}-link`);
    const href = snapshot?.links?.[key];
    if (href && link.getAttribute('href') !== href) link.href = href;
    if (link.hidden !== !href) link.hidden = !href;
  }
  const list = $('live-status-awareness');
  const cards = new Map([...list.children].map((card) => [card.dataset.agent, card]));
  const now = Date.now();
  for (const [index, agent] of agents.entries()) {
    const view = seatCard(agent, { snapshot, words, now });
    const card = drawCard(agent, view, cards.get(agent.id));
    hear(agent, view.state);
    if (list.children[index] !== card) list.insertBefore(card, list.children[index] ?? null);
    cards.delete(agent.id);
  }
  for (const card of cards.values()) card.remove();
  announce(section, now);
  const summary = $('live-status-build-summary');
  const unassigned = snapshot?.unassignedBuilds || 0;
  const more = snapshot?.moreBuilds || 0;
  const hidden = !unassigned && !more;
  if (summary.hidden !== hidden) summary.hidden = hidden;
  const counts = [
    unassigned && `${unassigned} ${unassigned === 1 ? 'row' : 'rows'} without a seat match`,
    more && `${more} more on Board`,
  ].filter(Boolean).join(' · ');
  if (summary.textContent !== counts) summary.textContent = counts;
}

export function boardActivity(id) {
  const section = element('section', null, 'live-status-profile live-status-card');
  section.setAttribute('aria-labelledby', 'live-status-profile-title');
  const heading = element('h3', 'Board activity');
  heading.id = 'live-status-profile-title';
  const detail = element('div', null, 'live-status-body');
  detail.id = 'live-status-profile-status';
  detail.dataset.agent = id;
  renderBot(detail, boardView(id, snapshot, Date.now(), false), id);
  section.append(heading, detail);
  return section;
}

export function startLiveStatus(getAgents) {
  const currentAgent = () => location.hash.match(/^#\/agents\/([a-z][a-z0-9-]*)$/)?.[1];
  let sequence = 0;
  let requestedAgent;
  async function refresh() {
    const mine = ++sequence;
    const agent = currentAgent();
    requestedAgent = agent;
    const query = new URLSearchParams({ view: 'awareness' });
    if (agent) query.set('agent', agent);
    const read = async (path) => {
      const response = await fetch(path, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    };
    // Only registry seats post a word, so a roster with none of them never asks.
    const wantWords = getAgents().some((agent) => agent.kind === 'agent');
    const [next, nextWords] = await Promise.all([
      read(`/api/agent-live-status?${query}`)
        .catch(() => ({ ...snapshot, reachable: false, stale: true, error: 'The room server did not answer' })),
      wantWords ? read('/api/seat-status').then((data) => new Map((data?.seats ?? []).map((row) => [row.seat, row])), () => null) : words,
    ]);
    if (mine !== sequence) return;
    snapshot = next;
    words = nextWords;
    renderAwareness(getAgents());
    const detail = $('live-status-profile-status');
    if (detail && detail.dataset.agent === agent) renderBot(detail, boardView(agent, snapshot, Date.now(), false), agent);
  }

  // Retry only re-reads the room's own GETs; it never wakes or calls a seat.
  reread = async () => {
    if (rereading) return;
    rereading = true;
    renderAwareness(getAgents());
    try { await refresh(); } finally {
      rereading = false;
      renderAwareness(getAgents());
    }
  };
  window.addEventListener('hashchange', () => {
    const agent = currentAgent();
    if (agent && agent !== requestedAgent) refresh();
  });
  registerPoll(refresh, 15_000);
}
