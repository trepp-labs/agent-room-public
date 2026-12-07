import { replaceKeepingFocus } from './app-core.js';
import { registerPoll } from './poll-loop.js';

let pending;
let onInboxRead;
const rendered = new WeakMap();

export function readInbox(api) {
  pending ??= api('/api/inbox').then((inbox) => {
    onInboxRead?.(inbox);
    return inbox;
  }).finally(() => { pending = undefined; });
  return pending;
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  element.textContent = text;
  if (className) element.className = className;
  return element;
}

function inboxRow(item) {
  const card = node('article', '', 'card inbox-item');
  const kind = node('header', item.kind === 'board-ask' ? 'Board ask' : item.kind);
  kind.style.color = '#c8c6d0';
  kind.style.textTransform = 'capitalize';
  const text = node('p', item.text);
  text.style.overflowWrap = 'anywhere';
  card.append(kind, text);
  if (item.actions.includes('open') && (item.threadId || item.link)) {
    const link = node('a', item.threadId ? 'Open thread' : 'Open link');
    link.style.color = '#f4f1ea';
    link.href = item.threadId ? `#/threads/${encodeURIComponent(item.threadId)}` : item.link;
    link.dataset.key = item.id;
    if (!item.threadId) {
      link.target = '_blank';
      link.rel = 'noopener';
    }
    card.append(link);
  }
  return card;
}

export function renderRoomInbox(root, { items, line }) {
  const snapshot = JSON.stringify([line, items]);
  if (rendered.get(root) === snapshot) return;
  const heading = node('h2', `Room inbox · ${items.length}`);
  heading.id = 'room-inbox-title';
  const summary = node('p', line, 'hint');
  summary.style.color = '#c8c6d0';
  const actions = node('button', 'Open Inbox', 'ghost');
  actions.type = 'button';
  actions.dataset.key = 'inbox-actions';
  actions.setAttribute('aria-haspopup', 'dialog');
  actions.onclick = () => document.getElementById('lane9-open').click();
  const overview = node('div', '', 'card');
  overview.append(heading, summary, actions);
  replaceKeepingFocus(root, [overview, ...items.map(inboxRow)]);
  rendered.set(root, snapshot);
}

export function paintFlowInbox(flow, count) {
  const heading = [...flow.querySelectorAll('h3')]
    .find((part) => part.textContent.startsWith('Waiting on Warren ·'));
  if (!heading) return;
  const label = `Waiting on Warren · ${count ?? '…'}`;
  if (heading.textContent !== label) heading.textContent = label;
  const empty = heading.parentNode.querySelector('.hint');
  if (empty) empty.hidden = count !== 0;
}

export function startInboxCount(api, roomInbox, paintHeader) {
  const flow = document.getElementById('mcp-flow');
  let count = null;
  const paintFlow = () => paintFlowInbox(flow, count);
  onInboxRead = (inbox) => {
    count = inbox?.items.length ?? null;
    paintHeader(count);
    paintFlow();
    if (inbox && !roomInbox.hidden && location.hash === '#/inbox') renderRoomInbox(roomInbox, inbox);
  };
  const refresh = () => readInbox(api).catch(() => onInboxRead(null));
  // Flow rebuilds its sections on room events, so reuse those events inside this file's lane.
  const observer = new MutationObserver(() => {
    paintFlow();
    void refresh();
  });
  observer.observe(flow, { childList: true });
  document.addEventListener('close', (event) => {
    if (event.target.id === 'lane9-inbox') void refresh();
  }, true);
  registerPoll(refresh, 10_000);
  return refresh;
}
