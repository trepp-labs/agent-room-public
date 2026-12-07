// The living study: the entrance Warren steps into. Figures stand where the scene snapshot
// puts them, walk only when a new snapshot moves them, and gather in the hearth circle only
// for a real discussion. Every prop in the room is a door to an area of the app.
import { AREAS, DOORS, PROP_ONLY, areaById, areaOfRoute, digitArea, routeOf } from './areas.js';
import { JOINTS, figureSvg, stanceOf, walkSvgs } from './figure.js';
import { changesBetween, computeLayout, rovingIndex, stateWord, walkMs } from './layout.js';
import { PHONE, canMove, createParallax, dockFor, fitStage } from './motion.js';
import { FLAMES, PIECES, roomSvg } from './room.js';

const ANNOUNCE_GAP_MS = 15000;
const DOUBLE_MS = 450;
// With no reading by then (scene lane absent or Board down), settle into an honest state.
const NO_STORE_MS = 3000;

function make(doc, tag, className, attrs = {}) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

const safeHash = (href) => (typeof href === 'string' && /^#\/[\w\-/%.]*$/.test(href) ? href : null);

function threadHref(snapshot, seatId) {
  const seat = Array.isArray(snapshot?.seats) ? snapshot.seats.find((item) => item?.id === seatId) : null;
  const action = Array.isArray(seat?.actions) ? seat.actions.find((item) => item?.id === 'open-thread') : null;
  return safeHash(action?.target?.href) ?? `#/agents/${encodeURIComponent(seatId)}`;
}

function sceneLatest(ctx, win) {
  const store = ctx?.scene ?? win.__agentRoomWave?.scene;
  try {
    return typeof store?.latest === 'function' ? { known: true, value: store.latest() } : { known: false };
  } catch {
    return { known: false };
  }
}

const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
  * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** Does the segment p-q pass through the rectangle r? (Liang-Barsky clip.) */
export function segmentHits([x1, y1], [x2, y2], r) {
  let t0 = 0;
  let t1 = 1;
  const dx = x2 - x1;
  const dy = y2 - y1;
  for (const [p, q] of [[-dx, x1 - r.x], [dx, r.x + r.w - x1], [-dy, y1 - r.y], [dy, r.y + r.h - y1]]) {
    if (p === 0) { if (q < 0) return false; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
  }
  // Touching an edge at a single point is not crossing it.
  return t1 - t0 > 1e-6;
}

/** The point of rectangle r nearest to p: where a leader line meets its plate. */
export const nearestOn = (r, [x, y]) => [Math.min(Math.max(x, r.x), r.x + r.w), Math.min(Math.max(y, r.y), r.y + r.h)];

// Spots around a preferred one, nearest first, in rings out to the far corner of the bounds.
function* around(cx, cy, step, bounds) {
  yield [cx, cy];
  const reach = Math.hypot(Math.max(cx - bounds.x, bounds.x + bounds.w - cx), Math.max(cy - bounds.y, bounds.y + bounds.h - cy));
  for (let ring = 1; ring * step <= reach; ring += 1) {
    const r = ring * step;
    const count = Math.max(8, Math.round((2 * Math.PI * r) / step));
    for (let i = 0; i < count; i += 1) {
      // Start straight below and alternate sides, so ties fall under the feet, not above the head.
      const k = i % 2 ? (i + 1) / 2 : -i / 2;
      const a = Math.PI / 2 + (k * 2 * Math.PI) / count;
      yield [cx + r * Math.cos(a), cy + r * Math.sin(a), r];
    }
  }
}

// A little air around every label, so rounding never lets two edges touch.
const GAP = 3;
const grow = (r) => ({ x: r.x - GAP, y: r.y - GAP, w: r.w + 2 * GAP, h: r.h + 2 * GAP });
const hits = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const inside = (rect, bounds) => rect.x >= bounds.x && rect.y >= bounds.y
  && rect.x + rect.w <= bounds.x + bounds.w && rect.y + rect.h <= bounds.y + bounds.h;

// The least-covered spot, for a room so full that no clear one exists (never seen at any tested size).
function leastCovered(anchor, w, h, solid, bounds) {
  let best = null;
  for (const [cx, cy] of around(anchor[0], anchor[1], Math.max(16, h / 2), bounds)) {
    const rect = { x: cx - w / 2, y: cy - h / 2, w, h };
    if (!inside(rect, bounds)) continue;
    const cost = solid.reduce((sum, other) => sum + overlap(rect, other), 0);
    if (!best || cost < best.cost) best = { rect, cost };
    if (cost === 0) break;
  }
  return best?.rect ?? { x: anchor[0] - w / 2, y: anchor[1] - h / 2, w, h };
}

/**
 * Door props (art and label together) stay where they are drawn unless a figure, the title, the
 * Enter button or another door covers them; then they move to the nearest clear spot.
 * doors: [{ id, x, y, w, h }] centred on x, y. figures: painted boxes. World units throughout.
 * Returns Map id -> { dx, dy, rect, clear }.
 */
export function arrangeDoors(doors, { figures = [], blocked = [], bounds }) {
  const solid = [...figures, ...blocked].map(grow);
  const out = new Map();
  for (const door of doors) {
    const { w, h } = door;
    let rect = null;
    for (const [cx, cy] of around(door.x, door.y, Math.max(10, Math.min(w, h) / 3), bounds)) {
      const spot = { x: cx - w / 2, y: cy - h / 2, w, h };
      if (inside(spot, bounds) && !solid.some((other) => hits(spot, other))) { rect = spot; break; }
    }
    const clear = Boolean(rect);
    rect ??= leastCovered([door.x, door.y], w, h, solid, bounds);
    solid.push(grow(rect));
    out.set(door.id, { dx: Math.round(rect.x + w / 2 - door.x), dy: Math.round(rect.y + h / 2 - door.y), rect, clear });
  }
  return out;
}

/**
 * Nameplates sit under their figure's feet when that spot is clear; otherwise at the nearest spot
 * that covers no figure, door, plate, title or Enter button, joined to the feet by a leader line
 * that crosses no label, from the feet, the head or the figure's own side. A spot whose leader
 * also stays off every figure (its own above the feet included) wins unless it is much further away. World units throughout.
 * plates: [{ id, x, y, w, h }] with x, y the feet. figures: Map id -> painted box.
 * Returns Map id -> { dx, dy, rect, leader: [[x1, y1], [x2, y2]] | null, clear }.
 */
export function arrangePlates(plates, options) {
  // Back to front first. A plate left with a leader across someone then goes first, once or
  // twice, and the layout that crosses fewest figures (then has the shortest leaders) wins.
  const byDepth = [...plates].sort((a, b) => a.y - b.y || a.x - b.x);
  let best = placePlates(byDepth, options);
  for (let pass = 0; pass < 2 && best.crossed.size; pass += 1) {
    const first = byDepth.filter((plate) => best.crossed.has(plate.id));
    const next = placePlates([...first, ...byDepth.filter((plate) => !best.crossed.has(plate.id))], options);
    if (next.cost >= best.cost) break;
    best = next;
  }
  return best.out;
}

function placePlates(ordered, { figures = new Map(), labels = [], blocked = [], bounds }) {
  const rects = [...labels, ...blocked].map(grow);
  const lines = [];
  const out = new Map();
  const crossed = new Set();
  let cost = 0;
  const BELOW = 10;
  const SLACK = 260; // how much further a leader that misses every figure may sit
  for (const plate of ordered) {
    const { w, h } = plate;
    const feet = [plate.x, plate.y];
    const own = figures.get(plate.id);
    // A leader hangs from the feet, or from just over the head when the plate sits up high. Either
    // way it should not run across its own figure (above the feet) or anyone else's.
    const head = own ? [own.x + own.w / 2, own.y - 4] : null;
    const high = (rect) => head && rect.y + rect.h / 2 < own.y + own.h * 0.3; // plate level with the head or above
    const bodies = [...figures].filter(([id]) => id !== plate.id).map(([, box]) => box)
      .concat(own ? [{ ...own, h: Math.max(0, own.h - 14) }] : []);
    const solid = [...figures.values()].map(grow).concat(rects);
    const underFeet = (rect) => Math.abs(rect.x + w / 2 - plate.x) < 20 && rect.y - plate.y >= 0 && rect.y - plate.y <= BELOW + 4;
    // Or from the side of its own figure that faces the plate (shoulder, waist or knee), just
    // outside the painted box: the way out when someone stands in front of the feet.
    const sides = (rect) => {
      if (!own) return [];
      const right = rect.x + w / 2 > own.x + own.w / 2;
      const x = right ? own.x + own.w + 3 : own.x - 3;
      return [0.25, 0.5, 0.75].map((k) => [x, own.y + own.h * k]);
    };
    const anchors = (rect) => [feet, ...(high(rect) ? [head] : []), ...sides(rect)];
    const leaderFor = (rect) => (underFeet(rect) ? null : [feet, nearestOn(rect, feet)]);
    const across = (leader) => (leader ? bodies.filter((body) => segmentHits(leader[0], leader[1], body)).length : 0);
    let chosen = null;
    let loose = null;
    let firstLoose = Infinity;
    for (const [cx, cy, r = 0] of around(plate.x, plate.y + BELOW + h / 2, Math.max(10, h / 3), bounds)) {
      if (r > firstLoose + SLACK) break;
      const rect = { x: cx - w / 2, y: cy - h / 2, w, h };
      if (!inside(rect, bounds) || solid.some((other) => hits(rect, other))) continue;
      const wide = grow(rect);
      if (lines.some(([a, b]) => segmentHits(a, b, wide))) continue;
      // The best leader for this spot: none under the feet, else the one crossing fewest bodies.
      let leader = null;
      let crossing = 0;
      if (!underFeet(rect)) {
        const options = anchors(rect).map((at) => [at, nearestOn(rect, at)])
          .filter(([a, b]) => !rects.some((other) => segmentHits(a, b, other)))
          .map((line) => ({ line, n: across(line) }));
        if (!options.length) continue;
        // Fewest bodies crossed, then the shortest line (the feet win a tie).
        const length = ([a, b]) => Math.hypot(b[0] - a[0], b[1] - a[1]);
        ({ line: leader, n: crossing } = options.reduce((a, b) => (b.n < a.n || (b.n === a.n && length(b.line) < length(a.line) - 0.5) ? b : a)));
      }
      if (crossing) {
        // Of the spots whose leader crosses someone, keep the one crossing fewest, nearest first.
        firstLoose = Math.min(firstLoose, r);
        if (!loose || crossing < loose.across) loose = { rect, leader, across: crossing };
        continue;
      }
      chosen = { rect, leader };
      break;
    }
    chosen ??= loose;
    const rect = chosen?.rect ?? leastCovered([plate.x, plate.y + BELOW + h / 2], w, h, solid, bounds);
    const leader = chosen ? chosen.leader : leaderFor(rect);
    if (!chosen || chosen.across) crossed.add(plate.id);
    cost += (chosen ? (chosen.across ?? 0) * 10000 : 100000) + (leader ? Math.hypot(leader[1][0] - leader[0][0], leader[1][1] - leader[0][1]) : 0);
    rects.push(grow(rect));
    if (leader) lines.push(leader);
    out.set(plate.id, {
      dx: Math.round(rect.x + w / 2 - plate.x), dy: Math.round(rect.y - plate.y), rect, leader, clear: Boolean(chosen),
    });
  }
  return { out, crossed, cost };
}

/**
 * A placed figure's painted box in world units, from its art's local box (feet at 0,0, facing
 * right, before depth). Strokes reach past the geometry box, so its sides and top are padded by
 * `pad` local units; the bottom is the floor line under the shoes.
 */
export function paintedBox(seat, art, pad = 10) {
  const d = seat.depth;
  const xs = [art.x - pad, art.x + art.w + pad].map((v) => v * (seat.face < 0 ? -1 : 1));
  const top = seat.y + (art.y - pad) * d;
  const bottom = seat.y + Math.max(0, art.y + art.h) * d + 2;
  return { x: seat.x + Math.min(...xs) * d, y: top, w: (art.w + 2 * pad) * d, h: bottom - top };
}

// Before the art can be measured (or where SVG geometry is unavailable): the body column.
const ART_FALLBACK = { x: -36, y: -272, w: 72, h: 272 };

/** The local geometry box of a figure's still art (its own drawing, without floor shadow or light). */
function measureArt(pose) {
  try {
    const group = pose.querySelector?.('svg > g');
    const box = group?.querySelector?.(':scope > use')?.getBBox?.();
    if (!box || !(box.width > 0 && box.height > 0)) return null;
    const k = Number.parseFloat(/scale\(([\d.]+)\)/.exec(group.getAttribute('transform') ?? '')?.[1] ?? '1') || 1;
    return { x: box.x * k, y: box.y * k, w: box.width * k, h: box.height * k };
  } catch {
    return null;
  }
}

/**
 * Render the study into a container. Returns { root, update, settle, destroy }.
 * @param {HTMLElement} container
 * @param {{bus: object, mode?: object}} ctx wave context
 * @param {{before?: Node|null, leave?: () => void,
 *   onStatus?: (layout: object) => void, visible?: () => boolean, avoid?: () => Element[]}} [options]
 */
export function renderStage(container, ctx = globalThis.window?.__agentRoomWave, options = {}) {
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  const html = doc.documentElement;
  const { bus } = ctx;
  const offs = [];
  const seats = new Map();
  let snapshot = null;
  let layout = null;
  let received = false;
  let activeId = null;
  let lastActivation = { id: null, at: 0 };
  let fitted = fitStage(win.innerWidth, win.innerHeight);
  let doorSizes = null;

  const root = make(doc, 'section', 'ws', { 'aria-label': 'The room', 'data-region': 'entrance' });
  const backdrop = make(doc, 'div', 'ws-backdrop');
  const world = make(doc, 'div', 'ws-world', { 'aria-hidden': 'true' });
  backdrop.append(world);
  world.innerHTML = roomSvg();
  const fire = make(doc, 'div', 'ws-fire');
  fire.innerHTML = FLAMES;
  world.append(fire);
  const light = make(doc, 'div', 'ws-light');
  light.innerHTML = '<i class="ws-dim"></i><i class="ws-shaft"></i><i class="ws-cone"></i><i class="ws-pool"></i>'
    + '<i class="ws-lamp-glow"></i><i class="ws-ember"><b></b></i><i class="ws-ember ws-ember-2"><b></b></i><i class="ws-vignette"></i>';
  world.append(light);
  for (const piece of PIECES) {
    const [x, y, w, h] = piece.box;
    const node = make(doc, 'div', `ws-piece ws-piece-${piece.id}`);
    node.style.cssText = `left:${x}px;top:${y}px;width:${w}px;height:${h}px;z-index:${piece.front}`;
    node.innerHTML = `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" focusable="false">${piece.svg}</svg>`;
    world.append(node);
  }
  const dust = make(doc, 'div', 'ws-dust');
  dust.innerHTML = Array.from({ length: 14 }, (_, i) => `<i style="--i:${i};left:${(i * 137) % 540}px;top:${(i * 89) % 480}px"></i>`).join('');
  world.append(dust);

  // The world is a picture (hidden from assistive tech); doors and plates are the controls.
  const doors = make(doc, 'div', 'ws-doors', { role: 'group', 'aria-label': 'Objects in the room' });
  const doorButtons = [];
  for (const door of DOORS) {
    const area = areaById(door.area);
    const button = make(doc, 'button', `ws-door ws-door-${door.id}`, { type: 'button', 'data-area': door.area });
    button.style.setProperty('--x', door.x);
    button.style.setProperty('--y', door.y);
    if (door.art) {
      const art = make(doc, 'span', 'ws-door-art', { 'aria-hidden': 'true' });
      art.innerHTML = `<svg viewBox="0 0 40 40" width="40" height="40" focusable="false">${door.art}</svg>`;
      button.append(art);
    }
    const label = make(doc, 'span', 'ws-door-label');
    label.textContent = door.label;
    button.append(label);
    button.addEventListener('click', () => go(area, 'door'));
    doors.append(button);
    doorButtons.push({ door, button });
  }

  const plates = make(doc, 'div', 'ws-plates', { role: 'group', 'aria-label': 'Agents. Arrow keys move between them.' });
  const leaders = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  leaders.setAttribute('class', 'ws-leaders');
  leaders.setAttribute('viewBox', '0 0 1600 900');
  leaders.setAttribute('aria-hidden', 'true');
  plates.append(leaders);
  const dock = make(doc, 'div', 'ws-dock');
  const nav = make(doc, 'nav', 'ws-areas', { 'aria-label': 'Room areas' });
  const list = make(doc, 'ol', 'ws-area-list');
  // The nine numbered areas, then the places only props open (shown on phones, where props hide).
  for (const area of [...AREAS, ...PROP_ONLY.map(areaById)]) {
    const item = make(doc, 'li', area.key ? '' : 'ws-area-extra');
    const button = make(doc, 'button', 'ws-area', { type: 'button', 'data-area': area.id });
    if (area.key) {
      button.setAttribute('aria-keyshortcuts', area.key);
      const key = make(doc, 'kbd', 'ws-area-key', { 'aria-hidden': 'true' });
      key.textContent = area.key;
      button.append(key);
    }
    const label = make(doc, 'span');
    label.textContent = area.label;
    button.append(label);
    button.addEventListener('click', () => go(area, 'shortcut'));
    item.append(button);
    list.append(item);
  }
  nav.append(list);
  const keys = make(doc, 'p', 'ws-keys');
  keys.textContent = 'Keys: Enter or Esc to go in · 1–9 for an area · arrows between agents';
  dock.append(nav, keys);
  const live = make(doc, 'p', 'ws-live', { 'aria-live': 'polite' });
  root.append(backdrop, doors, plates, dock, live);
  container.insertBefore(root, options.before ?? null);

  const phone = () => win.innerWidth <= PHONE;

  // Fit world space to the window on resize only. Plates keep their measured sizes.
  const fit = () => {
    fitted = fitStage(win.innerWidth, win.innerHeight);
    root.style.setProperty('--ws-s', fitted.scale);
    root.style.setProperty('--ws-left', `${fitted.left}px`);
    root.style.setProperty('--ws-top', `${fitted.top}px`);
    root.classList.toggle('is-phone', phone());
    if (layout) arrange(true);
  };
  fit();
  win.addEventListener('resize', fit);
  // Label sizes change when the UI font finishes loading; measure again once it has.
  doc.fonts?.ready?.then(() => { if (layout) arrange(true); });
  offs.push(() => win.removeEventListener('resize', fit));

  const reducedMedia = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  const reduced = () => html.dataset.motion === 'reduced' || (html.dataset.motion !== 'full' && Boolean(reducedMedia?.matches));
  const moving = () => canMove({ mode: ctx.mode?.getMode?.() ?? html.dataset.roomMode, reduced: reduced(), hidden: doc.hidden })
    && (options.visible?.() ?? true);

  const parallax = createParallax(root, { allowed: () => moving() && Boolean(win.matchMedia?.('(pointer: fine)').matches), win });
  root.addEventListener('pointermove', parallax.onMove);

  // Settle: every walk ends at once where the latest snapshot put it.
  const settle = () => {
    parallax.stop();
    for (const entry of seats.values()) finishWalk(entry);
  };
  const onVisibility = () => { if (doc.hidden) settle(); };
  doc.addEventListener('visibilitychange', onVisibility);
  offs.push(() => doc.removeEventListener('visibilitychange', onVisibility));
  offs.push(bus.on('mode:change', ({ to }) => { if (to === 'work') settle(); }));
  offs.push(bus.on('settings:change', ({ key }) => { if (key === 'motion' && reduced()) settle(); }));

  function drawWalk(entry, seat) {
    const art = walkSvgs(seat);
    const at = ([x, y]) => `${90 + x * art.scale}px ${300 + y * art.scale}px`;
    entry.walk.innerHTML = [
      ['arm-far', art.farArm, JOINTS.shoulderFar], ['leg-far', art.farLeg, JOINTS.hip],
      ['leg-near', art.nearLeg, JOINTS.hip], ['body', art.body, JOINTS.hip], ['arm-near', art.nearArm, JOINTS.shoulderNear],
    ].map(([name, svg, joint]) => `<div class="ws-part ws-part-${name}" style="transform-origin:${at(joint)}">${svg}</div>`).join('');
  }

  function drawPose(entry, seat) {
    const stance = stanceOf(seat.id, seat);
    const key = JSON.stringify([stance, seat.color]);
    if (entry.poseKey === key) return;
    entry.poseKey = key;
    entry.art = null;
    entry.pose.innerHTML = figureSvg(seat, stance);
    entry.portrait.innerHTML = figureSvg(seat, stance, '-card');
  }

  function finishWalk(entry) {
    if (!entry.walking) return;
    win.clearTimeout(entry.walking);
    entry.walking = 0;
    entry.fig.style.setProperty('--ws-t', '0ms');
    entry.plate.style.setProperty('--ws-t', '0ms');
    entry.fig.classList.remove('is-walking');
    entry.fig.style.setProperty('--face', entry.seat.face);
  }

  function ensure(seat) {
    let entry = seats.get(seat.id);
    if (entry) return entry;
    const fig = make(doc, 'div', 'ws-fig', { 'data-seat': seat.id });
    const inner = make(doc, 'div', 'ws-fig-inner');
    const body = make(doc, 'div', 'ws-fig-body');
    const breathe = make(doc, 'div', 'ws-breathe');
    const pose = make(doc, 'div', 'ws-pose');
    const walk = make(doc, 'div', 'ws-walk');
    breathe.append(pose, walk);
    body.append(breathe);
    inner.append(body);
    fig.append(inner);
    fig.addEventListener('click', () => { entry.plate.focus(); entry.plate.click(); });
    world.append(fig);
    const plate = make(doc, 'button', 'ws-seat', { type: 'button', 'data-seat': seat.id, tabindex: '-1' });
    const portrait = make(doc, 'span', 'ws-portrait', { 'aria-hidden': 'true' });
    const name = make(doc, 'span', 'ws-name');
    const evidence = make(doc, 'span', 'ws-ev');
    const where = make(doc, 'span', 'ws-sr');
    plate.append(portrait, name, evidence, where);
    plate.addEventListener('click', () => activate(seat.id));
    plate.addEventListener('focus', () => { activeId = seat.id; fig.classList.add('is-focused'); syncTabStops(); });
    plate.addEventListener('blur', () => fig.classList.remove('is-focused'));
    plates.append(plate);
    entry = { fig, pose, walk, plate, portrait, name, evidence, where, pos: null, seat, walking: 0, poseKey: '', size: null };
    seats.set(seat.id, entry);
    drawWalk(entry, seat);
    return entry;
  }

  // One walk at most per seat per snapshot; a newer snapshot retargets it mid-stride.
  function place(entry, seat, animate) {
    const from = entry.pos;
    const ms = animate ? walkMs(from, seat) : 0;
    entry.pos = { x: seat.x, y: seat.y };
    entry.seat = seat;
    if (entry.walking) { win.clearTimeout(entry.walking); entry.walking = 0; }
    for (const node of [entry.fig, entry.plate]) {
      node.style.setProperty('--ws-t', `${ms}ms`);
      node.style.setProperty('--x', seat.x);
      node.style.setProperty('--y', seat.y);
    }
    entry.fig.style.setProperty('--d', seat.depth);
    entry.fig.style.zIndex = String(seat.y);
    entry.fig.dataset.pose = seat.pose;
    entry.fig.dataset.state = seat.state;
    entry.fig.style.setProperty('--seat', seat.color);
    entry.plate.style.setProperty('--seat', seat.color);
    drawPose(entry, seat);
    if (ms) {
      entry.fig.style.setProperty('--face', Math.sign(seat.x - from.x) || seat.face);
      entry.fig.classList.add('is-walking');
      entry.walking = win.setTimeout(() => finishWalk(entry), ms);
    } else {
      entry.fig.classList.remove('is-walking');
      entry.fig.style.setProperty('--face', seat.face);
    }
  }

  // Nameplates: one batched size read per snapshot, then transform-only writes.
  // remeasure: every size is stale (a resize may cross the compact CSS breakpoint).
  function arrange(remeasure) {
    if (phone() || !layout) return;
    const { scale, left, top } = fitted;
    if (remeasure || !doorSizes) doorSizes = doorButtons.map(({ button }) => [button.offsetWidth, button.offsetHeight]);
    for (const entry of seats.values()) {
      if (remeasure || !entry.size) entry.size = [entry.plate.offsetWidth, entry.plate.offsetHeight];
      // The still art's own box, once per drawn pose (a geometry read, no layout).
      entry.art ??= measureArt(entry.pose) ?? ART_FALLBACK;
    }
    // Down to the area chips: the floor beside the Enter button is room too (the button itself
    // is blocked below), so a plate boxed in by bodies can drop there instead of crossing one.
    const chips = nav.getBoundingClientRect();
    const floor = chips.height > 0 ? chips.top - 8 : win.innerHeight - dockFor(win.innerWidth, win.innerHeight);
    const bounds = {
      x: (8 - left) / scale,
      y: (8 - top) / scale,
      w: (win.innerWidth - 16) / scale,
      h: (floor - 8) / scale, // bottom edge at `floor` on screen
    };
    // Labels and props never cover any part of anyone (the whole painted figure, props and
    // furniture in hand included), the title or the Enter button. Built in, not checked after.
    const figures = new Map([...seats.values()].map((entry) => [entry.seat.id, paintedBox(entry.seat, entry.art)]));
    const blocked = [];
    for (const el of options.avoid?.() ?? []) {
      const r = el.getBoundingClientRect();
      // 12 px of air round the title and the Enter button, so no plate reads as part of them.
      const m = 12;
      blocked.push({ x: (r.x - m - left) / scale, y: (r.y - m - top) / scale, w: (r.width + 2 * m) / scale, h: (r.height + 2 * m) / scale });
    }
    // Doors first: a prop steps off a figure standing in front of it, then plates fit around.
    const sized = (w, h) => w > 0 && h > 0; // unrendered (display: none) labels take no room
    const doorOffsets = arrangeDoors(doorButtons.map(({ door }, i) => {
      const [w, h] = doorSizes[i].map((v) => v / scale);
      return { id: door.id, x: door.x, y: door.y, w, h };
    }).filter(({ w, h }) => sized(w, h)), { figures: [...figures.values()], blocked, bounds });
    const labels = [];
    doorButtons.forEach(({ door, button }) => {
      if (!doorOffsets.has(door.id)) return;
      const { dx, dy, rect } = doorOffsets.get(door.id);
      button.style.setProperty('--ddx', dx);
      button.style.setProperty('--ddy', dy);
      labels.push(rect);
    });
    const items = [...seats.values()].filter((entry) => entry.size && sized(...entry.size)).map((entry) => ({
      id: entry.seat.id,
      x: entry.seat.x,
      y: entry.seat.y,
      w: entry.size[0] / scale,
      h: entry.size[1] / scale,
    }));
    const offsets = arrangePlates(items, { figures, labels, blocked, bounds });
    let lines = '';
    for (const item of items) {
      const { dx, dy, leader } = offsets.get(item.id);
      const entry = seats.get(item.id);
      entry.plate.style.setProperty('--pdx', dx);
      entry.plate.style.setProperty('--pdy', dy);
      // A plate that had to step away keeps a thin leader line back to its figure's feet.
      if (!leader) continue;
      const [[x1, y1], [x2, y2]] = leader;
      lines += `<line data-seat="${String(item.id).replace(/[^\w-]/g, '')}" x1="${Math.round(x1)}" y1="${Math.round(y1)}" x2="${Math.round(x2)}" y2="${Math.round(y2)}" stroke="${entry.seat.color}"/>`;
    }
    leaders.innerHTML = lines;
    leaders.style.setProperty('--lw', (1.5 / scale).toFixed(2));
  }

  function order() {
    const all = [...seats.values()];
    if (phone()) return all;
    return all.sort((a, b) => a.seat.x - b.seat.x || a.seat.y - b.seat.y);
  }

  function syncTabStops() {
    const all = order();
    if (!all.some((entry) => entry.seat.id === activeId)) activeId = all[0]?.seat.id ?? null;
    for (const entry of all) entry.plate.tabIndex = entry.seat.id === activeId ? 0 : -1;
  }

  plates.addEventListener('keydown', (event) => {
    const all = order();
    const index = all.findIndex((entry) => entry.plate === event.target);
    const next = rovingIndex(event.code, index, all.length);
    if (index < 0 || next < 0) return;
    event.preventDefault();
    all[next].plate.focus();
  });

  // The live region speaks only for real changes, at most once every 15 s.
  let announced = 0;
  let pending = [];
  let announceTimer = 0;
  function announce(lines) {
    if (!lines.length) return;
    pending = [...new Set([...pending, ...lines])];
    if (announceTimer) return;
    const wait = Math.max(0, announced + ANNOUNCE_GAP_MS - Date.now());
    announceTimer = win.setTimeout(() => {
      announceTimer = 0;
      announced = Date.now();
      live.textContent = pending.slice(0, 3).join(' ');
      pending = [];
    }, wait);
  }

  function activate(id) {
    const now = Date.now();
    const twice = lastActivation.id === id && now - lastActivation.at < DOUBLE_MS;
    lastActivation = { id, at: now };
    if (twice) {
      go({ id: 'agent', seat: id }, 'figure');
      return;
    }
    const box = seats.get(id)?.plate.getBoundingClientRect();
    const rect = box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null;
    bus.emit('agent:focus', { seat: id, rect });
  }

  // One navigation owner: the stage only asks (room:navigate) and Crossing moves. Every area has
  // its own route; landing on it (focus, or the Help or Settings overlay) follows the route, so
  // reload, Back and a shared link land the same way. Stepping out of the entrance is the stage's part.
  // Crossing alone moves. A request nobody performed (Crossing not loaded) is a no-op: the entrance
  // stays open and every control stays usable, and the live region says so once.
  function go(area, via) {
    if (!area) return;
    const to = area.seat ? threadHref(snapshot, area.seat) : routeOf(area);
    const detail = { from: 'room', to, via, area: area.id };
    bus.emit('room:navigate', detail);
    if (detail.handled) {
      options.leave?.();
      return;
    }
    const label = area.label ?? `${seats.get(area.seat)?.seat.name ?? 'Agent'}’s thread`;
    live.textContent = `${label} did not open.`;
  }

  function update(next, error = null) {
    received = true;
    // A failed read carries the last accepted snapshot (or null), so take it as given.
    if (next !== undefined) snapshot = next;
    const before = layout;
    layout = computeLayout(snapshot, { now: Date.now(), error });
    const animate = Boolean(before) && moving();
    for (const seat of layout.seats) {
      const entry = ensure(seat);
      const text = `${seat.name}\n${seat.evidence}`;
      // Only plates whose words changed are written, and only those get measured again.
      if (entry.text !== text) {
        entry.text = text;
        entry.size = null;
        entry.name.textContent = seat.name;
        entry.evidence.textContent = seat.evidence;
        entry.plate.title = `${seat.name}: ${seat.evidence}`;
      }
      entry.where.textContent = `, ${seat.where}, ${stateWord(seat.state)}`;
      entry.plate.dataset.state = seat.state;
      entry.plate.dataset.station = seat.station;
      place(entry, seat, animate);
    }
    for (const [id, entry] of seats) {
      if (layout.seats.some((seat) => seat.id === id)) continue;
      if (entry.walking) win.clearTimeout(entry.walking);
      if (doc.activeElement === entry.plate) activeId = null;
      entry.fig.remove();
      entry.plate.remove();
      seats.delete(id);
    }
    root.dataset.room = layout.roomState;
    syncTabStops();
    // All writes first (status text too), then at most one batched read inside arrange.
    options.onStatus?.(layout);
    arrange(false);
    if (before) announce(changesBetween(before, layout));
  }

  offs.push(bus.on('scene:update', (detail) => update(detail?.snapshot ?? null, detail?.error ?? null)));

  // First paint: everyone stands still at home until the room reports.
  update(undefined);
  received = false;
  const latest = sceneLatest(ctx, win);
  if (latest.known && latest.value) update(latest.value);
  else bus.emit('scene:refresh');
  const noStore = win.setTimeout(() => { if (!received) update(null, 'The room has not reported.'); }, NO_STORE_MS);
  offs.push(() => win.clearTimeout(noStore));

  return {
    root,
    update,
    settle,
    go,
    focusSeat(id) { seats.get(id)?.plate.focus(); },
    destroy() {
      settle();
      for (const off of offs) off();
      if (announceTimer) win.clearTimeout(announceTimer);
      root.remove();
    },
  };
}

const CONTROLS = 'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex="0"]';
const shown = (el) => (typeof el.checkVisibility === 'function' ? el.checkVisibility() : !el.closest('[hidden]'));

// Land on an area once the app has drawn it: open the overlay a lane owns (Help, Settings), or
// focus the area's element. On phones some areas live in the sidebar popover, which opens first.
function landOn(doc, area, bus) {
  if (area.event) {
    bus.emit(area.event);
    return;
  }
  if (!area.focus) return;
  doc.defaultView.requestAnimationFrame(() => {
    const target = doc.querySelector(area.focus);
    if (!target || target.closest('[hidden]')) return;
    const popover = target.closest('[popover]');
    if (popover && !popover.matches(':popover-open')) popover.showPopover?.();
    const control = [target, ...target.querySelectorAll(CONTROLS)].find((el) => el.matches(CONTROLS) && shown(el));
    if (control) control.focus();
    else {
      target.setAttribute('tabindex', '-1');
      target.focus();
    }
    target.scrollIntoView?.({ block: 'start' });
  });
}

/** Wave entry: put the study in front of the old entrance while it is open. */
export default function mount(ctx) {
  const doc = document;
  const tableau = doc.getElementById('tableau');
  if (!tableau) return undefined;
  const html = doc.documentElement;
  const enter = doc.getElementById('tableau-enter');
  const title = doc.getElementById('tableau-title');
  const copy = tableau.querySelector('.tableau-copy');
  html.classList.add('ws-on');

  const detail = make(doc, 'p', 'ws-detail', { id: 'ws-detail' });
  copy?.append(detail);
  tableau.setAttribute('aria-describedby', 'ws-detail');
  if (enter) {
    enter.setAttribute('aria-describedby', 'ws-detail');
    const label = make(doc, 'span', 'ws-enter-label');
    label.textContent = 'Enter the room';
    const arrow = make(doc, 'span', 'ws-enter-arrow', { 'aria-hidden': 'true' });
    arrow.innerHTML = '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10h11M11 5l5 5-5 5"/></svg>';
    enter.append(label, arrow);
  }

  const open = () => html.classList.contains('tableau-open');
  // Step out through the entrance's own Enter (no hash write, no sound here).
  const leave = () => { if (open()) enter?.click(); };

  // Landing follows the route: an `#/?area=<id>` route lands once the entrance is out of the
  // way, whether it came from a prop, a shortcut, Back, a reload or a shared link.
  const land = () => {
    const area = areaOfRoute(location.hash);
    if (area && !open() && !tableau.classList.contains('is-leaving')) landOn(doc, area, ctx.bus);
  };
  window.addEventListener('hashchange', land);
  new MutationObserver(() => { if (tableau.hidden) land(); })
    .observe(tableau, { attributes: true, attributeFilter: ['hidden'] });
  land();

  const stage = renderStage(tableau, ctx, {
    before: copy,
    leave,
    visible: open,
    avoid: () => [copy, enter].filter(Boolean),
    onStatus(layout) {
      if (title) title.textContent = layout.status;
      detail.textContent = layout.detail;
    },
  });

  // Keys belong to any dialog, sheet, palette or popover open over the entrance (the seat sheet).
  const OVERLAY = 'dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"], :popover-open';
  const overlayOpen = () => [...doc.querySelectorAll(OVERLAY)]
    .some((el) => el !== tableau && !el.contains(tableau) && (el.checkVisibility?.({ visibilityProperty: true }) ?? !el.closest('[hidden]')));

  // Escape belongs to an open dialog too. The old entrance listens on document (bubble) and
  // leaves on any Escape; stopping it at <html>, after the dialog's own handlers have run,
  // keeps the entrance open while the dialog handles its Escape.
  html.addEventListener('keydown', (event) => {
    if (event.code === 'Escape' && open() && overlayOpen()) event.stopPropagation();
  });

  doc.addEventListener('keydown', (event) => {
    if (!open() || overlayOpen()) return;
    const area = digitArea(event);
    if (area) {
      event.preventDefault();
      stage.go(area, 'key');
      return;
    }
    if ((event.code !== 'Enter' && event.code !== 'NumpadEnter') || event.defaultPrevented || event.repeat) return;
    if (event.target?.closest?.('button, a[href], input, select, textarea, [role="button"], [contenteditable]')) return;
    event.preventDefault();
    enter?.click();
  });

  // Once inside, nothing in the study keeps moving.
  new MutationObserver(() => { if (!open()) stage.settle(); })
    .observe(html, { attributes: true, attributeFilter: ['class'] });
  return stage;
}
