// The retro's logic, kept free of the page so tests can run it in Node: the house clock, when the
// gathering may open on its own, who counts as idle long enough to pick up a prop, and the plain
// text that "Copy summary" puts on the clipboard. Nothing here fetches, posts or animates.

export const HOUSE_TZ = 'America/Los_Angeles';
export const DAY_STARTS_AT = 6;
export const EVENING_FROM = 17;
export const IDLE_MS = 10 * 60_000;
const EVENING_NAMES = new Set(['evening', 'night', 'last-light']);

export function pacificClock(now, timeZone = HOUSE_TZ) {
  const bag = {};
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  for (const { type, value } of format.formatToParts(new Date(now))) bag[type] = Number(value);
  return { year: bag.year, month: bag.month, day: bag.day, hour: bag.hour === 24 ? 0 : bag.hour, minute: bag.minute };
}

// The house day runs 06:00 to 06:00 Pacific; its key is the date it started on.
export function houseDayKey(now, timeZone = HOUSE_TZ) {
  const p = pacificClock(now, timeZone);
  let civil = Date.UTC(p.year, p.month - 1, p.day);
  if (p.hour < DAY_STARTS_AT) civil -= 86_400_000;
  return new Date(civil).toISOString().slice(0, 10);
}

export function isEveningHour(now, timeZone = HOUSE_TZ) {
  const { hour } = pacificClock(now, timeZone);
  return hour >= EVENING_FROM || hour < DAY_STARTS_AT;
}

// W1-ROOMS names the room's time of day. Accept a string or { to | time | phase | room }.
export function eveningFromRoomTime(detail) {
  const name = typeof detail === 'string' ? detail : detail?.to ?? detail?.time ?? detail?.phase ?? detail?.room;
  if (typeof name !== 'string') return null;
  return EVENING_NAMES.has(name.toLowerCase());
}

// Someone is using a control: focus sits on something other than the page itself.
export function focusInUse(doc) {
  const active = doc?.activeElement;
  if (!active || active === doc.body || active === doc.documentElement) return false;
  if (active.id === 'main') return false;
  return true;
}

// Another dialog, sheet or the entrance is up: a native dialog or anything marked aria-modal that
// is actually showing. The gathering waits rather than stacking on top of it.
export function otherModalOpen(doc, mine = []) {
  for (const el of doc.querySelectorAll('dialog[open], [aria-modal="true"]')) {
    if (mine.includes(el)) continue;
    if (typeof el.checkVisibility === 'function' ? el.checkVisibility() : !el.hidden) return true;
  }
  return false;
}

/**
 * Whether the gathering may open by itself now. It never interrupts work, never opens in a hidden
 * tab or over another dialog or a control in use, opens at most once per house day, and only when
 * someone has recorded work today.
 */
export function mayAutoOpen({ mode, hidden, evening, shownOn, today, contributors, open, busy = false }) {
  return mode === 'place' && !hidden && evening === true && typeof today === 'string' && shownOn !== today &&
    contributors > 0 && !open && !busy;
}

// Seats the room has watched stay idle, from fresh scene readings only. A reading counts when it
// is a new server snapshot (snapshot.seq changed) with no read error. Continuity breaks on a read
// failure, a gap longer than maxGapMs between readings, a hidden tab, or a seat leaving the
// snapshot; any non-idle reading resets that seat. Evidence timestamps are not trusted to
// backdate: the room must itself watch ten idle minutes.
export function createIdleTracker({ minMs = IDLE_MS, maxGapMs = 60_000 } = {}) {
  const since = new Map();
  let lastSeq = null;
  let lastAt = null;
  const reset = () => { since.clear(); lastSeq = null; lastAt = null; };
  return {
    // Returns true when the reading was taken as fresh evidence.
    observe({ snapshot, error } = {}, now) {
      if (error || !snapshot || !Array.isArray(snapshot.seats)) { reset(); return false; }
      // Time unwatched expires first, even when the reading is a replay of the last one.
      if (lastAt !== null && now - lastAt > maxGapMs) { since.clear(); lastAt = null; }
      if (snapshot.seq === lastSeq) return false;
      lastSeq = snapshot.seq;
      lastAt = now;
      const seen = new Set();
      for (const seat of snapshot.seats) {
        if (typeof seat?.id !== 'string') continue;
        seen.add(seat.id);
        if (seat.activity !== 'idle') since.delete(seat.id);
        else if (!since.has(seat.id)) since.set(seat.id, now);
      }
      for (const id of [...since.keys()]) if (!seen.has(id)) since.delete(id);
      return true;
    },
    // The tab went hidden or the room left place mode: nothing was watched in between.
    interrupt: reset,
    isIdle(id) { return since.has(id); },
    idleFor(id, now) { return since.has(id) ? now - since.get(id) : 0; },
    spell(id) { return since.get(id) ?? null; },
    // The one seat that may pick up a prop: idle the longest, past the threshold. Ties by id.
    pick(now, allowed = () => true) {
      if (lastAt === null || now - lastAt > maxGapMs) return null; // no fresh reading to stand on
      let best = null;
      for (const [id, at] of since) {
        if (now - at < minMs || !allowed(id)) continue;
        if (!best || at < best.at || (at === best.at && id < best.id)) best = { id, at };
      }
      return best ? { id: best.id, since: best.at } : null;
    },
  };
}

// Seats with recorded contributions today: the server's count, plus moments the room recorded.
export function contributorsOf(retro, moments = []) {
  const ids = new Set();
  for (const seat of Array.isArray(retro?.seats) ? retro.seats : []) if (seat?.contributed) ids.add(seat.id);
  for (const moment of moments) for (const seat of moment.seats ?? []) ids.add(seat);
  return ids;
}

const MOMENT_ID = /^[\w:.#-]{1,160}$/;
const SEAT_ID = /^[a-z][a-z0-9-]{0,31}$/;
export const MOMENT_CAP = 20;
// Moment links: a room hash route, a room page path (/slate), or a canonical GitHub pull or commit
// page. Nothing else, and never a query string.
export function safeHref(value) {
  if (typeof value !== 'string') return null;
  if (/^#\/[\w/-]{0,200}$/.test(value)) return value;
  if (/^\/[a-z][\w/-]{0,100}$/.test(value)) return value;
  const m = /^https:\/\/github\.com\/([A-Za-z0-9][\w.-]{0,99})\/([\w.-]{1,100})\/(pull\/\d{1,10}|commit\/[0-9a-f]{7,40})$/i.exec(value);
  if (!m || m[2] === '.' || m[2] === '..') return null;
  return `https://github.com/${m[1]}/${m[2]}/${m[3].toLowerCase()}`;
}

// SCENE events carry a kind and a status, not prose. Each kind reads as one plain line.
const KIND_TEXT = {
  merge: 'Pull request merged',
  check_failed: 'Check failed',
  pr_stalled: 'Pull request stalled',
  correction: 'Correction landed on the slate',
  slip_receipt: 'Toy slip receipt',
  hearth_pass: 'Hearth paper stopped',
  dot_stopped: 'Dot stopped',
  ask_opened: 'Ask opened',
  ask_answered: 'Ask answered',
  run_failed: 'Run failed',
};

// The status each kind has when nothing more needs saying. Any other status is shown, so an
// unconfirmed check or an ask since answered never reads as a plain failure or an open ask.
const KIND_STATUS = {
  merge: 'merged', check_failed: 'failed', pr_stalled: 'stalled', correction: 'landed', hearth_pass: 'stopped',
  dot_stopped: 'stopped', ask_opened: 'open', ask_answered: 'answered', run_failed: 'failed',
};
const STATUS_TEXT = { unconfirmed: 'unconfirmed', fixed: 'since fixed', answered: 'since answered' };

function momentText(raw) {
  if (typeof raw.text === 'string' && raw.text.trim()) return raw.text;
  if (typeof raw.title === 'string' && raw.title.trim()) return raw.title;
  const base = KIND_TEXT[raw.kind];
  if (!base) return '';
  const status = typeof raw.status === 'string' ? raw.status.trim().slice(0, 40) : '';
  if (raw.kind === 'slip_receipt') return status ? `${base}: ${status}` : base;
  if (!status || status === KIND_STATUS[raw.kind]) return base;
  return `${base} (${STATUS_TEXT[status] ?? status})`;
}

// SCENE's Board-derived moments (merges, checks, stalls, Board runs) exist only when the Board was
// read. Without it a short list would look complete: the moments are Unknown instead.
export function sceneMomentsReadable(snapshot) {
  return Array.isArray(snapshot?.events) && ['ok', 'stale'].includes(snapshot?.sources?.board?.state);
}

// Today's moments: SCENE events (also the banners' record) and any banner:moment, merged by stable
// id and kept to the house day. A receipt with only a Pacific date counts when that date is the
// house day's. Returns every match, oldest first; the card shows the newest MOMENT_CAP and the total.
export function normalizeMoments(list, { start, end, now = Infinity, date = null } = {}) {
  const out = new Map();
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== 'object') continue;
    const id = typeof raw.id === 'string' && MOMENT_ID.test(raw.id) ? raw.id : null;
    const text = momentText(raw);
    if (!id || !text.trim()) continue;
    let at = Date.parse(raw.at);
    if (raw.at == null && typeof raw.day === 'string' && date && raw.day === date && Number.isFinite(start)) at = start;
    if (!Number.isFinite(at) || at > now) continue;
    if (!Number.isFinite(start) || !Number.isFinite(end) || at < start || at >= end) continue;
    const seats = [raw.seat, ...(Array.isArray(raw.seats) ? raw.seats : [])].filter((s) => typeof s === 'string' && SEAT_ID.test(s));
    const href = safeHref(raw.link ?? raw.href);
    // A pull request moment names its number, so a day of merges is not one line repeated.
    const pull = /\/([\w.-]+)\/pull\/(\d+)$/.exec(href ?? '');
    const named = pull && text.startsWith('Pull request ') ? text.replace('Pull request ', `Pull request ${pull[1]}#${pull[2]} `) : text;
    out.set(id, { id, kind: typeof raw.kind === 'string' ? raw.kind.slice(0, 40) : 'moment', at,
      text: named.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 140),
      seats: [...new Set(seats)], href });
  }
  return [...out.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
}

export function nameOf(retro, id) {
  if (!id) return 'Unknown';
  return retro?.seats?.find((seat) => seat.id === id)?.name ?? id;
}

export function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

// One line per seat that did something today, from what the server could read. An unreadable
// source is left out rather than shown as zero.
export function didLine(seat) {
  const parts = [];
  if (seat.assignedFinished) parts.push(`${seat.assignedFinished} finished as assignee`);
  if (seat.posts) parts.push(`${plural(seat.posts, 'post')} in ${plural(seat.threads, 'thread')}`);
  if (seat.steerPickups) parts.push(`${plural(seat.steerPickups, 'recorded steer pickup')}`);
  if (seat.word) parts.push(`last recorded word: ${seat.word.text ? `${seat.word.text} (${seat.word.state})` : seat.word.state}`);
  return parts.join(', ') || 'Unknown';
}

export function dayLabel(retro) {
  const at = Date.parse(`${retro?.date}T12:00:00Z`);
  if (!Number.isFinite(at)) return 'Today';
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(at));
}

const SOURCE_NAMES = { tasks: 'coordinator tasks', cards: 'decision cards', threads: 'threads', steer: 'steer desk', words: 'seat words', moments: 'moments' };
export function unknownSources(retro, extra = {}) {
  return Object.entries({ ...(retro?.sources ?? {}), ...extra }).filter(([, state]) => state !== 'ok').map(([key]) => SOURCE_NAMES[key] ?? key);
}

export const countText = (n) => (Number.isInteger(n) ? String(n) : 'Unknown');

function holdsMeta(item) {
  if (item.holds === null) return ['Held tasks: Unknown'];
  if (!item.holds?.length) return [];
  const more = (item.holdsCount ?? item.holds.length) - item.holds.length;
  return [`Holds ${item.holds.join(', ')}${more > 0 ? ` and ${more} more` : ''}`];
}

// The sections the card and the clipboard share, in order. items: null means Unknown.
export function sections(retro, moments) {
  const who = (id) => nameOf(retro, id);
  const out = [
    { key: 'finished', title: 'Finished', count: retro.finishedCount, items: retro.finished?.map((item) => ({
      text: item.title, meta: [`Assigned to ${who(item.seat)}`, item.proof ? `Reported proof: ${item.proof.text}` : 'No proof attached'], href: item.href })) ?? null },
    { key: 'waiting', title: 'Waiting on Warren', count: retro.waitingCount, items: retro.waiting?.map((item) => ({
      text: item.text, meta: [`From ${who(item.seat)}`, ...holdsMeta(item)], href: null })) ?? null },
    { key: 'blocked', title: 'Blocked', count: retro.blockedCount, items: retro.blocked?.map((item) => ({
      text: item.text ? `${item.title}: ${item.text}` : item.title, meta: [who(item.seat), ...holdsMeta(item)], href: null })) ?? null },
    { key: 'open', title: 'Still open', count: retro.openCount, items: retro.open?.slice(0, 5).map((item) => ({
      text: item.title, meta: [who(item.seat), item.status], href: null })) ?? null },
  ];
  if (retro.failedCount !== 0) {
    out.push({ key: 'failed', title: 'Failed today', count: retro.failedCount, items: retro.failed?.map((item) => ({
      text: item.title, meta: [who(item.seat)], href: null })) ?? null });
  }
  // Who did what draws on four sources. With all of them unreadable it is Unknown; with some, the
  // list stands but says which part is missing, and an empty list never reads as "none".
  const crew = retro.seats.filter((seat) => seat.contributed);
  const crewSources = ['tasks', 'threads', 'steer', 'words'];
  const missing = crewSources.filter((key) => retro.sources?.[key] !== 'ok');
  const crewKnown = missing.length < crewSources.length && (crew.length > 0 || missing.length === 0);
  out.push({ key: 'crew', title: 'Who did what', count: crewKnown ? crew.length : null,
    items: crewKnown ? crew.map((seat) => ({ text: seat.name, meta: [didLine(seat)], href: null })) : null,
    note: crewKnown && missing.length ? `Partial: ${missing.map((key) => SOURCE_NAMES[key] ?? key).join(', ')} could not be read.` : null });
  out.push({ key: 'moments', title: 'Moments', count: moments === null ? null : moments.length,
    items: moments === null ? null : moments.slice(-MOMENT_CAP).map((m) => ({
      text: m.text, meta: m.seats.length ? [m.seats.map(who).join(', ')] : [], href: m.href })) });
  return out;
}

// The plain text that goes on the clipboard: the same sections as the card, nothing else.
export function summaryText(retro, moments = null) {
  const lines = [`Retro, ${dayLabel(retro)} (house day from 6:00 AM Pacific)`];
  for (const { title, count, items, note } of sections(retro, moments)) {
    lines.push('', `${title} (${countText(count)})`);
    if (note) lines.push(`- ${note}`);
    if (items === null) lines.push('- Unknown: could not be read');
    else if (!items.length) lines.push('- None recorded');
    for (const item of items ?? []) lines.push(`- ${[item.text, ...item.meta, item.href].filter(Boolean).join(' · ')}`);
    const hidden = (count ?? 0) - (items?.length ?? 0);
    if (items !== null && hidden > 0) lines.push(`- ${hidden} more not shown`);
  }
  const unknown = unknownSources(retro, { moments: moments === null ? 'unknown' : 'ok' });
  if (unknown.length) lines.push('', `Unknown: ${unknown.join(', ')} could not be read.`);
  return lines.join('\n');
}
