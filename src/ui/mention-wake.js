// Lane 6: the mention wake queue on an agent's space. Own file so the lane stays self-contained.
// Shows each @mention as queued, woken (leased to the agent, waiting for its ack), or acked.
import { setWidgetState, statusLine as widgetLine } from './widget-state.js';

const panel = document.getElementById('rail-mentions');
let updatedAt;
// Only the newest refresh may paint: a late reply belongs to another profile or older state.
let sequence = 0;

function statusLine(item) {
  if (item.status === 'acked') return `acked · ${new Date(item.ackedAt).toLocaleTimeString()}`;
  if (item.status === 'queued') return 'queued · waiting for the agent to wake';
  // An absolute time stays true between renders; the panel only re-renders on events.
  const due = new Date(item.leaseUntil).toLocaleTimeString();
  const attempt = `delivery ${item.attempts}`;
  return item.leaseUntil > Date.now() ? `woken · ${attempt} · ack due by ${due}` : `woken · ${attempt} · no ack by ${due}, redelivers on next wait`;
}

async function render(mine) {
  const match = location.hash.match(/^#\/agents\/([a-z][a-z0-9-]*)$/);
  panel.hidden = !match;
  if (!match) return;
  if (panel.dataset.agent !== match[1]) {
    panel.dataset.agent = match[1];
    updatedAt = undefined;
    panel.replaceChildren(widgetLine(panel));
    setWidgetState(panel, { state: 'loading', message: 'Loading mention queue…' });
  }
  const response = await fetch(`/api/agents/${match[1]}/mentions`, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const queue = await response.json();
  if (mine !== sequence) return;
  updatedAt = new Date().toISOString();
  const heading = document.createElement('h2');
  heading.id = 'mentions-title';
  heading.textContent = `Mention wake queue · ${queue.open} open`;
  const hint = document.createElement('p');
  hint.className = 'hint';
  hint.textContent = `The agent wakes with room wait --mentions ${queue.agent} and acks each one after it handles it.`;
  // Keep the same status line node across renders so screen readers hear only real changes.
  panel.replaceChildren(heading, hint, widgetLine(panel));
  for (const item of queue.items) {
    const card = document.createElement('article');
    card.className = `card inbox-item mention-${item.status}`;
    const head = document.createElement('header');
    head.textContent = statusLine(item);
    const text = document.createElement('p');
    text.textContent = item.text;
    card.append(head, text);
    panel.append(card);
  }
  setWidgetState(panel, queue.items.length ? { state: 'ok' }
    : { state: 'empty', message: 'No mentions for this agent yet.' });
}

// On failure drop the old cards: they may belong to another agent or be out of date.
const refresh = () => {
  const mine = ++sequence;
  return render(mine).catch(() => {
    if (mine !== sequence) return;
    panel.replaceChildren(widgetLine(panel));
    setWidgetState(panel, { state: 'error', message: 'Mention queue unavailable', updatedAt });
  });
};
// The stream stays open only while an agent page shows the panel. On every other view it would
// hold one of the browser's six connections to the room and receive every room event for nothing.
let events = null;
let dropped = false;
function follow() {
  const showing = /^#\/agents\/[a-z][a-z0-9-]*$/.test(location.hash);
  if (!showing) {
    events?.close?.();
    events = null;
    dropped = false;
    return;
  }
  if (events) return;
  events = new EventSource('/api/events');
  events.addEventListener('mention', refresh);
  events.addEventListener('error', () => {
    dropped = true;
    if (['ok', 'empty'].includes(panel.dataset.state)) {
      setWidgetState(panel, { state: 'stale', message: 'Live updates paused, reconnecting', updatedAt });
    }
  });
  events.addEventListener('open', () => { if (dropped) { dropped = false; refresh(); } });
}
window.addEventListener('hashchange', () => {
  follow();
  refresh();
});
follow();
refresh();
