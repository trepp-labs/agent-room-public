// One line on the hearth while the house hour is morning.
// Morning is the house clock: 7:00 through 11:59 Pacific.
// Afternoon, last light, and night leave the line empty.
// The line does not speak, fetch, post, or keep a timer.

import { pacificClock, phaseOf } from './house-hours.js';

export const MORNING_LINE = 'The morning is on the hearth.';

const SLOT = /<p id="hearth-morning" class="hearth-line"(?: hidden)?>[^<]*<\/p>/;

const ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

function escapeHtml(text) {
  return text.replace(/[&<>"]/g, (character) => ESCAPE[character]);
}

export function morningLine(phase) {
  return phase === 'morning' ? MORNING_LINE : '';
}

function lineAt(now) {
  const clock = pacificClock(now);
  return morningLine(phaseOf(clock.hour, clock.minute));
}

function find(root, id) {
  return root.getElementById?.(id) ?? root.querySelector?.(`#${id}`) ?? null;
}

function hide(node, value) {
  node.hidden = value;
  if (value) node.setAttribute('hidden', '');
  else node.removeAttribute('hidden');
}

export function paintMorningLine(root = globalThis.document, now = new Date()) {
  const node = find(root, 'hearth-morning');
  if (!node) return '';
  const text = lineAt(now);
  if (node.textContent !== text) node.textContent = text;
  hide(node, text.length === 0);
  return text;
}

function tag(text) {
  if (!text) return '<p id="hearth-morning" class="hearth-line" hidden></p>';
  return `<p id="hearth-morning" class="hearth-line">${escapeHtml(text)}</p>`;
}

// The first page already carries the line when the hour is morning.
export function stampMorningLine(html, { now = new Date() } = {}) {
  if (!SLOT.test(html)) throw new Error('hearth morning line missing');
  return html.replace(SLOT, () => tag(lineAt(now)));
}

function watchPhase(node, paint) {
  if (typeof MutationObserver !== 'function') return;
  const watch = new MutationObserver(paint);
  watch.observe(node, { attributes: true, attributeFilter: ['data-phase'] });
}

// Follows the phase the house clock already writes. A second start does nothing.
export function startMorningLine(doc = globalThis.document, {
  now = () => new Date(),
  observe = watchPhase,
} = {}) {
  const house = doc.getElementById?.('house') ?? null;
  if (!house || house.dataset.morningBound === '1') return;
  house.dataset.morningBound = '1';
  const paint = () => paintMorningLine(doc, now());
  paint();
  observe(house, paint);
}
