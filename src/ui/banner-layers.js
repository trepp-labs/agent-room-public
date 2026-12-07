// A moment is four layers. The flash is instant. A small image can pop, and you may click it.
// Come back later and a scene of about a minute plays. The moment is also a mark on the day.

import { placeFadeBanner } from './fade-banner.js';

export const FLASH_MS = 900;
export const SCENE_MS = 60_000;
export const SCENE_LINE_MS = 6_000;
export const MOMENT_KEY = 'agent-room-moment';

export const LAYER = {
  flash: { weight: 'instant', motion: 'flash' },
  pop: { weight: 'light', motion: 'pop' },
  scene: { weight: 'held', motion: 'scene' },
  timeline: { weight: 'mark', motion: 'mark' },
};

export const POP_IMAGES = [
  '/ui/pops/raven.jpg',
  '/ui/pops/rooster.jpg',
  '/ui/pops/mark.jpg',
  '/ui/pops/silence.jpg',
  '/ui/pops/lanes.jpg',
  '/ui/pops/bug.jpg',
  '/ui/pops/snake.jpg',
];

export function popImage(text) {
  const source = String(text || '');
  let n = 0;
  for (let i = 0; i < source.length; i += 1) n = (n + source.charCodeAt(i)) >>> 0;
  return POP_IMAGES[n % POP_IMAGES.length];
}

export function sceneDue(moment, { atMenu }) {
  return Boolean(moment && moment.left && !moment.scenePlayed && atMenu);
}

function memoryStore() {
  const bag = new Map();
  return {
    getItem: (key) => (bag.has(key) ? bag.get(key) : null),
    setItem: (key, value) => { bag.set(key, String(value)); },
  };
}

function browserStore() {
  try {
    if (globalThis.localStorage) return globalThis.localStorage;
  } catch {
    // A blocked store still keeps the moment for this page.
  }
  return null;
}

let store = memoryStore();

function readMoment() {
  try {
    const raw = store.getItem(MOMENT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveMoment(moment) {
  store.setItem(MOMENT_KEY, JSON.stringify(moment));
  return moment;
}

function hashOf(doc) {
  return doc?.location?.hash || doc?.defaultView?.location?.hash || globalThis.location?.hash || '';
}

function atMenu(hash) {
  const value = hash || '#/';
  return value === '#' || value === '#/' || value === '#/inbox';
}

function host(doc) {
  return doc?.body ?? doc;
}

function paintFlash(doc, text, setTimer) {
  const node = doc.createElement('p');
  node.className = 'banner-flash';
  node.setAttribute('data-weight', LAYER.flash.weight);
  node.setAttribute('data-motion', LAYER.flash.motion);
  node.setAttribute('role', 'status');
  node.textContent = text;
  host(doc).append(node);
  setTimer(() => node.remove(), FLASH_MS);
  return node;
}

function paintPop(doc, text) {
  host(doc).querySelector?.('.banner-pop')?.remove();
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'banner-pop';
  button.setAttribute('data-weight', LAYER.pop.weight);
  button.setAttribute('data-motion', LAYER.pop.motion);
  // The picture is decoration picked by a hash (a raven, a rooster), not a picture of the moment.
  // The button says what it does; its name replaces the image's alt, which still holds the line.
  button.setAttribute('aria-label', 'Close the picture');
  const image = doc.createElement('img');
  image.alt = text;
  image.src = popImage(text);
  button.append(image);
  button.onclick = () => button.remove();
  // Where it lands: in flow at the end of the header's Honest Now strip, like the scene's line, so it never sits
  // on a control or the Awareness rail (review v5: the bottom-right corner is that rail on Home at every width).
  // A page without the strip keeps the fixed corner.
  const strip = doc.getElementById?.('now-strip') ?? null;
  (strip ?? host(doc)).append(button);
  return button;
}

function paintMark(doc, text, color) {
  const list = doc.getElementById?.('house-timeline') ?? doc.querySelector?.('#house-timeline');
  if (!list) return null;
  const item = doc.createElement('li');
  item.className = 'banner-mark';
  item.setAttribute('data-weight', LAYER.timeline.weight);
  item.setAttribute('data-motion', LAYER.timeline.motion);
  if (color) item.style?.setProperty?.('--mark', color);
  const label = doc.createElement('span');
  label.textContent = text;
  item.append(label);
  list.append(item);
  const marks = [...list.children];
  for (const extra of marks.slice(0, Math.max(0, marks.length - 8))) extra.remove();
  return item;
}

function tagFlash(banner) {
  if (!banner?.setAttribute) return;
  banner.setAttribute('data-weight', LAYER.flash.weight);
  banner.setAttribute('data-motion', LAYER.flash.motion);
}

function paintRest(text, { kind, color, flash, banner, anchor, setTimer = setTimeout, doc } = {}) {
  const line = typeof text === 'string' ? text.trim() : '';
  if (!line) return null;
  const documentRef = doc ?? anchor?.ownerDocument ?? globalThis.document;
  let flashNode = banner ?? null;
  if (flash && anchor) flashNode = placeFadeBanner(anchor, line, { kind, setTimer });
  else if (flash) flashNode = paintFlash(documentRef, line, setTimer);
  tagFlash(flashNode);
  const pop = paintPop(documentRef, line, color);
  const mark = paintMark(documentRef, line, color);
  const moment = saveMoment({
    text: line,
    kind: kind || '',
    color: color || '',
    at: Date.now(),
    left: false,
    scenePlayed: false,
  });
  return { flash: flashNode, pop, mark, moment };
}

export function raiseMoment(text, options = {}) {
  return paintRest(text, { ...options, flash: true });
}

export function accompanyBanner(text, options = {}) {
  return paintRest(text, { ...options, flash: false });
}

export function playScene(doc, moment, { setTimer = setTimeout, ms = SCENE_MS } = {}) {
  if (!moment?.text) return null;
  let scene = doc.getElementById?.('banner-scene') ?? doc.querySelector?.('#banner-scene');
  if (!scene) {
    scene = doc.createElement('div');
    scene.id = 'banner-scene';
    scene.className = 'banner-scene';
    const line = doc.createElement('p');
    scene.append(line);
    host(doc).append(scene);
  }
  scene.hidden = false;
  scene.removeAttribute('hidden');
  scene.setAttribute('data-weight', LAYER.scene.weight);
  scene.setAttribute('data-motion', LAYER.scene.motion);
  scene.setAttribute('data-duration', String(SCENE_MS));
  const line = scene.querySelector('p') ?? scene;
  line.textContent = moment.text;
  saveMoment({ ...moment, scenePlayed: true, left: true });
  // The line is read once, then leaves the sidebar's words alone; the light keeps its 60 s. A timer, not
  // CSS, so reduced motion (which zeroes animation time) still gets the full read. Each replay re-arms both
  // timers; a stale timer from an earlier play does nothing.
  const play = String(Number(scene.getAttribute('data-play') ?? 0) + 1);
  scene.setAttribute('data-play', play);
  const current = () => scene.getAttribute('data-play') === play;
  if (line !== scene) {
    // Where the line is read: an in-flow status chip at the end of the header's Honest Now strip, so it never
    // sits on other words (a fixed plate covered Steer at every width). The scene's own <p> keeps the text and
    // shows only on a page without the strip.
    const strip = doc.getElementById?.('now-strip') ?? null;
    let shown = line;
    if (strip) {
      shown = strip.querySelector?.('.banner-scene-line') ?? null;
      if (!shown) {
        shown = doc.createElement('span');
        shown.className = 'banner-scene-line';
        shown.setAttribute('role', 'status');
        strip.append(shown);
      }
      shown.textContent = moment.text;
      line.hidden = true;
    }
    shown.hidden = false;
    setTimer(() => { if (current()) shown.hidden = true; }, SCENE_LINE_MS);
  }
  setTimer(() => {
    if (!current()) return;
    scene.hidden = true;
    scene.setAttribute('hidden', '');
  }, ms);
  return scene;
}

export function startBannerLayers(doc = globalThis.document, { setTimer = setTimeout, storage } = {}) {
  store = storage || browserStore() || store;
  const consider = () => {
    const moment = readMoment();
    if (!moment || moment.scenePlayed) return;
    const hash = hashOf(doc);
    if (!atMenu(hash)) {
      if (!moment.left) saveMoment({ ...moment, left: true });
      return;
    }
    if (sceneDue(moment, { atMenu: true })) playScene(doc, moment, { setTimer });
  };
  doc.addEventListener?.('visibilitychange', () => {
    const moment = readMoment();
    if (!moment || moment.scenePlayed) return;
    if (doc.visibilityState === 'hidden') {
      saveMoment({ ...moment, left: true });
      return;
    }
    consider();
  });
  doc.defaultView?.addEventListener?.('hashchange', consider);
  consider();
  return { raise: raiseMoment, accompany: accompanyBanner, consider };
}
