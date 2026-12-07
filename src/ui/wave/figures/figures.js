// The seven seats as collectible figures, and their mini portraits. Salvaged from PR #195's
// direction-A+ characters (commit afb4c09c) and redrawn: lamp-from-left shading, rim light,
// specular on props, and a separate small-size drawing for 16 and 20 px portraits.
// Everything is built with createElementNS from the static tables below; no markup is parsed.

import { build, ensureSprite } from './defs.js';
import { POSES, POSE_NAMES, SEAT_DROP } from './poses.js';
import { presenceOf } from './presence.js';

export { PRESENCE, presenceOf, setActive } from './presence.js';
export { ensureSprite } from './defs.js';

// Colours, names and initials match config/agents.yaml (a test keeps them equal).
const SEATS = {
  claude: { name: 'Claude Hub', initials: 'CH', color: '#d08a4c', skin: '#b9825a', hair: 'curly', hairColor: '#2b1b12', pants: '#3a3d44', prop: 'book' },
  gpt: { name: 'ChatGPT Dot', initials: 'CD', color: '#3dbe86', skin: '#ecbd98', hair: 'bob', hairColor: '#1b1414', prop: 'tablet' },
  grok: { name: 'TOP DAWG', initials: 'TD', color: '#e2b34d', skin: '#d69c72', hair: 'short', hairColor: '#2b1c13', pants: '#26292f', prop: 'mug', beard: true, tall: true },
  architect: { name: 'Architect', initials: 'AR', color: '#6e8eae', skin: '#d8a47c', hair: 'side', hairColor: '#1f1a17', pants: '#2b3444', prop: 'blueprints' },
  scout: { name: 'Scout', initials: 'SC', color: '#e06ca0', skin: '#e4b28c', hair: 'long', hairColor: '#5b3320', prop: 'binoculars' },
  steward: { name: 'Floor Steward', initials: 'FS', color: '#c084fc', skin: '#e6b18a', hair: 'spiky', hairColor: '#8f5cf0', prop: 'clipboard' },
  eggbot: { name: 'dr eggbot', initials: 'DE', color: '#5ec8d8', skin: '#d29d74', hair: 'tousled', hairColor: '#1e7266', prop: 'egg', glasses: true },
};

const NEUTRAL = { color: '#8a8f99', skin: '#c9a27e', hair: 'side', hairColor: '#2a2d33', prop: null };

export const SEAT_IDS = Object.freeze(Object.keys(SEATS));
export const PORTRAIT_SIZES = Object.freeze([16, 20, 24, 32, 48]);
export { POSE_NAMES };

export const seats = Object.freeze(SEAT_IDS.map((id) => {
  const { name, initials, color } = SEATS[id];
  return Object.freeze({ id, name, initials, color });
}));

const HEX = /^#[0-9a-f]{6}$/i;

// Two letters from the id: "night-owl" -> "NO", "zed" -> "ZE". Never empty.
export function initialsOf(id) {
  const parts = String(id ?? '').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  if (parts.length === 0) return '?';
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : parts[0].slice(0, 2));
}

// Seat look. `extra` lets a seat added in the registry bring its own colour, name and initials.
function lookOf(seatId, extra = {}) {
  const id = String(seatId ?? '');
  if (Object.hasOwn(SEATS, id)) return { id, known: true, ...SEATS[id] };
  const initials = String(extra.initials ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 2) || initialsOf(id);
  const color = HEX.test(extra.color ?? '') ? extra.color : NEUTRAL.color;
  const name = typeof extra.name === 'string' && extra.name.trim() ? extra.name.trim() : (id || 'Unknown seat');
  return { id, known: false, ...NEUTRAL, color, name, initials };
}

function mix(a, b, t) {
  const n = (hex, i) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  return '#' + [0, 1, 2].map((i) => Math.round(n(a, i) * (1 - t) + n(b, i) * t).toString(16).padStart(2, '0')).join('');
}

// WCAG relative luminance and contrast ratio.
export function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

export const KEYLINE = '#0b0c0f';
// The room's type face, used by the system install (local) with system fallbacks.
const FONT = "'OpenMono Kinky', ui-monospace, SFMono-Regular, Menlo, monospace";

// Where portraits sit: the dark cockpit, gunmetal charcoal surfaces, and the room's afternoon panels; the lighter blue-grey
// panels in the morning (app.css :root[data-house="morning"]).
export const RING_GROUNDS = Object.freeze({
  room: Object.freeze(['#0b0c0f', '#16181c', '#23262c', '#2f333a', '#24170f', '#3a2618', '#3a2c1c', '#4a3824']),
  // The keyline is listed so the morning ring also holds 3:1 against it.
  morning: Object.freeze(['#3a4156', '#414964', '#485170', '#0b0c0f']),
});

// The seat colour, lifted toward white only as far as it takes to hold 3:1 on every ground.
// Every ground is dark, so lightening always gets there (white is over 7:1 on the lightest).
export function ringColor(hex, grounds = RING_GROUNDS.room) {
  for (let t = 0; t <= 1; t += 0.05) {
    const c = mix(hex, '#ffffff', t);
    if (grounds.every((g) => contrast(c, g) >= 3)) return c;
  }
  return '#ffffff';
}

// ---- Hair, beard, glasses: figure frame (head centre 60,62). Sheen strokes catch the lamp on the left.

function curls(cx, cy, rx, ry, r, top) {
  const out = [];
  for (let a = 196; a <= 344; a += 21) {
    const t = (a * Math.PI) / 180;
    out.push(['circle', { cx: (cx + rx * Math.cos(t)).toFixed(1), cy: (cy + ry * Math.sin(t)).toFixed(1), r }]);
  }
  for (const [x, y, rr] of top) out.push(['circle', { cx: x, cy: y, r: rr }]);
  return out;
}

const HAIR = {
  curly: {
    front: [...curls(60, 57, 20, 19, 6.6, [[50, 41, 6], [60, 38, 6], [70, 41, 6], [55, 47, 6], [65, 47, 6]])],
    sheen: 'M46,44Q49,38 55,37',
  },
  side: {
    front: [['path', { d: 'M39,62C36,42 50,35 62,35C77,35 85,46 81,62C80,54 76,49 70,47C61,50 50,46 44,52C41,55 40,58 39,62Z' }],
      ['path', { d: 'M45,49C53,40 66,40 75,46', stroke: '#000', 'stroke-opacity': 0.25, 'stroke-width': 1.6, fill: 'none' }]],
    sheen: 'M44,46Q50,38 60,37.5',
  },
  long: {
    back: [['path', { d: 'M38,56C32,80 34,104 42,110L78,110C86,104 88,80 82,56Z' }]],
    front: [['path', { d: 'M38,68C33,40 54,33 62,36C76,35 87,46 82,68C79,53 71,46 62,46C56,52 48,53 42,55C40,59 39,63 38,68Z' }],
      ['path', { d: 'M41,60C35,76 42,86 37,100M79,60C85,76 78,86 83,100', 'stroke-width': 6, 'stroke-linecap': 'round', fill: 'none', stroke: 'HAIR' }]],
    sheen: 'M42,50Q48,39 60,37.5',
  },
  short: {
    front: [['path', { d: 'M40,61C37,42 50,36 60,36C72,36 83,42 80,61C78,52 73,47 60,47C48,47 42,52 40,61Z' }]],
    sheen: 'M45,45Q50,39 58,38.5',
  },
  bob: {
    back: [['path', { d: 'M37,56C35,74 37,84 40,87L80,87C83,84 85,74 83,56Z' }]],
    front: [['path', { d: 'M39,62C37,42 50,35 60,35C72,35 83,42 81,62L80,55L40,55Z' }]],
    sheen: 'M43,48Q47,39 58,37',
  },
  spiky: {
    front: [['path', { d: 'M40,59L35,44L46,46L43,33L54,40L57,26L64,37L73,28L73,41L84,37L79,50L85,55L80,60C76,50 68,47 60,47C52,47 44,50 40,59Z' }],
      ['path', { d: 'M57,30L62,38M73,31L70,40', stroke: '#c9a8ff', 'stroke-width': 1.4 }]],
    sheen: 'M44,47L42,37M53,41L55,31',
  },
  tousled: {
    front: [['path', { d: 'M40,61C33,50 39,39 46,42C46,33 56,31 60,36C65,29 75,32 74,40C81,38 87,47 80,61C77,51 68,47 60,47C52,47 44,51 40,61Z' }],
      ['path', { d: 'M48,40C52,37 56,39 58,42M66,37C70,36 73,39 72,43', stroke: '#3a9a8b', 'stroke-width': 1.4, fill: 'none' }]],
    sheen: 'M42,49Q42,42 47,41',
  },
};

const BEARD = (color) => [
  ['path', { fill: color, d: 'M40,63C40,85 50,93 60,93C70,93 80,85 80,63C77,72 72,77 67,76C64,72 56,72 53,76C48,77 43,72 40,63Z' }],
  ['path', { fill: color, d: 'M51,73C55,69.5 65,69.5 69,73C65,75 55,75 51,73Z' }],
  ['path', { fill: 'url(#wf-key)', d: 'M40,63C40,85 50,93 60,93C70,93 80,85 80,63C77,72 72,77 67,76C64,72 56,72 53,76C48,77 43,72 40,63Z' }],
  ['path', { d: 'M44,72Q46,82 52,87', stroke: '#fff', 'stroke-opacity': 0.22, 'stroke-width': 1.3, fill: 'none', 'stroke-linecap': 'round' }],
  ['path', { d: 'M56,79Q60,81 64,79', stroke: '#7a3424', 'stroke-width': 1.6, fill: 'none', 'stroke-linecap': 'round' }],
];

const GLASSES = [
  ['g', { fill: '#dcefff', 'fill-opacity': 0.16, stroke: '#15171b', 'stroke-width': 1.8 },
    ['circle', { cx: 52, cy: 63, r: 6.4 }], ['circle', { cx: 68, cy: 63, r: 6.4 }],
    ['path', { d: 'M58.4,62.4Q60,61 61.6,62.4M45.6,62L41,60M74.4,62L79,60', fill: 'none' }]],
  ['path', { d: 'M47.6,60.6Q49,58.4 51.6,58M63.6,60.6Q65,58.4 67.6,58', stroke: '#fff', 'stroke-opacity': 0.7,
    'stroke-width': 1.1, 'stroke-linecap': 'round', fill: 'none' }],
];

// ---- Props, centred on (60,123) in the figure frame. Each has a specular glint on its lamp side.

const glint = (cx, cy, rx, ry, rot = 0) =>
  ['ellipse', { cx, cy, rx, ry, fill: 'url(#wf-spec)', transform: rot ? `rotate(${rot} ${cx} ${cy})` : undefined }];

const PROPS = {
  book: [
    ['path', { fill: '#5a1414', d: 'M37,121L60,126L83,121L84,136L60,141L36,136Z' }],
    ['path', { fill: '#efe3c8', d: 'M39,119.5L60,124.5L60,137L39,132Z' }],
    ['path', { fill: '#f8efdb', d: 'M81,119.5L60,124.5L60,137L81,132Z' }],
    ['path', { fill: '#000', opacity: 0.12, d: 'M60,124.5L81,119.5L81,132L60,137Z' }],
    ['path', { stroke: '#b3b7be', 'stroke-width': 0.8, d: 'M43,124.5l13,3M43,128.5l13,3M64,127.5l13,-3M64,131.5l13,-3' }],
    ['path', { style: 'stroke:var(--wf-seat,#8a8f99)', 'stroke-width': 1.8, d: 'M66,126.2V140.5' }],
    ['path', { stroke: '#fff', 'stroke-opacity': 0.5, 'stroke-width': 1, 'stroke-linecap': 'round', d: 'M38.4,135.4L58,139.8' }],
    glint(44, 121.5, 3.4, 1.1, 13),
  ],
  blueprints: [
    ['rect', { x: 34, y: 110, width: 52, height: 27, rx: 1.5, fill: '#2e5f8e', class: 'wf-sheet' }],
    ['path', { stroke: '#9cc3e6', 'stroke-width': 0.6, opacity: 0.7, d: 'M38,116h44M38,122h44M38,128h44M47,112v23M60,112v23M73,112v23' }],
    ['path', { stroke: '#eef5fb', 'stroke-width': 1.3, fill: 'none', d: 'M41,132l9,-11l10,6l13,-9l7,4' }],
    ['path', { fill: 'url(#wf-key)', d: 'M34,110h52v27h-52z' }],
    ['rect', { x: 61, y: 100, width: 9, height: 36, rx: 4.5, fill: '#efe6d2', transform: 'rotate(30 65 118)' }],
    ['rect', { x: 69, y: 98, width: 8, height: 34, rx: 4, fill: '#ded0b2', transform: 'rotate(22 73 115)' }],
    ['path', { stroke: '#fff', 'stroke-opacity': 0.75, 'stroke-width': 1.2, 'stroke-linecap': 'round', d: 'M61.6,103.2L52.6,118.8' }],
    ['ellipse', { cx: 56.5, cy: 133.5, rx: 3.6, ry: 2.6, fill: '#cfd2d8', transform: 'rotate(30 56.5 133.5)' }],
  ],
  binoculars: [
    ['path', { stroke: '#2a2e35', 'stroke-width': 1.3, fill: 'none', d: 'M46,108Q60,124 74,108' }],
    ['rect', { x: 47, y: 118, width: 12, height: 15, rx: 3.4, fill: '#26292f' }],
    ['rect', { x: 61, y: 118, width: 12, height: 15, rx: 3.4, fill: '#1b1d22' }],
    ['rect', { x: 57, y: 121.5, width: 6, height: 6, fill: '#3a3f47' }],
    ['ellipse', { cx: 53, cy: 133, rx: 5.2, ry: 2.4, fill: 'url(#wf-glass)' }],
    ['ellipse', { cx: 67, cy: 133, rx: 5.2, ry: 2.4, fill: 'url(#wf-glass)' }],
    ['path', { stroke: '#fff', 'stroke-opacity': 0.4, 'stroke-width': 1, 'stroke-linecap': 'round', d: 'M48.8,120.5V130' }],
    glint(51, 132.4, 1.8, 0.8),
    glint(65, 132.4, 1.8, 0.8),
  ],
  mug: [
    ['rect', { x: 52, y: 116, width: 15, height: 16, rx: 2.4, fill: '#efe6d8' }],
    ['path', { stroke: '#efe6d8', 'stroke-width': 2.4, fill: 'none', d: 'M67,119.5q6,0 6,5q0,5 -6,5' }],
    ['rect', { x: 52, y: 116, width: 15, height: 3.4, fill: '#c9a24a' }],
    ['path', { fill: '#000', opacity: 0.18, d: 'M61,119.4h6v10.2q0,2.4 -2.4,2.4h-3.6z' }],
    ['path', { stroke: '#fff', 'stroke-opacity': 0.85, 'stroke-width': 1.3, 'stroke-linecap': 'round', d: 'M54.6,121V129' }],
    ['path', { class: 'wf-steam', stroke: '#fffaf0', 'stroke-opacity': 0.5, 'stroke-width': 1.3, fill: 'none', 'stroke-linecap': 'round',
      d: 'M57,112q-2,-4 1,-8M62,112q2,-4 -1,-8' }],
  ],
  // Dot's tablet: a plain slate with a few lines and a green dot. No company mark.
  tablet: [
    ['rect', { x: 41, y: 111, width: 38, height: 26, rx: 3.4, fill: '#1b1d22' }],
    ['rect', { x: 43.8, y: 113.8, width: 32.4, height: 20.4, rx: 1.6, fill: 'url(#wf-screen)' }],
    ['rect', { x: 47.5, y: 117.5, width: 12, height: 2.2, rx: 1, fill: '#e8f6ff' }],
    ['rect', { x: 47.5, y: 122, width: 21, height: 1.6, rx: 0.8, fill: '#bfe3ff', opacity: 0.7 }],
    ['rect', { x: 47.5, y: 125.6, width: 15, height: 1.6, rx: 0.8, fill: '#bfe3ff', opacity: 0.7 }],
    ['circle', { cx: 70.5, cy: 129, r: 2.3, style: 'fill:var(--wf-seat,#8a8f99)' }],
    ['path', { fill: '#fff', opacity: 0.14, d: 'M43.8,113.8h13l-9,20.4h-4z' }],
    ['path', { stroke: '#fff', 'stroke-opacity': 0.35, 'stroke-width': 0.9, d: 'M42.6,112.4H66' }],
  ],
  clipboard: [
    ['rect', { x: 45, y: 104, width: 30, height: 36, rx: 2.2, fill: '#3a3f47' }],
    ['path', { fill: 'url(#wf-key)', d: 'M45,106.2a2.2,2.2 0 0 1 2.2,-2.2h25.6a2.2,2.2 0 0 1 2.2,2.2v31.6a2.2,2.2 0 0 1 -2.2,2.2h-25.6a2.2,2.2 0 0 1 -2.2,-2.2z' }],
    ['rect', { x: 48, y: 109, width: 24, height: 29, fill: '#f4eedf' }],
    ['rect', { x: 53.5, y: 101, width: 13, height: 6, rx: 1.6, fill: 'url(#wf-metal)' }],
    ['path', { stroke: '#b3b7be', 'stroke-width': 0.8, d: 'M52,116h11M52,122h11M52,128h11M52,134h9' }],
    ['path', { stroke: '#2f8f5a', 'stroke-width': 1.5, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      d: 'M65,114.5l1.6,2l3,-4M65,120.5l1.6,2l3,-4M65,126.5l1.6,2l3,-4' }],
    glint(57, 102.6, 3, 0.8),
  ],
  egg: [
    ['path', { stroke: '#8a8f94', 'stroke-width': 1.3, d: 'M60,110L60,103' }],
    ['circle', { class: 'wf-led', cx: 60, cy: 102, r: 2.1, fill: '#ffae4a' }],
    ['ellipse', { cx: 60, cy: 123, rx: 10.5, ry: 13, fill: 'url(#wf-shell)' }],
    ['rect', { x: 49.6, y: 121, width: 20.8, height: 3.4, style: 'fill:var(--wf-seat,#8a8f99)' }],
    ['circle', { cx: 64.5, cy: 128.5, r: 1.6, fill: '#1e7266' }],
    glint(55.6, 116, 2.6, 4.2, 20),
    ['path', { stroke: '#ffd27a', 'stroke-width': 1.2, 'stroke-linecap': 'round', d: 'M71,112l3,-3M72,116l4,0M69,108l1,-4' }],
    ['path', { stroke: 'url(#wf-metal)', 'stroke-width': 2, 'stroke-linecap': 'round', d: 'M73,131L67,118' }],
  ],
};

// ---- Builders

function svgRoot(doc, look, attrs, label) {
  const svg = build(doc, ['svg', {
    ...attrs,
    'data-seat': look.id,
    focusable: 'false',
    style: `--wf-seat:${look.color};--wf-skin:${look.skin};--wf-pants:${look.pants ?? mix(look.color, '#16181c', 0.62)}`,
  }]);
  // label:false (default) leaves the art to a nearby visible name; true names it after the seat.
  const name = label === true ? look.name : (typeof label === 'string' && label.trim() ? label.trim() : null);
  if (name) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', name);
  } else {
    svg.setAttribute('aria-hidden', 'true');
  }
  return svg;
}

const use = (part, attrs = {}) => ['use', { href: `#wf-${part}`, ...attrs }];
const paint = (specs, color) => specs.map(([tag, attrs, ...kids]) =>
  [tag, { fill: color, ...attrs, ...(attrs?.stroke === 'HAIR' ? { stroke: color } : {}) }, ...kids]);

function hairParts(look) {
  const hair = HAIR[look.hair] ?? HAIR.side;
  return {
    back: hair.back ? ['g', {}, ...paint(hair.back, look.hairColor)] : null,
    front: ['g', {}, ...paint(hair.front, look.hairColor),
      ['path', { d: hair.sheen, stroke: 'url(#wf-sheen)', 'stroke-width': 2.4, 'stroke-linecap': 'round', fill: 'none', opacity: 0.9 }],
      ['path', { d: hair.sheen, stroke: '#fff', 'stroke-opacity': 0.22, 'stroke-width': 1.2, 'stroke-linecap': 'round', fill: 'none' }]],
  };
}

// Pose transforms live on attributes; CSS animations get their own inner group, since a CSS
// transform would replace the attribute.
function headGroup(look, eyes, transform, cls) {
  const { front } = hairParts(look);
  const down = eyes === 'down' ? 'translate(0 64.6) scale(1 .8) translate(0 -63)' : undefined;
  return ['g', { transform }, ['g', { class: cls },
    use('head'), use('face-features'),
    eyes === 'shut' ? use('shut') : ['g', { transform: down }, use('eyes', { class: 'wf-blink' })],
    front,
    look.beard ? ['g', {}, ...BEARD(look.hairColor)] : null,
    look.glasses ? ['g', {}, ...GLASSES] : null,
  ]];
}

function badge(look) {
  return ['g', { class: 'wf-badge' },
    ['circle', { cx: 60, cy: 113, r: 10.5, fill: '#f4f1ea', stroke: '#0b0c0f', 'stroke-opacity': 0.5 }],
    ['text', { x: 60, y: 117, 'text-anchor': 'middle', 'font-size': 10.5, 'font-weight': 700,
      'font-family': FONT, fill: '#0b0c0f' }]];
}

function propGroup(look, place) {
  if (!place || !look.prop) return null;
  const { x, y, s, r } = place;
  return ['g', { class: `wf-prop wf-prop-${look.prop}`, transform: `translate(${x} ${y}) rotate(${r}) scale(${s}) translate(-60 -123)` },
    ...PROPS[look.prop]];
}

// Presence glow behind the body: hidden until data-active, then animated by opacity only.
// Scout carries two extra layers in its shift colours so the hue change is a cross-fade.
function glowLayers(look) {
  const layer = (cls, fill) => ['ellipse', { class: `wf-glow ${cls}`, cx: 60, cy: 150, rx: 58, ry: 96,
    style: `fill:${fill}`, mask: 'url(#wf-glow-mask)', 'pointer-events': 'none' }];
  const shift = presenceOf(look.id)?.shift ?? [];
  return [layer('wf-glow-a', 'var(--wf-glow,var(--wf-seat,#8a8f99))'), ...shift.map((c, i) => layer(`wf-glow-${'bc'[i]}`, c))];
}

/**
 * One seat as a figure.
 * @param {string} seatId registry seat id; anything else draws a neutral figure with the seat's initials
 * @param {{pose?: string, size?: number, label?: boolean|string, still?: boolean, active?: boolean,
 *   seat?: {name?: string, initials?: string, color?: string}, document?: Document}} [options]
 *   size is the rendered height in px (width is half). label false (default) hides the art from
 *   assistive tech; true names it after the seat; a string names it with that string. active paints
 *   the seat's presence signature (presence.js); still stops idle motion on this figure.
 * @returns {SVGSVGElement}
 */
export function figure(seatId, { pose = 'standing', size = 160, label = false, still = false, active = false, seat, document: doc = globalThis.document } = {}) {
  ensureSprite(doc);
  const look = lookOf(seatId, seat);
  const poseName = Object.hasOwn(POSES, pose) ? pose : 'standing';
  const p = POSES[poseName];
  const scale = look.known ? presenceOf(look.id).scale : 1;
  const height = Number.isFinite(size) && size > 0 ? size : 160;
  const svg = svgRoot(doc, look, {
    class: `wf-fig${still ? ' wf-still' : ''}`, viewBox: '0 0 120 240', width: height / 2, height,
    'data-pose': poseName, 'data-active': active ? 'true' : undefined, overflow: 'visible',
  }, label);

  const { back } = hairParts(look);
  const [left, right] = p.arms;
  const sleeve = (arm) => [
    ['path', { d: arm.d, style: 'stroke:var(--wf-seat,#8a8f99)', 'stroke-width': 11.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }],
    ['path', { d: arm.d, stroke: '#000', 'stroke-opacity': 0.16, 'stroke-width': 11.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none', transform: 'translate(1.6 0)' }],
    ['path', { d: arm.d, class: 'wf-rim', style: 'stroke:var(--wf-rim,#ffe6c0)', 'stroke-opacity': 0.5, 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none', transform: 'translate(-4.6 0)' }],
  ];
  const hand = ([cx, cy]) => ['g', {},
    ['circle', { cx, cy, r: 5.4, style: 'fill:var(--wf-skin,#d6a27a)' }],
    ['circle', { cx, cy, r: 5.4, fill: 'url(#wf-face-shade)' }]];

  const desk = p.furniture === 'desk';
  const headCls = desk ? 'wf-sway' : null;
  const upper = ['g', { transform: p.lean ? `rotate(${p.lean} 60 140)` : undefined },
    ['g', { class: desk ? null : 'wf-sway' },
      back,
      use('torso'),
      look.known ? null : badge(look),
      headGroup(look, p.eyes, p.head, headCls),
      ['g', { class: 'wf-arms' }, ...sleeve(left), ...sleeve(right)],
      desk ? null : propGroup(look, p.prop),
      desk ? null : hand(left.hand),
      desk ? null : hand(right.hand),
      p.finger ? ['path', { d: p.finger, style: 'stroke:var(--wf-skin,#d6a27a)', 'stroke-width': 3.4, 'stroke-linecap': 'round' }] : null,
    ]];

  const frame = ['g', {
    class: 'wf-pose',
    transform: [
      scale !== 1 ? `translate(60 238) scale(${scale}) translate(-60 -238)` : '',
      p.seated ? `translate(0 ${SEAT_DROP})` : '',
    ].join(' ').trim() || undefined,
  }, ['g', { class: p.bob ? 'wf-move wf-bob' : 'wf-move' },
  ...glowLayers(look),
  p.furniture === 'chair' ? use(look.tall ? 'chair-tall' : 'chair') : null,
  use(`legs-${p.legs}`),
  upper,
  desk ? use('desk') : null,
  desk ? propGroup(look, p.prop) : null,
  desk ? hand(left.hand) : null,
  desk ? hand(right.hand) : null,
  p.zz ? ['g', { class: 'wf-zz', fill: 'none', stroke: '#dfe6ff', 'stroke-width': 1.8, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' },
    ['path', { d: 'M86,40h6l-6,7h6' }], ['path', { d: 'M96,27h4.5l-4.5,5h4.5' }]] : null,
  ]];

  svg.append(build(doc, ['ellipse', { class: 'wf-ground', cx: 60, cy: 237, rx: p.furniture ? 52 : 36, ry: 4.5, fill: 'url(#wf-shadow)' }]));
  svg.append(build(doc, frame));
  if (!look.known) {
    // The initials go in as text content, never as markup.
    findText(svg).textContent = look.initials;
  }
  return svg;
}

function findText(node) {
  if (node.tagName === 'text') return node;
  for (const kid of node.children ?? []) {
    const hit = findText(kid);
    if (hit) return hit;
  }
  return null;
}

// ---- Portraits: head and shoulders on a round plate, ring in the seat colour.

// Small-size drawings in the 48-unit portrait frame (head centre 24,22). Fewer, bolder shapes.
const SMALL_HAIR = {
  curly: { front: curls(24, 19.5, 10.6, 9.6, 3.6, [[19, 11.5, 3.4], [24, 10, 3.4], [29, 11.5, 3.4]]) },
  side: { front: [['path', { d: 'M13,24C12,13 19,9.5 25,9.5C32,9.5 36,14 35,24C34,19 31,16.5 28,16C23,18 18,16 15.5,19C14,21 13.5,22.5 13,24Z' }]] },
  long: {
    back: [['path', { d: 'M12,20C10,32 11,40 14,43H34C37,40 38,32 36,20Z' }]],
    front: [['path', { d: 'M12.5,26C11,13 19,9.5 25,10C32,10 37,15 35.5,26C34,19 30,16 25,16C21,19 16,20 14,21Z' }]],
  },
  short: { front: [['path', { d: 'M13,23C12.5,14 18,10.5 24,10.5C30,10.5 35.5,14 35,23C34,18 30.5,16 24,16C18,16 14.5,18 13,23Z' }]] },
  bob: {
    back: [['path', { d: 'M12,20C11,29 12,33 14,34.5H34C36,33 37,29 36,20Z' }]],
    front: [['path', { d: 'M13,24C12,13 19,9.5 24,9.5C30,9.5 36,13 35,24L34.6,18.6H13.4Z' }]],
  },
  spiky: { front: [['path', { d: 'M13,23L10.5,15L15.5,16L14,10L19,13L20.5,6.5L24,11.5L28.5,7L28.5,13L33.5,11L31.5,17L35,19L35,23C33,18 29,16.5 24,16.5C19,16.5 15,18 13,23Z' }]] },
  tousled: { front: [['path', { d: 'M13,24C10,19 12.5,13.5 16,14.5C16,10 21,9 24,11C26.5,8 31.5,9.5 31,13.5C35,12.5 38,17 35,24C33.5,19 29,16.5 24,16.5C19,16.5 15,19 13,24Z' }]] },
};

function smallBust(look) {
  const hair = SMALL_HAIR[look.hair] ?? SMALL_HAIR.side;
  return [
    hair.back ? ['g', {}, ...paint(hair.back, look.hairColor)] : null,
    ['path', { style: 'fill:var(--wf-seat,#8a8f99)', d: 'M5,48Q6,36.5 16,34.6H32Q42,36.5 43,48Z' }],
    ['path', { fill: '#000', opacity: 0.22, d: 'M33,35Q42,37 43,48H34Z' }],
    ['path', { style: 'fill:var(--wf-skin,#d6a27a)', d: 'M20,30h8v6q-4,2 -8,0z' }],
    ['ellipse', { style: 'fill:var(--wf-skin,#d6a27a)', cx: 24, cy: 22.5, rx: 11, ry: 11.6 }],
    ['ellipse', { fill: '#4a1e08', opacity: 0.16, cx: 27, cy: 24, rx: 8, ry: 10 }],
    ['g', {}, ...paint(hair.front, look.hairColor)],
    look.beard ? ['path', { fill: look.hairColor, d: 'M13.5,25C13.5,34 18.5,37.5 24,37.5C29.5,37.5 34.5,34 34.5,25C33,29 30.5,31 28,30.6C26.5,29 21.5,29 20,30.6C17.5,31 15,29 13.5,25Z' }] : null,
    ['circle', { cx: 20, cy: 23.6, r: 2, fill: '#1a0f0a' }],
    ['circle', { cx: 28, cy: 23.6, r: 2, fill: '#1a0f0a' }],
    // Lenses drawn light and apart so the pupils stay readable inside the frames at 16 px.
    look.glasses ? ['g', { fill: '#eef7ff', 'fill-opacity': 0.7, stroke: '#15171b', 'stroke-width': 1.4 },
      ['circle', { cx: 19.6, cy: 23.6, r: 3.4 }], ['circle', { cx: 28.4, cy: 23.6, r: 3.4 }], ['path', { d: 'M23,23.4H25', fill: 'none' }]] : null,
    look.glasses ? ['circle', { cx: 19.6, cy: 23.8, r: 1.5, fill: '#1a0f0a' }] : null,
    look.glasses ? ['circle', { cx: 28.4, cy: 23.8, r: 1.5, fill: '#1a0f0a' }] : null,
  ];
}

// Full-detail bust: the figure's own head and torso, scaled into the portrait frame.
function fullBust(look) {
  const { back, front } = hairParts(look);
  return [['g', { transform: 'translate(-9.6 -13.2) scale(.56)' },
    back,
    use('torso'),
    use('head'), use('face-features'), use('eyes'),
    front,
    look.beard ? ['g', {}, ...BEARD(look.hairColor)] : null,
    look.glasses ? ['g', {}, ...GLASSES] : null,
  ]];
}

/**
 * One seat as a round mini icon.
 * @param {string} seatId
 * @param {{size?: 16|20|24|32|48, label?: boolean|string, seat?: object, document?: Document}} [options]
 *   16 and 20 use a simplified drawing; 24 and up reuse the figure's head. Hidden from assistive tech
 *   unless label is true (seat name) or a string.
 * @returns {SVGSVGElement}
 */
export function portrait(seatId, { size = 24, label = false, seat, document: doc = globalThis.document } = {}) {
  ensureSprite(doc);
  const look = lookOf(seatId, seat);
  const px = Number.isFinite(size) && size > 0 ? size : 24;
  const small = px <= 20;
  // Ring at least 1.5 device px wide at 1x, inside a 1 px dark keyline, all inside the 48-unit box.
  // The ring always holds 3:1 against its own keyline, so the edge reads on any composited ground.
  const ring = Math.max(2.2, (1.5 * 48) / px);
  const key = Math.max(1, 48 / px);
  const r = 24 - key - ring / 2;
  const svg = svgRoot(doc, look, {
    class: 'wf-portrait', viewBox: '0 0 48 48', width: px, height: px, 'data-detail': small ? 'small' : 'full',
  }, label);
  const art = look.known
    ? ['g', { 'clip-path': 'url(#wf-portrait-clip)' },
      ...(small ? [['g', { transform: 'translate(24 25) scale(1.16) translate(-24 -24)' }, ...smallBust(look)]] : fullBust(look))]
    : ['text', { class: 'wf-initials', x: 24, y: 24, dy: '0.36em', 'text-anchor': 'middle', 'font-weight': 700,
      'font-size': small ? 19 : 17, 'font-family': FONT, fill: '#f4f1ea' }];
  svg.append(build(doc, ['g', {},
    ['circle', { cx: 24, cy: 24, r, fill: 'url(#wf-plate)' }],
    // A wash of the seat colour behind the head, so dark hair keeps its outline. Illustrated seats
    // only: initials stay on the plain charcoal plate, which holds 4.5:1 whatever the seat colour.
    look.known ? ['circle', { cx: 24, cy: 24, r, style: 'fill:var(--wf-seat,#8a8f99)', 'fill-opacity': 0.3 }] : null,
    art,
    // index.css swaps in --wf-ring-morning during the morning house hour.
    ['circle', { class: 'wf-ring', cx: 24, cy: 24, r, fill: 'none', stroke: ringColor(look.color), 'stroke-width': ring.toFixed(2) }],
    ['circle', { class: 'wf-keyline', cx: 24, cy: 24, r: 24 - key / 2, fill: 'none', stroke: KEYLINE, 'stroke-width': key.toFixed(2) }],
  ]));
  svg.setAttribute('style', `${svg.getAttribute('style')};--wf-ring-morning:${ringColor(look.color, RING_GROUNDS.morning)}`);
  if (!look.known) findText(svg).textContent = look.initials;
  return svg;
}
