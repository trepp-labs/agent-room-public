// Sampled frames for the door swing, the hash move, the artifact open, and the circle step.
// The stops hold the curve. Playback stays linear so the ease is not applied twice.

import { DOOR_MS } from './doorway.js';

export const FRAME_MS = DOOR_MS;

export const STOPS = Object.freeze([0, 0.1, 0.2, 0.35, 0.5, 0.65, 0.8, 0.9, 1]);

const SWING = 88;
const HASH_Y = 12;
const OPEN_Y = 16;
const OPEN_SCALE = 0.94;
const GAP_TOP = 7;
const GAP_SIDE = 46;

function unit(amount) {
  return Math.min(1, Math.max(0, Number.isFinite(amount) ? amount : 0));
}

export function easeInOut(amount) {
  const t = unit(amount);
  if (t < 0.5) return 4 * t * t * t;
  const remaining = -2 * t + 2;
  return 1 - (remaining * remaining * remaining) / 2;
}

export function easeOut(amount) {
  const remaining = 1 - unit(amount);
  return 1 - remaining * remaining * remaining;
}

function num(value) {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  return rounded.toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

function percent(t) {
  return `${Math.round(t * 100)}%`;
}

function rule(t, body) {
  return `${percent(t)} { ${body}; }`;
}

function doorFrame(t) {
  const swing = SWING * easeInOut(t);
  return { t, left: swing, right: -swing };
}

function hashFrame(t) {
  // Ease-out arrival. The new page leaves quickly and settles.
  const eased = easeOut(t);
  return { t, opacity: eased, y: HASH_Y * (1 - eased) };
}

function artifactFrame(t) {
  const eased = easeInOut(t);
  return {
    t,
    opacity: eased,
    y: OPEN_Y * (1 - eased),
    scale: OPEN_SCALE + (1 - OPEN_SCALE) * eased,
  };
}

function circleFrame(t) {
  const remain = 1 - easeInOut(t);
  return {
    t,
    top: GAP_TOP * remain,
    right: GAP_SIDE * remain,
    bottom: GAP_TOP * remain,
    left: GAP_SIDE * remain,
  };
}

export function framesOf(motion) {
  switch (motion) {
    case 'door-swing':
      return STOPS.map(doorFrame);
    case 'hash-move':
      return STOPS.map(hashFrame);
    case 'artifact-open':
      return STOPS.map(artifactFrame);
    case 'circle-step':
      return STOPS.map(circleFrame);
    default: {
      const unknown = motion;
      throw new Error(`Unknown motion ${unknown}`);
    }
  }
}

export function keyframeLines(motion) {
  const frames = framesOf(motion);
  switch (motion) {
    case 'door-swing':
      return {
        left: frames.map((frame) => rule(frame.t, `transform: rotateY(${num(frame.left)}deg)`)),
        right: frames.map((frame) => rule(frame.t, `transform: rotateY(${num(frame.right)}deg)`)),
      };
    case 'hash-move':
      return frames.map((frame) => rule(frame.t, `opacity: ${num(frame.opacity)}; transform: translateY(${num(frame.y)}px)`));
    case 'artifact-open':
      return frames.map((frame) => rule(
        frame.t,
        `opacity: ${num(frame.opacity)}; transform: translateY(${num(frame.y)}px) scale(${num(frame.scale)})`,
      ));
    case 'circle-step':
      return frames.map((frame) => rule(frame.t, `clip-path: inset(${num(frame.top)}% ${num(frame.right)}% ${num(frame.bottom)}% ${num(frame.left)}%)`));
    default: {
      const unknown = motion;
      throw new Error(`Unknown motion ${unknown}`);
    }
  }
}

// Plays the hash move on the page. The class comes off when the frames finish,
// so the next hash can start from the first frame again.
export function bindTransitionFrames(doc, { setTimer = setTimeout, clearTimer = clearTimeout, ms = FRAME_MS } = {}) {
  const root = doc.documentElement || doc.body;
  let pending = null;
  let last;
  const play = () => {
    if (!root?.classList) return false;
    root.classList.remove('is-hash-move');
    if (typeof root.offsetWidth === 'number') void root.offsetWidth;
    root.classList.add('is-hash-move');
    if (pending != null) clearTimer(pending);
    pending = setTimer(() => {
      pending = null;
      root.classList.remove('is-hash-move');
    }, ms);
    return true;
  };
  // The first paint records the hash and stays still. A later show plays only when the hash changed.
  const sync = () => {
    const hash = doc.location?.hash || doc.defaultView?.location?.hash || '';
    const moved = last !== undefined && hash !== last;
    last = hash;
    if (!moved || root.classList?.contains('is-doorway')) return false;
    return play();
  };
  return { play, sync };
}
