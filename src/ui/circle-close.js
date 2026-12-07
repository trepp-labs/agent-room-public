// When the last person leaves the current circle, one line closes it and the
// presence strip is cleared. The address stays where it was.
//
// Integrator: one call in src/ui/app.js, inside boot(), after bindDoorway:
//   import { bindCircleClose } from './circle-close.js';
//   bindCircleClose(document);

export const CLOSING_LINE = 'The circle is closed.';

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

// Drop one person. The circle closes only when that person was the last one there.
export function depart(seats, id) {
  const before = circleSeats(seats);
  if (typeof id !== 'string' || !ID.test(id) || !before.includes(id)) {
    return { seats: before, closed: false, line: '', left: false };
  }
  const next = before.filter((seat) => seat !== id);
  const closed = next.length === 0;
  return { seats: next, closed, line: closed ? CLOSING_LINE : '', left: true };
}

function find(doc, root, id) {
  return root.querySelector?.(`#${id}`) ?? doc.getElementById?.(id) ?? null;
}

function roomNode(root, room) {
  const nodes = root.querySelectorAll?.('[data-room]') ?? [];
  return [...nodes].find((node) => node.getAttribute('data-room') === room) ?? null;
}

function seatsIn(strip) {
  if (!strip?.querySelectorAll) return [];
  return circleSeats([...strip.querySelectorAll('.circle-seat')].map((node) => node.getAttribute?.('data-id')));
}

function clearStrip(strip) {
  strip.replaceChildren();
  strip.hidden = true;
  strip.setAttribute('hidden', '');
  strip.removeAttribute('data-circle');
}

function placePair(root, strip, line) {
  const circle = root.querySelector?.('#house-circle');
  if (circle) {
    circle.append(strip, line);
    return;
  }
  const hearth = roomNode(root, 'hearth');
  const paper = hearth?.querySelector?.('#hearth-paper');
  if (hearth && paper) {
    hearth.insertBefore(strip, paper);
    hearth.insertBefore(line, paper);
    return;
  }
  (hearth ?? root).append?.(strip, line);
}

export function ensureCircleClose(doc, root) {
  let strip = find(doc, root, 'circle-presence');
  let line = find(doc, root, 'circle-closing');
  if (!strip) {
    strip = doc.createElement('ul');
    strip.id = 'circle-presence';
    strip.className = 'circle-presence';
    strip.setAttribute('aria-label', 'In the circle');
    strip.hidden = true;
    strip.setAttribute('hidden', '');
  }
  if (!line) {
    line = doc.createElement('p');
    line.id = 'circle-closing';
    line.className = 'circle-closing hint';
    line.setAttribute('role', 'status');
    line.hidden = true;
    line.setAttribute('hidden', '');
  }
  if (!strip.parentNode || !line.parentNode) placePair(root, strip, line);
  return { strip, line };
}

function showClosing(line) {
  line.textContent = CLOSING_LINE;
  line.hidden = false;
  line.removeAttribute('hidden');
}

function hideClosing(line) {
  if (!line) return;
  line.textContent = '';
  line.hidden = true;
  line.setAttribute('hidden', '');
}

function silenceJoin(doc, root, line) {
  const status = find(doc, root, 'circle-status');
  if (status && status !== line) status.textContent = '';
}

function removeSeat(strip, id) {
  if (!strip?.querySelectorAll) return;
  for (const node of [...strip.querySelectorAll('.circle-seat')]) {
    if (node.getAttribute('data-id') !== id) continue;
    const item = node.parentNode && node.parentNode !== strip ? node.parentNode : node;
    item.remove();
  }
}

// The last person clears the strip and leaves one closing line. Anyone else
// only leaves their own seat. Nothing here writes the address.
export function leaveCircle(root, seats, id) {
  const doc = root.ownerDocument ?? globalThis.document;
  const view = depart(seats, id);
  if (!view.left) return view;
  if (view.closed) {
    const { strip, line } = ensureCircleClose(doc, root);
    clearStrip(strip);
    showClosing(line);
    silenceJoin(doc, root, line);
    return view;
  }
  removeSeat(find(doc, root, 'circle-presence'), id);
  hideClosing(find(doc, root, 'circle-closing'));
  return view;
}

// Watches the presence strip. A fall from someone to no one closes the circle.
export function bindCircleClose(doc) {
  const root = doc.body ?? doc.documentElement ?? doc;
  const { strip, line } = ensureCircleClose(doc, root);
  let prior = seatsIn(strip);

  const note = () => {
    const next = seatsIn(strip);
    const closed = prior.length > 0 && next.length === 0;
    prior = closed ? [] : next;
    if (closed) {
      clearStrip(strip);
      showClosing(line);
      silenceJoin(doc, root, line);
      return { seats: [], closed: true, line: CLOSING_LINE };
    }
    if (next.length > 0) hideClosing(line);
    return { seats: next, closed: false, line: '' };
  };

  const Observer = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (typeof Observer === 'function') {
    try {
      const observer = new Observer(() => { note(); });
      observer.observe(strip, { childList: true, subtree: true });
    } catch {
      // A stand-in document has no observer. note() still closes the circle.
    }
  }
  return { note, strip, line };
}
