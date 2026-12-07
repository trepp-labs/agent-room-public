// Seat sheet: the pure part. What a seat's actions, activity, evidence and freshness say, and the
// one write the sheet makes (a steer note). No DOM here, so the words can be tested on their own.
//
// The steer composer uses the room's steer queue exactly as the Steer desk does: GET /api/steer for
// the banner, the limit and the notes; POST /api/steer/<seat> { text } to queue one note. Its words
// match the agent-card composer (S10, PR #247 at 8947920) on purpose; nothing is shared with it.

export const HOUSE_TZ = 'America/Los_Angeles';
// Reads settle into an honest state within ~3 s; a send gets a little longer before it says
// "Not sure it arrived" (the draft is kept either way).
export const NOTE_TIMEOUT_MS = 5_000;
export const READ_TIMEOUT_MS = 3_000;
export const NOTE_ROWS = 3;
// A time more than a minute ahead of this clock is not evidence of anything.
const SKEW_MS = 60_000;

// The actions the sheet knows, in the order it shows them, each with its own digit. A digit always
// means the same action, so a live update can never turn "2" into something else; a seat gets only
// the actions its snapshot lists. There is no start, stop or approve: the room has no such route.
export const ACTIONS = Object.freeze([
  Object.freeze({ id: 'steer', key: '1', label: 'Leave a note', where: null }),
  Object.freeze({ id: 'open-thread', key: '2', label: 'Open thread', where: 'Thread' }),
  Object.freeze({ id: 'inbox-ask', key: '3', label: 'Answer its ask', where: 'Inbox' }),
  Object.freeze({ id: 'proof', key: '4', label: 'Proof', where: null }),
  Object.freeze({ id: 'last-run', key: '5', label: 'Last run', where: 'ACP' }),
]);

const ACTIVITY = {
  working: 'Working',
  waiting: 'Waiting',
  discussing: 'In a discussion',
  blocked: 'Blocked',
  failed: 'Failed',
  idle: 'Idle',
  unknown: 'Unknown',
};

const ID = /^[A-Za-z0-9_.:-]{1,120}$/;
const idOf = (value) => (typeof value === 'string' && ID.test(value) ? value : null);

// The room's own routes (app.js route()). A hash outside them would land on Home, so it is no link.
const ROUTES = [
  /^#\/$/,
  /^#\/inbox$/,
  /^#\/threads\/[\w-]+$/,
  /^#\/agents\/[a-z][a-z0-9-]*$/,
  /^#\/acp$/,
  /^#\/acp\/[^/\s#?]+$/,
  /^#\/acp\/[^/\s#?]+\/child\/[^/\s#?]+$/,
];
export const roomRoute = (value) => (typeof value === 'string' && ROUTES.some((route) => route.test(value)) ? value : null);

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

// Where an evidence link may go: a room route, an https page, or an http page on this machine.
// Anything else is shown as text without a link.
export function safeHref(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  if (value.startsWith('#')) return roomRoute(value);
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.protocol === 'https:') return url.href;
    if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return url.href;
    return null;
  } catch {
    return null;
  }
}

function routeFor(id, action, seat) {
  const href = roomRoute(action.target?.href);
  if (id === 'open-thread') {
    const thread = idOf(action.threadId);
    if (href && /^#\/threads\//.test(href)) return href;
    return thread && /^[\w-]+$/.test(thread) ? `#/threads/${thread}` : null;
  }
  if (id === 'inbox-ask') {
    if (!action.target?.href || href === '#/inbox') return '#/inbox';
    // Board asks are answered on the Deck: its #asks page, opened as a page of its own.
    const deck = safeHref(action.target.href);
    return deck && !deck.startsWith('#') && new URL(deck).hash === '#asks' ? deck : null;
  }
  if (id === 'last-run') {
    const run = idOf(seat.lastRun?.id);
    if (!run) return null;
    const own = `#/acp/${encodeURIComponent(run)}`;
    return !href || href === own ? own : null;
  }
  return null;
}

// The actions this seat offers, in the sheet's order. An action the sheet cannot carry out exactly
// (a route it does not know, a steer note for another seat) is left out, not shown broken.
export function seatActions(seat) {
  const listed = Array.isArray(seat?.actions) ? seat.actions : [];
  const out = [];
  for (const { id, key, label, where } of ACTIONS) {
    const action = listed.find((item) => item?.id === id);
    if (!action) continue;
    let to = null;
    let target = null;
    if (id === 'steer') {
      target = idOf(action.seatId ?? seat.id);
      if (!target || target !== seat.id) continue;
    } else if (id === 'proof') {
      target = idOf(action.taskId);
    } else {
      to = routeFor(id, action, seat);
      if (!to) continue;
      target = to;
    }
    const external = Boolean(to && !to.startsWith('#'));
    out.push({ id, key, label, where: external ? 'Deck' : where, to, target, external });
  }
  return out;
}

const seatName = (snapshot, id) => snapshot?.seats?.find?.((seat) => seat?.id === id)?.name || id;

// The activity word, and one plain line of what it is about, from the snapshot only.
export function activityWords(seat, snapshot) {
  const known = Object.hasOwn(ACTIVITY, seat?.activity ?? '');
  const word = known ? ACTIVITY[seat.activity] : 'Unknown';
  let about = '';
  if (seat?.activity === 'discussing' && Array.isArray(seat.discussing?.seats)) {
    const others = [...new Set(seat.discussing.seats)].filter((id) => id !== seat.id).map((id) => seatName(snapshot, id));
    if (others.length) about = `With ${listWords(others)}`;
  }
  if (!about && typeof seat?.group?.label === 'string' && seat.group.label.trim()) {
    const kind = { task: 'Task', pr: 'Pull request', thread: 'Thread' }[seat.group.kind];
    about = kind ? `${kind} · ${seat.group.label.trim()}` : seat.group.label.trim();
  }
  return { word, about, state: known ? seat.activity : 'unknown' };
}

function listWords(items) {
  if (items.length < 3) return items.join(' and ');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

export function formatAge(ms) {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return s < 5 ? 'just now' : `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} days ago`;
}

// How old a dated observation is now, or null when it has no usable time.
export function ageOf(at, now) {
  const time = typeof at === 'string' ? Date.parse(at) : NaN;
  if (!Number.isFinite(time) || time > now + SKEW_MS) return null;
  return Math.max(0, now - time);
}

const SOURCE = { board: 'Board', seat: 'Seat word', chat: 'Chat', room: 'Room', acp: 'ACP', inbox: 'Inbox', steer: 'Steer' };
export const sourceName = (key) => {
  const text = String(key ?? '').trim();
  if (!text) return 'Unknown source';
  return SOURCE[text.toLowerCase()] ?? text[0].toUpperCase() + text.slice(1);
};

// Up to three evidence rows with their source, words, age and a followable link (or none).
export function evidenceRows(seat, now) {
  const rows = Array.isArray(seat?.evidence) ? seat.evidence.filter((row) => row && typeof row === 'object').slice(0, 3) : [];
  return rows.map((row, index) => {
    const age = ageOf(row.at, now);
    return {
      key: JSON.stringify([index, row.source, row.text, row.at, row.href]),
      source: sourceName(row.source),
      text: typeof row.text === 'string' && row.text.trim() ? row.text.trim() : 'Unknown',
      age: age === null ? 'Time unknown' : formatAge(age),
      at: age === null ? null : row.at,
      href: safeHref(row.href),
    };
  });
}

// "Board 2 min ago · Seat word just now", or "Unknown". The snapshot's ages were measured when it
// was made, so the time since `generatedAt` is added; a snapshot with no usable time says Unknown.
export function freshnessLine(seat, snapshot, now) {
  const fresh = seat?.freshness && typeof seat.freshness === 'object' ? seat.freshness : {};
  const since = ageOf(snapshot?.generatedAt, now);
  if (since === null) return 'Unknown';
  const parts = Object.entries(fresh)
    .filter(([, age]) => Number.isSafeInteger(age) && age >= 0)
    .sort((a, b) => a[1] - b[1])
    .map(([source, age]) => `${sourceName(source)} ${formatAge(age + since)}`);
  return parts.length ? parts.join(' · ') : 'Unknown';
}

export function initials(name) {
  const words = String(name ?? '').trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [...words[0]][0] + [...words[1]][0] : [...(words[0] ?? '?')].slice(0, 2).join('');
  return letters.toUpperCase();
}

function luminance(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? '').trim());
  if (!m) return null;
  const channel = (i) => {
    const c = parseInt(m[1].slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

export function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  if (la === null || lb === null) return null;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

// The initials ink that reads best on the seat colour. With no usable colour the disc is the panel's.
export const DARK_INK = '#14121a';
export const LIGHT_INK = '#f4f1ea';
export function discColors(color) {
  if (luminance(color) === null) return { background: '#2a2733', ink: LIGHT_INK };
  const background = `#${String(color).trim().replace(/^#/, '')}`;
  // The room's inks first; a mid-tone colour where neither reaches 4.5:1 gets pure black or white.
  for (const ink of [DARK_INK, LIGHT_INK, '#000000', '#ffffff']) if (contrast(background, ink) >= 4.5) return { background, ink };
  return { background, ink: contrast(background, '#000000') >= contrast(background, '#ffffff') ? '#000000' : '#ffffff' };
}

// The proof chip's words, as proof-chip.js says them (not imported: that module starts a watcher).
export function chipText(proof) {
  if (!proof?.proven) return 'no proof';
  if (proof.kind === 'commit') return `proven: commit ${String(proof.evidence).slice(0, 7)}`;
  if (proof.kind === 'link') return 'proven: link';
  return `proven: ${proof.evidence}`;
}

// What the proof row says for exactly this task id. A title match is not a join; a task the list
// does not hold, or a list that did not answer, is Unknown.
export function proofWords(tasks, taskId) {
  if (!idOf(taskId)) return 'Unknown · no task is joined to this seat';
  if (!Array.isArray(tasks)) return 'Unknown · the proof list did not answer';
  const matches = tasks.filter((task) => task?.id === taskId);
  return matches.length === 1 ? chipText(matches[0]) : 'Unknown · no done task with this id';
}

// One note in plain words, as the queue reports it.
export function noteWords(note, name, away = false) {
  switch (note?.state) {
    case 'picked-up': {
      const at = Date.parse(note.pickedUpAt);
      const time = Number.isFinite(at)
        ? ` ${new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: HOUSE_TZ }).format(at)} PT` : '';
      return { icon: '✓', words: `Picked up${time}${note.stepId ? ` · ${note.stepId}` : ''}` };
    }
    case 'withdrawn': return { icon: '⊘', words: 'Withdrawn' };
    case 'failed': return { icon: '!', words: `Not sent · ${note.failureReason || 'The room could not hand it over.'}` };
    default: return { icon: '◷', words: away ? `In the queue until ${name} is back · not seen yet` : `Waiting for ${name}` };
  }
}

// The composer's hint, as the agent-card composer says it. `away` when the room cannot tell the
// seat's state.
export function noteHint(name, away) {
  return `${away
    ? `The room cannot tell the state of ${name} right now. The note waits in the queue until ${name} is back; nothing shows it was seen.`
    : `${name} reads it on its next step. Nothing wakes ${name} now.`} To withdraw or retry a note, use the Steer desk.`;
}

// The queue's own rules: a view without them is not one the composer can write against.
export function steerRules(view) {
  if (!Array.isArray(view?.seats) || typeof view.banner !== 'string' || !view.banner.trim()) return null;
  if (!Number.isSafeInteger(view.max) || view.max <= 0) return null;
  return { banner: view.banner, max: view.max };
}

// Every note the queue view holds for this seat, oldest first.
export function seatNotes(view, seatId) {
  const seat = Array.isArray(view?.seats) ? view.seats.find((item) => item?.id === seatId) : null;
  return Array.isArray(seat?.notes) ? seat.notes.filter((note) => note && typeof note.id === 'string') : [];
}

// The queue takes one line; line breaks and control characters become spaces.
export const noteLine = (draft) => String(draft ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();

function timeoutSignal(ms, outer) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), ms);
  const stop = () => controller.abort(outer?.reason);
  if (outer) {
    if (outer.aborted) stop();
    else outer.addEventListener('abort', stop, { once: true });
  }
  return { signal: controller.signal, done: () => { clearTimeout(timer); outer?.removeEventListener?.('abort', stop); } };
}

// One write to the steer queue. 'sent' only with the room's own note back; 'failed' only when the
// room answered with a refusal. A request that timed out or broke may still have landed, so it is
// 'unsure', never 'sent' or 'failed'. It is never cancelled: a note may already be saved.
export async function steerWrite(seatId, text, fetcher, ms = NOTE_TIMEOUT_MS) {
  const { signal, done } = timeoutSignal(ms);
  let response;
  let data = null;
  try {
    response = await fetcher(`/api/steer/${encodeURIComponent(seatId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ text }),
      signal,
    });
    data = await response.json().catch(() => null);
  } catch {
    return { outcome: 'unsure' };
  } finally {
    done();
  }
  if (!response.ok) {
    // A 5xx after the queue saved could still have landed; only a 4xx is a clear refusal.
    if (response.status >= 500) return { outcome: 'unsure', reason: String(data?.error || `The room answered ${response.status}.`) };
    return { outcome: 'failed', reason: String(data?.error || `The room answered ${response.status}.`) };
  }
  if (!data?.note?.id) return { outcome: 'unsure' };
  return { outcome: 'sent', note: data.note };
}

// A GET that gives parsed JSON or null, bounded through the body. `outer` cancels it.
export async function readJson(path, fetcher, outer, ms = READ_TIMEOUT_MS) {
  const { signal, done } = timeoutSignal(ms, outer);
  try {
    const response = await fetcher(path, { headers: { accept: 'application/json' }, signal });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  } finally {
    done();
  }
}
