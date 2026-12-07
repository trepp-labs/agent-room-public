// Search everything in the Cmd/Ctrl+K palette: typed groups for messages, decisions, inbox rows,
// Slate lines, Shelf rows and seats (GET /api/search?with=everything, src/search/). A leading
// `slate:`, `inbox:`, `shelf:`, `seat:` or `msg:` keeps one type (src/search/filters.js).
// Every word that came from the room is written with textContent, never innerHTML.

export const TYPE_LABELS = Object.freeze({
  message: 'Message', decision: 'Decision', inbox: 'Inbox', slate: 'Slate', shelf: 'Shelf', seat: 'Seat',
});
export const GROUP_LABELS = Object.freeze({
  message: 'Messages', decision: 'Decisions', inbox: 'Inbox', slate: 'Slate', shelf: 'Shelf', seat: 'Seats',
});
const ORDER = ['message', 'decision', 'inbox', 'slate', 'shelf', 'seat'];
const UNAVAILABLE = { seats: 'seats', messages: 'messages', inbox: 'inbox', decisions: 'decisions', slate: 'Slate', shelf: 'Shelf' };

// Only room routes, the room's own pages and a Shelf row's local page can open. Anything else is dropped.
export function safeLink(link) {
  if (typeof link !== 'string') return null;
  if (/^#\/[\w%.\-/]*$/.test(link)) return { kind: 'hash', href: link };
  if (/^\/[a-z][\w-]*$/.test(link)) return { kind: 'path', href: link };
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?(\/[^\s"'<>\\]*)?$/.test(link)) return { kind: 'local', href: link };
  return null;
}

// Rows grouped by type in rank order. A seat the palette already lists as a bot is not listed twice.
export function everythingGroups(everything, shownTargets = new Set()) {
  const rows = Array.isArray(everything?.results) ? everything.results : [];
  const groups = new Map();
  for (const row of rows) {
    if (!row || !TYPE_LABELS[row.type] || !safeLink(row.link)) continue;
    if (row.type === 'seat' && shownTargets.has(row.link)) continue;
    if (!groups.has(row.type)) groups.set(row.type, []);
    groups.get(row.type).push(row);
  }
  return ORDER.filter((type) => groups.has(type))
    .map((type) => ({ type, label: GROUP_LABELS[type], rows: groups.get(type) }));
}

export function groupHeader(doc, group) {
  const li = doc.createElement('li');
  li.className = 'palette-group';
  li.setAttribute('role', 'presentation');
  li.textContent = group.label;
  return li;
}

export function resultRow(doc, row) {
  const li = doc.createElement('li');
  li.setAttribute('role', 'option');
  li.dataset.type = row.type;
  const tag = doc.createElement('span');
  tag.className = 'palette-type';
  tag.textContent = TYPE_LABELS[row.type] ?? 'Result';
  const text = doc.createElement('span');
  text.className = 'palette-text';
  const title = doc.createElement('b');
  title.textContent = String(row.title ?? '');
  const snippet = doc.createElement('small');
  snippet.textContent = String(row.snippet ?? '');
  text.append(title, snippet);
  li.append(tag, text);
  if (safeLink(row.link)?.kind === 'local') {
    const where = doc.createElement('span');
    where.className = 'palette-out';
    where.textContent = 'Page ↗';
    li.append(where);
  }
  return li;
}

// Open a row: room routes in place, room pages by path, a Shelf page in a new tab.
export function openLink(link, win = window) {
  const safe = safeLink(link);
  if (!safe) return false;
  if (safe.kind === 'hash') win.location.hash = safe.href;
  else if (safe.kind === 'path') win.location.assign(safe.href);
  else win.open(safe.href, '_blank', 'noopener,noreferrer');
  return true;
}

export function unavailableNote(everything) {
  const names = (Array.isArray(everything?.unavailable) ? everything.unavailable : [])
    .map((name) => UNAVAILABLE[name]).filter(Boolean);
  return names.length ? ` · could not read ${names.join(', ')}` : '';
}

// A `slate:`-style filter is named in the status line, so the narrowed list is not a surprise.
export function filterNote(everything) {
  const type = everything?.filter;
  return typeof type === 'string' && Object.hasOwn(GROUP_LABELS, type) ? ` · ${GROUP_LABELS[type]} only` : '';
}
