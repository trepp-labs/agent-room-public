import { inboxShortcut } from './keys.js';
import { formatAge } from './widget-state.js';

const trigger = document.getElementById('lane9-open');
const inbox = document.createElement('dialog');
inbox.id = 'lane9-inbox';
inbox.setAttribute('aria-labelledby', 'lane9-title');
inbox.innerHTML = `
  <header class="lane9-head">
    <h2 id="lane9-title">Inbox</h2>
    <p id="lane9-queued" class="lane9-meta" hidden></p>
    <form method="dialog"><button class="ghost" id="lane9-close" autofocus>Close</button></form>
  </header>
  <div class="lane9-body">
    <p class="lane9-sources lane9-meta" aria-live="polite"></p>
    <div id="lane9-list" role="listbox" aria-label="Inbox items" tabindex="0"
      aria-keyshortcuts="J K ArrowUp ArrowDown Enter O E U"></div>
    <section id="lane9-detail" aria-labelledby="lane9-detail-title"></section>
    <div class="lane9-skeleton" aria-hidden="true" hidden>
      <div><i></i><i></i></div>
      <div><i></i><i></i></div>
      <div><i></i><i></i></div>
    </div>
    <div class="lane9-state">
      <div aria-live="polite" aria-atomic="true">
        <p class="lane9-state-title" aria-describedby="lane9-state-note"></p>
      </div>
      <p class="lane9-state-note lane9-meta" id="lane9-state-note"></p>
      <button type="button" class="ghost lane9-primary" id="lane9-retry" aria-describedby="lane9-state-note" hidden>Retry</button>
    </div>
  </div>
  <footer class="lane9-foot">
    <p role="status"></p>
    <label class="field">Waiting cap <input id="lane9-cap" type="number" min="1" max="9" step="1"></label>
    <button type="button" class="ghost" id="lane9-undo" aria-keyshortcuts="U" disabled>Undo</button>
    <button type="button" class="ghost" id="lane9-help-button" aria-haspopup="dialog">Shortcuts <kbd>?</kbd></button>
  </footer>`;

const help = document.createElement('dialog');
help.id = 'lane9-help';
help.setAttribute('aria-labelledby', 'lane9-help-title');
help.innerHTML = `
  <header class="lane9-head">
    <h2 id="lane9-help-title">Keyboard shortcuts</h2>
    <form method="dialog"><button class="ghost" autofocus>Close</button></form>
  </header>
  <dl>
    <div><dt>Next item</dt><dd><kbd>J</kbd> <kbd>↓</kbd></dd></div>
    <div><dt>Previous item</dt><dd><kbd>K</kbd> <kbd>↑</kbd></dd></div>
    <div><dt>Open selected item</dt><dd><kbd>Enter</kbd> <kbd>O</kbd></dd></div>
    <div><dt>Skip</dt><dd><kbd>E</kbd></dd></div>
    <div><dt>Undo last skip</dt><dd><kbd>U</kbd></dd></div>
    <div><dt>Answer selected decision</dt><dd><kbd>1</kbd>–<kbd>9</kbd></dd></div>
    <div><dt>Show shortcuts</dt><dd><kbd>?</kbd></dd></div>
    <div><dt>Close dialog</dt><dd><kbd>Esc</kbd></dd></div>
  </dl>`;
document.body.append(inbox, help);

const list = inbox.querySelector('#lane9-list');
const detail = inbox.querySelector('#lane9-detail');
const status = inbox.querySelector('[role="status"]');
status.setAttribute('aria-live', 'polite');
const undo = inbox.querySelector('#lane9-undo');
const queuedLine = inbox.querySelector('#lane9-queued');
const capField = inbox.querySelector('#lane9-cap');
const closeButton = inbox.querySelector('#lane9-close');
const sourceLine = inbox.querySelector('.lane9-sources');
const stateTitle = inbox.querySelector('.lane9-state-title');
stateTitle.tabIndex = -1;
const stateNote = inbox.querySelector('.lane9-state-note');
const skeleton = inbox.querySelector('.lane9-skeleton');
const retry = inbox.querySelector('#lane9-retry');
const api = '/api/inbox';
const KIND_LABELS = {
  message: 'Message', delivery: 'Delivery', decision: 'Decision', 'board-ask': 'Board ask',
  blocked: 'Blocked', stuck: 'Stuck', mismatch: 'Mismatch', parked: 'Parked',
  unproven: 'Unproven', 'stale-stamp': 'Stale stamp',
};
const KIND_ICONS = {
  message: '✉', delivery: '▣', decision: '◇', 'board-ask': '↗', blocked: '⊘',
  stuck: '⏸', mismatch: '≠', parked: '↶', unproven: '?', 'stale-stamp': '◷',
};
const checkClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit',
});
const ACTION_LABELS = { approve: 'Clear blocker', edit: 'Reply', skip: 'Skip', nudge: 'Nudge', release: 'Release claim' };
const ACTION_DONE = { skip: 'Skipped.', nudge: 'Nudge sent.', release: 'Released.' };
const PICK_NOTE = 'This records your pick. Approvals happen in the Deck. Nothing is spent or sent outside the room.';
const DETAIL_LIMIT = 1200;
const ABBREVIATION = /\b(?:(?:[a-z]\.){2,}|(?:vs|etc|dr|mr|mrs|ms|prof|sr|jr|fig|approx)\.)$/i;
const NO_THREAD = 'This item has no conversation yet.'; // said in the footer's role="status" line
const ZERO_ROWS = 'Inbox is clear.';
let items = [];
let seats = new Map();
let roster = null;
let selected = -1;
let undoToken = null;
let lastSkip = null;
let version = 0;
let busy = false;
let refreshPending = false;
let events = null;
let detailAge = null;
let detailCheckedAt;

export function inboxState({ data, checkedAt, error } = {}) {
  if (error) return { kind: 'failed', title: 'Couldn’t load the inbox', note: error };
  if (!data) return { kind: 'loading', title: 'Checking the inbox…' };

  const down = Object.entries(data.sources ?? {})
    .filter(([, health]) => health === 'error')
    .map(([kind]) => kind === 'board-ask' ? 'Board' : KIND_LABELS[kind] ?? kind);
  if (down.length) {
    return {
      kind: 'partial',
      sources: `${down.join(', ')} unavailable`,
      title: data.items.length ? '' : 'No items from available sources',
    };
  }
  if (!data.items.length) {
    return {
      kind: 'empty',
      title: 'Nothing waiting on you',
      note: `Last checked at ${checkClock.format(checkedAt)} PT`,
    };
  }
  return { kind: 'ready' };
}

function element(tag, text, className) {
  const el = document.createElement(tag);
  el.textContent = text;
  if (className) el.className = className;
  return el;
}

function button(label, action) {
  const el = element('button', label, 'ghost');
  el.type = 'button';
  el.onclick = action;
  return el;
}

function setText(node, text = '') {
  if (node.textContent !== text) node.textContent = text;
}

function actionStatus(message = '') {
  setText(status, message);
}

export function itemTiming(item, now) {
  const at = Date.parse(item.at);
  const age = now - at;
  return {
    age: Number.isFinite(age) && age >= 0 ? formatAge(age) : 'Age unknown',
    stale: item.kind === 'stale-stamp' || (item.kind === 'stuck' && ['stuck', 'dead'].includes(item.detail?.state)),
  };
}

export function truncateDetail(text, limit = DETAIL_LIMIT) {
  if (text.length <= limit) return { text, more: false };
  // Keep UTF-16 surrogate pairs together at the boundary.
  const end = /[\uD800-\uDBFF]/.test(text[limit - 1]) ? limit - 1 : limit;
  return { text: `${text.slice(0, end)}…`, more: true };
}

export function answerEffect(item, action, choice) {
  switch (action) {
    case 'approve':
      if (item.kind === 'blocked') return 'Clears the blocker so the task can move on when it is ready.';
      return `Records “${choice}” and closes the card. Tasks waiting on the card can move on.`;
    case 'edit':
      return item.kind === 'blocked'
        ? 'Saves your note on the task and clears the blocker.'
        : 'Posts your reply in the conversation.';
    case 'open':
      if (item.threadId) return 'Opens the room conversation.';
      if (item.link) return 'Opens the Deck in a new tab.';
      return NO_THREAD;
    case 'nudge':
      return 'The room queues a check-in for the seat.';
    case 'release':
      return item.kind === 'blocked'
        ? 'Clears the blocker so the task can move on when it is ready.'
        : 'Frees the stale claim and puts the task back in the queue.';
    case 'skip':
      return 'Hides the item. Use Undo (U) to bring it back before you skip another item.';
    default:
      return '';
  }
}

function showState({ kind, title, note, sources }) {
  inbox.setAttribute('data-state', kind);
  list.setAttribute('aria-busy', String(kind === 'loading'));
  list.tabIndex = items.length ? 0 : -1;
  detail.hidden = !items.length;
  skeleton.hidden = kind !== 'loading';
  retry.hidden = kind !== 'failed';
  capField.disabled = kind === 'loading' || kind === 'failed';
  setText(sourceLine, sources);
  setText(stateTitle, title);
  setText(stateNote, note);
  if (!items.length && (kind === 'empty' || kind === 'partial')) {
    if (status.textContent) return;
    // Keep the zero-row signal in textContent. The state panel supplies the visible message.
    status.textContent = ZERO_ROWS;
    const silent = element('span', ZERO_ROWS);
    silent.hidden = true;
    status.firstChild?.replaceWith(silent);
  } else if (status.textContent === ZERO_ROWS) {
    actionStatus();
  }
}

// The shape keys.js reads to answer a card with 1–9.
function shortcutItem(item) {
  return item && {
    ...item,
    card: item.kind === 'decision' && item.actions.includes('approve') && Array.isArray(item.detail?.options)
      ? { status: 'open', addressedTo: 'warren', options: item.detail.options }
      : null,
  };
}

function openItem(item) {
  if (item.threadId) {
    inbox.close();
    location.hash = `#/threads/${encodeURIComponent(item.threadId)}`;
  } else if (item.link) {
    window.open(item.link, '_blank', 'noopener');
  } else {
    actionStatus(NO_THREAD);
    detail.firstChild?.focus();
  }
}

function editField(item, actions) {
  const form = element('form', '', 'lane9-actions');
  const field = element('input');
  const isSlip = item.kind === 'blocked';
  const cancel = button('Cancel', () => {
    form.replaceWith(actions);
    actions.querySelector('[aria-describedby="lane9-effect-edit"]')?.focus();
  });
  field.setAttribute('aria-label', isSlip ? 'Note for the task' : 'Your reply');
  form.append(field, element('button', isSlip ? 'Save note and clear blocker' : 'Send reply', 'ghost lane9-primary'), cancel);
  form.onsubmit = (event) => {
    event.preventDefault();
    act(item, 'edit', { text: field.value }, isSlip ? 'Blocker cleared.' : 'Reply posted.');
  };
  actions.replaceWith(form);
  field.focus();
}

// Only human-facing source fields belong in the disclosure.
function extraDetail(item, remainder) {
  const fields = item.kind === 'blocked'
    ? [['Step', 'step'], ['Reason', 'reason'], ['What would help', 'unblock']]
    : item.kind === 'mismatch' ? [['Conversation', 'chatSays'], ['Task record', 'recordSays']] : [];
  const lines = fields
    .filter(([, key]) => typeof item.detail?.[key] === 'string' && item.detail[key])
    .map(([label, key]) => `${label}: ${item.detail[key]}`);
  return [remainder, ...lines].filter(Boolean).join('\n\n');
}

function disclosure(fullText) {
  const more = element('details', '', 'lane9-disclosure');
  const content = element('p');
  let limit = DETAIL_LIMIT;
  const toggle = button('Show more', () => {
    limit = limit >= fullText.length ? DETAIL_LIMIT : limit + DETAIL_LIMIT;
    update();
  });
  function update() {
    const preview = truncateDetail(fullText, limit);
    content.textContent = preview.text;
    toggle.textContent = preview.more ? 'Show more' : 'Show less';
  }
  more.append(element('summary', 'Details'), content);
  if (fullText.length > DETAIL_LIMIT) more.append(toggle);
  update();
  return more;
}

function paintControl(row, label, effect, run, { key, primary, id } = {}) {
  const control = button(label, run);
  if (primary) control.className += ' lane9-primary';
  if (key) {
    const hint = element('kbd', key);
    hint.setAttribute('aria-hidden', 'true');
    control.append(hint);
    control.setAttribute('aria-keyshortcuts', key);
  }
  const description = element('p', effect, 'lane9-effect');
  description.id = `lane9-effect-${id}`;
  control.setAttribute('aria-describedby', description.id);
  row.append(control, description);
}

function firstSentence(text) {
  for (const ending of text.matchAll(/[.!?](?=\s|$)/gu)) {
    const sentence = text.slice(0, ending.index + 1);
    if (ending[0] === '.' && ABBREVIATION.test(sentence)) continue;
    return sentence;
  }
  return text;
}

function renderDetail(item) {
  const text = item?.text ?? 'No item selected';
  const first = firstSentence(text);
  const heading = element('h2', truncateDetail(first, 280).text);
  heading.id = 'lane9-detail-title';
  heading.tabIndex = -1;
  detail.replaceChildren(heading);
  detail.scrollTop = 0;
  detailAge = null;
  if (!item) return;

  const seat = seats.get(item.agent);
  const name = seat?.name || item.agent || (item.kind === 'board-ask' ? 'Board' : 'Room');
  const identity = element('p', '', 'lane9-identity');
  if (item.agent) {
    const avatar = element('span', seat?.avatar || seat?.initials || Array.from(name)[0], 'avatar');
    avatar.setAttribute('aria-hidden', 'true');
    if (seat?.color) avatar.style?.setProperty('--lane9-seat', seat.color);
    identity.append(avatar);
  }
  const timing = itemTiming(item, detailCheckedAt);
  detailAge = element('time', timing.age, 'lane9-meta');
  if (item.at) detailAge.dateTime = item.at;
  identity.append(element('strong', name), detailAge);
  if (timing.stale) identity.append(element('span', 'Stale', 'lane9-stale'));
  detail.append(identity);

  const remainder = first.length > 280 ? text : text.slice(first.length).trim();
  const extra = extraDetail(item, remainder);
  const pick = shortcutItem(item)?.card;
  if (pick) {
    detail.append(element('h3', 'Record your pick'));
    const choices = element('div', '', 'lane9-actions lane9-choices');
    for (const [i, choice] of pick.options.entries()) {
      const label = choice === 'yes' ? 'Yes' : choice === 'no' ? 'No' : choice;
      paintControl(choices, label, answerEffect(item, 'approve', choice),
        () => act(item, 'approve', { choice }, 'Answer recorded.'),
        { key: i < 9 ? String(i + 1) : null, primary: true, id: `choice-${i}` });
    }
    detail.append(choices, element('p', PICK_NOTE, 'lane9-banner'));
  } else if (item.kind === 'decision' && item.link) {
    detail.append(element('p', item.detail?.banner || 'Approvals for this request happen in the Deck.', 'lane9-banner'));
  }
  if (extra) detail.append(disclosure(extra));

  const actions = element('div', '', 'lane9-actions');
  if (item.actions.some((action) => action !== 'approve' || !pick)) {
    detail.append(element('h3', pick ? 'Without answering' : 'What you can do'));
  }
  for (const action of item.actions) {
    if (action === 'approve' && item.kind !== 'blocked') continue;
    let label = ACTION_LABELS[action];
    const clearsBlocker = item.kind === 'blocked' && (action === 'approve' || action === 'release');
    let run = () => act(item, action, {}, clearsBlocker ? 'Blocker cleared.' : ACTION_DONE[action]);
    if (clearsBlocker && action === 'release') label = 'Release blocker';
    if (action === 'open') {
      label = item.link && !item.threadId ? 'Open Deck' : 'Open thread';
      run = () => openItem(item);
    } else if (action === 'edit') {
      if (item.kind === 'blocked') label = 'Add note';
      run = () => editField(item, actions);
    }
    if (!label) continue;
    paintControl(actions, label, answerEffect(item, action), run, {
      key: action === 'open' ? 'O' : action === 'skip' ? 'E' : null,
      primary: !pick && !actions.firstChild,
      id: action,
    });
  }
  detail.append(actions);
}

function select(index, { scroll = false, redraw = true } = {}) {
  const before = selected;
  selected = items.length ? Math.max(0, Math.min(index, items.length - 1)) : -1;
  if (selected !== before && status.textContent === NO_THREAD) actionStatus();
  for (const [i, option] of [...list.children].entries()) {
    option.setAttribute('aria-selected', String(i === selected));
  }
  const option = list.children[selected];
  if (option) {
    list.setAttribute('aria-activedescendant', option.id);
    if (scroll) option.scrollIntoView({ block: 'nearest' });
  } else {
    list.removeAttribute('aria-activedescendant');
  }
  if (redraw) {
    const hadDetailFocus = detail.contains(document.activeElement);
    renderDetail(items[selected]);
    if (hadDetailFocus && option) list.focus({ preventScroll: true });
  }
}

function render(data, checkedAt = Date.now(), preferredId) {
  detailCheckedAt = checkedAt;
  const previous = items[selected];
  items = data.items;
  undoToken = data.undoToken;
  queuedLine.textContent = data.waitingCount ? data.line ?? '' : '';
  queuedLine.hidden = !queuedLine.textContent;
  if (data.cap && document.activeElement !== capField) capField.value = data.cap;
  if (!undoToken && document.activeElement === undo) list.focus({ preventScroll: true });
  undo.disabled = !undoToken;
  list.replaceChildren(...items.map((item, index) => {
    const option = element('div', '', 'lane9-option');
    option.id = `lane9-item-${item.id}`;
    option.setAttribute('role', 'option');
    const seat = seats.get(item.agent);
    if (seat?.color) option.style?.setProperty('--lane9-seat', seat.color);
    const kind = element('span', '', 'lane9-meta lane9-kind');
    const icon = element('span', KIND_ICONS[item.kind] ?? '•', 'lane9-kind-icon');
    icon.setAttribute('aria-hidden', 'true');
    kind.append(icon, element('span', KIND_LABELS[item.kind] ?? item.kind));
    const meta = element('span', '', 'lane9-meta lane9-item-meta');
    if (item.agent) meta.append(element('span', seat?.name ?? item.agent));
    const age = element('time', itemTiming(item, checkedAt).age);
    age.dateTime = item.at;
    meta.append(age);
    option.append(kind, element('strong', item.text), meta);
    option.onclick = () => {
      list.focus({ preventScroll: true });
      select(index, { scroll: true });
    };
    option.ondblclick = () => openItem(item);
    return option;
  }));
  const next = items.findIndex((item) => item.id === (preferredId ?? previous?.id));
  const index = next < 0 ? selected : next;
  const row = items[Math.max(0, Math.min(index, items.length - 1))];
  select(index, { redraw: JSON.stringify(previous) !== JSON.stringify(row) || !detail.firstChild, scroll: true });
  if (row && detailAge) setText(detailAge, itemTiming(row, checkedAt).age);
}

async function request(url, body) {
  const res = await fetch(url, body === undefined ? {} : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch((err) => {
    if (err instanceof TypeError) throw new Error('Couldn’t reach the room.', { cause: err });
    throw err;
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  if (!data) throw new Error('The room returned an unreadable response.');
  return data;
}

async function refresh({ moveFocus = false, preserveStatus = false } = {}) {
  if (busy) {
    refreshPending = true;
    return;
  }
  const mine = ++version;
  const hadItems = items.length > 0;
  try {
    const [data, agents] = await Promise.all([request(api), roster]);
    if (mine !== version || !inbox.open) return;
    if (!Array.isArray(data.items)) throw new Error('The room returned an invalid inbox.');
    const checkedAt = Date.now();
    const active = document.activeElement;
    const hadItemFocus = active === list || detail.contains(active) || active === undo;
    seats = new Map(agents.map((agent) => [agent.id, agent]));
    render(data, checkedAt);
    showState(inboxState({ data, checkedAt }));
    if (active === retry || (moveFocus && active === closeButton) ||
        (active === stateTitle && items.length) || (hadItemFocus && !items.length)) {
      (items.length ? list : stateTitle).focus({ preventScroll: true });
    }
  } catch (err) {
    if (mine !== version || !inbox.open) return;
    const reason = err.message || 'The request failed.';
    if (hadItems) {
      // Leave the selected card and its editor in place while the last read is still useful.
      if (!preserveStatus) actionStatus(reason);
      return;
    }
    const hadListFocus = list.contains(document.activeElement) || detail.contains(document.activeElement);
    render({ items: [], undoToken: null });
    actionStatus();
    showState(inboxState({ error: reason }));
    if (hadListFocus || (moveFocus && document.activeElement === closeButton)) retry.focus({ preventScroll: true });
  }
}

async function mutate(operation, message, { itemId, restore } = {}) {
  if (busy) return;
  busy = true;
  ++version;
  let failed = false;
  try {
    const data = await operation();
    if (inbox.open) {
      const active = document.activeElement;
      const moveFocus = itemId === items[selected]?.id
        && (active === list || active === document.body || detail.contains(active));
      const checkedAt = Date.now();
      render(data, checkedAt, restore?.id);
      showState(inboxState({ data, checkedAt }));
      if (moveFocus || (restore && active === restore.focus)) {
        (items.length ? list : stateTitle).focus({ preventScroll: true });
      }
      // One live update per completed action, including consecutive identical results.
      status.textContent = message;
    }
  } catch (err) {
    if (inbox.open) actionStatus(err.message);
    failed = true;
    refreshPending = true;
  } finally {
    busy = false;
    if (refreshPending && inbox.open) {
      refreshPending = false;
      refresh({ preserveStatus: failed });
    }
  }
}

function act(item, action, body, message) {
  return mutate(async () => {
    const data = await request(`${api}/act`, { id: item.id, action, ...body });
    if (action === 'skip') lastSkip = { id: item.id, token: data.undoToken };
    return data;
  }, message, { itemId: item.id });
}

// Skips live in the room inbox store, so undo goes back through it.
function undoLast() {
  if (!undoToken) return;
  const token = undoToken;
  const restore = items.length ? null : {
    id: lastSkip?.token === token ? lastSkip.id : undefined,
    focus: document.activeElement,
  };
  return mutate(async () => {
    await request('/api/room-inbox/undo', { token });
    return request(api);
  }, 'Restored.', { restore });
}

trigger.onclick = () => {
  events?.close();
  render({ items: [], undoToken: null });
  actionStatus();
  inbox.showModal();
  showState(inboxState());
  roster = request('/api/agents').then((agents) => Array.isArray(agents) ? agents : []).catch(() => []);
  refresh({ moveFocus: true });
  // The room bus relays coordinator card events as named `card` events (src/server.js).
  events = new EventSource('/api/events');
  const update = () => refresh({ moveFocus: !items.length && retry.hidden });
  for (const type of ['inbox', 'thread', 'card']) events.addEventListener(type, update);
  // A first connection catches changes since opening. An explicit retry already
  // covers that gap, and reconnections still catch changes missed by the stream.
  let connected = false;
  events.onopen = () => {
    if (skeleton.hidden && (connected || retry.hidden)) update();
    connected = true;
  };
};
inbox.addEventListener('close', () => {
  if (inbox.open) return;
  ++version;
  events?.close();
  events = null;
  refreshPending = false;
});
undo.onclick = undoLast;
retry.onclick = () => {
  if (retry.hidden) return;
  const moveFocus = document.activeElement === retry;
  if (moveFocus) closeButton.focus({ preventScroll: true });
  showState(inboxState());
  return refresh({ moveFocus });
};
capField.onchange = () => mutate(async () => {
  await request(`${api}/settings`, { waitingCap: Number(capField.value) });
  return request(api);
}, 'Waiting cap saved.');
inbox.querySelector('#lane9-help-button').onclick = () => help.showModal();

document.addEventListener('keydown', (event) => {
  const blockedByDialog = Boolean(document.querySelector('dialog[open]:not(#lane9-inbox)'));
  const item = items[selected];
  const focus = event.target === list ? 'list' : detail.contains(event.target) ? 'detail' : 'other';
  const shortcut = inboxShortcut(event, { inboxOpen: inbox.open, blockedByDialog, focus, item: shortcutItem(item) });
  if (!shortcut) return;

  event.preventDefault();
  const { action, choice } = shortcut;
  if (action === 'next' || action === 'previous') {
    list.focus({ preventScroll: true });
    select(selected + (action === 'next' ? 1 : -1), { scroll: true });
  } else if (action === 'open') {
    openItem(item);
  } else if (action === 'done') {
    act(item, 'skip', {}, ACTION_DONE.skip);
  } else if (action === 'undo') {
    undoLast();
  } else if (action === 'help') {
    help.showModal();
  } else if (action === 'answer') {
    act(item, 'approve', { choice }, 'Answer recorded.');
  }
});
