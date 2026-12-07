// Themed crossings. One inert veil over the page plays a short light; the page under it
// never moves, so work is usable from the first frame.

// 160 ms, so a crossing that starts a few frames after the press (the route has to land) still ends inside 240 ms.
export const CROSSING_MS = 160;
// The return home is shorter: its veil can only start on the frame after the press and resolves a frame
// after it ends, so 120 ms keeps the whole return near 180 ms, well inside 240.
export const RETURN_MS = 120;

// Core's mode detector (WORK_SELECTOR) treats the thread, ACP and room inbox views as work; the rest is the house.
export const isWorkHash = (hash) => /^#\/(threads\/|acp|inbox$)/.test(hash || '');

// Which veil a moment gets, or null for a plain cut.
export function kindFor(moment) {
  switch (moment.type) {
    case 'mode':
      // Work starts still: arriving in work never animates. Steer focus (no move) stays still too.
      return moment.moved && moment.to === 'place' ? 'home' : null;
    case 'navigate':
      // The door plays in the house while the work route loads, and is cut the moment work shows.
      if (moment.mode !== 'place' || moment.from === moment.to) return null;
      if (isWorkHash(moment.to)) return 'door';
      return isWorkHash(moment.from) ? null : 'area';
    case 'entrance':
      return 'entrance';
    case 'time':
      return moment.mode === 'place' ? 'time' : null;
    default:
      return null;
  }
}

export const crossingMs = ({ transitions, reduced }) => (transitions && !reduced ? CROSSING_MS : 0);

const EASE = 'cubic-bezier(0.2, 0.7, 0.2, 1)';
const FRAMES = {
  // A door of light opens at the centre and pushes past you.
  door: [
    { opacity: 0, transform: 'scale(0.6)' },
    { opacity: 1, transform: 'scale(1)', offset: 0.35 },
    { opacity: 0, transform: 'scale(1.35)' },
  ],
  // The house lamps come up as you step back in.
  home: [{ opacity: 1 }, { opacity: 0 }],
  entrance: [
    { opacity: 0, transform: 'scale(0.8)' },
    { opacity: 1, transform: 'scale(1)', offset: 0.3 },
    { opacity: 0, transform: 'scale(1.2)' },
  ],
  area: [
    { opacity: 0, transform: 'translateX(-4%)' },
    { opacity: 1, transform: 'translateX(0)', offset: 0.4 },
    { opacity: 0, transform: 'translateX(4%)' },
  ],
  time: [{ opacity: 0 }, { opacity: 1, offset: 0.4 }, { opacity: 0 }],
};

const TINTS = { morning: '#ffe2a8', afternoon: '#ffc56e', evening: '#d98a52', 'last-light': '#d98a52', night: '#24325c' };
export const tintFor = (name) => TINTS[name] ?? null;

export function createVeil(doc) {
  const el = doc.createElement('div');
  el.id = 'crossing-veil';
  el.className = 'crossing-veil';
  el.setAttribute('aria-hidden', 'true');
  el.inert = true;
  el.hidden = true;
  doc.body.append(el);
  let current = null;

  function cancel() {
    current?.cancel();
    current = null;
    el.hidden = true;
  }

  function play(kind, ms, tint = null) {
    if (!FRAMES[kind] || !(ms > 0) || typeof el.animate !== 'function') return null;
    cancel();
    el.dataset.kind = kind;
    if (tint) el.style.setProperty('--crossing-tint', tint);
    else el.style.removeProperty('--crossing-tint');
    el.hidden = false;
    const animation = el.animate(FRAMES[kind], { duration: ms, easing: EASE });
    // The crossing counts from now, not from the first frame the compositor commits: that frame also
    // paints the destination (the room's style and layout), and a pending start would add its whole
    // cost, and any wait for it on a busy machine, on top of the veil. A late first frame shows the
    // veil part-way through instead, and the crossing still ends `ms` after the move.
    const clock = doc.defaultView?.performance;
    if (clock && doc.timeline) animation.startTime = clock.now();
    current = animation;
    const done = () => { if (current === animation) cancel(); };
    animation.finished.then(done, done);
    return animation;
  }

  return { el, play, cancel, playing: () => current !== null };
}
