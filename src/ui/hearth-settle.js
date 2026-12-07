// A click on the hearth settles it about a pixel, then eases it back.
// The move is a transform. Opacity and brightness stay where they are.

export const HEARTH_SETTLE_MS = 560;

const pending = new WeakMap();

export function playHearthSettle(hearth, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (!hearth?.classList) return false;
  const running = pending.get(hearth);
  if (running) clearTimer(running);
  hearth.classList.remove('is-settling');
  void hearth.offsetWidth;
  hearth.classList.add('is-settling');
  const handle = setTimer(() => {
    if (pending.get(hearth) !== handle) return;
    hearth.classList.remove('is-settling');
    pending.delete(hearth);
  }, HEARTH_SETTLE_MS);
  pending.set(hearth, handle);
  return true;
}

function boxContains(node, x, y) {
  const rect = node?.getBoundingClientRect?.();
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

// The enter control covers the room. A point on the hearth, and not on a chair in front of it, is the click.
export function clickLandsOnHearth(root, hearth, event) {
  if (event?.target?.closest?.('.tableau-hearth') === hearth) return true;
  const x = event?.clientX;
  const y = event?.clientY;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !boxContains(hearth, x, y)) return false;
  const seats = root?.querySelectorAll?.('.tableau-seat') ?? [];
  for (const seat of seats) {
    if (boxContains(seat, x, y)) return false;
  }
  return true;
}

export function bindHearthSettle(root, timers = {}) {
  const hearth = root?.querySelector?.('.tableau-hearth');
  if (!hearth || !root.addEventListener) return hearth ? { hearth } : null;
  if (hearth.dataset.hearthSettle === 'bound') return { hearth };
  hearth.dataset.hearthSettle = 'bound';
  const onClick = (event) => {
    if (!clickLandsOnHearth(root, hearth, event)) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    playHearthSettle(hearth, timers);
  };
  root.addEventListener('click', onClick, true);
  return { hearth, onClick };
}
