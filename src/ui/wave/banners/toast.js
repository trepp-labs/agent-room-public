import { canDispatchShortcut } from '../../keys.js';

export const TOAST_MS = 7000;
const EXIT_MS = 240;

export function createToastQueue(paint, { duration = TOAST_MS, exit = () => EXIT_MS } = {}) {
  const pending = [];
  const holds = new Set();
  let current;
  let timer;
  let leaving = false;
  let started;
  let remaining;

  function schedule() {
    if (!current || holds.size || leaving) return;
    started = Date.now();
    timer = setTimeout(dismiss, remaining);
  }

  function next() {
    current = pending.shift();
    remaining = duration;
    leaving = false;
    holds.clear();
    paint(current, pending.length, leaving);
    schedule();
  }

  function dismiss() {
    if (!current || leaving) return;
    clearTimeout(timer);
    leaving = true;
    paint(current, pending.length, leaving);
    timer = setTimeout(next, exit());
  }

  return {
    push(event) {
      pending.push(event);
      if (!current) next();
      else if (!leaving) paint(current, pending.length, false);
    },
    hold(reason, active) {
      if (!current || leaving) return;
      const wasHeld = holds.size > 0;
      if (active) holds.add(reason);
      else holds.delete(reason);
      if (!wasHeld && holds.size) {
        clearTimeout(timer);
        remaining = Math.max(0, remaining - (Date.now() - started));
      } else if (wasHeld && !holds.size) schedule();
    },
    dismiss,
    close() {
      clearTimeout(timer);
      pending.length = 0;
      next();
    },
  };
}

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function button(label, action, className = 'wave-banner-button') {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

export function closeOnEscape(dialog, dismiss = () => dialog.close()) {
  dialog.addEventListener('keydown', (event) => {
    if (event.code !== 'Escape' || !canDispatchShortcut(event, { allowTyping: true })) return;
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  });
}

export function portrait(event, kit, size = 48) {
  const node = element('span', 'wave-banner-portrait', event.initials || 'AR');
  node.setAttribute('aria-hidden', 'true');
  const figure = event.seat && kit?.portrait?.(event.seat, { size, label: false });
  if (figure) node.append(figure);
  else if (event.portrait) {
    const image = element('img');
    image.alt = '';
    image.src = event.portrait;
    image.addEventListener('error', () => image.remove(), { once: true });
    node.append(image);
  }
  return node;
}

export function paintToast(host, { openPop, onShown, onEscape, reduced, getFigures, inPlace }) {
  const polite = element('div', 'wave-banner-sr');
  polite.setAttribute('role', 'status');
  polite.setAttribute('aria-atomic', 'true');
  const alert = element('div', 'wave-banner-sr');
  alert.setAttribute('role', 'alert');
  alert.setAttribute('aria-atomic', 'true');
  const card = element('aside', 'wave-banner-toast');
  card.hidden = true;
  card.dataset.layer = 'flash';
  host.append(polite, alert, card);

  let active;
  let count;
  let announceTimer;
  let lastSpeech = -Infinity;
  let previousFocus;
  const queue = createToastQueue((event, waiting, leaving) => {
    if (!event) {
      card.hidden = true;
      card.replaceChildren();
      active = null;
      return;
    }
    if (leaving) {
      card.dataset.leaving = 'true';
      if (card.contains(document.activeElement)) {
        if (previousFocus?.isConnected && previousFocus !== document.body) previousFocus.focus({ preventScroll: true });
        if (card.contains(document.activeElement) || document.activeElement === document.body) onEscape();
      }
      return;
    }
    if (event !== active) {
      active = event;
      card.dataset.kind = event.kind;
      delete card.dataset.leaving;
      card.style.setProperty('--moment-ink', event.color);
      const copy = element('div', 'wave-banner-copy');
      copy.append(element('strong', 'wave-banner-title', event.title));
      if (event.detail) copy.append(element('span', 'wave-banner-detail', event.detail));
      count = element('span', 'wave-banner-count');
      count.setAttribute('aria-hidden', 'true');
      const place = inPlace();
      card.replaceChildren(portrait(place ? event : { initials: event.initials }, place ? getFigures() : null), copy, count);
      if (place && event.layers.pop.image) {
        const thumbnail = button('Open moment image', () => openPop(event), 'wave-banner-thumbnail');
        const image = element('img');
        image.alt = '';
        image.src = event.layers.pop.image;
        thumbnail.replaceChildren(image);
        thumbnail.setAttribute('aria-label', `Open image for ${event.title}`);
        card.append(thumbnail);
      }
      card.hidden = false;
      clearTimeout(announceTimer);
      announceTimer = setTimeout(() => {
        if (active !== event || card.dataset.leaving || card.hidden) return;
        polite.textContent = '';
        alert.textContent = '';
        const target = event.kind === 'failure' ? alert : polite;
        target.textContent = [event.title, event.detail].filter(Boolean).join(' ');
        lastSpeech = Date.now();
      }, Math.max(40, 1500 - (Date.now() - lastSpeech)));
      onShown(event);
    }
    count.textContent = waiting ? `+${waiting}` : '';
    count.hidden = !waiting;
  }, { exit: () => reduced() ? 0 : EXIT_MS });

  card.addEventListener('pointerenter', () => queue.hold('hover', true));
  card.addEventListener('pointerleave', () => queue.hold('hover', false));
  // Where focus was before the card took it. Esc in a field only blurs it (wave nav), so focus can come to the card
  // from <body> with no relatedTarget; the last control focused outside the card is then where it goes back.
  const outside = (node) => node && node !== document.body && !card.contains(node) && !node.closest?.('.wave-banner-replay');
  let lastOutside;
  document.addEventListener('focusout', (event) => { if (outside(event.target)) lastOutside = event.target; }, true);
  card.addEventListener('focusin', (event) => {
    const from = event.relatedTarget ?? lastOutside;
    if (outside(from)) previousFocus = from;
    queue.hold('focus', true);
  });
  card.addEventListener('focusout', (event) => {
    if (!card.contains(event.relatedTarget)) queue.hold('focus', false);
  });
  card.addEventListener('keydown', (event) => {
    if (event.code !== 'Escape' || card.hidden) return;
    const overlays = document.querySelectorAll(
      'dialog[open], [role="dialog"], [aria-modal="true"], [data-wave-sheet], .palette, .acp-stop-confirm',
    );
    const blockedByDialog = [...overlays].some((node) => !node.contains(card) &&
      (node.checkVisibility?.({ visibilityProperty: true }) ??
        (node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible')));
    if (!canDispatchShortcut(event, { blockedByDialog })) return;
    event.preventDefault();
    event.stopPropagation();
    queue.dismiss();
  });
  return queue;
}
