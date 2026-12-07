// Fallback figures, drawn as SVG in a local space with the feet at (0,0), facing right.
// Realistic proportions (about 7.7 heads tall), soft gradient shading and a contact shadow.
// No text ever goes in here: names live in HTML nameplates.
// The walk is drawn as five separate parts (far arm, far leg, near leg, body, near arm) so the
// stage can swing them as HTML layers on the compositor instead of animating SVG nodes.
// If the figures lane registers a renderer, the stage uses that instead (see index.js).

// Natural hair only (no dyed or spiked shapes). A seat whose colour would make brown cloth
// (orange, gold) wears an explicit shirt instead; the seat colour stays on the nameplate.
const LOOK = {
  claude: { skin: '#a8765a', hair: '#19181b', hairStyle: 'curly', legs: '#2f333b', shirt: '#b9bec6', height: 0.98, prop: 'book' },
  architect: { skin: '#d9b08f', hair: '#17161a', hairStyle: 'short', legs: '#262b36', height: 1.02, prop: 'roll' },
  scout: { skin: '#c99476', hair: '#241d22', hairStyle: 'long', legs: '#5e2840', height: 0.96, prop: 'binoculars' },
  grok: { skin: '#d4a07c', hair: '#4d5056', hairStyle: 'swept', beard: true, legs: '#30343c', shirt: '#3a404b', height: 1.05, prop: null },
  gpt: { skin: '#e2b897', hair: '#141212', hairStyle: 'bob', legs: '#1f4a37', height: 0.9, prop: 'tablet' },
  steward: { skin: '#e0b28f', hair: '#a9aaab', hairStyle: 'swept', legs: '#2c2238', height: 1.0, prop: 'clipboard' },
  eggbot: { skin: '#c89a78', hair: '#1c1c1f', hairStyle: 'cropped', glasses: true, legs: '#26313a', height: 0.96, prop: 'egg' },
};
const DEFAULT_LOOK = { skin: '#c99a7a', hair: '#26262a', hairStyle: 'short', legs: '#2c2a2e', height: 1, prop: null };

export function lookOf(id) {
  return LOOK[id] ?? DEFAULT_LOOK;
}

function shade(hex, amount) {
  const n = Number.parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(amount < 0 ? c * (1 + amount) : c + (255 - c) * amount);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(mix);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

// Joints per arm gesture, standing, local space: [shoulder, elbow, wrist] for near and far arm.
// Shoulders sit a real shoulder-width apart (about a quarter of the height in this 3/4 view).
const NEAR = [20, -201];
const FAR = [-15, -201];
const ARMS = {
  down: { near: [NEAR, [25, -162], [23, -122]], far: [FAR, [-20, -162], [-17, -123]] },
  behind: { near: [NEAR, [14, -163], [0, -134]], far: [FAR, [-21, -164], [-10, -134]] },
  hold: { near: [NEAR, [25, -164], [38, -176]], far: [FAR, [-6, -164], [26, -170]], at: [36, -178] },
  raise: { near: [NEAR, [40, -195], [26, -233]], far: [FAR, [14, -199], [18, -235]], at: [24, -238] },
  reach: { near: [NEAR, [38, -166], [62, -136]], far: [FAR, [10, -162], [36, -138]], at: [62, -134] },
  lean: { near: [NEAR, [34, -164], [48, -118]], far: [FAR, [10, -166], [32, -118]] },
  point: { near: [NEAR, [44, -194], [68, -200]], far: [FAR, [-20, -162], [-17, -123]] },
};

// Where each part turns, in the local space (for the walk swing).
export const JOINTS = { hip: [0, -126], shoulderNear: NEAR, shoulderFar: FAR };

// Clothes are cloth, not paint: the seat's colour, desaturated and darkened to a fabric tone
// (never brown). The seat's own colour stays on its nameplate.
export function fabric(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  let [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => c / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let l = (max + min) / 2;
  let s = max === min ? 0 : (max - min) / (l > 0.5 ? 2 - max - min : max + min);
  let h = 0;
  if (max !== min) {
    if (max === r) h = (g - b) / (max - min) + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / (max - min) + 2;
    else h = (r - g) / (max - min) + 4;
    h /= 6;
  }
  s *= 0.52;
  // Orange to gold darkened is brown: those seats wear gunmetal cloth instead.
  if (h > 15 / 360 && h < 58 / 360) { h = 215 / 360; s = 0.12; }
  l = Math.min(0.46, Math.max(0.26, l * 0.78));
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue = (t) => {
    const u = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (u < 1 / 6) return p + (q - p) * 6 * u;
    if (u < 1 / 2) return q;
    if (u < 2 / 3) return p + (q - p) * (2 / 3 - u) * 6;
    return p;
  };
  [r, g, b] = s === 0 ? [l, l, l] : [hue(h + 1 / 3), hue(h), hue(h - 1 / 3)];
  return `#${[r, g, b].map((c) => Math.round(c * 255).toString(16).padStart(2, '0')).join('')}`;
}

const pt = ([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`;
const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

/**
 * A limb as one filled, tapered shape through its joints (hip-knee-ankle or shoulder-elbow-wrist),
 * widths per joint, smoothed through the midpoints so knees and elbows bend softly, with round ends.
 */
function taper(points, widths) {
  const n = points.length;
  const normal = (i) => {
    const a = points[Math.max(0, i - 1)];
    const b = points[Math.min(n - 1, i + 1)];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
  };
  const side = (sign) => points.map((p, i) => {
    const [nx, ny] = normal(i);
    return [p[0] + (sign * nx * widths[i]) / 2, p[1] + (sign * ny * widths[i]) / 2];
  });
  const smooth = (list) => {
    let d = ` L${pt(mid(list[0], list[1]))}`;
    for (let i = 1; i < list.length - 1; i += 1) d += ` Q${pt(list[i])} ${pt(mid(list[i], list[i + 1]))}`;
    return `${d} L${pt(list.at(-1))}`;
  };
  const left = side(1);
  const right = side(-1).reverse();
  const end = widths[n - 1] / 2;
  const start = widths[0] / 2;
  return `M${pt(left[0])}${smooth(left)} A${end} ${end} 0 0 1 ${pt(right[0])}${smooth(right)} A${start} ${start} 0 0 1 ${pt(left[0])}z`;
}

// A limb: the tapered cloth, a soft light down its front edge and a crease at the bend.
function limb(points, widths, color, light, dark) {
  const b = points[1];
  const fold = `M${pt([b[0] - widths[1] * 0.3, b[1] - 3])} q${(widths[1] * 0.3).toFixed(1)} 4 ${(widths[1] * 0.6).toFixed(1)} 0`;
  const sheen = points.map(([x, y], i) => [x + widths[i] * 0.22, y]);
  return `<path d="${taper(points, widths)}" fill="${color}"/>`
    + `<path d="${taper(sheen, widths.map((w) => w * 0.28))}" fill="${light}" opacity=".22"/>`
    + `<path d="${fold}" stroke="${dark}" stroke-width="1.1" fill="none" opacity=".45" stroke-linecap="round"/>`;
}

// A hand: palm and a thumb, not a ball.
function hand([x, y], fill, thumb) {
  return `<path d="M${x - 4.2} ${y - 3} Q${x - 5} ${y + 4} ${x - 1} ${y + 6.5} Q${x + 4} ${y + 7} ${x + 4.6} ${y + 1.5} Q${x + 4.4} ${y - 4} ${x} ${y - 4.6} Q${x - 3.4} ${y - 4.6} ${x - 4.2} ${y - 3}z" fill="${fill}"/>`
    + `<path d="M${x + 3} ${y - 2.5} q3.6 0.6 3.4 4" stroke="${thumb}" stroke-width="2.6" stroke-linecap="round" fill="none"/>`;
}

function prop(kind, [x, y], id) {
  switch (kind) {
    case 'binoculars': return `<g transform="translate(${x} ${y})"><rect x="-4" y="-8" width="18" height="8" rx="3.5" fill="#1b1b1e"/><rect x="-4" y="1" width="18" height="8" rx="3.5" fill="#1b1b1e"/><rect x="11" y="-8" width="3.5" height="17" rx="1" fill="#55565c"/><path d="M-2 -6 h12" stroke="#4a4b52" stroke-width="1.4"/></g>`;
    case 'tablet': return `<g transform="translate(${x} ${y}) rotate(-12)"><rect x="-7" y="-16" width="26" height="33" rx="3" fill="#15171a"/><rect x="-5" y="-14" width="22" height="29" rx="2" fill="url(#ws-fg-screen-${id})"/><path d="M-1 -7 h13 M-1 -2 h10 M-1 3 h12" stroke="#d8f5e7" stroke-width="1.4" opacity=".75"/></g>`;
    case 'clipboard': return `<g transform="translate(${x} ${y}) rotate(-8)"><rect x="-9" y="-17" width="26" height="34" rx="2" fill="#3c424b"/><rect x="-6" y="-13" width="20" height="27" fill="#efe9da"/><rect x="0" y="-19" width="8" height="5" rx="1" fill="#9aa0a6"/><path d="M-3 -6 h14 M-3 -1 h11 M-3 4 h13" stroke="#80858d" stroke-width="1.2"/></g>`;
    case 'book': return `<g transform="translate(${x} ${y})"><path d="M-13 -4 Q0 -11 0 -2 Q0 -11 15 -4 V9 Q0 2 0 11 Q0 2 -13 9z" fill="#efe6cf"/><path d="M-14 -3 V10 Q0 3 0 12 Q0 3 16 10 V-3" fill="none" stroke="#6b2a22" stroke-width="2.2"/></g>`;
    case 'roll': return `<g transform="translate(${x} ${y}) rotate(-24)"><rect x="-6" y="-5.5" width="40" height="11" rx="5.5" fill="url(#ws-g-blue)"/><ellipse cx="34" cy="0" rx="3" ry="5.5" fill="#9fc0e2"/></g>`;
    case 'egg': return `<g transform="translate(${x} ${y})"><ellipse cx="4" cy="-5" rx="10" ry="12.5" fill="#f1efe8"/><ellipse cx="2" cy="-9" rx="4" ry="5" fill="#fff" opacity=".6"/><ellipse cx="5" cy="-6" rx="5.5" ry="3.2" fill="#1c2a33"/><circle cx="7" cy="-6" r="1.7" fill="#7ee6f2"/></g>`;
    case 'pencil': return `<path d="M${x} ${y} l11 -9" stroke="#e2b34d" stroke-width="3.2" stroke-linecap="round"/>`;
    default: return '';
  }
}

// Hair has volume: a gradient fill lit from above, and a few strands catching the light.
function hair(style, color, fill) {
  const c = fill;
  const hi = shade(color, 0.32);
  switch (style) {
    case 'curly': return `<g fill="${c}">${[[-9, -251], [-1, -258], [8, -259], [16, -252], [-12, -241], [-6, -248], [13, -260], [3, -262], [19, -244]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="7.6"/>`).join('')}</g><g fill="${hi}" opacity=".28">${[[-3, -262], [9, -263], [-9, -254], [15, -257]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="2.6"/>`).join('')}</g>`;
    case 'long': return `<path d="M-11 -236 Q-15 -263 4 -259 Q21 -259 20 -242 Q13 -252 2 -250 Q-4 -247 -4 -233 Q-6 -210 -1 -190 Q-10 -186 -20 -193 Q-22 -220 -11 -236z" fill="${c}"/><path d="M0 -255 q9 -2 15 4 M-12 -226 q-2 16 0 28 M-8 -232 q-3 18 1 36" stroke="${hi}" stroke-width="1.4" fill="none" opacity=".4"/>`;
    case 'bob': return `<path d="M-13 -224 Q-17 -263 5 -260 Q23 -258 20 -236 L19 -227 Q15 -247 6 -248 Q-2 -247 -3 -222 Q-8 -219 -13 -224z" fill="${c}"/><path d="M-2 -256 q10 -2 17 5 M-10 -240 q-1 9 1 15" stroke="${hi}" stroke-width="1.4" fill="none" opacity=".4"/>`;
    case 'swept': return `<path d="M-12 -236 Q-15 -258 -2 -262 Q12 -265 20 -254 Q23 -247 20 -240 Q14 -251 4 -252 Q-3 -250 -5 -236z" fill="${c}"/><path d="M-6 -258 q12 -5 22 2 M-9 -250 q8 -7 18 -6" stroke="${hi}" stroke-width="1.3" fill="none" opacity=".45"/>`;
    case 'cropped': return `<path d="M-11 -238 Q-12 -258 4 -259 Q18 -259 18 -246 Q12 -252 3 -251 Q-3 -249 -5 -237z" fill="${c}"/><path d="M-4 -255 q9 -3 15 2" stroke="${hi}" stroke-width="1.1" fill="none" opacity=".35"/>`;
    default: return `<path d="M-12 -238 Q-14 -263 4 -260 Q21 -260 19 -244 Q12 -253 2 -251 Q-4 -249 -5 -236z" fill="${c}"/><path d="M-3 -257 q10 -3 17 3 M-9 -250 q4 -4 9 -5" stroke="${hi}" stroke-width="1.3" fill="none" opacity=".45"/>`;
  }
}

/** Gesture and seating for a placement. */
export function stanceOf(seatId, placement) {
  const { pose, station } = placement;
  const look = lookOf(seatId);
  if (station === 'circle') return { seat: 'stool', arms: 'hold', prop: null };
  if (station === 'nook' && placement.x < 240 && (pose === 'work' || pose === 'rest')) {
    return { seat: 'chair', arms: pose === 'work' ? 'hold' : 'down', prop: pose === 'work' ? look.prop : null };
  }
  if (pose === 'still') return { seat: null, arms: 'down', prop: null };
  if (pose === 'rest') return { seat: null, arms: 'behind', prop: null };
  if (seatId === 'scout') return { seat: null, arms: 'raise', prop: 'binoculars' };
  if (seatId === 'grok') return { seat: null, arms: station === 'table' ? 'lean' : 'point', prop: null };
  if (seatId === 'architect' && station === 'drafting') return { seat: null, arms: 'reach', prop: 'pencil' };
  return { seat: null, arms: look.prop ? 'hold' : 'down', prop: look.prop };
}

export const WALKING = Object.freeze({ seat: null, arms: 'down', prop: null, stride: true });

function parts(seat, stance, id) {
  const look = lookOf(seat.id);
  const shirt = look.shirt ?? fabric(/^#[0-9a-f]{6}$/i.test(seat.color) ? seat.color : '#8a8794');
  const seated = Boolean(stance.seat);
  const drop = seated ? 52 : 0;
  // Standing people rest their weight on one leg: the hip on that side rises, the shoulders answer.
  const contra = !seated && !stance.stride;
  const tilt = stance.arms === 'lean' ? 'rotate(12 0 -126)'
    : stance.arms === 'behind' ? 'rotate(-3 0 -126)'
      : contra ? 'rotate(-1.6 0 -126)' : '';
  const arms = ARMS[stance.arms] ?? ARMS.down;
  const sleeve = shade(shirt, -0.06);
  const sleeveFar = shade(shirt, -0.38);
  const sleeveLight = shade(shirt, 0.35);
  const skinFar = shade(look.skin, -0.25);
  const legs = look.legs;
  const legsFar = shade(legs, -0.36);
  const legsLight = shade(legs, 0.36);
  const legsDark = shade(legs, -0.55);
  const shoe = '#141518';
  const shoeHi = '#4a4f57';
  // A leather shoe with a heel, toe to the front, ankle at (x, y).
  const shoeAt = ([x, y], fill, k = 1) => `<g transform="translate(${x} ${y + 10}) scale(${k})"><path d="M-8 -2 Q-9 -11 -2 -12 L5 -12 Q16 -9 19 -4 Q21 1 15 1.6 L-6 1.6 Q-9 1.2 -8 -2z" fill="${fill}"/><path d="M-3 -10 Q8 -10 15 -5" stroke="${shoeHi}" stroke-width="1.2" fill="none" opacity=".7"/><path d="M-7 1 h21" stroke="#000" stroke-width="1.4" opacity=".5"/></g>`;
  let nearPts;
  let farPts;
  if (seated) {
    nearPts = [[8, -76], [44, -74], [44, -12]];
    farPts = [[-6, -78], [30, -78], [28, -12]];
  } else if (contra) {
    nearPts = [[8, -128], [9, -70], [6, -12]];
    farPts = [[-8, -124], [-2, -67], [-13, -13]];
  } else {
    nearPts = [[7, -128], [7, -68], [6, -12]];
    farPts = [[-7, -127], [-7, -68], [-8, -12]];
  }
  const farLeg = `${limb(farPts, [22, 14, 11], legsFar, legsFar, legsDark)}${shoeAt(farPts[2], shade(shoe, -0.2), 0.94)}`;
  const nearLeg = `${limb(nearPts, [24, 15, 12], legs, legsLight, legsDark)}${shoeAt(nearPts[2], shoe)}`
    // the trouser crease catching the light down the front of the standing leg
    + (seated ? '' : `<path d="M${nearPts[0][0] + 6} ${nearPts[0][1] + 10} Q${nearPts[1][0] + 5} ${nearPts[1][1]} ${nearPts[2][0] + 4} ${nearPts[2][1] - 2}" stroke="${legsLight}" stroke-width="1" opacity=".35" fill="none"/>`);
  const furniture = stance.seat === 'stool'
    ? '<ellipse cx="2" cy="-58" rx="24" ry="6.5" fill="#444b55"/><ellipse cx="2" cy="-59.5" rx="20" ry="4.2" fill="#545b66"/><path d="M-16 -55 L-19 0 M18 -55 L21 0 M2 -53 V2" stroke="#22262c" stroke-width="4.5" stroke-linecap="round"/><path d="M-12 -24 H16" stroke="#22262c" stroke-width="3"/>'
    : '';
  const cuff = (w, color) => `<circle cx="${w[0]}" cy="${w[1]}" r="4.6" fill="${color}"/>`;
  const farArm = `${limb(arms.far, [13, 11, 9], sleeveFar, sleeveFar, shade(shirt, -0.6))}${cuff(arms.far[2], shade(sleeveFar, -0.15))}${hand(arms.far[2], skinFar, skinFar)}`;
  const nearArm = `${limb(arms.near, [14, 12, 9.5], sleeve, sleeveLight, shade(shirt, -0.45))}${cuff(arms.near[2], shade(sleeve, -0.12))}${hand(arms.near[2], `url(#ws-fg-skin-${id})`, shade(look.skin, -0.12))}${stance.prop ? prop(stance.prop, arms.at ?? arms.near[2], id) : ''}`;
  const lip = shade(look.skin, -0.34);
  const skinShade = shade(look.skin, -0.3);
  const head = `<path d="M-3 -226 Q-4 -214 -5 -206 L11 -206 Q10 -214 10 -224z" fill="${skinFar}"/>
    <path d="M-3 -222 Q4 -216 10 -219 L10 -212 Q4 -210 -4 -213z" fill="#000" opacity=".25"/>
    <path d="M-9.8 -245 Q-9.6 -256.5 4 -257 Q17.4 -256.6 18 -244 Q18.8 -233 15.6 -226 Q11.6 -219.6 5 -219.2 Q-2 -219.6 -6.2 -226 Q-9.8 -233 -9.8 -245z" fill="url(#ws-fg-skin-${id})"/>
    <path d="M-9.8 -245 Q-9.8 -233 -6.2 -226 Q-2 -219.6 5 -219.2 Q-1 -222 -4 -230 Q-6.4 -238 -5.6 -248z" fill="${skinShade}" opacity=".38"/>
    <path d="M6 -220 Q12 -221 15.6 -226 Q13 -222.6 6 -222z" fill="${skinShade}" opacity=".35"/>
    <path d="M-7.8 -241 q-3.4 0.6 -3 5.6 q0.6 3.6 3.4 3.6" fill="${skinFar}"/><path d="M-8.6 -239 q-1.4 1.6 -0.4 3.6" stroke="${skinShade}" stroke-width="0.9" fill="none"/>
    ${look.beard ? `<path d="M-6.4 -238 Q-6.6 -214 5.4 -212.6 Q18.4 -213 18.6 -233 Q16 -226.4 12.4 -226.2 Q8.4 -228.2 5 -226 Q0.4 -228 -6.4 -238z" fill="url(#ws-fg-hair-${id})"/><path d="M8.2 -228.6 q2.8 -1 5.6 0" stroke="${lip}" stroke-width="1.4" fill="none" stroke-linecap="round"/>` : ''}
    <g fill="${skinShade}" opacity=".32"><ellipse cx="11.6" cy="-240.2" rx="4.2" ry="2.6"/><ellipse cx="2.4" cy="-240.2" rx="3.4" ry="2.4"/></g>
    <path d="M9 -240.4 q2.6 -1.9 5.2 0 q-2.6 1.4 -5.2 0z M0.6 -240.4 q2 -1.5 4 0 q-2 1.2 -4 0z" fill="#f3ece4" opacity=".85"/>
    <circle cx="12.2" cy="-240.5" r="1.25" fill="#26303a"/><circle cx="3.2" cy="-240.5" r="1.05" fill="#26303a"/>
    <path d="M8.6 -241.5 q2.8 -2 5.8 -0.2 M0.4 -241.5 q2.2 -1.6 4.4 -0.2" stroke="${shade(look.skin, -0.45)}" stroke-width="1" fill="none"/>
    <path d="M7.4 -245.2 q3.8 -2.2 7.9 -0.5 M-0.6 -245 q2.7 -1.5 5.4 -0.3" stroke="${shade(look.hair, 0.05)}" stroke-width="1.8" fill="none" stroke-linecap="round"/>
    <path d="M14.6 -241.6 q2.6 5.4 3 9.2 q-1.7 1.2 -3.8 0.4" stroke="${skinShade}" stroke-width="1.15" fill="none" stroke-linecap="round"/>
    <path d="M15.6 -240 q1.4 4 1.6 6.8" stroke="#fff" stroke-width="0.9" opacity=".25" fill="none"/>
    ${look.beard ? '' : `<path d="M8.4 -226.8 q3 -1.3 6 0 q-3 1.8 -6 0z" fill="${lip}" opacity=".85"/><path d="M9.4 -225.2 q2.2 1 4.2 0" stroke="#fff" stroke-width="0.7" opacity=".2" fill="none"/>`}
    ${look.glasses ? '<g fill="none" stroke="#1a1a1a" stroke-width="1.3"><rect x="7.6" y="-243.8" width="7.6" height="6.4" rx="2.6"/><rect x="-1.2" y="-243.6" width="6.6" height="6" rx="2.4"/><path d="M5.4 -241 h2.2 M-1.2 -241 l-5 -1.2"/></g><path d="M9 -242.6 l2.4 -0.8" stroke="#fff" stroke-width=".8" opacity=".5"/>' : ''}
    ${hair(look.hairStyle, look.hair, `url(#ws-fg-hair-${id})`)}`;
  // Shoulders, chest, a tapered waist and the shirt tucked at the belt; the far side turns away.
  const torso = `<path d="M-19 -203 Q2 -213 23 -206 Q27 -196 24 -182 Q20 -160 17 -145 Q19 -136 19 -128 Q1 -123 -17 -126 Q-17 -134 -15 -142 Q-21 -160 -21 -180 Q-23 -196 -19 -203z" fill="url(#ws-fg-shirt-${id})"/>
    <path d="M-19 -203 Q-24 -190 -21 -178 Q-16 -158 -15 -142 Q-17 -134 -17 -126 L-8 -126 Q-10 -156 -10 -178 Q-11 -196 -7 -208z" fill="#000" opacity=".2"/>
    <path d="M-3 -212 L4 -198 L11 -212" fill="${look.skin}"/><path d="M-1 -210 L4 -200 L9 -210" fill="#000" opacity=".18"/>
    <path d="M-7 -213.5 L3 -200.5 L4.4 -212.6z M15 -213.5 L5.4 -200.5 L4.4 -212.6z" fill="${shade(shirt, 0.2)}"/>
    <path d="M4.2 -199 V-130" stroke="${shade(shirt, -0.32)}" stroke-width="1.1" opacity=".7"/>
    <g fill="${shade(shirt, -0.42)}"><circle cx="5.8" cy="-188" r="0.95"/><circle cx="5.8" cy="-170" r="0.95"/><circle cx="5.8" cy="-152" r="0.95"/></g>
    <path d="M-13 -186 Q-5 -179 -1 -166 M18 -182 Q13 -170 14 -157 M-11 -140 Q-3 -136 4 -139 M8 -140 Q13 -137 17 -139" stroke="#000" stroke-width="1.1" opacity=".16" fill="none"/>
    <path d="M10 -205 Q19 -204 22 -196" stroke="${shade(shirt, 0.4)}" stroke-width="1.6" opacity=".35" fill="none" stroke-linecap="round"/>
    <path d="M-17 -129 Q1 -125 19 -131" stroke="${shade(legs, -0.4)}" stroke-width="6" stroke-linecap="round" fill="none"/><rect x="2" y="-131" width="5.4" height="5.4" rx="1" fill="#b89a5a" opacity=".85"/>`;
  // The trouser seat under the belt, so legs grow from hips, not from a point.
  const pelvis = `<path d="M-18 -130 Q1 -126 20 -132 Q22 -116 17 -106 Q4 -100 -14 -104 Q-20 -116 -18 -130z" fill="${legs}"/><path d="M-18 -130 Q-20 -116 -14 -104 L-8 -104 Q-11 -118 -10 -128z" fill="#000" opacity=".22"/>`;
  const seatedPelvis = `<g transform="translate(0 ${drop})">${pelvis}</g>`;
  return {
    defs: `<linearGradient id="ws-fg-shirt-${id}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${shade(shirt, 0.24)}"/><stop offset=".45" stop-color="${shirt}"/><stop offset="1" stop-color="${shade(shirt, -0.48)}"/></linearGradient>
    <radialGradient id="ws-fg-skin-${id}" cx=".64" cy=".36" r=".72">
      <stop offset="0" stop-color="${shade(look.skin, 0.18)}"/><stop offset=".7" stop-color="${look.skin}"/><stop offset="1" stop-color="${shade(look.skin, -0.24)}"/></radialGradient>
    <linearGradient id="ws-fg-hair-${id}" x1="0" y1="0" x2=".3" y2="1"><stop offset="0" stop-color="${shade(look.hair, 0.22)}"/><stop offset=".55" stop-color="${look.hair}"/><stop offset="1" stop-color="${shade(look.hair, -0.4)}"/></linearGradient>
    <linearGradient id="ws-fg-screen-${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2f9e74"/><stop offset="1" stop-color="#1b5e48"/></linearGradient>`,
    shadow: `<ellipse cx="${seated ? 14 : 0}" cy="1" rx="${seated ? 44 : 34}" ry="8" fill="#000" opacity=".38"/><ellipse cx="${seated ? 14 : 0}" cy="1" rx="${seated ? 24 : 18}" ry="3.6" fill="#000" opacity=".38"/>`,
    scale: look.height,
    furniture,
    farLeg,
    nearLeg,
    pelvis: seated ? seatedPelvis : pelvis,
    upper: (inner) => `<g transform="translate(0 ${drop}) ${tilt}">${inner}</g>`,
    farArm,
    torso,
    head,
    nearArm,
  };
}

const VIEW = 'viewBox="-90 -300 180 310" width="180" height="310" aria-hidden="true" focusable="false"';

/**
 * Soft light on a figure, matched to the house hour: a key light from above and in front
 * (--ws-fig-key), shade turning away at the back and toward the floor (--ws-fig-shade). The art is
 * drawn once into <defs> and used twice: as itself, and as the alpha mask the light falls through.
 * `lit` gives the light group, `body` the art; the first <use> is the figure's own geometry.
 */
function lit(body, id, defs = '') {
  const key = 'stop-color:var(--ws-fig-key,#ffd9a8)';
  const dark = 'stop-color:var(--ws-fig-shade,#0d0e10)';
  return `<defs>${defs}<g id="ws-fb-${id}">${body}</g>
    <linearGradient id="ws-fk-${id}" x1="0" y1="0" x2=".25" y2="1"><stop offset="0" style="${key};stop-opacity:var(--ws-fig-key-a,.22)"/><stop offset=".42" style="${key};stop-opacity:0"/><stop offset=".62" style="${dark};stop-opacity:0"/><stop offset="1" style="${dark};stop-opacity:var(--ws-fig-shade-a,.3)"/></linearGradient>
    <linearGradient id="ws-fs-${id}" x1="0" y1="0" x2="1" y2="0"><stop offset="0" style="${dark};stop-opacity:var(--ws-fig-side-a,.26)"/><stop offset=".45" style="${dark};stop-opacity:0"/><stop offset=".82" style="${key};stop-opacity:0"/><stop offset="1" style="${key};stop-opacity:var(--ws-fig-rim-a,.18)"/></linearGradient>
    <mask id="ws-fm-${id}" maskUnits="userSpaceOnUse" x="-120" y="-320" width="240" height="340" style="mask-type:alpha"><use href="#ws-fb-${id}"/></mask></defs>
    <use href="#ws-fb-${id}"/><g mask="url(#ws-fm-${id})" pointer-events="none"><rect x="-60" y="-280" width="130" height="285" fill="url(#ws-fk-${id})"/><rect x="-60" y="-280" width="130" height="285" fill="url(#ws-fs-${id})"/></g>`;
}

/**
 * The still figure for one seat in one stance (one SVG, nothing inside it animates).
 * @param {{id: string, color: string}} seat
 * @param {{seat: 'stool'|'chair'|null, arms: string, prop: string|null}} stance
 * @param {string} [suffix] keeps gradient ids unique when one seat is drawn twice
 */
export function figureSvg(seat, stance, suffix = '') {
  const id = `${seat.id}${suffix}`.replace(/[^a-z0-9-]/gi, '');
  const p = parts(seat, stance, id);
  const body = `${p.furniture}${p.farLeg}${p.pelvis}${p.nearLeg}${p.upper(p.farArm + p.torso + p.head + p.nearArm)}`;
  return `<svg class="ws-fig-art" ${VIEW}>${p.shadow}<g transform="scale(${p.scale})">${lit(body, id, p.defs)}</g></svg>`;
}

/** The walking figure as five SVGs, back to front: far arm, far leg, near leg, body, near arm. */
export function walkSvgs(seat, suffix = '-walk') {
  const id = `${seat.id}${suffix}`.replace(/[^a-z0-9-]/gi, '');
  const p = parts(seat, WALKING, id);
  const wrap = (name, inner, under = '') => `<svg class="ws-fig-art" ${VIEW}>${under}<g transform="scale(${p.scale})">${lit(inner, `${id}-${name}`, p.defs.replaceAll(`-${id}"`, `-${id}-${name}"`))}</g></svg>`;
  const local = (name, inner) => inner.replaceAll(`-${id})`, `-${id}-${name})`);
  return {
    scale: p.scale,
    farArm: wrap('fa', local('fa', p.upper(p.farArm))),
    farLeg: wrap('fl', local('fl', p.farLeg), p.shadow),
    nearLeg: wrap('nl', local('nl', p.nearLeg)),
    body: wrap('bd', local('bd', p.pelvis + p.upper(p.torso + p.head))),
    nearArm: wrap('na', local('na', p.upper(p.nearArm))),
  };
}
