// The room's things. Five ambient objects a seat may pick up when it has truly been idle, and two
// shelf secrets that open real receipts. Drawn with createElementNS from static tables: no markup is
// parsed, no image is fetched. Ambient objects are aria-hidden and take no pointer events; the two
// secrets are real buttons because they have a real action.

const SVG = 'http://www.w3.org/2000/svg';

// kind: ambient (decor, inert) or secret (a button that opens a receipt).
// action: the one short CSS action the object plays when a seat uses it (index.css).
// seats: who reaches for it first. Anyone else idle goes to the first free ambient object.
export const PROPS = Object.freeze([
  { id: 'record', kind: 'ambient', label: 'Record player', action: 'spin', seats: ['claude', 'eggbot'], verb: 'puts on a record' },
  { id: 'chess', kind: 'ambient', label: 'Chessboard', action: 'move', seats: ['architect', 'steward'], verb: 'moves a piece' },
  { id: 'mug', kind: 'ambient', label: 'Mug', action: 'sip', seats: ['grok'], verb: 'takes a sip' },
  { id: 'plant', kind: 'ambient', label: 'Plant', action: 'sway', seats: ['scout'], verb: 'tends the plant' },
  { id: 'ball', kind: 'ambient', label: 'Ball', action: 'roll', seats: ['gpt'], verb: 'rolls the ball' },
  { id: 'piggy', kind: 'secret', label: 'Piggy bank', action: null, seats: [], verb: null },
  { id: 'ship', kind: 'secret', label: 'Ship in a bottle', action: null, seats: [], verb: null },
]);

export const AMBIENT = PROPS.filter((prop) => prop.kind === 'ambient');

// The ambient object a seat reaches for, or null when every object is taken.
export function propFor(seatId, taken = new Set()) {
  const own = AMBIENT.find((prop) => prop.seats.includes(seatId) && !taken.has(prop.id));
  return own ?? AMBIENT.find((prop) => !taken.has(prop.id)) ?? null;
}

function el(doc, tag, attrs = {}, children = []) {
  const node = doc.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  for (const child of children) node.append(child);
  return node;
}

// Shared gradients, one set per document: gunmetal and pewter, with brass as the one warm accent.
function defs(doc) {
  const stop = (offset, color, opacity = 1) => el(doc, 'stop', { offset, 'stop-color': color, 'stop-opacity': opacity });
  const linear = (id, stops, x2 = 0, y2 = 1) => el(doc, 'linearGradient', { id, x1: 0, y1: 0, x2, y2 }, stops);
  return el(doc, 'defs', {}, [
    linear('wr-metal', [stop(0, '#5a606b'), stop(1, '#2a2e35')]),
    linear('wr-brass', [stop(0, '#e6c27a'), stop(0.55, '#b08a46'), stop(1, '#b8913f')], 1, 1),
    linear('wr-ceramic', [stop(0, '#ecebef'), stop(1, '#a7a9b1')], 1, 0),
    linear('wr-glass', [stop(0, '#cfe7ee', 0.34), stop(0.5, '#9cc4cf', 0.12), stop(1, '#e8f4f7', 0.3)], 1, 0),
    linear('wr-leaf', [stop(0, '#7fa36a'), stop(1, '#3f5e3a')]),
    linear('wr-pewter', [stop(0, '#c9ccd3'), stop(1, '#6f7580')]),
    linear('wr-shadow', [stop(0, '#000', 0.28), stop(1, '#000', 0)]),
  ]);
}

const floor = (doc, w = 44) => el(doc, 'ellipse', { cx: 32, cy: 58, rx: w / 2, ry: 3.2, fill: '#000', opacity: 0.32 });

const DRAW = {
  record(doc) {
    return [
      floor(doc, 54),
      el(doc, 'rect', { x: 6, y: 38, width: 52, height: 18, rx: 3, fill: 'url(#wr-metal)' }),
      el(doc, 'rect', { x: 6, y: 38, width: 52, height: 2, rx: 1, fill: '#8a919c', opacity: 0.7 }),
      el(doc, 'g', { class: 'wr-part wr-platter' }, [
        el(doc, 'ellipse', { cx: 28, cy: 38, rx: 19, ry: 5.2, fill: '#141214' }),
        el(doc, 'ellipse', { cx: 28, cy: 38, rx: 13, ry: 3.5, fill: 'none', stroke: '#2c2a2e', 'stroke-width': 0.8 }),
        el(doc, 'ellipse', { cx: 28, cy: 38, rx: 4.2, ry: 1.3, fill: 'url(#wr-brass)' }),
        el(doc, 'path', { d: 'M14,36.5 Q22,34.2 32,34.6', stroke: '#f4f1ea', 'stroke-opacity': 0.25, 'stroke-width': 0.8, fill: 'none' }),
      ]),
      el(doc, 'path', { class: 'wr-part wr-arm', d: 'M52,30 L52,34 L40,38', stroke: 'url(#wr-brass)', 'stroke-width': 1.6, fill: 'none', 'stroke-linecap': 'round' }),
      el(doc, 'circle', { cx: 52, cy: 30, r: 2.4, fill: 'url(#wr-brass)' }),
    ];
  },
  chess(doc) {
    const squares = [];
    for (let r = 0; r < 4; r += 1) for (let c = 0; c < 6; c += 1) {
      if ((r + c) % 2) continue;
      // An isometric-ish board: rows step back and narrow slightly.
      const y = 50 - r * 3.4;
      const x = 8 + r * 1.6 + c * (8 - r * 0.5);
      squares.push(el(doc, 'rect', { x, y, width: 8 - r * 0.5, height: 3.4, fill: '#dcdde2', opacity: 0.85 }));
    }
    return [
      floor(doc, 56),
      el(doc, 'path', { d: 'M6,54 L58,54 L54,40 L12,40 Z', fill: '#2a2e35' }),
      el(doc, 'path', { d: 'M8,53.4 L56,53.4 L52.6,40.6 L13.4,40.6 Z', fill: '#3a3f48' }),
      ...squares,
      el(doc, 'g', { class: 'wr-part wr-piece' }, [
        el(doc, 'path', { d: 'M22,44 q-2.4,0 -2.4,-2 q0,-3 1.6,-4.4 q-1.6,-1.2 -0.4,-3 q1.2,-1.4 2.6,0 q1.2,1.6 -0.4,3 q1.6,1.4 1.6,4.4 q0,2 -2.6,2 Z', fill: '#ecebef' }),
      ]),
      el(doc, 'path', { d: 'M42,47 q-2.6,0 -2.6,-2.2 q0,-3.6 1.8,-5.6 l-1,-3 l3.8,-1.4 l1,3.4 q2.2,2.6 2.2,6.6 q0,2.2 -2.6,2.2 Z', fill: '#16181c' }),
    ];
  },
  mug(doc) {
    return [
      floor(doc, 28),
      el(doc, 'g', { class: 'wr-part wr-cup' }, [
        el(doc, 'path', { d: 'M22,30 L42,30 L40.6,55 Q32,58 23.4,55 Z', fill: 'url(#wr-ceramic)' }),
        el(doc, 'ellipse', { cx: 32, cy: 30, rx: 10, ry: 2.4, fill: '#1a1b1f' }),
        el(doc, 'path', { d: 'M41.6,35 q7,0 6.4,7 q-0.6,6 -7.4,6', stroke: '#b9bbc3', 'stroke-width': 2.6, fill: 'none' }),
        el(doc, 'rect', { x: 25, y: 33, width: 1.6, height: 18, rx: 0.8, fill: '#fff', opacity: 0.35 }),
      ]),
      el(doc, 'g', { class: 'wr-part wr-steam', fill: 'none', stroke: '#f4f1ea', 'stroke-width': 1.2, 'stroke-linecap': 'round', opacity: 0 }, [
        el(doc, 'path', { d: 'M29,26 q-2,-4 0,-8 q2,-4 0,-8' }),
        el(doc, 'path', { d: 'M35,25 q-2,-3.5 0,-7 q2,-3.5 0,-7' }),
      ]),
    ];
  },
  plant(doc) {
    const leaf = (d) => el(doc, 'path', { d, fill: 'url(#wr-leaf)' });
    return [
      floor(doc, 30),
      el(doc, 'g', { class: 'wr-part wr-leaves' }, [
        leaf('M32,40 C26,30 16,28 12,30 C16,36 24,40 32,40 Z'),
        leaf('M32,40 C34,28 42,20 50,20 C48,30 40,38 32,40 Z'),
        leaf('M32,40 C30,26 30,16 34,8 C38,18 36,30 32,40 Z'),
        leaf('M32,40 C24,36 20,24 22,18 C28,22 32,32 32,40 Z'),
      ]),
      el(doc, 'path', { d: 'M21,40 L43,40 L40,56 L24,56 Z', fill: '#4a505a' }),
      el(doc, 'rect', { x: 20, y: 39, width: 24, height: 3.2, rx: 1, fill: '#5c636e' }),
    ];
  },
  ball(doc) {
    return [
      floor(doc, 24),
      el(doc, 'g', { class: 'wr-part wr-ball' }, [
        el(doc, 'circle', { cx: 32, cy: 46, r: 10, fill: '#d9a557' }),
        el(doc, 'path', { d: 'M22.6,43 Q32,48 41.4,43', stroke: '#2a2e35', 'stroke-width': 0.9, fill: 'none', 'stroke-dasharray': '1.4 1.2' }),
        el(doc, 'path', { d: 'M26,38 Q30,46 26,54', stroke: '#2a2e35', 'stroke-width': 0.9, fill: 'none', 'stroke-dasharray': '1.4 1.2' }),
        el(doc, 'circle', { cx: 28.4, cy: 42, r: 3, fill: '#fff', opacity: 0.16 }),
      ]),
    ];
  },
  piggy(doc, { coins = 0 } = {}) {
    const stack = [];
    const shown = Math.min(Number.isInteger(coins) ? coins : 0, 8);
    for (let i = 0; i < shown; i += 1) {
      stack.push(el(doc, 'ellipse', { cx: 52, cy: 55 - i * 2.1, rx: 5.2, ry: 1.6, fill: 'url(#wr-brass)', stroke: '#16181c', 'stroke-opacity': 0.5, 'stroke-width': 0.4 }));
    }
    return [
      floor(doc, 46),
      el(doc, 'ellipse', { cx: 28, cy: 42, rx: 17, ry: 12, fill: 'url(#wr-pewter)' }),
      el(doc, 'ellipse', { cx: 44, cy: 42, rx: 3.6, ry: 4.4, fill: '#9aa0aa' }),
      el(doc, 'circle', { cx: 43.4, cy: 41, r: 0.7, fill: '#2a2e35' }),
      el(doc, 'circle', { cx: 43.4, cy: 43.4, r: 0.7, fill: '#2a2e35' }),
      el(doc, 'path', { d: 'M34,31 l3,-5 l2,6 Z', fill: '#9aa0aa' }),
      el(doc, 'rect', { x: 22, y: 30.4, width: 9, height: 1.6, rx: 0.8, fill: '#2a2e35' }),
      el(doc, 'circle', { cx: 37, cy: 38, r: 1, fill: '#16181c' }),
      el(doc, 'rect', { x: 17, y: 51, width: 4, height: 6, rx: 1.4, fill: '#6f7580' }),
      el(doc, 'rect', { x: 32, y: 51, width: 4, height: 6, rx: 1.4, fill: '#6f7580' }),
      el(doc, 'path', { d: 'M18,34 Q24,31 30,32', stroke: '#fff', 'stroke-opacity': 0.35, 'stroke-width': 1.2, fill: 'none' }),
      ...stack,
    ];
  },
  ship(doc) {
    return [
      floor(doc, 54),
      el(doc, 'rect', { x: 8, y: 52, width: 48, height: 4, rx: 1.4, fill: 'url(#wr-metal)' }),
      el(doc, 'path', { d: 'M10,40 Q10,30 22,30 L46,30 Q54,30 54,38 L54,44 Q54,51 46,51 L22,51 Q10,51 10,44 Z', fill: 'url(#wr-glass)', stroke: '#cfe7ee', 'stroke-opacity': 0.5, 'stroke-width': 0.8 }),
      el(doc, 'rect', { x: 54, y: 36.6, width: 5, height: 7.6, rx: 1, fill: 'url(#wr-brass)' }),
      el(doc, 'path', { d: 'M18,45 L44,45 L40,49 L22,49 Z', fill: '#2a2e35' }),
      el(doc, 'path', { d: 'M30,45 L30,32', stroke: '#16181c', 'stroke-width': 0.9 }),
      el(doc, 'path', { d: 'M30.6,33 L39,43 L30.6,43 Z', fill: '#ecebef' }),
      el(doc, 'path', { d: 'M29.4,35 L23,43 L29.4,43 Z', fill: '#d6d7dc' }),
      el(doc, 'path', { d: 'M14,47 Q32,44 50,47', stroke: '#6f9fb0', 'stroke-width': 1, fill: 'none', opacity: 0.8 }),
      el(doc, 'path', { d: 'M16,33 Q30,31 44,32', stroke: '#fff', 'stroke-opacity': 0.4, 'stroke-width': 1, fill: 'none' }),
    ];
  },
};

// One prop drawing, 64 x 64. options.coins feeds the piggy bank's stack.
export function drawProp(doc, id, options = {}) {
  const draw = DRAW[id];
  if (!draw) throw new Error(`unknown prop ${id}`);
  const svg = el(doc, 'svg', { viewBox: '0 0 64 64', width: 64, height: 64, focusable: 'false', 'aria-hidden': 'true', class: 'wr-art' });
  ensureDefs(doc);
  svg.append(...draw(doc, options));
  return svg;
}

// The gradients live once per document, in a hidden sprite, so ids never repeat.
export function ensureDefs(doc) {
  if (doc.getElementById('wave-retro-defs')) return;
  const sprite = el(doc, 'svg', { id: 'wave-retro-defs', width: 0, height: 0, 'aria-hidden': 'true', focusable: 'false', style: 'position:absolute;width:0;height:0;overflow:hidden' });
  sprite.append(defs(doc));
  doc.body.append(sprite);
}
