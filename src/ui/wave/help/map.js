// The layout map: which W0 regions are on screen now, a schematic of where they sit, and jumping to one.
// chooseZones and schematic are pure; measure and jumpTo take the document as an argument.

export const MAX_KEYED = 6;

const inside = (a, b) => a.x >= b.x - 1 && a.y >= b.y - 1 && a.x + a.w <= b.x + b.w + 1 && a.y + a.h <= b.y + b.h + 1;
const area = (r) => r.w * r.h;

// zones: [{ id, name, description, rect: {x, y, w, h}, onScreen }] in page coordinates, already visible.
// Keeps at most `max`, in this order of preference: on screen now; part of the current mode's task
// (`focus` ids, such as the conversation and composer in work mode); leaf zones (the controls a task uses)
// before the containers around them; then larger first. Returns them in reading order with keys 1..n.
export function chooseZones(zones, { max = MAX_KEYED, focus = [] } = {}) {
  const valid = zones.filter((z) => z && z.rect && z.rect.w > 0 && z.rect.h > 0);
  const leaf = (z) => !valid.some((o) => o !== z && inside(o.rect, z.rect) && area(o.rect) < area(z.rect));
  const score = (z) => (z.onScreen === false ? 0 : 4) + (focus.includes(z.id) ? 2 : 0) + (leaf(z) ? 1 : 0);
  const ranked = [...valid].sort((a, b) => score(b) - score(a) || area(b.rect) - area(a.rect) || a.id.localeCompare(b.id));
  const kept = ranked.slice(0, max);
  const order = (a, b) => (Math.abs(a.rect.y - b.rect.y) > 24 ? a.rect.y - b.rect.y : a.rect.x - b.rect.x) || a.id.localeCompare(b.id);
  return kept.sort(order).map((z, i) => ({ ...z, key: i + 1 }));
}

// The regions each mode's task is about, used to break ties when more than six areas are on screen.
export const MODE_FOCUS = Object.freeze({
  work: Object.freeze(['conversation', 'composer', 'acp', 'terminal', 'steer', 'inbox', 'threads']),
  place: Object.freeze(['entrance', 'seats', 'steer', 'flow', 'awareness', 'inbox']),
});

// A schematic, not a scale drawing: x is proportional across the zones' bounds; y keeps the order of
// every top and bottom edge with equal steps, so a 7000 px phone page still fits a small panel.
export function schematic(zones) {
  if (!zones.length) return [];
  const minX = Math.min(...zones.map((z) => z.rect.x));
  const maxX = Math.max(...zones.map((z) => z.rect.x + z.rect.w));
  const raw = [...new Set(zones.flatMap((z) => [z.rect.y, z.rect.y + z.rect.h].map(Math.round)))].sort((a, b) => a - b);
  const edges = [];
  for (const y of raw) if (!edges.length || y - edges[edges.length - 1] > 12) edges.push(y);
  const step = (y) => {
    let best = 0;
    for (let i = 0; i < edges.length; i++) if (Math.abs(edges[i] - y) < Math.abs(edges[best] - y)) best = i;
    return best;
  };
  const rows = Math.max(1, edges.length - 1);
  const width = Math.max(1, maxX - minX);
  const pct = (v) => Math.round(v * 1000) / 10;
  return zones.map((z) => {
    const top = step(z.rect.y);
    const bottom = Math.max(top + 1, step(z.rect.y + z.rect.h));
    return {
      id: z.id, key: z.key, name: z.name,
      left: pct((z.rect.x - minX) / width), width: pct(z.rect.w / width),
      top: pct(top / rows), height: pct((bottom - top) / rows),
    };
  }).sort((a, b) => b.width * b.height - a.width * a.height); // containers first, so leaves paint on top
}

function shown(el, win) {
  if (!el || el.closest('[hidden], [inert], .wave-help-panel, .wave-tour')) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 8 || r.height < 8) return false;
  if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const cs = win.getComputedStyle(el);
  return cs.visibility !== 'hidden' && cs.display !== 'none';
}

// A fixed layer that covers most of the viewport (a held thread over the house) hides what is under it.
function coveringLayer(doc, win) {
  const vw = win.innerWidth;
  const vh = win.innerHeight;
  let el = doc.elementFromPoint?.(vw / 2, vh / 2) ?? null;
  for (; el && el !== doc.body && el !== doc.documentElement; el = el.parentElement) {
    if (el.closest('.wave-help-panel, .wave-tour')) return null;
    const pos = win.getComputedStyle(el).position;
    if (pos !== 'fixed') continue;
    const r = el.getBoundingClientRect();
    if (r.width * r.height >= vw * vh * 0.9) return el;
  }
  return null;
}

export function elementsFor(region, doc) {
  const list = [...doc.querySelectorAll(`[data-region="${CSS.escape(region.id)}"]`)];
  try {
    list.push(...doc.querySelectorAll(region.selector));
  } catch {
    // An invalid selector in a region record matches nothing.
  }
  return [...new Set(list)];
}

// Held pages (src/ui/stay.css): a thread or seat page positioned over the house. Below a 960px stage it
// covers the whole stage while Home stays rendered underneath, so Home's areas are not reachable.
const OVERLAY = '#view-thread, #view-agent, #view-acp, [data-room-view="work"]';

function overlays(doc, win) {
  return [...doc.querySelectorAll(OVERLAY)].filter((el) => {
    if (!shown(el, win)) return false;
    const pos = win.getComputedStyle(el).position;
    return pos === 'absolute' || pos === 'fixed';
  });
}

const overlapArea = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
  * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

// Covered when another layer is not part of it and either fills the container they share (a held page over
// the whole stage hides everything else in the stage, including parts clipped below it) or sits over at
// least half of it.
function covered(el, layers) {
  const r = el.getBoundingClientRect();
  const own = r.width * r.height;
  return layers.some((layer) => {
    if (layer.contains(el) || el.contains(layer)) return false;
    const box = layer.getBoundingClientRect();
    const holder = layer.offsetParent;
    if (holder && holder.contains(el)) {
      const h = holder.getBoundingClientRect();
      if (overlapArea(h, box) >= h.width * h.height * 0.9) return true;
    }
    return overlapArea(r, box) >= own * 0.5;
  });
}

// The largest visible, uncovered element for a region in the current layout, or null.
export function resolve(region, doc, win) {
  const cover = coveringLayer(doc, win);
  const layers = overlays(doc, win);
  let best = null;
  let bestArea = 0;
  for (const el of elementsFor(region, doc)) {
    if (!shown(el, win)) continue;
    if (cover && !cover.contains(el) && !el.contains(cover)) continue;
    if (covered(el, layers)) continue;
    const r = el.getBoundingClientRect();
    if (r.width * r.height > bestArea) { best = el; bestArea = r.width * r.height; }
  }
  return best;
}

export function measure(regionList, doc, win) {
  const zones = [];
  for (const region of regionList) {
    const el = resolve(region, doc, win);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    const onScreen = r.bottom > 0 && r.top < win.innerHeight && r.right > 0 && r.left < win.innerWidth;
    zones.push({ id: region.id, name: region.name, description: region.description, onScreen,
      rect: { x: r.left + win.scrollX, y: r.top + win.scrollY, w: r.width, h: r.height } });
  }
  return zones;
}

const FIELD = 'textarea, input:not([type="hidden"]), [contenteditable="true"]';

// Scroll to the region, move focus into it, and (unless another cue already marked the move) draw a short
// ring. Returns false if it is gone.
export function jumpTo(region, { doc, win, reduced, ring: showRing = true }) {
  const el = resolve(region, doc, win);
  if (!el) return false;
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
  const field = region.id === 'composer' ? el.querySelector(FIELD) ?? (el.matches(FIELD) ? el : null) : null;
  const target = field ?? el;
  if (!field && !target.matches('a[href], button, input, textarea, select, [tabindex]')) {
    target.setAttribute('tabindex', '-1');
    target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true });
  }
  target.focus({ preventScroll: true });
  if (showRing) ring(el, { doc, win, reduced });
  return true;
}

let activeRing = null;

export function ring(el, { doc, win, reduced, hold = 1600 }) {
  activeRing?.remove();
  const box = doc.createElement('div');
  box.className = 'wave-help-ring';
  box.setAttribute('aria-hidden', 'true');
  doc.body.append(box);
  activeRing = box;
  const place = () => {
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { left: `${r.left - 4}px`, top: `${r.top - 4}px`, width: `${r.width + 8}px`, height: `${r.height + 8}px` });
  };
  place();
  // Smooth scrolling moves the target; follow it on scroll events (no animation-frame loop) until the ring goes.
  const follow = () => { if (box.isConnected) place(); };
  win.addEventListener('scroll', follow, { passive: true, capture: true });
  win.addEventListener('resize', follow);
  const done = () => {
    win.removeEventListener('scroll', follow, { capture: true });
    win.removeEventListener('resize', follow);
    box.remove();
  };
  win.setTimeout(() => {
    if (reduced) { done(); return; }
    box.classList.add('is-leaving');
    win.setTimeout(done, 200);
  }, hold);
  return box;
}
