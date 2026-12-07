// When a person leaves the current circle and a seat remains, the room shows
// one short line. The address stays where it was. A circle that closes entirely
// does not show the line.
//
// Integrator: one call in src/ui/app.js, inside boot(), after bindDoorway:
//   import { bindCircleOpen } from './circle-open.js';
//   bindCircleOpen(document);

export const OPEN_LINE = 'One seat is open.';

const ID = /^[\w-]{1,80}$/;

export function circleSeats(seats) {
  const out = [];
  const seen = new Set();
  for (const id of seats ?? []) {
    if (typeof id !== 'string' || !ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// Drop one person. The line appears only when someone is still seated.
export function personLeft(seats, id) {
  const before = circleSeats(seats);
  if (typeof id !== 'string' || !ID.test(id) || !before.includes(id)) {
    return { seats: before, closed: false, line: '', left: false };
  }
  const next = before.filter((seat) => seat !== id);
  const closed = next.length === 0;
  return { seats: next, closed, line: closed ? '' : OPEN_LINE, left: true };
}

function find(doc, root, id) {
  return root.querySelector?.(`#${id}`) ?? doc.getElementById?.(id) ?? null;
}

function seatsIn(strip) {
  if (!strip?.querySelectorAll) return [];
  return circleSeats([...strip.querySelectorAll('.circle-seat')].map((node) => node.getAttribute?.('data-id')));
}

function hide(line) {
  if (!line) return;
  line.textContent = '';
  line.hidden = true;
  line.setAttribute('hidden', '');
}

function show(line) {
  line.textContent = OPEN_LINE;
  line.hidden = false;
  line.removeAttribute('hidden');
}

function placeLine(root, line) {
  const circle = root.querySelector?.('#house-circle');
  if (circle) {
    circle.append(line);
    return;
  }
  const room = root.querySelector?.('#panel-room');
  const entry = room?.querySelector?.('.shared-entry') ?? room;
  (entry ?? root).append?.(line);
}

export function ensureOpenLine(doc, root) {
  const found = find(doc, root, 'circle-open');
  if (found) return found;
  const line = doc.createElement('p');
  line.id = 'circle-open';
  line.className = 'hint circle-open';
  line.setAttribute('role', 'status');
  hide(line);
  placeLine(root, line);
  return line;
}

function removeSeat(strip, id) {
  if (!strip?.querySelectorAll) return;
  for (const node of [...strip.querySelectorAll('.circle-seat')]) {
    if (node.getAttribute('data-id') !== id) continue;
    const item = node.parentNode && node.parentNode !== strip ? node.parentNode : node;
    item.remove();
  }
}

// A pure departure is people leaving and nobody new arriving.
function fromStrip(prior, next) {
  const before = circleSeats(prior);
  const after = circleSeats(next);
  if (after.some((id) => !before.includes(id))) {
    return { seats: after, closed: false, line: '', left: false };
  }
  const gone = before.filter((id) => !after.includes(id));
  if (gone.length === 0) return { seats: after, closed: false, line: '', left: false };
  const closed = after.length === 0;
  return { seats: after, closed, line: closed ? '' : OPEN_LINE, left: true };
}

// One person steps out. Remaining seats get the line. An empty circle does not.
export function leaveOpen(root, seats, id) {
  const view = personLeft(seats, id);
  if (!view.left) return view;
  const doc = root.ownerDocument ?? globalThis.document;
  const line = ensureOpenLine(doc, root);
  if (view.closed) {
    hide(line);
    return view;
  }
  show(line);
  removeSeat(find(doc, root, 'circle-presence'), id);
  return view;
}

// Watches the current circle. A person leaving an occupied circle shows the line.
export function bindCircleOpen(doc) {
  const root = doc.body ?? doc.documentElement ?? doc;
  const line = ensureOpenLine(doc, root);
  let prior = seatsIn(find(doc, root, 'circle-presence'));

  const note = () => {
    const next = seatsIn(find(doc, root, 'circle-presence'));
    const view = fromStrip(prior, next);
    prior = next;
    if (view.closed) hide(line);
    else if (view.left) show(line);
    return view;
  };

  const strip = find(doc, root, 'circle-presence');
  const Observer = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (strip && typeof Observer === 'function') {
    try {
      const observer = new Observer(() => { note(); });
      observer.observe(strip, { childList: true, subtree: true });
    } catch {
      // A stand-in document has no observer. note() still reads the circle.
    }
  }
  return { note, line };
}
