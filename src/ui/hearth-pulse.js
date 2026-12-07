// At night the hearth pulses slowly and shows one quiet line.
// Morning, afternoon, and last light stay still. The house clock already keeps the hour.
// This does not start a timer, speak, move a paper, or light the hearth as the phase room.

import { pacificClock, phaseOf } from './house-hours.js';

export const HEARTH_QUIET_LINE = 'The fire is low.';

export function hearthMotion(phase) {
  switch (phase) {
    case 'night':
      return 'slow';
    case 'morning':
    case 'afternoon':
    case 'last-light':
      return 'still';
    default: {
      const unexpected = phase;
      throw new Error(`unknown house phase ${unexpected}`);
    }
  }
}

function phaseAt(when) {
  if (typeof when === 'string') return when;
  const date = when instanceof Date ? when : new Date(when);
  const clock = pacificClock(date);
  return phaseOf(clock.hour, clock.minute);
}

function findHearth(root) {
  if (!root?.querySelector) return null;
  if (root.classList?.contains('house-hearth') || root.getAttribute?.('data-room') === 'hearth') return root;
  return root.querySelector('.house-hearth');
}

function setHidden(node, hidden) {
  node.hidden = hidden;
  if (hidden) node.setAttribute('hidden', '');
  else node.removeAttribute('hidden');
}

function ensureLine(hearth) {
  const existing = hearth.querySelector('#hearth-quiet');
  if (existing) return existing;
  const doc = hearth.ownerDocument ?? globalThis.document;
  const line = doc.createElement('p');
  line.id = 'hearth-quiet';
  line.className = 'hearth-quiet';
  const purpose = hearth.querySelector('.house-purpose');
  const next = purpose?.nextElementSibling ?? null;
  if (next) hearth.insertBefore(line, next);
  else hearth.append(line);
  return line;
}

// phase may be a house phase or a time. A missing hearth leaves the page alone.
export function paintHearthPulse(root, when = new Date()) {
  const phase = phaseAt(when);
  const motion = hearthMotion(phase);
  const hearth = findHearth(root);
  if (!hearth) return { phase, motion, line: '' };
  hearth.setAttribute('data-pulse', motion);
  if (hearth.dataset) hearth.dataset.pulse = motion;
  const line = ensureLine(hearth);
  if (line.textContent !== HEARTH_QUIET_LINE) line.textContent = HEARTH_QUIET_LINE;
  const show = motion === 'slow';
  setHidden(line, !show);
  return { phase, motion, line: show ? HEARTH_QUIET_LINE : '' };
}

// Follows the phase the clock already wrote on #house. No second timer.
export function startHearthPulse(doc = globalThis.document, now = () => new Date()) {
  const root = doc?.getElementById?.('house');
  if (!root || root.getAttribute('data-hearth-pulse') === 'on') return () => {};
  root.setAttribute('data-hearth-pulse', 'on');
  const paint = () => {
    const phase = root.getAttribute('data-phase') || root.dataset?.phase;
    paintHearthPulse(root, phase || now());
  };
  paint();
  if (typeof MutationObserver !== 'function') return () => {};
  const observer = new MutationObserver(paint);
  observer.observe(root, { attributes: true, attributeFilter: ['data-phase'] });
  return () => observer.disconnect();
}

if (typeof document !== 'undefined' && document.getElementById?.('house') && typeof MutationObserver === 'function') {
  startHearthPulse(document);
}
