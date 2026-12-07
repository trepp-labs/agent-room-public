// Where the Help button sits, and which keys it may take. Pure helpers plus DOM measurement that
// takes the document as an argument, so the rules can be tested without a browser.

export const PHONE_MAX = 720;
export const SIZE = 44;
const GAP = 12;

// Bottom-right in place mode on wide screens; top-right in work mode and on phones.
export function placement(mode, width) {
  return mode === 'place' && width > PHONE_MAX ? 'bottom-right' : 'top-right';
}

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"]';

export function isEditable(target) {
  if (!target || typeof target !== 'object') return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest?.(EDITABLE));
}

// Same guard as src/ui/keys.js canDispatchShortcut, kept local so this lane loads on its own.
export function shortcutAllowed(event, { blockedByDialog = false } = {}) {
  if (!event || blockedByDialog || event.defaultPrevented || event.isComposing || event.keyCode === 229) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const target = event.composedPath?.()[0] ?? event.target;
  return !isEditable(target);
}

// Keys match event.code, not event.key, so layouts and macOS Option combos cannot change their meaning.
// ? is Shift + the Slash key.
export const isHelpKey = (event) => event?.code === 'Slash' && event.shiftKey === true && !event.repeat;

// 1-6 (top row or keypad) jump to a map zone while Help is open.
export function zoneKey(event) {
  const match = /^(?:Digit|Numpad)([1-6])$/.exec(event?.code ?? '');
  if (!match || event.repeat || event.shiftKey) return null;
  return Number(match[1]);
}

const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// Slide a box along one axis until it clears every obstacle and stays inside [min, max].
// Returns null when no clear spot exists: the caller never gets a box that touches an obstacle.
// `blocked` are the composer and Send; they are obstacles like any other, named apart for clarity.
export function clearSpot(start, obstacles, { blocked = [], direction = 1, min = 0, max = Infinity } = {}) {
  const all = [...blocked, ...obstacles];
  let box = { ...start };
  for (let i = 0; i < 12; i++) {
    if (box.y < min || box.y + box.h > max) return null;
    const hit = all.find((o) => overlaps(box, o));
    if (!hit) return box;
    box = { ...box, y: direction > 0 ? hit.y + hit.h + 8 : hit.y - box.h - 8 };
  }
  return null;
}

// The nearest box to `start`, moving straight up or down by at most `travel` px, that keeps `gap` px from every
// obstacle and stays inside [min, max]. Whole pixels (the button is drawn at whole pixels), the smaller move first,
// then upward. Null when every box in reach is taken.
export function nearestFree(start, obstacles, { min = 0, max = Infinity, travel = 120, step = 2, gap = 2 } = {}) {
  const near = obstacles.map((o) => ({ x: o.x - gap, y: o.y - gap, w: o.w + 2 * gap, h: o.h + 2 * gap }));
  const y0 = Math.round(start.y);
  for (let d = 0; d <= travel; d += step) {
    for (const y of d ? [y0 - d, y0 + d] : [y0]) {
      const box = { ...start, y };
      if (y < min || y + box.h > max) continue;
      if (!near.some((o) => overlaps(box, o))) return box;
    }
  }
  return null;
}

const CONTROLS = 'a[href], button, input, textarea, select, summary, [role="button"], [role="link"], [role="tab"], [tabindex]:not([tabindex="-1"])';
// Figures (W1-FIGURES) and their nameplates: the button never rests on them.
const FIGURES = '.wf-fig';

function rectOf(el) {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

function shown(el, win) {
  if (!el || el.closest('[hidden], [inert]')) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false;
  if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  return win.getComputedStyle(el).visibility !== 'hidden';
}

// Painted text in a vertical band of the page: hit-test a grid of points (cheap, and it skips hidden and
// covered elements), then take the line boxes of each hit element's own text.
function textIn(doc, own, x, w, top, bottom) {
  if (typeof doc.elementsFromPoint !== 'function') return [];
  const seen = new Set();
  const rects = [];
  for (let y = Math.max(0, top); y <= bottom; y += 8) {
    for (const fx of [0.02, 0.27, 0.5, 0.73, 0.98]) {
      for (const el of doc.elementsFromPoint(x + w * fx, y)) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (own(el) || el === doc.body || el === doc.documentElement || el.closest('.wave-help-panel, .wave-tour')) continue;
        for (const node of el.childNodes) {
          if (node.nodeType !== 3 || !node.textContent.trim()) continue;
          const range = doc.createRange();
          range.selectNodeContents(node);
          for (const r of range.getClientRects()) if (r.width > 1 && r.height > 1) rects.push({ x: r.left, y: r.top, w: r.width, h: r.height });
        }
      }
    }
  }
  return rects;
}

const WORK_SURFACE = '#view-thread, #view-acp, [data-room-view="work"]';

// Measure and return { placement, anchor, x, y } in viewport pixels for a button of size w x h.
// The mode decides the corner (placement()); anchors are tried in order within it: in place mode on wide screens
// the bottom-right corner; otherwise the work surface's top-right or just under the room header, then the
// viewport's top-right (and its bottom-right only as a last resort). For each anchor, two passes:
//  1. at rest, clear of everything: every visible control, every line of text and every figure, within half the
//     window of the anchor along its edge;
//  2. otherwise clear of the controls that stay put (pinned), the composer and Send, sliding as far as needed.
// Pass 2 is the floating rule: scrolling content may pass under the button, as under any floating control.
export function cornerSpot(doc, win, { mode, w = SIZE, h = SIZE, ignore = null } = {}) {
  const vw = doc.documentElement.clientWidth || win.innerWidth;
  const vh = win.innerHeight;
  const where = placement(mode, win.innerWidth);
  const own = (el) => Boolean(ignore && (el === ignore || ignore.contains(el)));
  const blocked = ['#composer', '#send'].map((s) => doc.querySelector(s)).filter((el) => shown(el, win)).map(rectOf);
  const docScrolls = doc.documentElement.scrollHeight > vh + 1;
  const pinned = (el) => {
    let fixed = false;
    for (let a = el.parentElement; a && a !== doc.body; a = a.parentElement) {
      const cs = win.getComputedStyle(a);
      if (/(auto|scroll)/.test(cs.overflowY) && a.scrollHeight > a.clientHeight + 1) return false;
      if (cs.position === 'fixed' || cs.position === 'sticky') { fixed = true; break; }
    }
    return fixed || !docScrolls;
  };
  const controls = [...doc.querySelectorAll(CONTROLS)].filter((el) => !own(el));
  const figures = [...doc.querySelectorAll(FIGURES)].filter((el) => !own(el));
  const inColumn = (x, r) => r.x < x + w && r.x + r.w > x && r.y < vh && r.y + r.h > 0;
  // Controls (and figures) that share the button's column at x, measured per candidate column.
  const column = (x, list, keep) => list
    .map((el) => ({ el, r: rectOf(el) }))
    .filter(({ el, r }) => inColumn(x, r) && shown(el, win) && keep(el))
    .map(({ r }) => r);
  const right = vw - w - GAP;
  const bounds = { min: GAP / 2, max: vh - GAP / 2 };

  const anchors = [];
  if (where === 'bottom-right') anchors.push({ x: right, y: vh - h - GAP, direction: -1, anchor: 'corner', place: 'bottom-right' });
  const surface = [...doc.querySelectorAll(WORK_SURFACE)].find((el) => shown(el, win));
  const header = doc.querySelector('.room-header');
  if (surface) {
    const r = rectOf(surface);
    anchors.push({ x: Math.min(right, r.x + r.w - w - 8), y: Math.max(GAP, r.y + 8), direction: 1, anchor: 'surface' });
  } else if (header && shown(header, win)) {
    anchors.push({ x: right, y: Math.max(GAP, header.getBoundingClientRect().bottom + 8), direction: 1, anchor: 'header' });
  }
  anchors.push({ x: right, y: GAP, direction: 1, anchor: 'corner' }, { x: right, y: vh - h - GAP, direction: -1, anchor: 'corner', place: 'bottom-right' });

  const spot = (a, box) => ({ placement: a.place ?? 'top-right', anchor: a.anchor, x: box.x, y: box.y });
  // Stay on the mode's corner. The viewport's bottom-right is a last resort for top-right modes: it is tried, clean
  // then floating, only after every top-right anchor failed both passes.
  const lastResort = anchors[anchors.length - 1];
  const groups = where === 'bottom-right' ? [[anchors[0]]] : [anchors.slice(0, -1), [lastResort]];
  const travel = Math.round(vh / 2);
  const clean = (a) => {
    const obstacles = [...blocked, ...column(a.x, controls, () => true), ...column(a.x, figures, () => true),
      ...textIn(doc, own, a.x, w, a.y - travel, a.y + h + travel)];
    // Search along the anchor's edge only: a top anchor moves down, a bottom anchor moves up (plus a nudge back).
    const min = a.direction > 0 ? Math.max(bounds.min, a.y - 8) : Math.max(bounds.min, a.y - travel);
    const max = a.direction > 0 ? Math.min(bounds.max, a.y + h + travel) : Math.min(bounds.max, a.y + h + 8);
    return nearestFree({ x: a.x, y: a.y, w, h }, obstacles, { min, max, travel });
  };
  const floating = (a) => clearSpot({ x: a.x, y: a.y, w, h }, column(a.x, controls, pinned), { blocked, direction: a.direction, ...bounds });
  for (const group of groups) {
    for (const pass of [clean, floating]) {
      for (const a of group) {
        const box = pass(a);
        if (box) return spot(a, box);
      }
    }
  }
  // Nothing fits as a floating button. Stay out of sight rather than cover a control; ? still opens Help.
  return { placement: where, anchor: 'none', x: right, y: GAP, hidden: true };
}
