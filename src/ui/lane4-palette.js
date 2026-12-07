// Cmd/Ctrl+K searches the room. A leading > matches local actions.
import { formatAge, setWidgetState } from './widget-state.js';
import { canDispatchShortcut } from './keys.js';
import { matchActions, readActions } from './wave/work/actions.js';
import { workOverlayOpen } from './wave/work/keys.js';
import { requestRoomNavigation } from './wave/work/navigate.js';
import {
  everythingGroups, filterNote, groupHeader, openLink, resultRow, safeLink, unavailableNote,
} from './search-everything.js';

const LABELS = { bot: 'Bot', thread: 'Thread', ask: 'Ask', pr: 'Stuck PR' };
const ACTION_LIMIT = 16;
const isCommand = (query) => query.trimStart().startsWith('>');

const dialog = document.createElement('dialog');
dialog.className = 'palette';
dialog.setAttribute('aria-label', 'Command palette');
dialog.innerHTML = `
  <div class="palette-box">
    <input class="palette-input" type="text" role="combobox" autocomplete="off" spellcheck="false" maxlength="200"
      aria-label="Search the room. Start with > for actions, or slate:, inbox:, shelf:, seat: or msg: to search one kind"
      aria-autocomplete="list" aria-expanded="false"
      aria-controls="palette-list" placeholder="Search the room or type > for actions">
    <ul class="palette-list" id="palette-list" role="listbox" aria-label="Results"></ul>
    <p class="palette-board" role="status" aria-live="polite" data-widget-status></p>
    <p class="palette-keys" aria-hidden="true">
      <kbd>↑</kbd><kbd>↓</kbd> move · <kbd>Enter</kbd> open · <kbd>Shift</kbd>+<kbd>Enter</kbd> Board /now · <kbd>Esc</kbd> close
    </p>
  </div>`;
document.body.append(dialog);

const input = dialog.querySelector('.palette-input');
const list = dialog.querySelector('.palette-list');
const boardLine = dialog.querySelector('.palette-board');
const box = dialog.querySelector('.palette-box');
let results = [];
let active = 0;
let seq = 0;
let timer = 0;
let expiryTimer;
let statusTimer;
let lastActionStatus = 0;
let returnFocus = null;
let shown = null; // the query the visible results belong to
let composing = false;
let catalog;

// Moves are requests on room:navigate, made while the palette is still open. It closes only once the
// move is handled; an unhandled move leaves it open with a note rather than swallowing the Enter.
function move(to, after) {
  if (to !== null && !requestRoomNavigation(window, to, 'palette')) {
    clearTimeout(statusTimer);
    setWidgetState(box, { state: 'empty', message: "Can't move there: room navigation isn't available." });
    return;
  }
  const opener = returnFocus;
  close(false);
  try { after?.(to !== null); } finally { restoreFocus(opener); }
}

function go(item, alt = false) {
  if (!dialog.open || composing || shown !== input.value || !results.includes(item)) return;
  if (item.type === 'action') {
    if (item.to) {
      move(item.to(returnFocus), item.after);
      return;
    }
    const opener = returnFocus;
    close(false);
    try { item.run(); } finally { restoreFocus(opener); }
    return;
  }
  const link = alt ? item.links?.[0] : null;
  let target = null;
  if (item.everything) target = item.link;
  else if (!link && !item.external) target = item.target;
  const route = safeLink(target);
  if (route?.kind === 'hash') {
    move(route.href);
    return;
  }
  close();
  if (item.everything) openLink(item.link);
  else if (link) window.open(link.url, '_blank', 'noopener,noreferrer');
  else if (item.external) window.open(item.target, '_blank', 'noopener,noreferrer');
}

function select(index) {
  if (!results.length) {
    input.removeAttribute('aria-activedescendant');
    return;
  }
  active = (index + results.length) % results.length;
  // Group headers sit between rows, so only option rows count.
  const options = [...list.querySelectorAll('li[role="option"]')];
  for (const [i, li] of options.entries()) li.setAttribute('aria-selected', String(i === active));
  input.setAttribute('aria-activedescendant', `palette-opt-${active}`);
  options[active]?.scrollIntoView({ block: 'nearest' });
}

function renderRows(actions, jumps = [], everything, preserve = false, empty = 'Nothing matches.') {
  const previous = preserve && results[active];
  results = [...actions, ...jumps];
  const rows = results.map((item, i) => {
    const li = document.createElement('li');
    li.id = `palette-opt-${i}`;
    li.setAttribute('role', 'option');
    li.dataset.type = item.type;
    if (item.type !== 'action') {
      const tag = document.createElement('span');
      tag.className = 'palette-type';
      tag.textContent = LABELS[item.type] ?? item.type;
      li.append(tag);
    }
    const text = document.createElement('span');
    text.className = 'palette-text';
    const title = document.createElement('b');
    title.textContent = item.title;
    const detail = document.createElement('small');
    detail.textContent = item.detail;
    text.append(title);
    if (item.detail) text.append(detail);
    li.append(text);
    if (item.external) {
      const where = document.createElement('span');
      where.className = 'palette-out';
      where.textContent = item.type === 'ask' ? 'Deck ↗' : 'GitHub ↗';
      li.append(where);
    }
    li.onmousemove = () => { if (active !== i) select(i); };
    li.onclick = () => go(item);
    return li;
  });
  if (actions.length) rows.unshift(groupHeader(document, { label: 'Actions' }));
  // Search everything: typed groups after the jump rows, each row opening its own page.
  const shownTargets = new Set(jumps.map((item) => item.target));
  for (const group of everythingGroups(everything, shownTargets)) {
    rows.push(groupHeader(document, group));
    for (const row of group.rows) {
      const i = results.length;
      const item = { ...row, everything: true };
      results.push(item);
      const li = resultRow(document, row);
      li.id = `palette-opt-${i}`;
      li.onmousemove = () => { if (active !== i) select(i); };
      li.onclick = () => go(item);
      rows.push(li);
    }
  }
  if (!results.length) {
    const li = document.createElement('li');
    li.className = 'palette-empty';
    li.setAttribute('role', 'presentation');
    li.textContent = empty;
    rows.push(li);
  }
  list.replaceChildren(...rows);
  select(Math.max(0, results.indexOf(previous)));
}

function render(data, query, mine) {
  clearTimeout(expiryTimer);
  const remaining = data.board?.expiresAt - Date.now();
  const boardLive = data.board?.ok && remaining > 0;
  if (boardLive) expiryTimer = setTimeout(() => {
    if (current(query, mine)) render(data, query, mine);
  }, remaining);
  // A type filter (`slate: heron`) shows only that type, so the jump rows step aside.
  const jumps = data.everything?.filter ? []
    : (data.results ?? []).filter(({ type }) => boardLive || type === 'bot' || type === 'thread');
  renderRows(query === '' ? catalog.primary : [], jumps, data.everything, shown === query);
  shown = query;
  const board = data.board;
  const count = `${results.length} ${results.length === 1 ? 'result' : 'results'}`;
  const updated = Date.parse(board?.updatedAt);
  const counted = `${count}${filterNote(data.everything)}${unavailableNote(data.everything)}`;
  const message = data.roomError ? 'Room search failed: is the room server running?'
    : !board ? counted : boardLive
      ? `${counted} · Board live · updated ${formatAge(Date.now() - updated)}`
      : `${counted} · Board status unknown`;
  const state = data.roomError || (board && !boardLive) ? 'error' : results.length ? 'ok' : 'empty';
  setWidgetState(box, { state, message });
  boardLine.dataset.state = boardLive ? 'ok' : 'down';
}

function renderCommands(query) {
  if (!isCommand(shown ?? '')) {
    catalog = readActions(document);
    setWidgetState(box, { state: 'ok', message: '' });
    boardLine.dataset.state = 'ok';
  }
  const matches = matchActions([...catalog.primary, ...catalog.targets], query);
  renderRows(matches.slice(0, ACTION_LIMIT), [], undefined, false, 'No actions match.');
  shown = query;
  const count = matches.length;
  const message = count > ACTION_LIMIT ? `Showing ${ACTION_LIMIT} of ${count} actions.`
    : count === 1 ? '1 action.' : count ? `${count} actions.` : 'No actions match.';
  statusTimer = setTimeout(() => {
    if (boardLine.textContent === message) return;
    setWidgetState(box, { state: count ? 'ok' : 'empty', message });
    lastActionStatus = Date.now();
  }, Math.max(180, lastActionStatus + 1500 - Date.now()));
}

function current(query, mine) {
  return dialog.open && !composing && seq === mine && input.value === query;
}

async function load() {
  const query = input.value;
  if (!dialog.open || composing || isCommand(query)) return;
  const mine = ++seq;
  try {
    const res = await fetch(`/api/search?view=palette&with=everything&q=${encodeURIComponent(query)}`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (current(query, mine)) render(data, query, mine);
  } catch {
    if (current(query, mine)) render({ results: [], roomError: true }, query, mine);
  }
}

export function open() {
  if (workOverlayOpen(document) || document.documentElement.classList.contains('tableau-open')) return;
  returnFocus = document.activeElement;
  input.value = '';
  dialog.showModal();
  input.setAttribute('aria-expanded', 'true');
  input.focus();
  updateQuery(true);
}

function invalidate() {
  ++seq;
  clearTimeout(timer);
  clearTimeout(expiryTimer);
  clearTimeout(statusTimer);
}

function resetDialog() {
  invalidate();
  composing = false;
  shown = null;
  results = [];
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
  const opener = returnFocus;
  returnFocus = null;
  return opener;
}

function restoreFocus(opener) {
  if (opener?.isConnected && document.activeElement === document.body) opener.focus();
}

function close(restore = true) {
  if (!dialog.open) return;
  const opener = resetDialog();
  dialog.close();
  if (restore) restoreFocus(opener);
}

dialog.addEventListener('close', () => {
  if (!dialog.open && input.getAttribute('aria-expanded') === 'true') restoreFocus(resetDialog());
});
dialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  if (!composing) close();
});
// Click on the backdrop closes; clicks inside the box land on its children.
dialog.addEventListener('click', (event) => { if (event.target === dialog) close(); });

function updateQuery(immediate = false) {
  invalidate();
  const query = input.value;
  if (isCommand(query)) {
    renderCommands(query);
    return;
  }
  shown = null;
  results = [];
  list.replaceChildren();
  select(0);
  if (query === '') {
    catalog = readActions(document);
    renderRows(catalog.primary);
    shown = query;
  }
  setWidgetState(box, { state: 'loading', message: 'Loading…' });
  if (immediate) void load();
  else timer = setTimeout(load, 80);
}

input.addEventListener('compositionstart', () => {
  composing = true;
  invalidate();
});
input.addEventListener('compositionend', () => {
  composing = false;
  if (dialog.open) updateQuery();
});
input.addEventListener('input', (event) => {
  if (dialog.open && !composing && !event.isComposing) updateQuery();
});

input.addEventListener('keydown', (event) => {
  if (composing || !canDispatchShortcut(event, { allowTyping: true })) return;
  if (event.code === 'ArrowDown') { event.preventDefault(); select(active + 1); }
  else if (event.code === 'ArrowUp') { event.preventDefault(); select(active - 1); }
  else if (event.code === 'Home' && results.length) { event.preventDefault(); select(0); }
  else if (event.code === 'End' && results.length) { event.preventDefault(); select(results.length - 1); }
  else if (event.code === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  else if (event.code === 'Enter' || event.code === 'NumpadEnter') {
    event.preventDefault();
    const alt = event.shiftKey;
    const query = input.value;
    if (shown === query) {
      if (results[active]) go(results[active], alt);
    } else if (!isCommand(query)) {
      clearTimeout(timer);
      const ready = load();
      const mine = seq;
      // An edit of any kind cancels this Enter intent, even if the user types the same query again.
      void ready.then(() => {
        if (current(query, mine) && results[active]) go(results[active], alt);
      });
    }
  }
});

export function toggle() {
  if (dialog.open) close();
  else open();
}
