// The line above the hearth paper. It fades on its own. It is not a fourth line on the paper.
// Reduced motion leaves it still. There is no click.

import { FADE_MS, FIGHT_STOPPED } from './fade-banner.js';

const shown = new WeakSet();

function find(root, id) {
  return root.getElementById?.(id) ?? root.querySelector?.(`#${id}`) ?? null;
}

function prefersReducedMotion() {
  try {
    return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
  } catch {
    return false;
  }
}

// The word is on the paper from the start. It is held when that line has stopped.
export function paperHoldsStopped(root = globalThis.document) {
  const word = find(root, 'hearth-stopped-line');
  if (!word) return false;
  const text = typeof word.textContent === 'string' ? word.textContent.trim() : '';
  return text === 'stopped' && word.getAttribute('data-stopped') === 'true';
}

export function placeFightStopped(root = globalThis.document, {
  reduced = prefersReducedMotion(),
  setTimer = setTimeout,
} = {}) {
  const paper = find(root, 'hearth-paper');
  if (!paper?.parentNode || shown.has(paper) || !paperHoldsStopped(root)) return null;
  const doc = paper.ownerDocument ?? globalThis.document;
  const banner = doc.createElement('p');
  banner.className = 'fight-stopped';
  banner.setAttribute('role', 'status');
  banner.setAttribute('data-banner', 'fight');
  banner.textContent = FIGHT_STOPPED;
  paper.parentNode.insertBefore(banner, paper);
  shown.add(paper);
  if (!reduced) {
    const timer = setTimer(() => banner.remove(), FADE_MS);
    if (typeof timer?.unref === 'function') timer.unref();
  }
  return banner;
}

export function watchFightStopped(root = globalThis.document, options = {}) {
  placeFightStopped(root, options);
  const word = find(root, 'hearth-stopped-line');
  const Observer = globalThis.MutationObserver;
  if (!word || !Observer) return null;
  const observer = new Observer(() => placeFightStopped(root, options));
  observer.observe(word, {
    attributes: true,
    attributeFilter: ['data-stopped'],
    childList: true,
    characterData: true,
    subtree: true,
  });
  return observer;
}

const page = globalThis.document;
if (page?.getElementById?.('hearth-paper')) watchFightStopped(page);
