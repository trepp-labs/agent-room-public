// When the current circle has no seats, the room shows one quiet line.
// The line stays in the room. It does not open a thread and it does not change the address.
//
// Integrator: one call in src/ui/app.js, inside boot(), after bindDoorway:
//   import { bindCircleEmpty } from './circle-empty.js';
//   bindCircleEmpty(document, { api });

export const CIRCLE_EMPTY = 'No seats in the circle yet. Open Shared thread to get started.';

const SEAT_ID = /^[\w-]{1,80}$/;

export function seatIds(circle) {
  if (!Array.isArray(circle?.seats)) return [];
  const seen = new Set();
  const ids = [];
  for (const id of circle.seats) {
    if (typeof id !== 'string' || !SEAT_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

// The current circle is the live shared thread. A room thread is not that circle.
export function currentCircle(home) {
  const threads = Array.isArray(home?.threads) ? home.threads : [];
  return threads.find((thread) => thread?.shared === true) ?? null;
}

export function circleEmptyLine(circle) {
  if (!circle || circle.shared !== true) return '';
  return seatIds(circle).length === 0 ? CIRCLE_EMPTY : '';
}

function ensureLine(doc, root) {
  const found = root.querySelector?.('#circle-empty') ?? doc.getElementById?.('circle-empty');
  if (found) return found;
  const line = doc.createElement('p');
  line.id = 'circle-empty';
  line.className = 'hint circle-empty';
  line.setAttribute('role', 'status');
  line.hidden = true;
  line.setAttribute('hidden', '');
  const room = root.querySelector?.('#panel-room') ?? root;
  const entry = room.querySelector?.('.shared-entry') ?? room;
  entry.append(line);
  return line;
}

export function paintCircleEmpty(root, circle) {
  const doc = root.ownerDocument ?? globalThis.document;
  const line = ensureLine(doc, root);
  const action = doc.getElementById('open-shared');
  const text = circleEmptyLine(circle);
  if (line.textContent !== text) line.textContent = text;
  if (text) {
    line.hidden = false;
    line.removeAttribute('hidden');
    action?.setAttribute('aria-describedby', line.id);
  } else {
    line.hidden = true;
    line.setAttribute('hidden', '');
    if (action?.getAttribute('aria-describedby') === line.id) action.removeAttribute('aria-describedby');
  }
  return line;
}

// Reads the live shared thread. A missing home leaves the line hidden.
export function bindCircleEmpty(doc, { api } = {}) {
  const root = doc.body ?? doc.documentElement ?? doc;
  ensureLine(doc, root);
  let ticket = 0;

  async function refresh() {
    const mine = ++ticket;
    let home = null;
    try {
      home = await api?.('/api/home');
    } catch {
      home = null;
    }
    if (mine !== ticket) return null;
    return paintCircleEmpty(root, currentCircle(home));
  }

  doc.addEventListener?.('agent-room:home', (event) => {
    const threads = event?.detail?.threads;
    if (!Array.isArray(threads)) return;
    paintCircleEmpty(root, currentCircle({ threads }));
  });

  const ready = refresh();
  return Object.assign(ready, { refresh });
}
