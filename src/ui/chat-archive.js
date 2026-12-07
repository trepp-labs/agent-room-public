// Lane F3: archive a chat from its sidebar row; restore or delete it from the Archived section.
import { LATE_WORDS, boundedRows, paintQuiet, quietReason, rowLimit, shownOf } from './shelf.js';

// Failures come back in the room's plain words; quietReason keeps server text off the screen.
// A signal, when given, covers the answer's body too: aborting it mid-read ends the call, and the
// call fails with the signal's reason when that is an Error (the archive read's deadline).
async function call(url, method, signal) {
  let response;
  let data;
  try {
    response = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined, signal });
    data = await response.json().catch((error) => {
      if (signal?.aborted) throw error;
      return undefined;
    });
  } catch {
    throw signal?.aborted && signal.reason instanceof Error ? signal.reason : new Error('the room server is not answering');
  }
  if (!response.ok) throw new Error(`the room server answered ${response.status}`);
  if (data === undefined) throw new Error('the room server sent an unreadable answer');
  return data;
}

function button(text, label, onclick, className = 'f3-btn') {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = className;
  el.textContent = text;
  el.setAttribute('aria-label', label);
  el.onclick = onclick;
  return el;
}

export function leaveIfOpen(id) {
  if (location.hash === `#/threads/${id}`) location.hash = '#/';
}

// Wraps a sidebar thread row with its Archive button. The bus event repaints the sidebar.
export function archiveRow(row, thread) {
  const wrap = document.createElement('div');
  wrap.className = 'f3-row';
  wrap.append(row, button('Archive', `Archive chat ${thread.title}`, async (event) => {
    const btn = event.currentTarget; // null once the click dispatch ends
    btn.disabled = true;
    try {
      await call(`/api/chats/${thread.id}/archive`, 'POST');
      leaveIfOpen(thread.id);
    } catch (error) {
      btn.disabled = false;
      btn.textContent = 'Retry';
      btn.title = `Could not archive this chat: ${quietReason(error)}.`;
    }
  }, 'f3-btn f3-archive'));
  return wrap;
}

let open = false;

export const ARCHIVE_EMPTY = 'Nothing archived. Archive a chat from its row and it waits here.';

// What the section last showed: { chats }, { failed }, or {} while a read is out.
let last = {};

// One paint for every state: the toggle always says what the section holds, and the open list
// shows the rows, the empty line, or the status line (loading, failed with Retry, or a cut list).
// Controls carry a data-key so a repaint can hand focus back to the same control.
function paintArchive(host, { chats, failed }) {
  const count = chats ? `(${chats.length.toLocaleString('en-US')})` : failed ? '(did not load)' : '(loading)';
  const label = `Archived ${count}`;
  // Opening shows what is already there; it never starts another read.
  const toggle = button(label, label, () => {
    open = !open;
    list.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  }, 'f3-toggle');
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-controls', 'archived-list');
  toggle.setAttribute('data-key', 'toggle');
  const list = document.createElement('div');
  list.id = 'archived-list';
  list.hidden = !open;
  const state = document.createElement('div');
  state.id = 'archived-state';
  const retry = () => {
    last = {};
    paintArchive(host, last);
    host.querySelector('#archived-state')?.focus?.();
    renderArchived(host, { retried: true });
  };
  const rowsBox = rowsBoxOf(host);
  const shown = chats ? Math.min(rowLimit(rowsBox), chats.length) : 0;
  if (failed) paintQuiet(state, { state: 'failed', text: `Archived chats did not load: ${quietReason(failed)}.`, retry });
  else if (!chats) paintQuiet(state, { state: 'loading', text: 'Loading archived chats…', bones: 2 });
  else if (shown < chats.length) paintQuiet(state, { state: 'note', text: shownOf(shown, chats.length, 'archived chats') });
  else paintQuiet(state, {});
  state.querySelector('.quiet-retry')?.setAttribute('data-key', 'retry');
  list.append(state);
  if (chats && !chats.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.setAttribute('role', 'status');
    empty.setAttribute('tabindex', '-1');
    empty.textContent = ARCHIVE_EMPTY;
    list.append(empty);
  }
  // Rows live in their own box so "Show more" can count and focus them.
  rowsBox.replaceChildren(...boundedRows(rowsBox, chats ?? [], (chat) => archivedRow(chat, host), () => paintArchive(host, { chats })));
  rowsBox.querySelector('.quiet-more')?.setAttribute('data-key', 'more');
  list.append(rowsBox);
  host.replaceChildren(toggle, list);
  return { toggle, list };
}

// A row needs an id and a project name to draw; anything else makes the answer unreadable.
function isChat(chat) {
  return Boolean(chat) && typeof chat === 'object' && (typeof chat.id === 'string' || Number.isFinite(chat.id))
    && Boolean(chat.project) && typeof chat.project === 'object' && typeof chat.project.name === 'string';
}

function keyOf(host) {
  const active = document.activeElement;
  return active && host.contains(active) ? active.getAttribute?.('data-key') ?? null : null;
}

// Paint what was last read and keep focus where he was: the same control if it is still there,
// the answer if he pressed Retry, otherwise the toggle (never <body>).
function repaint(host) {
  const key = keyOf(host);
  const hadFocus = host.contains(document.activeElement);
  let painted;
  try {
    painted = paintArchive(host, last);
  } catch {
    last = { failed: new Error('the room server sent an unreadable answer') };
    painted = paintArchive(host, last);
  }
  const { toggle, list } = painted;
  const asked = focusAfter && open;
  focusAfter = false;
  const same = key && [...host.querySelectorAll('[data-key]')].find((node) => node.getAttribute('data-key') === key);
  const landed = asked ? (list.querySelector('.quiet-retry') ?? list.querySelector('a') ?? list.querySelector('.hint')) : null;
  if (landed && (!same || key === 'retry')) landed.focus();
  else if (same) same.focus();
  else if (hadFocus) toggle.focus();
}

// One rows box per section, kept across repaints so "Show more" remembers how far he got.
const boxes = new WeakMap();
function rowsBoxOf(host) {
  let box = boxes.get(host);
  if (!box) {
    box = document.createElement('div');
    box.className = 'f3-archived-rows';
    boxes.set(host, box);
  }
  return box;
}

// One read at a time. A refresh asked for while one is out shares its promise, and because the
// archive may have changed since that read left, the read is cancelled and a fresh one follows at
// once (its answer would be dropped anyway). A read that has not finished, body included, within
// ARCHIVE_DEADLINE_MS settles to the failed line with Retry. Retry's focus waits for that paint.
// 4 s, not 3: a read that is only slow (the audit's slow answer lands at 3.1 to 3.3 s) still loads.
export const ARCHIVE_DEADLINE_MS = 4000;
let inflight = null;
let again = false;
let focusAfter = false;
let reading = null;

async function readArchive(host) {
  const controller = new AbortController();
  reading = controller;
  const timer = setTimeout(() => controller.abort(new Error(LATE_WORDS)), ARCHIVE_DEADLINE_MS);
  let next;
  try {
    const chats = await call('/api/chats?archived=1', 'GET', controller.signal);
    if (!Array.isArray(chats) || !chats.every(isChat)) throw new Error('the room server sent an unreadable answer');
    next = { chats };
  } catch (error) {
    next = { failed: error };
  } finally {
    clearTimeout(timer);
    reading = null;
  }
  // A newer read is already asked for: this answer is out of date, so it is dropped unpainted.
  if (again) return;
  last = next;
  repaint(host);
}

export function renderArchived(host = document.getElementById('archived-chats'), { retried = false } = {}) {
  if (!host) return Promise.resolve();
  if (retried) focusAfter = true;
  if (inflight) {
    again = true;
    reading?.abort();
    return inflight;
  }
  if (!host.children.length) paintArchive(host, {});
  inflight = readArchive(host).finally(() => {
    inflight = null;
    if (!again) return undefined;
    again = false;
    return renderArchived(host);
  });
  return inflight;
}

function archivedRow(chat, host) {
  const row = document.createElement('div');
  row.className = 'f3-archived';
  const link = document.createElement('a');
  link.href = `#/threads/${chat.id}`;
  link.setAttribute('data-key', `open:${chat.id}`);
  const name = document.createElement('strong');
  name.textContent = chat.project.name;
  const meta = document.createElement('small');
  meta.textContent = `${chat.shared ? 'Everyone seated' : chat.agent} · ${chat.count} ${chat.count === 1 ? 'message' : 'messages'}`;
  link.append(name, meta);
  const actions = document.createElement('div');
  actions.className = 'f3-actions';
  const err = document.createElement('p');
  err.className = 'err';
  err.setAttribute('role', 'alert');
  const run = (fn) => async () => {
    try {
      await fn();
      await renderArchived(host);
    } catch (error) {
      err.textContent = `That did not go through: ${quietReason(error)}.`;
    }
  };
  const restore = button('Restore', `Restore chat ${chat.project.name}`, run(() => call(`/api/chats/${chat.id}/restore`, 'POST')));
  const del = button('Delete', `Delete chat ${chat.project.name} forever`, () => {
    const ask = document.createElement('span');
    ask.textContent = 'Delete this chat forever?';
    const yes = button('Delete forever', `Confirm: delete chat ${chat.project.name} forever`, run(async () => {
      await call(`/api/chats/${chat.id}`, 'DELETE');
      leaveIfOpen(chat.id);
    }), 'f3-btn f3-danger');
    const no = button('Cancel', 'Keep this chat', () => {
      actions.replaceChildren(restore, del);
      del.focus();
    });
    actions.replaceChildren(ask, yes, no);
    no.focus();
  });
  restore.setAttribute('data-key', `restore:${chat.id}`);
  del.setAttribute('data-key', `delete:${chat.id}`);
  actions.append(restore, del);
  row.append(link, actions, err);
  return row;
}
