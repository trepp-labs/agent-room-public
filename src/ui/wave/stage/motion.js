// Motion rules for the stage. Everything here is event driven: there is no timer loop and
// no animation-frame loop. Ambient breathing, blinking, dust and fire are CSS animations
// that index.css pauses in work mode, under reduced motion and while the page is hidden.

// The part of the world that must stay in view, and the space kept for the dock below it.
export const SAFE = { x: 60, y: 40, width: 1480, height: 820 };
export const DOCK = 144;
export const PHONE = 720;

// Short desktop windows get a slimmer dock (index.css: max-height 700px).
export const dockFor = (width, height) => (height <= 700 && width > PHONE ? 120 : DOCK);

/** Scale and offset that fit the safe area into the window above the dock. */
export function fitStage(width, height) {
  const room = Math.max(1, height - dockFor(width, height));
  const scale = Math.max(0.3, Math.min(width / SAFE.width, room / SAFE.height));
  const left = width / 2 - (SAFE.x + SAFE.width / 2) * scale;
  const top = room / 2 - (SAFE.y + SAFE.height / 2) * scale;
  return { scale: Math.round(scale * 1000) / 1000, left: Math.round(left), top: Math.round(top) };
}

/** May anything travel right now? */
export function canMove({ mode, reduced, hidden }) {
  return mode !== 'work' && !reduced && !hidden;
}

/**
 * Pointer parallax for fine pointers: at most one frame is queued per burst of pointer
 * moves, and nothing is queued while motion is off.
 */
export function createParallax(target, { allowed, win = window }) {
  let frame = 0;
  let next = null;
  const apply = () => {
    frame = 0;
    if (!next || !allowed()) return;
    target.style.setProperty('--ws-px', next.x.toFixed(3));
    target.style.setProperty('--ws-py', next.y.toFixed(3));
  };
  const onMove = (event) => {
    if (event.pointerType !== 'mouse' || !allowed()) return;
    next = { x: event.clientX / win.innerWidth - 0.5, y: event.clientY / win.innerHeight - 0.5 };
    if (!frame) frame = win.requestAnimationFrame(apply);
  };
  return {
    onMove,
    stop() {
      if (frame) win.cancelAnimationFrame(frame);
      frame = 0;
      next = null;
      target.style.setProperty('--ws-px', '0');
      target.style.setProperty('--ws-py', '0');
    },
  };
}
