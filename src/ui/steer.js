import { HOUSE_TZ } from './house-hours.js';

// The room saves each note for the seat's next claim or progress reply.
// After Queue note, the row says what the room KNOWS about the save, in an icon and a word:
//   saved      a 2xx whose body parsed               Queued for <seat>, then Delivered / Not delivered
//   refused    a refusal the route makes before      Not sent (reason)
//              it saves (REFUSED_BEFORE_SAVE)
//   unknown    anything else: timeout, network       Not sure it arrived
//              error, any other 4xx or 5xx, a body
//              that stalled or did not parse
// The route saves the note BEFORE it builds its reply, so a failure after that may follow a save.
// One send at a time per seat: while it is out, the box is read-only and Queue note is off. A refused or
// unknown line stays locked until a note with that line shows in the queue, or Warren discards it. A new note with
// that line that a poll showed while the send was out counts too: the row says In the queue and nothing is locked.
// Only a note the room queued after the send began counts (fromThisSend); an older one with the same line is history.
// The desk never resends, never withdraws (that stays on the room's API), and never wakes a seat.

export const STEER_POLL_MS = 10_000;
export const SEND_TIMEOUT_MS = 6_000;
export const ANNOUNCE_GAP_MS = 1_500;

// The only answers that prove nothing was saved: src/steer/http.js and queue.js refuse these before add() saves.
export const REFUSED_BEFORE_SAVE = [
  [400, /^A steer note needs a line\.$/],
  [400, /^A steer note is one line\.$/],
  [400, /^A steer note is limited to \d+ characters\.$/],
  [404, /^No such seat\.$/],
  [415, /^content-type must be application\/json$/],
];
export const refusedBeforeSave = (status, error) =>
  typeof error === 'string' && REFUSED_BEFORE_SAVE.some(([code, words]) => code === status && words.test(error));

// The room's own rule for a line (steerText in src/steer/queue.js): it is trimmed before it is saved.
export const steerLine = (text) => (typeof text === 'string' ? text.trim() : '');

export function pickedUpTime(iso, timeZone = HOUSE_TZ) {
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone })
    .format(new Date(iso));
}

export function steerStatus(note, timeZone = HOUSE_TZ) {
  if (!note) return '';
  if (note.state === 'withdrawn') return 'withdrawn';
  if (note.state === 'failed') return 'failed';
  if (note.state !== 'picked-up') return 'queued';
  const time = pickedUpTime(note.pickedUpAt, timeZone);
  return note.stepId ? `picked up ${time} at ${note.stepId}` : `picked up ${time}`;
}

const sentence = (text) => {
  const line = String(text ?? '').trim();
  if (!line) return '';
  return `${line[0].toUpperCase()}${line.slice(1)}${/[.!?]$/.test(line) ? '' : '.'}`;
};

// What the row says: [icon, word, detail]. Kept short so it fits the row's two reserved lines.
export function sendLine(state, seat, reason = '') {
  switch (state) {
    case 'sending': return ['…', `Sending to ${seat}`, ''];
    case 'queued': return ['◷', `Queued for ${seat}`, 'Read at its next step. The room does not wake it.'];
    case 'seen': return ['◷', `In the queue for ${seat}`, 'A note with this line is queued. Read at its next step.'];
    case 'delivered': return ['✓', `Delivered to ${seat}`, ''];
    case 'withdrawn': return ['⊘', 'Withdrawn', `${seat} will not get it.`];
    case 'undelivered': return ['!', `Not delivered to ${seat}`, `${sentence(reason) || 'The room could not hand it over.'} Retry it on the note below.`];
    case 'gone': return ['○', 'No longer in the recent list', 'The room shows the last three finished notes per seat.'];
    case 'unsure': return ['?', 'Not sure it arrived', 'Queue note is off until the line shows below or you discard it.'];
    case 'discarded': return ['⊘', 'Line discarded', 'Nothing more is sent from the box.'];
    default: return ['!', 'Not sent', `${sentence(reason) || 'The room refused the line.'} Change it or discard it.`];
  }
}

// A note's state, as the row summary words it.
const SUMMARY = { queued: 'queued', 'picked-up': 'delivered', withdrawn: 'withdrawn', failed: 'undelivered' };

// The card for one note. The only action is the room's own re-queue of a failed pickup; there is no Withdraw here.
function noteStatus(note, seat) {
  switch (note.state) {
    case 'picked-up': {
      const time = pickedUpTime(note.pickedUpAt);
      return ['✓', `Delivered to ${seat} ${time} PT${note.stepId ? ` · ${note.stepId}` : ''}`];
    }
    case 'withdrawn': return ['⊘', 'Withdrawn'];
    case 'failed': return ['!', `Not delivered · ${note.failureReason || 'The room could not hand over the note.'}`, 'Retry'];
    default: return ['◷', `Queued for ${seat}`];
  }
}

// A note only moves forward. Every change on the room stamps a fresh time (queuedAt, pickedUpAt, failedAt,
// withdrawnAt; a retry stamps a new queuedAt), so of two copies the later stamp wins, then the further state.
const STAMPS = ['queuedAt', 'pickedUpAt', 'failedAt', 'withdrawnAt'];
const stamped = (note) => Math.max(0, ...STAMPS.map((key) => Date.parse(note?.[key] ?? '') || 0));
const FURTHER = { queued: 0, failed: 1, 'picked-up': 2, withdrawn: 2 };
export function laterNote(a, b) {
  if (!a) return b;
  if (!b) return a;
  const gap = stamped(b) - stamped(a);
  if (gap) return gap > 0 ? b : a;
  return (FURTHER[b.state] ?? 0) > (FURTHER[a.state] ?? 0) ? b : a;
}

// One polite announcement at a time, at least ANNOUNCE_GAP_MS apart; lines that arrive sooner ride the next one.
const announcers = new WeakMap();
function announcer(region) {
  if (announcers.has(region)) return announcers.get(region);
  let last = -Infinity;
  let waiting = [];
  let timer = null;
  const flush = () => {
    timer = null;
    last = Date.now();
    region.textContent = waiting.join(' ');
    waiting = [];
  };
  const say = (text) => {
    if (!text || waiting.at(-1) === text) return;
    waiting.push(text);
    if (timer) return;
    const wait = last + ANNOUNCE_GAP_MS - Date.now();
    if (wait <= 0) flush();
    else timer = setTimeout(flush, wait);
  };
  announcers.set(region, say);
  return say;
}

function mount(doc) {
  const existing = doc.getElementById('steer');
  if (existing) return existing;
  if (!doc.querySelector('link[href="/ui/steer.css"]')) {
    const link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/ui/steer.css';
    doc.head.append(link);
  }
  const section = doc.createElement('section');
  section.id = 'steer';
  section.className = 'panel steer';
  section.setAttribute('aria-labelledby', 'steer-title');
  const head = doc.createElement('header');
  head.className = 'panel-head';
  const title = doc.createElement('h2');
  title.id = 'steer-title';
  title.textContent = 'Steer';
  head.append(title);
  const hint = doc.createElement('p');
  hint.className = 'steer-hint';
  hint.id = 'steer-hint';
  const rows = doc.createElement('ul');
  rows.className = 'steer-rows';
  rows.id = 'steer-rows';
  const err = doc.createElement('p');
  err.className = 'steer-err';
  err.id = 'steer-err';
  err.setAttribute('role', 'alert');
  const live = doc.createElement('div');
  live.className = 'steer-live';
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  live.setAttribute('aria-atomic', 'true');
  section.append(head, hint, rows, err, live);
  const shelf = doc.getElementById('shelf');
  if (shelf) shelf.after(section);
  else (doc.querySelector('main') ?? doc.body).append(section);
  return section;
}

// Per seat row:
//   pending  one send is out (set on submit, cleared only when that request settles)
//   watch    { line, known, since, seen } for that send: seen is a note fromThisSend that a poll showed meanwhile
//   locked   line -> its result, for each line refused or unknown; Queue note stays off for that line
//   result   { line, state, reason }: the row line belongs to this one draft ('' once the box was cleared)
//   lastNote the note this row queued, which the row line follows while the box stays empty
const rowState = new WeakMap();

// Evidence that a send reached the queue: a note with its line, not listed when the send began, that the room queued
// at or after that moment (queuedAt is stamped when the room saves it). A note queued earlier, by another client or an
// older send, is history even if the desk first sees it while this send is out.
const fromThisSend = (note, line, { known, since }) =>
  note.text === line && !known.has(note.id) && Date.parse(note.queuedAt ?? '') >= since;

const stateOf = (row) => {
  if (!rowState.has(row)) rowState.set(row, { pending: false, watch: null, locked: new Map(), result: null, lastNote: '', gone: () => false });
  return rowState.get(row);
};

function paintSent(doc, row, result) {
  const state = stateOf(row);
  state.result = result;
  const line = row.querySelector('.steer-sent');
  const words = line.querySelector('.steer-sent-text');
  line.dataset.state = result?.state ?? '';
  if (!result) {
    words.replaceChildren();
    words.title = '';
    lockSubmit(row);
    return '';
  }
  const seatName = row.dataset.name;
  const [icon, word, detail] = sendLine(result.state, seatName, result.reason);
  const symbol = doc.createElement('span');
  symbol.className = 'steer-sent-icon';
  symbol.setAttribute('aria-hidden', 'true');
  symbol.textContent = icon;
  const strong = doc.createElement('strong');
  strong.textContent = word;
  words.replaceChildren(symbol, strong);
  if (detail) {
    const more = doc.createElement('span');
    more.className = 'steer-sent-detail';
    more.textContent = ` · ${detail}`;
    words.append(more);
  }
  const said = `${seatName}: ${word}.${detail ? ` ${detail}` : ''}`;
  words.title = said; // the full line, if two lines are not enough
  lockSubmit(row);
  return said;
}

// Queue note is off while a send is out and for a locked line; Discard shows for a locked line in the box.
function lockSubmit(row) {
  const { pending, locked } = stateOf(row);
  const input = row.querySelector('input');
  const isLocked = locked.has(steerLine(input.value));
  input.readOnly = pending;
  const button = row.querySelector('form button');
  if (pending || isLocked) button.setAttribute('aria-disabled', 'true');
  else button.removeAttribute('aria-disabled');
  const discard = row.querySelector('.steer-discard');
  const hide = pending || !isLocked;
  if (hide && discard.contains(row.ownerDocument.activeElement)) input.focus();
  discard.hidden = hide;
}

// While the box is still empty after a saved send, the row line follows that note's card.
function follow(doc, row, say) {
  const state = stateOf(row);
  if (!state.lastNote || state.result?.line !== '' || steerLine(row.querySelector('input').value)) return;
  const card = [...row.querySelectorAll('.steer-note')].find((item) => item.dataset.id === state.lastNote);
  const next = card ? SUMMARY[card.dataset.state] : state.gone(state.lastNote) ? 'gone' : null;
  const now = state.result.state;
  if (!next || now === next || (next === 'queued' && now === 'seen')) return;
  say(paintSent(doc, row, { line: '', state: next, reason: card?.dataset.reason }));
}

function seatRow(doc, seat, max, send, say) {
  const li = doc.createElement('li');
  li.className = 'steer-row';
  li.dataset.seat = seat.id;
  li.dataset.name = seat.name;
  const form = doc.createElement('form');
  form.className = 'steer-form';
  form.setAttribute('autocomplete', 'off');
  const label = doc.createElement('label');
  label.className = 'steer-name';
  label.htmlFor = `steer-${seat.id}`;
  label.textContent = seat.name;
  const input = doc.createElement('input');
  input.id = `steer-${seat.id}`;
  input.name = 'text';
  input.maxLength = max;
  input.placeholder = 'One-line note';
  const button = doc.createElement('button');
  button.type = 'submit';
  button.textContent = 'Queue note';
  const sent = doc.createElement('p');
  sent.className = 'steer-sent';
  sent.id = `steer-sent-${seat.id}`;
  const words = doc.createElement('span');
  words.className = 'steer-sent-text';
  const discard = doc.createElement('button');
  discard.type = 'button';
  discard.className = 'steer-discard';
  discard.textContent = 'Discard';
  discard.hidden = true;
  discard.setAttribute('aria-label', `Discard the line in the box for ${seat.name}`);
  sent.append(words, discard);
  input.setAttribute('aria-describedby', sent.id);
  const notes = doc.createElement('ul');
  notes.className = 'steer-notes';
  form.append(label, input, button);
  li.append(form, sent, notes);
  // The row line belongs to one draft: an edit to a different line clears it, and a locked line shows its own result.
  input.addEventListener('input', () => {
    const state = stateOf(li);
    const line = steerLine(input.value);
    if (state.locked.has(line)) paintSent(doc, li, state.locked.get(line));
    else if (state.result && state.result.line !== line) paintSent(doc, li, null);
    else lockSubmit(li);
  });
  discard.addEventListener('click', () => {
    const state = stateOf(li);
    const line = steerLine(input.value);
    if (state.pending || !state.locked.delete(line)) return;
    input.value = '';
    input.focus();
    say(paintSent(doc, li, { line: '', state: 'discarded' }));
  });
  // One gesture sends at most once: a held Enter repeats keydown, and a double click's second click has detail 2.
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.repeat) event.preventDefault();
  });
  button.addEventListener('click', (event) => {
    if (event.detail > 1) event.preventDefault();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const state = stateOf(li);
    const text = input.value;
    const line = steerLine(text);
    if (state.pending || !line || state.locked.has(line)) return;
    state.pending = true; // set before anything else; cleared only below, when this request settles
    state.lastNote = '';
    const since = Date.now();
    const known = new Set([...li.querySelectorAll('.steer-note')].map((item) => item.dataset.id));
    state.watch = { line, known, since, seen: '' }; // release() notes a matching new note that a poll shows while this send is out
    say(paintSent(doc, li, { line, state: 'sending' }));
    const result = await send(seat.id, { text });
    state.pending = false;
    const { seen } = state.watch;
    state.watch = null;
    if (result.state === 'saved' || seen) {
      // Saved, or a poll already showed a new note with this line while the send was out: it arrived. No lock.
      state.lastNote = result.state === 'saved' ? result.note.id : seen;
      input.value = '';
      paintSent(doc, li, { line: '', state: result.state === 'saved' ? 'queued' : 'seen' });
      follow(doc, li, () => {});
      say(`${li.dataset.name}: ${sendLine(sent.dataset.state, li.dataset.name)[1]}.`);
    } else {
      // Refused or unknown: the line stays and is locked. No resend from here.
      const outcome = { line, state: result.state, reason: result.reason, known, since };
      state.locked.set(line, outcome);
      say(paintSent(doc, li, outcome));
    }
  });
  return li;
}

// A locked line is released when a note fromThisSend shows in the queue (even one another client saved meanwhile). The row line changes only if that
// line is the one in the box; another draft's line is left alone.
// While a send is out, a new note with its line is remembered, so a timeout after the room saved it does not lock the line.
function release(doc, row, seat, say) {
  const state = stateOf(row);
  const { watch } = state;
  if (state.pending && watch && !watch.seen) {
    watch.seen = seat.notes.find((item) => fromThisSend(item, watch.line, watch))?.id ?? '';
  }
  for (const [line, outcome] of state.locked) {
    const note = seat.notes.find((item) => fromThisSend(item, line, outcome));
    if (!note) continue;
    state.locked.delete(line);
    const input = row.querySelector('input');
    if (state.pending || steerLine(input.value) !== line) continue;
    state.lastNote = note.id;
    input.value = '';
    say(paintSent(doc, row, { line: '', state: 'seen' }));
  }
  lockSubmit(row);
}

function paintNotes(doc, row, seat, send, say, initialized) {
  const list = row.querySelector('.steer-notes');
  const current = new Map([...list.children].map((item) => [item.dataset.id, item]));
  let next = list.firstElementChild;
  for (const note of seat.notes) {
    const [icon, status, action] = noteStatus(note, seat.name);
    let item = current.get(note.id);
    current.delete(note.id);
    if (!item) {
      item = doc.createElement('li');
      item.className = 'steer-note';
      item.dataset.id = note.id;
    }
    if (item.dataset.state !== note.state) {
      const changed = Boolean(item.dataset.state);
      const focused = item.contains(doc.activeElement);
      item.dataset.state = note.state;
      item.dataset.reason = note.failureReason ?? '';
      const label = doc.createElement('p');
      label.className = 'steer-status';
      const symbol = doc.createElement('span');
      symbol.setAttribute('aria-hidden', 'true');
      symbol.textContent = icon;
      label.append(symbol, ` ${status}`);
      const text = doc.createElement('p');
      text.className = 'steer-note-text';
      text.textContent = note.text;
      item.replaceChildren(label, text);
      if (action) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.textContent = action;
        button.setAttribute('aria-label', `${action}: ${note.text}`);
        button.addEventListener('click', async () => {
          if (button.getAttribute('aria-disabled') === 'true') return;
          button.setAttribute('aria-disabled', 'true');
          await send(seat.id, {}, `/${encodeURIComponent(note.id)}/${action.toLowerCase()}`);
          button.removeAttribute('aria-disabled');
        });
        item.append(button);
      }
      if (focused) row.querySelector('input').focus();
      if (initialized && changed && stateOf(row).lastNote !== note.id) say(`${seat.name}. ${note.text} ${status}.`);
    }
    if (item !== next) list.insertBefore(item, next);
    next = item.nextElementSibling;
  }
  for (const item of current.values()) {
    if (item.contains(doc.activeElement)) row.querySelector('input').focus();
    item.remove();
  }
}

// gone(id): the room listed this note and has since dropped it from the recent list.
export function paintSteer(doc, view, send, gone = () => false) {
  const section = mount(doc);
  section.querySelector('#steer-hint').textContent =
    `Each line waits for the seat's next step. The room never wakes a seat. ${view.banner}`;
  const rows = section.querySelector('#steer-rows');
  const initialized = rows.hasChildNodes();
  const say = announcer(section.querySelector('.steer-live'));
  for (const seat of view.seats) {
    let row = rows.querySelector(`[data-seat="${seat.id}"]`);
    if (!row) rows.append(row = seatRow(doc, seat, view.max, send, say));
    row.dataset.name = seat.name;
    stateOf(row).gone = gone;
    paintNotes(doc, row, seat, send, say, initialized);
    release(doc, row, seat, say);
    follow(doc, row, say);
  }
}

export function startSteer({ api, doc = globalThis.document, every = STEER_POLL_MS, timeout = SEND_TIMEOUT_MS, fetch = globalThis.fetch } = {}) {
  if (!api || !doc) return () => {};
  mount(doc);
  const err = () => mount(doc).querySelector('#steer-err');
  // Every request takes a number. A view older than the newest one painted is dropped,
  // so requests run side by side and a hung read never holds back a send.
  let issued = 0;
  let painted = 0;
  let shown = null;
  // The one place note states are merged. Every note shown is the furthest copy seen (laterNote), so an older
  // answer never moves a card backwards. A note the room acknowledged is added to a view issued no later than
  // the ack (it may predate the save) unless the room already listed it and dropped it: then it stays gone.
  const furthest = new Map(); // note id -> furthest copy seen in the last painted view
  const acked = new Map(); // note id -> { note, after: request number at the ack }
  const retired = new Set(); // note ids the room listed and later dropped from its recent list
  const gone = (id) => retired.has(id);
  function merge(seq, view) {
    for (const [id, { after }] of acked) if (seq > after) acked.delete(id);
    const seats = view.seats.map((seat) => {
      const notes = seat.notes.map((note) => laterNote(furthest.get(note.id), note));
      for (const [id, { note }] of acked) {
        if (note.agent === seat.id && !retired.has(id) && !notes.some((row) => row.id === id)) notes.push(laterNote(furthest.get(id), note));
      }
      return { ...seat, notes };
    });
    const listed = new Set(seats.flatMap((seat) => seat.notes.map((note) => note.id)));
    for (const id of furthest.keys()) if (!listed.has(id) && !acked.has(id)) retired.add(id);
    furthest.clear();
    for (const seat of seats) for (const note of seat.notes) furthest.set(note.id, note);
    return { ...view, seats };
  }
  function paint(seq, view) {
    if (seq < painted || !Array.isArray(view?.seats)) return false;
    painted = seq;
    shown = merge(seq, view);
    paintSteer(doc, shown, send, gone);
    return true;
  }
  // An answer that carries the note the room just changed: keep it, and show it even if a newer read is painted.
  function acknowledge(seq, data) {
    const note = data?.note;
    if (typeof note?.id === 'string' && typeof note.agent === 'string') {
      acked.set(note.id, { note, after: issued });
      if (furthest.has(note.id)) furthest.set(note.id, laterNote(furthest.get(note.id), note));
    }
    if (!paint(seq, data) && shown) {
      shown = merge(painted, shown);
      paintSteer(doc, shown, send, gone);
    }
  }
  async function bounded(job) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), timeout);
    try {
      return await job(stop.signal);
    } finally {
      clearTimeout(timer);
    }
  }
  async function read(url, options, preserveError) {
    const seq = ++issued;
    try {
      acknowledge(seq, await bounded((signal) => api(url, { ...options, signal })));
      if (!preserveError) err().textContent = '';
      return true;
    } catch (error) {
      err().textContent = `Steer: ${sentence(error?.name === 'AbortError' ? 'the room did not answer in time' : error?.message)}`;
      return false;
    }
  }
  // A new line. Resolves to { state: 'saved' | 'failed' | 'unsure', note, reason } and never throws.
  function queue(seat, body) {
    const seq = ++issued;
    return bounded(async (signal) => {
      let res;
      try {
        res = await fetch(`/api/steer/${encodeURIComponent(seat)}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
        });
      } catch {
        return { state: 'unsure' }; // timed out or the connection broke: it may have arrived
      }
      let data = null;
      try { data = await res.json(); } catch { /* the body stalled or did not parse */ }
      if (refusedBeforeSave(res.status, data?.error)) return { state: 'failed', reason: data.error };
      // Any other answer may follow a save: the route saves before it builds its reply.
      if (!res.ok || typeof data?.note?.id !== 'string') return { state: 'unsure' };
      acknowledge(seq, data);
      err().textContent = '';
      return { state: 'saved', note: data.note };
    });
  }
  async function send(seat, body, suffix = '') {
    if (!suffix) return queue(seat, body);
    const saved = await read(`/api/steer/${encodeURIComponent(seat)}${suffix}`, { method: 'POST', body });
    if (!saved) refresh(true);
    return saved;
  }
  let refreshing = false;
  async function refresh(preserveError = false) {
    if (refreshing) return;
    refreshing = true;
    try {
      await read('/api/steer', undefined, preserveError);
    } finally {
      refreshing = false;
    }
  }
  refresh();
  const timer = setInterval(() => { if (!doc.hidden) refresh(); }, every);
  return () => clearInterval(timer);
}
