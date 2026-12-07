// Hearth and night desk for House Hours.
// The hearth is where a seat sits to talk or decide. The night desk is what stays out after dark.
// Morning and afternoon light the table, so this desk stays dark then. Last light and night light the desk.
// The porch is not a phase and is not touched. No clock, note, or ritual button lives here.
// A room that already has its title stays as it is. This only fills the seat list and the empty line.

import { litRoom, pacificClock, phaseOf } from './house-hours.js';
import { markSeat } from './seat-presence.js';

export const HOUSE_TZ = 'America/Los_Angeles';

const NIGHT_DESK = 'night-desk';
const HEARTH = 'hearth';
const NIGHT_ALIASES = new Set([NIGHT_DESK, 'nightdesk']);

// One sentence each. The seat chip is separate from this line.
export const ROOM_EMPTY = {
  porch: 'No one is on the porch.',
  table: 'No one is at the table.',
  hearth: 'No one is sitting.',
  'night-desk': 'No one is at the desk.',
};
// Same edges as the house clock. This does not keep a second table of hours.
export function housePhase(now = Date.now()) {
  const clock = pacificClock(new Date(now));
  return phaseOf(clock.hour, clock.minute);
}

export function phaseLitRoom(phase) {
  return litRoom(phase);
}

export function nightDeskLit(phase) {
  return phaseLitRoom(phase) === NIGHT_DESK;
}

// Whereabouts, when another slice has saved it. Absent means this seat is not in these two rooms.
export function seatRoom(agent) {
  if (!agent || typeof agent !== 'object') return '';
  const raw = agent.room ?? agent.whereabouts ?? agent.presence?.room ?? '';
  const room = String(raw).trim().toLowerCase().replace(/\s+/g, '-');
  return NIGHT_ALIASES.has(room) ? NIGHT_DESK : room;
}

export function seatsIn(agents, room) {
  if (!Array.isArray(agents)) return [];
  return agents.filter((agent) => seatRoom(agent) === room);
}

export function seatLine(agent, unread = 0) {
  const status = agent?.presence?.status || 'idle';
  if (unread) return `${status} · ${unread} unread`;
  const detail = agent?.presence?.detail;
  return detail ? `${status} · ${detail}` : status;
}

function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined) continue;
    if (key === 'class') node.className = String(value);
    else node.setAttribute(key, String(value));
  }
  for (const kid of kids) node.append(kid);
  return node;
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function setHidden(node, hidden) {
  node.hidden = hidden;
  if (hidden) node.setAttribute('hidden', '');
  else node.removeAttribute('hidden');
}

function seatItem(agent, unread) {
  const link = el('a', {
    class: 'chip house-seat',
    href: `#/agents/${agent.id}`,
    'data-id': agent.id,
  });
  const ink = agent.appearance?.ink;
  if (agent.color) link.style.setProperty('--agent', agent.color);
  if (ink) link.style.setProperty('--ink', ink);
  const mark = el('span', { class: 'mini' }, agent.avatar || agent.initials || '');
  if (agent.color) mark.style.setProperty('background', agent.color);
  if (ink) mark.style.setProperty('color', ink);
  link.setAttribute('data-door', 'artifact');
  link.append(mark, `${agent.name} · ${seatLine(agent, unread)}`);
  markSeat(link, agent);
  return el('li', {}, link);
}

export function fillSeats(list, agents, unread = {}) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const activeId = active?.closest?.('[data-id]')?.getAttribute?.('data-id') ?? '';
  list.replaceChildren(...agents.map((agent) => seatItem(agent, unread[agent.id] ?? 0)));
  if (!activeId) return;
  const again = [...list.querySelectorAll('.house-seat')].find((node) => node.getAttribute('data-id') === activeId);
  again?.focus?.();
}

function mergedBody(root, room) {
  const nodes = root.querySelectorAll?.('[data-room-body]') ?? [];
  return [...nodes].find((node) => node.getAttribute('data-room-body') === room) ?? null;
}

function seatListNode(root, room, id, label) {
  const body = mergedBody(root, room);
  const named = root.querySelector(`#${id}`);
  const found = named ?? [...(body?.children ?? [])].find((node) => node.classList.contains('house-seats'));
  if (found) {
    if (!found.id) found.id = id;
    if (!found.getAttribute('aria-label')) found.setAttribute('aria-label', label);
    return found;
  }
  const list = el('ul', { id, class: 'chips house-seats', 'aria-label': label });
  (body ?? root).append(list);
  return list;
}

function emptyLineNode(root, room, id) {
  const named = root.querySelector(`#${id}`);
  if (named) return named;
  const body = mergedBody(root, room);
  if (!body) return null;
  const found = [...body.children].find((node) => node.classList.contains('house-empty'));
  if (found) {
    if (!found.id) found.id = id;
    return found;
  }
  const line = el('p', { id, class: 'hint house-empty' }, ROOM_EMPTY[room]);
  body.append(line);
  return line;
}

function paintRoomSeats(root, { room, listId, label, emptyId, agents, unread }) {
  const seats = seatsIn(agents, room);
  const list = seatListNode(root, room, listId, label);
  fillSeats(list, seats, unread ?? {});
  const empty = emptyLineNode(root, room, emptyId);
  if (empty) {
    const line = ROOM_EMPTY[room];
    if (empty.textContent !== line) setText(empty, line);
    setHidden(empty, seats.length > 0);
  }
  setHidden(list, seats.length === 0);
}

function ensureHearth(root) {
  if (root.querySelector('#hearth-title')) return;
  root.classList.add('house-room', 'house-hearth');
  root.setAttribute('data-room', HEARTH);
  root.setAttribute('role', 'region');
  root.setAttribute('aria-labelledby', 'hearth-title');
  root.append(
    el('h2', { id: 'hearth-title' }, 'Hearth'),
    el('p', { class: 'hint' }, 'Where people sit to talk or decide.'),
    el('ul', { id: 'hearth-seats', class: 'chips house-seats', 'aria-label': 'Sitting at the hearth' }),
    el('p', { id: 'hearth-empty', class: 'house-empty hint' }, ROOM_EMPTY.hearth),
  );
}

export function paintHearth(root, { agents = [], unread = {} } = {}) {
  if (!root.querySelector('#hearth-title')) ensureHearth(root);
  paintRoomSeats(root, {
    room: HEARTH,
    listId: 'hearth-seats',
    label: 'Sitting at the hearth',
    emptyId: 'hearth-empty',
    agents,
    unread,
  });
}

function ensureNightDesk(root) {
  if (root.querySelector('#night-desk-title')) return;
  root.classList.add('house-room', 'house-night-desk');
  root.setAttribute('data-room', NIGHT_DESK);
  root.setAttribute('role', 'region');
  root.setAttribute('aria-labelledby', 'night-desk-title');
  root.append(
    el('h2', { id: 'night-desk-title' }, 'Night desk'),
    el('p', { class: 'hint' }, 'What stays out after dark.'),
    el('p', { id: 'night-desk-lamp', class: 'house-lamp', role: 'status' }),
    el('div', { id: 'night-desk-papers', class: 'house-papers' },
      el('p', { id: 'night-desk-paper-line', class: 'house-empty hint' }, 'The overnight brief sits here.')),
    el('ul', { id: 'night-desk-seats', class: 'chips house-seats', 'aria-label': 'At the night desk' }),
    el('p', { id: 'night-desk-empty', class: 'house-empty hint' }, ROOM_EMPTY[NIGHT_DESK]),
  );
}

// The lamp follows the phase. This paint does not move the brief.
// A brief Warren already placed stays where he put it when the hour changes.
export function paintNightDesk(root, { agents = [], unread = {}, phase } = {}) {
  if (!root.querySelector('#night-desk-title')) ensureNightDesk(root);
  const lit = nightDeskLit(phase);
  root.classList.toggle('is-lit', lit);
  root.classList.toggle('is-dim', !lit);
  root.setAttribute('data-lit', lit ? 'true' : 'false');
  const lamp = root.querySelector('#night-desk-lamp');
  if (lamp) setText(lamp, lit ? 'Lamp on' : 'Lamp out');
  paintRoomSeats(root, {
    room: NIGHT_DESK,
    listId: 'night-desk-seats',
    label: 'At the night desk',
    emptyId: 'night-desk-empty',
    agents,
    unread,
  });
  const line = root.querySelector('#night-desk-paper-line');
  if (line) {
    const holding = root.querySelector('#night-desk-papers')?.querySelector('morning-brief');
    setHidden(line, !lit || Boolean(holding));
  }
}
