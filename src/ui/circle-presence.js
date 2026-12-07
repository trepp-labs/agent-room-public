// After a join, the house shows who is seated in the current circle.
// The strip stays in the room. It does not open a thread and it does not change the address.
//
// Integrator: one call in src/ui/app.js, inside boot(), after startCircleJoin
// (or after bindDoorway until that control is in):
//   import { bindCirclePresence } from './circle-presence.js';
//   bindCirclePresence(document, { api });

import { takeInitialCircleJoin } from './circle-join.js';
import { markSeat } from './seat-presence.js';

const CIRCLE_ID = /^[\w-]{1,80}$/;

export function seatsForCircle(circle, agents) {
  const ids = Array.isArray(circle?.seats) ? circle.seats : [];
  const byId = new Map();
  for (const agent of agents ?? []) {
    if (agent && typeof agent.id === 'string' && !byId.has(agent.id)) byId.set(agent.id, agent);
  }
  const seats = [];
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !CIRCLE_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    const agent = byId.get(id);
    seats.push(agent ? { ...agent, id } : { id, name: id, initials: '', presence: { status: 'idle' } });
  }
  return seats;
}

function seatNode(doc, seat) {
  const item = doc.createElement('li');
  const chip = doc.createElement('span');
  chip.className = 'circle-seat';
  chip.setAttribute('data-id', seat.id);
  const mini = doc.createElement('span');
  mini.className = 'mini';
  mini.textContent = seat.initials || '';
  const name = doc.createElement('span');
  name.className = 'circle-seat-name';
  name.textContent = seat.name || seat.id;
  chip.append(mini, name);
  markSeat(chip, seat);
  item.append(chip);
  return item;
}

function roomNode(root, room) {
  const nodes = root.querySelectorAll?.('[data-room]') ?? [];
  return [...nodes].find((node) => node.getAttribute('data-room') === room) ?? null;
}

export function ensureCirclePresence(doc, root) {
  const found = root.querySelector?.('#circle-presence') ?? doc.getElementById?.('circle-presence');
  if (found) return found;
  const strip = doc.createElement('ul');
  strip.id = 'circle-presence';
  strip.className = 'circle-presence';
  strip.setAttribute('aria-label', 'In the circle');
  strip.hidden = true;
  const circle = root.querySelector?.('#house-circle');
  if (circle) {
    circle.append(strip);
    return strip;
  }
  const hearth = roomNode(root, 'hearth');
  const paper = hearth?.querySelector?.('#hearth-paper');
  if (hearth && paper) hearth.insertBefore(strip, paper);
  else (hearth ?? root).append?.(strip);
  return strip;
}

export function paintCirclePresence(root, { joined, circleId, seats } = {}) {
  const doc = root.ownerDocument ?? globalThis.document;
  const strip = ensureCirclePresence(doc, root);
  const show = joined === true && Array.isArray(seats) && seats.length > 0 && CIRCLE_ID.test(circleId ?? '');
  strip.replaceChildren(...(show ? seats.map((seat) => seatNode(doc, seat)) : []));
  if (show) {
    strip.hidden = false;
    strip.removeAttribute('hidden');
    strip.setAttribute('data-circle', circleId);
  } else {
    strip.hidden = true;
    strip.setAttribute('hidden', '');
    strip.removeAttribute('data-circle');
  }
  return strip;
}

function watchJoin(doc, root, refresh) {
  const box = root.querySelector?.('#house-circle');
  const Observer = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (!box || typeof Observer !== 'function') return;
  try {
    const observer = new Observer(() => { void refresh(); });
    observer.observe(box, { attributes: true, attributeFilter: ['data-joined'] });
  } catch {
    // A stand-in document has no observer. The first read still paints the strip.
  }
}

// Reads the join, then the seats of that circle. A missing join leaves the strip empty.
export function bindCirclePresence(doc, { api } = {}) {
  const root = doc.body ?? doc.documentElement ?? doc;
  ensureCirclePresence(doc, root);
  let ticket = 0;

  async function refresh(initial) {
    const mine = ++ticket;
    let circle = null;
    try {
      circle = initial ? initial.circle : await api?.('/api/circle');
    } catch {
      circle = null;
    }
    if (mine !== ticket) return null;
    const circleId = typeof circle?.circleId === 'string' && CIRCLE_ID.test(circle.circleId) ? circle.circleId : '';
    if (circle?.joined !== true || !circleId) {
      return paintCirclePresence(root, { joined: false, seats: [] });
    }
    let chat = null;
    let agents = [];
    try {
      [chat, agents] = await Promise.all([
        api(`/api/chats/${circleId}`),
        api('/api/agents'),
      ]);
    } catch {
      chat = null;
      agents = [];
    }
    if (mine !== ticket) return null;
    const same = chat?.shared === true && chat.id === circleId;
    return paintCirclePresence(root, {
      joined: same,
      circleId,
      seats: same ? seatsForCircle(chat, agents) : [],
    });
  }

  watchJoin(doc, root, refresh);
  const ready = refresh(takeInitialCircleJoin(root, api));
  return Object.assign(ready, { refresh: () => refresh() });
}
