// The shared sprite: gradients, the portrait clip and the body parts every figure reuses through
// <use>. It goes into the document once, under ids that all start with "wf-". Figures themselves
// carry no ids, so any number of them can sit on one page.
//
// Light comes from the lamp on the left: gradients run light-left to dark-right, rim strokes sit on
// left edges, and catchlights sit on the left of each pupil.
//
// Seat colours reach the <use> copies through inherited custom properties (--wf-seat, --wf-skin,
// --wf-pants, --wf-rim) written as inline style here, so they do not depend on a stylesheet loading.

export const NS = 'http://www.w3.org/2000/svg';
export const SPRITE_ID = 'wf-sprite';

// Build a tree from [tag, attrs, ...children]. Static data only; nothing here is parsed as markup.
export function build(doc, spec) {
  const [tag, attrs, ...kids] = spec;
  const node = doc.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value !== undefined && value !== null && value !== false) node.setAttribute(key, String(value));
  }
  for (const kid of kids) if (kid) node.append(Array.isArray(kid) ? build(doc, kid) : kid);
  return node;
}

const SHIRT = 'fill:var(--wf-seat,#8a8f99)';
const SKIN = 'fill:var(--wf-skin,#d6a27a)';
const PANTS = 'fill:var(--wf-pants,#24272d)';
const RIM = 'stroke:var(--wf-rim,#ffe6c0)';

const stops = (...list) => list.map(([offset, color, opacity = 1]) =>
  ['stop', { offset, 'stop-color': color, 'stop-opacity': opacity }]);

const GRADIENTS = [
  // Body shading: lamp-lit left, falling into shade on the right and at the hem.
  ['linearGradient', { id: 'wf-key', x1: 0, y1: 0, x2: 1, y2: 0.3 },
    ...stops([0, '#fff', 0.22], [0.4, '#fff', 0], [0.72, '#000', 0.12], [1, '#000', 0.42])],
  ['linearGradient', { id: 'wf-drop', x1: 0, y1: 0, x2: 0, y2: 1 },
    ...stops([0, '#fff', 0.08], [0.5, '#fff', 0], [1, '#000', 0.3])],
  ['radialGradient', { id: 'wf-face-shade', cx: 0.34, cy: 0.32, r: 0.82 },
    ...stops([0, '#fff', 0.3], [0.5, '#fff', 0], [1, '#4a1e08', 0.34])],
  ['radialGradient', { id: 'wf-spec', cx: 0.5, cy: 0.5, r: 0.5 },
    ...stops([0, '#fff', 0.95], [1, '#fff', 0])],
  ['linearGradient', { id: 'wf-sheen', x1: 0, y1: 0, x2: 1, y2: 1 },
    ...stops([0, '#fff', 0.34], [0.45, '#fff', 0.06], [1, '#fff', 0])],
  ['radialGradient', { id: 'wf-shadow', cx: 0.5, cy: 0.5, r: 0.5 },
    ...stops([0, '#000', 0.5], [0.7, '#000', 0.18], [1, '#000', 0])],
  ['linearGradient', { id: 'wf-frame', x1: 0, y1: 0, x2: 1, y2: 1 },
    ...stops([0, '#5c626c'], [0.55, '#3a3f47'], [1, '#1c1f24'])],
  ['linearGradient', { id: 'wf-velvet', x1: 0, y1: 0, x2: 1, y2: 1 },
    ...stops([0, '#8e3229'], [0.6, '#5a1c16'], [1, '#33100c'])],
  ['linearGradient', { id: 'wf-screen', x1: 0, y1: 0, x2: 1, y2: 1 },
    ...stops([0, '#2b6f8f'], [1, '#123247'])],
  ['linearGradient', { id: 'wf-glass', x1: 0, y1: 0, x2: 1, y2: 1 },
    ...stops([0, '#9fd2ee'], [0.5, '#3a6b88'], [1, '#18303f'])],
  ['linearGradient', { id: 'wf-metal', x1: 0, y1: 0, x2: 1, y2: 0 },
    ...stops([0, '#f2f4f6'], [0.5, '#a9aeb4'], [1, '#6e737a'])],
  ['radialGradient', { id: 'wf-shell', cx: 0.36, cy: 0.3, r: 0.8 },
    ...stops([0, '#fffdf6'], [0.6, '#efe5cf'], [1, '#c9b897'])],
  // Soft edge for the presence glow: a luminance mask, opaque at the centre, clear at the rim.
  ['radialGradient', { id: 'wf-glow-fade', cx: 0.5, cy: 0.5, r: 0.5 },
    ...stops([0, '#fff', 0.9], [0.55, '#fff', 0.4], [1, '#fff', 0])],
  ['radialGradient', { id: 'wf-plate', cx: 0.36, cy: 0.3, r: 0.85 },
    ...stops([0, '#3a3f47'], [0.7, '#1f2228'], [1, '#121418'])],
];

const PARTS = [
  ['g', { id: 'wf-torso' },
    ['path', { style: SKIN, d: 'M53,74h14v16h-14z' }],
    ['path', { d: 'M53,80h14v6q-7,3 -14,0z', fill: '#4a1e08', opacity: 0.22 }],
    ['path', { style: SHIRT, d: 'M36,99Q37,87 50,86L70,86Q83,87 84,99L87,142Q60,148 33,142Z' }],
    ['path', { fill: 'url(#wf-key)', d: 'M36,99Q37,87 50,86L70,86Q83,87 84,99L87,142Q60,148 33,142Z' }],
    ['path', { fill: '#fff', opacity: 0.24, d: 'M50,86L60,98L70,86L66,84.5L60,92L54,84.5Z' }],
    ['path', { stroke: '#000', 'stroke-opacity': 0.2, d: 'M60,98V140' }],
    ['circle', { cx: 60, cy: 109, r: 1.1, fill: '#000', opacity: 0.28 }],
    ['circle', { cx: 60, cy: 122, r: 1.1, fill: '#000', opacity: 0.28 }],
    ['path', { class: 'wf-rim', style: RIM, fill: 'none', 'stroke-width': 1.6, 'stroke-linecap': 'round', opacity: 0.7,
      d: 'M44,88.5Q38,91 37.2,99L34.6,138' }],
  ],
  ['g', { id: 'wf-head' },
    ['ellipse', { style: SKIN, cx: 40, cy: 65, rx: 4.4, ry: 5.8 }],
    ['ellipse', { style: SKIN, cx: 80, cy: 65, rx: 4.4, ry: 5.8 }],
    ['ellipse', { fill: '#4a1e08', opacity: 0.2, cx: 80, cy: 65.5, rx: 2.2, ry: 3.4 }],
    ['ellipse', { style: SKIN, cx: 60, cy: 62, rx: 20, ry: 21.5 }],
    ['ellipse', { fill: 'url(#wf-face-shade)', cx: 60, cy: 62, rx: 20, ry: 21.5 }],
    ['path', { class: 'wf-rim', style: RIM, fill: 'none', 'stroke-width': 1.5, 'stroke-linecap': 'round', opacity: 0.75,
      d: 'M44.5,49Q39.6,56 40.4,66Q41.4,75 47,79.5' }],
  ],
  ['g', { id: 'wf-face-features' },
    ['path', { d: 'M47.5,56.2Q52,53.4 56,55.8M64,55.8Q68,53.4 72.5,56.2', stroke: '#3a2418', 'stroke-width': 1.6,
      'stroke-linecap': 'round', fill: 'none' }],
    ['path', { d: 'M59.2,66.5Q57.6,70 60,70.6', stroke: '#8a4a2a', 'stroke-opacity': 0.5, 'stroke-width': 1.2,
      'stroke-linecap': 'round', fill: 'none' }],
    ['path', { d: 'M55,74.2Q60,78.4 65,74.2', stroke: '#7a3424', 'stroke-width': 1.7, 'stroke-linecap': 'round', fill: 'none' }],
    ['ellipse', { cx: 47, cy: 70.5, rx: 3.6, ry: 2.2, fill: '#ec8a78', opacity: 0.34 }],
    ['ellipse', { cx: 73, cy: 70.5, rx: 3.6, ry: 2.2, fill: '#ec8a78', opacity: 0.28 }],
  ],
  ['g', { id: 'wf-eyes' },
    ['ellipse', { cx: 52, cy: 63, rx: 2.9, ry: 3.5, fill: '#24160f' }],
    ['ellipse', { cx: 68, cy: 63, rx: 2.9, ry: 3.5, fill: '#24160f' }],
    ['circle', { cx: 50.9, cy: 61.7, r: 1.1, fill: '#fff' }],
    ['circle', { cx: 66.9, cy: 61.7, r: 1.1, fill: '#fff' }],
    ['circle', { cx: 53.2, cy: 64.6, r: 0.5, fill: '#fff', opacity: 0.6 }],
    ['circle', { cx: 69.2, cy: 64.6, r: 0.5, fill: '#fff', opacity: 0.6 }],
  ],
  ['g', { id: 'wf-shut' },
    ['path', { d: 'M49,63.4Q52,66 55,63.4M65,63.4Q68,66 71,63.4', stroke: '#3a2418', 'stroke-width': 1.7,
      'stroke-linecap': 'round', fill: 'none' }],
  ],
  // Seated: thighs toward the viewer, shins down to the floor line of the seated frame (y 192).
  ['g', { id: 'wf-legs-sit' },
    ['path', { style: PANTS, d: 'M35,136H85Q88,150 84,157H36Q32,150 35,136Z' }],
    ['path', { style: PANTS, d: 'M38,152h18v38h-18zM64,152h18v38h-18z' }],
    ['path', { fill: 'url(#wf-key)', d: 'M35,136H85Q88,150 84,157H36Q32,150 35,136ZM38,152h18v38h-18zM64,152h18v38h-18z' }],
    ['path', { fill: '#000', opacity: 0.22, d: 'M36,155H84V159H36Z' }],
    ['ellipse', { cx: 46, cy: 192, rx: 11, ry: 5.5, fill: '#15171b' }],
    ['ellipse', { cx: 74, cy: 192, rx: 11, ry: 5.5, fill: '#15171b' }],
    ['ellipse', { cx: 43, cy: 190.2, rx: 4.4, ry: 1.5, fill: '#fff', opacity: 0.22 }],
    ['ellipse', { cx: 71, cy: 190.2, rx: 4.4, ry: 1.5, fill: '#fff', opacity: 0.18 }],
  ],
  ['g', { id: 'wf-legs-stand' },
    ['path', { style: PANTS, d: 'M35,136H85L83,230H63L60,166L57,230H37Z' }],
    ['path', { fill: 'url(#wf-key)', d: 'M35,136H85L83,230H63L60,166L57,230H37Z' }],
    ['path', { class: 'wf-rim', style: RIM, fill: 'none', 'stroke-width': 1.2, opacity: 0.45, d: 'M35.6,140L37.6,228' }],
    ['ellipse', { cx: 46, cy: 233, rx: 11.5, ry: 5, fill: '#15171b' }],
    ['ellipse', { cx: 74, cy: 233, rx: 11.5, ry: 5, fill: '#15171b' }],
    ['ellipse', { cx: 43, cy: 231.4, rx: 4.6, ry: 1.4, fill: '#fff', opacity: 0.22 }],
    ['ellipse', { cx: 71, cy: 231.4, rx: 4.6, ry: 1.4, fill: '#fff', opacity: 0.18 }],
  ],
  // Mid-stride: the left leg planted, the right knee bent and its heel lifted.
  ['g', { id: 'wf-legs-walk' },
    ['path', { style: PANTS, d: 'M35,136H85L84,164H36Z' }],
    ['path', { style: PANTS, d: 'M36,156H59L57,231H39Z' }],
    ['path', { style: PANTS, d: 'M61,156H84L81,192L85,222H66L62,194Z' }],
    ['path', { fill: 'url(#wf-key)', d: 'M35,136H85L84,164H36ZM36,156H59L57,231H39ZM61,156H84L81,192L85,222H66L62,194Z' }],
    ['path', { fill: '#000', opacity: 0.08, d: 'M62,190L81,190L81,196L63,198Z' }],
    ['path', { class: 'wf-rim', style: RIM, fill: 'none', 'stroke-width': 1.2, opacity: 0.45, d: 'M36.6,140L39.6,229' }],
    ['ellipse', { cx: 47, cy: 233, rx: 11.5, ry: 5, fill: '#15171b' }],
    ['ellipse', { cx: 77, cy: 225, rx: 10.5, ry: 4.6, fill: '#15171b', transform: 'rotate(-10 77 225)' }],
    ['ellipse', { cx: 44, cy: 231.4, rx: 4.6, ry: 1.4, fill: '#fff', opacity: 0.22 }],
  ],
  ['g', { id: 'wf-chair' }, ...chair(0)],
  ['g', { id: 'wf-chair-tall' }, ...chair(30)],
  ['g', { id: 'wf-desk' },
    ['path', { fill: '#16181c', d: 'M8,136H112V204H8Z' }],
    ['path', { fill: 'url(#wf-frame)', d: 'M10,138H110V202H10Z' }],
    ['path', { fill: 'none', stroke: '#8a9099', 'stroke-opacity': 0.55, 'stroke-width': 1.2, d: 'M16,146H104V194H16Z' }],
    ['circle', { cx: 60, cy: 160, r: 2.4, fill: 'url(#wf-metal)' }],
    ['path', { fill: '#000', opacity: 0.3, d: 'M10,138H110V143H10Z' }],
    ['path', { fill: 'url(#wf-frame)', d: 'M0,126H120L116,138H4Z' }],
    ['path', { class: 'wf-rim', style: RIM, fill: 'none', 'stroke-width': 1.3, opacity: 0.6, d: 'M2,126.6H58' }],
  ],
  ['mask', { id: 'wf-glow-mask', maskContentUnits: 'objectBoundingBox' },
    ['rect', { width: 1, height: 1, fill: 'url(#wf-glow-fade)' }]],
  // Portrait plate clip: matches the 48-unit portrait viewBox.
  ['clipPath', { id: 'wf-portrait-clip', clipPathUnits: 'userSpaceOnUse' }, ['circle', { cx: 24, cy: 24, r: 20.4 }]],
];

// A wing chair; `lift` raises the back for TOP DAWG's tall chair.
function chair(lift) {
  const t = (y) => y - lift;
  return [
    ['path', { fill: 'url(#wf-frame)', d: `M16,${t(82)}h9v${122 + lift}h-9zM95,${t(82)}h9v${122 + lift}h-9z` }],
    ['path', { fill: 'url(#wf-frame)', d: `M21,${t(96)}C21,${t(80)} 40,${t(74)} 60,${t(74)}C80,${t(74)} 99,${t(80)} 99,${t(96)}L97,150H23Z` }],
    ['path', { fill: 'url(#wf-velvet)', d: `M29,${t(100)}C31,${t(88)} 45,${t(84)} 60,${t(84)}C75,${t(84)} 89,${t(88)} 91,${t(100)}L89,148H31Z` }],
    ['path', { stroke: '#8a9099', 'stroke-width': 3, fill: 'none', d: `M27,${t(86)}C39,${t(70)} 50,${t(84)} 60,${t(72)}C70,${t(84)} 81,${t(70)} 93,${t(86)}` }],
    ['circle', { cx: 20.5, cy: t(80), r: 5.5, fill: '#5c626c' }],
    ['circle', { cx: 99.5, cy: t(80), r: 5.5, fill: '#3a3f47' }],
    ['circle', { cx: 18.8, cy: t(78.2), r: 1.8, fill: 'url(#wf-spec)', opacity: 0.8 }],
    ['g', { fill: '#000', opacity: 0.32 },
      ['circle', { cx: 45, cy: t(108), r: 1.5 }], ['circle', { cx: 60, cy: t(104), r: 1.5 }],
      ['circle', { cx: 75, cy: t(108), r: 1.5 }], ['circle', { cx: 52, cy: t(128) + lift * 0.4, r: 1.5 }],
      ['circle', { cx: 68, cy: t(128) + lift * 0.4, r: 1.5 }]],
    ['path', { fill: 'url(#wf-velvet)', d: 'M17,146H103L107,160H13Z' }],
    ['path', { fill: 'url(#wf-frame)', d: 'M13,160H107L105,173Q60,182 15,173Z' }],
    ['path', { stroke: '#8a9099', 'stroke-width': 1.6, fill: 'none', d: 'M24,166Q42,174 60,168Q78,174 96,166' }],
    ['path', { fill: '#1f2227', d: 'M15,172h10v30h-10zM95,172h10v30h-10z' }],
    ['path', { fill: 'url(#wf-frame)', d: 'M5,124Q5,115 16,115L34,117V125L15,127Q10,131 5,127ZM115,124Q115,115 104,115L86,117V125L105,127Q110,131 115,127Z' }],
    ['circle', { cx: 8, cy: 121, r: 4, fill: 'none', stroke: '#8a9099', 'stroke-width': 1.6 }],
    ['circle', { cx: 112, cy: 121, r: 4, fill: 'none', stroke: '#4a4f58', 'stroke-width': 1.6 }],
    ['path', { stroke: '#2a2e35', 'stroke-width': 5, 'stroke-linecap': 'round', d: 'M11,127L15,160M109,127L105,160' }],
    ['path', { class: 'wf-rim', style: RIM, fill: 'none', 'stroke-width': 1.4, opacity: 0.55, d: `M16.6,${t(84)}V200M22,${t(94)}Q24,${t(80)} 40,${t(76)}` }],
  ];
}

// Inject the sprite once per document. Safe to call from every figure() and portrait().
export function ensureSprite(doc = globalThis.document) {
  const found = doc.getElementById(SPRITE_ID);
  if (found) return found;
  // Hidden but rendered: display:none would stop gradients and clips resolving in some engines.
  const sprite = build(doc, ['svg', {
    id: SPRITE_ID, width: 0, height: 0, 'aria-hidden': 'true', focusable: 'false',
    style: 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none',
  }, ['defs', {}, ...GRADIENTS, ...PARTS]]);
  (doc.body ?? doc.documentElement).append(sprite);
  return sprite;
}
