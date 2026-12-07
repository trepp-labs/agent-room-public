// When the Pacific hour is evening, the house shows a moment that already happened.
// The visit lasts about a minute. It does not start new work and it does not ask a question.
// Reduced motion keeps the visit still.

import { MOMENT_KEY } from './banner-layers.js';
import { housePhase } from './house-light.js';

export const VISIT_MS = 60_000;
export const VISIT_SEEN = 'agent-room-evening-visit';

const PHASES = ['morning', 'afternoon', 'evening', 'night'];

export function pacificDateKey(now = new Date()) {
  const list = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const bag = {};
  for (const part of list) if (part.type !== 'literal') bag[part.type] = part.value;
  if (!bag.year || !bag.month || !bag.day) throw new Error('Pacific date unavailable');
  return `${bag.year}-${bag.month}-${bag.day}`;
}

export function visitLine(moment) {
  const text = typeof moment?.text === 'string' ? moment.text.trim() : '';
  if (!text || text.includes('?')) return '';
  return text;
}

export function eveningVisitDue(phase, moment, seen, today) {
  switch (phase) {
    case 'evening':
      return Boolean(visitLine(moment)) && seen !== today;
    case 'morning':
    case 'afternoon':
    case 'night':
      return false;
    default: {
      const unexpected = phase;
      throw new Error(`unknown house phase ${unexpected}`);
    }
  }
}

export function motionStilled(doc, reduced) {
  if (typeof reduced === 'boolean') return reduced;
  try {
    return Boolean(doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  } catch {
    return false;
  }
}

function browserStore() {
  try {
    if (globalThis.localStorage) return globalThis.localStorage;
  } catch {
    return null;
  }
  return null;
}

function readMoment(storage) {
  if (!storage?.getItem) return null;
  try {
    const raw = storage.getItem(MOMENT_KEY);
    if (!raw) return null;
    const moment = JSON.parse(raw);
    return moment && typeof moment === 'object' ? moment : null;
  } catch {
    return null;
  }
}

function seenOn(doc, storage) {
  const marked = doc.documentElement?.dataset?.eveningVisit;
  if (marked) return marked;
  try {
    return storage?.getItem?.(VISIT_SEEN) ?? '';
  } catch {
    return '';
  }
}

function markSeen(doc, storage, today) {
  const root = doc.documentElement;
  if (root?.dataset) root.dataset.eveningVisit = today;
  try {
    storage?.setItem?.(VISIT_SEEN, today);
  } catch {
    // The page mark still holds this evening.
  }
}

export function paintEveningVisit(doc, text, { reduced = false, setTimer = setTimeout, ms = VISIT_MS } = {}) {
  const line = typeof text === 'string' ? text.trim() : '';
  if (!line || line.includes('?')) return null;
  let node = doc.getElementById?.('evening-visit') ?? null;
  const showing = node && node.hidden !== true && !node.hasAttribute?.('hidden');
  if (showing) return node;
  if (!node) {
    node = doc.createElement('p');
    node.id = 'evening-visit';
    node.className = 'evening-visit';
    const timeline = doc.getElementById?.('house-timeline');
    const house = doc.getElementById?.('house');
    if (timeline?.parentNode?.insertBefore) timeline.parentNode.insertBefore(node, timeline);
    else if (house?.append) house.append(node);
    else doc.body?.append?.(node);
  }
  if (!node.parentNode) return null;
  node.hidden = false;
  node.removeAttribute?.('hidden');
  node.setAttribute('role', 'status');
  node.setAttribute('data-visit', 'evening');
  node.setAttribute('data-duration', String(VISIT_MS));
  node.setAttribute('data-motion', reduced ? 'still' : 'scene');
  node.textContent = line;
  setTimer(() => {
    node.hidden = true;
    node.setAttribute?.('hidden', '');
  }, ms);
  return node;
}

export function startEveningVisit(doc = globalThis.document, {
  now = () => new Date(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  repeat = setInterval,
  stopRepeat = clearInterval,
  storage = browserStore(),
  reduced,
  ms = VISIT_MS,
  every = 30_000,
} = {}) {
  if (!doc) return () => {};
  let hideTimer;
  let poll;
  const tick = () => {
    const when = now();
    const phase = housePhase(when);
    if (!PHASES.includes(phase)) throw new Error(`unknown house phase ${phase}`);
    const today = pacificDateKey(when);
    const moment = readMoment(storage);
    if (!eveningVisitDue(phase, moment, seenOn(doc, storage), today)) return null;
    const node = paintEveningVisit(doc, visitLine(moment), {
      reduced: motionStilled(doc, reduced),
      setTimer: (fn, wait) => {
        hideTimer = setTimer(fn, wait);
        return hideTimer;
      },
      ms,
    });
    if (node) markSeen(doc, storage, today);
    return node;
  };
  tick();
  poll = repeat(tick, every);
  doc.addEventListener?.('visibilitychange', () => {
    if (doc.visibilityState === 'hidden') return;
    tick();
  });
  return () => {
    stopRepeat(poll);
    clearTimer(hideTimer);
  };
}
