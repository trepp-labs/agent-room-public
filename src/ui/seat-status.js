import { api } from './app-core.js';
import { registerPoll } from './poll-loop.js';

// A seat's own word, one quiet line under its glance on the roster. Rows come and go with the roster,
// so this watches #agent-list instead of touching roster.js. The server decides "stale" on each poll.

export const SEAT_STATUS_POLL_MS = 10_000;
let rows = new Map();

export function seatStatusText(row) {
  if (!row) return '';
  if (row.stale) return row.label;
  return row.note ? `${row.state} · ${row.note}` : row.state;
}

export function paintSeatStatus(list, doc = list.ownerDocument) {
  for (const glance of list.querySelectorAll('.seat-glance[data-glance-agent]')) {
    let line = glance.nextElementSibling;
    if (!line?.classList.contains('seat-status')) {
      line = doc.createElement('span');
      line.className = 'seat-status';
      glance.after(line);
    }
    const row = rows.get(glance.dataset.glanceAgent);
    const text = seatStatusText(row);
    const state = row ? (row.stale ? 'stale' : row.state) : '';
    if (line.textContent !== text) line.textContent = text;
    if (line.title !== text) line.title = text;
    if (line.dataset.state !== state) line.dataset.state = state;
  }
}

export function startSeatStatus(doc = globalThis.document) {
  const list = doc?.getElementById('agent-list');
  if (!list) return;
  const paint = () => paintSeatStatus(list, doc);
  // Our own inserts land here too; the second pass finds nothing to change and stops.
  new MutationObserver(paint).observe(list, { childList: true, subtree: true });
  registerPoll(async () => {
    const data = await api('/api/seat-status').catch(() => null);
    // No answer means no word we can vouch for, so the lines go blank rather than freeze.
    rows = new Map((data?.seats ?? []).map((row) => [row.seat, row]));
    paint();
  }, SEAT_STATUS_POLL_MS);
}

if (globalThis.document && globalThis.MutationObserver) startSeatStatus();
