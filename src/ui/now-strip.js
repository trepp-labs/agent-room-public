import { setWidgetState, statusLine } from './widget-state.js';
import { registerPoll } from './poll-loop.js';
import { refreshSeatGlance } from './seat-glance.js';
import { startRoster } from './roster.js';
import { clockLabel } from './house-hours.js';
import { startInboxCount } from './inbox-count.js';

export const isCurrentInbox = (hash) => hash === '#/inbox';

export function nowStripText(board, inbox) {
  let status = '';
  if (board === undefined) status = 'Checking Board…';
  else if (board === null) status = 'Board unreachable';
  else if (board.stuck == null) status = 'Board blockers unknown';
  else if (board.needsYou == null) status = 'Approval count unknown';
  else if (inbox === null) status = 'Checking inbox…';
  else if (board.needsYou === 0 && board.stuck === 0 && inbox === 0) status = 'All clear';

  return {
    status,
    needs: board?.needsYou == null ? 'Needs you: unknown' : `${board.needsYou} need you`,
    stuck: board?.stuck == null ? 'Stuck: unknown' : `${board.stuck} stuck`,
    inbox: inbox === null ? 'Room inbox' : `${inbox} in inbox`,
  };
}

export function nowStripView(snapshot, inbox, now = Date.now()) {
  const expired = snapshot?.expiresAt != null && snapshot.expiresAt <= now;
  const stale = snapshot?.stale || (expired && Number.isFinite(Date.parse(snapshot.updatedAt))) ||
    snapshot?.board?.staleSources?.length > 0;
  const board = expired ? {} : snapshot?.board;
  const labels = nowStripText(board, inbox);
  let state = 'ok';
  if (snapshot?.unreachable) {
    state = 'unknown';
    labels.status = `${snapshot.unreachable} not reachable`;
  } else if (stale) {
    state = 'stale';
    labels.status = 'Board data is out of date';
  } else if (board === null || (board && (board.stuck == null || board.needsYou == null))) {
    state = 'unknown';
  } else if (board === undefined || inbox === null) {
    state = 'loading';
  }
  const checkedAt = state === 'unknown' && (!expired || snapshot.unreachable) ? snapshot?.checkedAt : undefined;
  return { state, labels, checkedAt, stuck: board?.stuck > 0 };
}

export function startNowStrip(api) {
  startRoster(document);
  const strip = document.getElementById('now-strip');
  const parts = Object.fromEntries([...strip.querySelectorAll('[data-now-part]:not([data-widget-status])')]
    .map((part) => [part.dataset.nowPart, part]));
  let snapshot;
  let inbox = null;
  let expiryTimer;
  let boardRead;
  const status = statusLine(strip);
  const statusGroup = document.createElement('span');
  statusGroup.className = 'widget-status';
  const checkedTime = document.createElement('time');
  checkedTime.className = 'now-checked';
  checkedTime.setAttribute('aria-live', 'off');
  strip.insertBefore(statusGroup, status);
  statusGroup.append(status, checkedTime);
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'now-retry';
  retry.textContent = 'Retry';
  retry.setAttribute('aria-label', 'Retry Board and Deck check');
  retry.onclick = refreshBoard;
  strip.append(retry);

  // On the inbox itself this link is the current page: say so, and take a click to the inbox heading
  // rather than letting it do nothing.
  const inboxLink = parts.inbox;
  if (inboxLink?.addEventListener && globalThis.location && globalThis.addEventListener) {
    const syncCurrent = () => {
      if (isCurrentInbox(location.hash)) inboxLink.setAttribute('aria-current', 'page');
      else inboxLink.removeAttribute('aria-current');
    };
    syncCurrent();
    addEventListener('hashchange', syncCurrent);
    inboxLink.addEventListener('click', (event) => {
      // A modified or middle click still opens the inbox in a new tab or window.
      if (!isCurrentInbox(location.hash) || event.button !== 0
        || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const heading = document.getElementById('room-inbox-title');
      if (!heading) return;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: 'start' });
    });
  }

  function render() {
    const { state, labels, checkedAt, stuck } = nowStripView(snapshot, inbox);
    for (const [name, part] of Object.entries(parts)) {
      const text = labels[name];
      if (part.textContent !== text) part.textContent = text;
      if (part.hidden !== !text) part.hidden = !text;
    }
    if (strip.dataset.stuck !== String(stuck)) strip.dataset.stuck = String(stuck);
    const widget = state === 'unknown' ? 'error' : labels.status === 'All clear' ? 'empty' : state;
    setWidgetState(strip, { state: widget, message: labels.status, updatedAt: snapshot?.updatedAt });
    const checked = checkedAt == null ? null : new Date(checkedAt);
    const text = checked ? ` — last checked ${clockLabel(checked)}` : '';
    if (checkedTime.textContent !== text) checkedTime.textContent = text;
    if (checked) checkedTime.dateTime = checked.toISOString();
    else checkedTime.removeAttribute('datetime');
    statusGroup.hidden = status.hidden && !text;
    if (state !== 'unknown' && document.activeElement === retry) {
      strip.tabIndex = -1;
      strip.focus({ preventScroll: true });
    }
    retry.hidden = state !== 'unknown';
    retry.setAttribute('aria-disabled', String(Boolean(boardRead)));
  }

  function refreshBoard() {
    if (boardRead) return boardRead;
    boardRead = Promise.resolve().then(async () => {
      try {
        const data = await api('/api/now-strip');
        for (const [part, href] of [[parts.needs, data.links.deck], [parts.stuck, data.links.board]]) {
          if (href && part.getAttribute('href') !== href) part.href = href;
          if (!href && part.hasAttribute('href')) part.removeAttribute('href');
        }
        snapshot = data;
      } catch {
        snapshot = { board: null };
      }
      clearTimeout(expiryTimer);
      const wait = snapshot.expiresAt - Date.now();
      if (wait > 0) expiryTimer = setTimeout(render, wait);
    }).finally(() => {
      boardRead = null;
      render();
    });
    render();
    return boardRead;
  }

  render();
  registerPoll(() => Promise.all([refreshBoard(), refreshSeatGlance(api)]), 10_000);
  const paintInbox = (count) => {
    inbox = count;
    render();
  };
  const roomInbox = document.getElementById('view-room-inbox');
  return roomInbox ? startInboxCount(api, roomInbox, paintInbox) : paintInbox;
}
