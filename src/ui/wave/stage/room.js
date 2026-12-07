// The study, drawn once as inline SVG in world space (1600x900, painted out to the edges).
// Colours that follow the hour come from CSS custom properties in index.css, so the
// light changes without redrawing. Furniture that figures can stand behind is drawn
// separately (pieces) so the stage can stack it by depth.

const rand = (seed) => () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

const BOOK_COLORS = ['#6b2a22', '#2f4a3a', '#2e5a6a', '#2b3550', '#5a2d44', '#6a6f7a', '#3a3e46', '#6a2a3a', '#31453f', '#44506a'];

function books(x0, y0, width, seed) {
  const next = rand(seed);
  let x = x0;
  let out = '';
  while (x < x0 + width - 8) {
    const w = 7 + Math.floor(next() * 9);
    const h = 52 + Math.floor(next() * 26);
    const lean = next() < 0.08 ? 7 : 0;
    const color = BOOK_COLORS[Math.floor(next() * BOOK_COLORS.length)];
    out += `<rect x="${x}" y="${y0 - h}" width="${w}" height="${h}" rx="1" fill="${color}"${lean ? ` transform="rotate(${lean} ${x} ${y0})"` : ''}/>`;
    if (next() < 0.5) out += `<rect x="${x}" y="${y0 - h + 8}" width="${w}" height="2" fill="#d8b36a" opacity=".35"/>`;
    x += w + (lean ? 6 : 1);
  }
  return out;
}

function floorBoards() {
  let out = '';
  for (let i = -16; i <= 32; i += 1) {
    const top = 800 + i * 40;
    const bottom = 800 + (top - 800) * 3.4;
    out += `<path d="M${top} 432 L${bottom} 1200" stroke="#000" stroke-opacity=".16" stroke-width="2"/>`;
  }
  for (const y of [470, 520, 585, 665, 765, 890]) out += `<path d="M-900 ${y} H2500" stroke="#000" stroke-opacity=".07" stroke-width="1.5"/>`;
  return out;
}

const DEFS = `<defs>
  <linearGradient id="ws-g-wall" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" class="ws-wall-top"/><stop offset="1" class="ws-wall-low"/></linearGradient>
  <linearGradient id="ws-g-floor" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" class="ws-floor-far"/><stop offset="1" class="ws-floor-near"/></linearGradient>
  <linearGradient id="ws-g-sky" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" class="ws-sky-top"/><stop offset="1" class="ws-sky-low"/></linearGradient>
  <linearGradient id="ws-g-wood" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stop-color="#2c3138"/><stop offset=".5" stop-color="#444b55"/><stop offset="1" stop-color="#22262c"/></linearGradient>
  <linearGradient id="ws-g-stone" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#50565e"/><stop offset="1" stop-color="#33373d"/></linearGradient>
  <radialGradient id="ws-g-rug" cx=".5" cy=".5" r=".5">
    <stop offset="0" stop-color="#7a2a26"/><stop offset=".72" stop-color="#5e1d1d"/><stop offset=".86" stop-color="#3f1416"/><stop offset="1" stop-color="#2a0e0f"/></radialGradient>
  <radialGradient id="ws-g-pool" cx=".5" cy=".5" r=".5">
    <stop offset="0" stop-color="#ffd9a0" stop-opacity=".55"/><stop offset=".55" stop-color="#ffb860" stop-opacity=".16"/><stop offset="1" stop-color="#ffb860" stop-opacity="0"/></radialGradient>
  <radialGradient id="ws-g-fire" cx=".5" cy=".5" r=".5">
    <stop offset="0" stop-color="#ffcf7a" stop-opacity=".95"/><stop offset=".4" stop-color="#ff8a3c" stop-opacity=".45"/><stop offset="1" stop-color="#ff5a1f" stop-opacity="0"/></radialGradient>
  <linearGradient id="ws-g-shaft" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#fff2cf" stop-opacity=".5"/><stop offset="1" stop-color="#fff2cf" stop-opacity="0"/></linearGradient>
  <linearGradient id="ws-g-table" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#5a626d"/><stop offset="1" stop-color="#363c45"/></linearGradient>
  <linearGradient id="ws-g-paper" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#e9e5da"/><stop offset="1" stop-color="#c9c4b8"/></linearGradient>
  <linearGradient id="ws-g-blue" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#3d6a9a"/><stop offset="1" stop-color="#24476e"/></linearGradient>
  <filter id="ws-f-soft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="14"/></filter>
</defs>`;

// The room behind everyone: walls, window, shelf, hearth, bench, rug, floor.
export function roomSvg() {
  return `<svg class="ws-room-art" viewBox="-900 -300 3400 1500" width="3400" height="1500" aria-hidden="true" focusable="false">
${DEFS}
<rect x="-900" y="-300" width="3400" height="735" fill="url(#ws-g-wall)"/>
<g class="ws-panels" stroke="#000" stroke-opacity=".22" fill="none" stroke-width="2">
  ${Array.from({ length: 20 }, (_, i) => `<rect x="${-860 + i * 170}" y="330" width="150" height="88" rx="3"/>`).join('')}
</g>
<rect x="-900" y="318" width="3400" height="10" fill="#23272d" opacity=".7"/>
<rect x="-900" y="418" width="3400" height="16" fill="#181b1f"/>
<rect x="-900" y="432" width="3400" height="800" fill="url(#ws-g-floor)"/>
<g class="ws-boards">${floorBoards()}</g>

<!-- bookshelf, back left -->
<g class="ws-shelf">
  <rect x="10" y="18" width="340" height="406" fill="#1e2126"/>
  <rect x="18" y="26" width="324" height="390" fill="#111317"/>
  ${[110, 200, 290, 380].map((y, i) => `<g>${books(26, y, 308, 7 + i * 13)}</g><rect x="14" y="${y}" width="332" height="9" fill="#343a42"/>`).join('')}
  <rect x="10" y="18" width="340" height="12" fill="#343a42"/>
</g>

<!-- window and the light it throws -->
<g class="ws-window">
  <rect x="452" y="52" width="256" height="318" fill="#24282e"/>
  <rect x="466" y="66" width="228" height="290" fill="url(#ws-g-sky)"/>
  <g class="ws-sky-sun"><circle cx="610" cy="250" r="34" class="ws-sun-disc"/></g>
  <g class="ws-sky-moon"><circle cx="530" cy="120" r="16" fill="#e9e6d8"/><circle cx="537" cy="115" r="14" fill="#1a2238" opacity=".85"/></g>
  <g class="ws-sky-stars" fill="#f4f1ea">${[[490, 90], [560, 160], [640, 100], [672, 180], [600, 70], [508, 210]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="1.3"/>`).join('')}</g>
  <path d="M466 300 Q520 270 580 286 T694 270 V356 H466Z" class="ws-hills"/>
  <g class="ws-weather-cloud" fill="#c9ccd3"><ellipse cx="530" cy="130" rx="60" ry="18"/><ellipse cx="620" cy="160" rx="72" ry="20"/><ellipse cx="560" cy="200" rx="54" ry="14"/></g>
  <g class="ws-weather-rain" stroke="#c7d3e6" stroke-width="1.4" stroke-opacity=".6">${Array.from({ length: 22 }, (_, i) => `<path d="M${472 + i * 10} ${70 + (i * 37) % 120} l-6 22"/>`).join('')}</g>
  <g class="ws-weather-snow" fill="#f4f6fa">${Array.from({ length: 20 }, (_, i) => `<circle cx="${474 + (i * 47) % 216}" cy="${78 + (i * 61) % 270}" r="2"/>`).join('')}</g>
  <rect class="ws-weather-fog" x="466" y="66" width="228" height="290" fill="#c8ccd2"/>
  <path d="M580 66 V356 M466 210 H694" stroke="#24282e" stroke-width="9"/>
  <rect x="440" y="362" width="280" height="14" rx="2" fill="#3a4048"/>
  <path d="M440 40 h46 q-8 170 6 336 h-52z" fill="#5c1a1f"/><path d="M720 40 h-46 q8 170 -6 336 h52z" fill="#5c1a1f"/>
  <rect x="430" y="34" width="300" height="10" rx="4" fill="#23272d"/>
</g>

<!-- pendant lamp over TOP DAWG's table: the brightest light in the room -->
<g class="ws-pendant"><path d="M800 -300 V247" stroke="#181b1f" stroke-width="3"/>
  <path d="M762 270 Q800 222 838 270z" fill="#343a42"/><ellipse cx="800" cy="270" rx="38" ry="7" class="ws-bulb"/></g>

<!-- wall clock -->
<g class="ws-clock"><circle cx="930" cy="128" r="34" fill="#23272d"/><circle cx="930" cy="128" r="28" fill="#e4e2dc"/>
  <path d="M930 128 V106 M930 128 L946 136" stroke="#23272d" stroke-width="3" stroke-linecap="round"/></g>
<g class="ws-frame"><rect x="1050" y="96" width="130" height="96" fill="#343a42"/><rect x="1060" y="106" width="110" height="76" fill="#2c3a4a"/>
  <path d="M1060 166 L1100 136 L1130 158 L1150 144 L1170 162 V182 H1060Z" fill="#1e2a36"/></g>

<!-- hearth, right -->
<g class="ws-hearth">
  <rect x="1270" y="-300" width="300" height="735" fill="url(#ws-g-stone)"/>
  <g stroke="#000" stroke-opacity=".18" fill="none">${Array.from({ length: 14 }, (_, i) => `<path d="M1270 ${i * 46 - 210} H1570"/>`).join('')}</g>
  <rect x="1250" y="226" width="340" height="22" rx="3" fill="#343a42"/>
  <path d="M1320 432 V300 Q1420 230 1520 300 V432Z" fill="#0d0e10"/>
  <ellipse cx="1420" cy="410" rx="120" ry="70" fill="url(#ws-g-fire)" class="ws-fire-glow"/>
  <rect x="1360" y="420" width="120" height="12" rx="4" fill="#23272d"/>
  <rect x="1300" y="196" width="10" height="30" fill="#d9d6cf"/><rect x="1530" y="186" width="12" height="40" fill="#6b7380"/>
</g>
<ellipse cx="1420" cy="470" rx="260" ry="60" fill="url(#ws-g-fire)" class="ws-fire-floor"/>

<!-- tinker bench, back right -->
<g class="ws-bench">
  <rect x="990" y="402" width="250" height="20" rx="3" fill="#444b55"/>
  <rect x="1000" y="422" width="12" height="56" fill="#2c3138"/><rect x="1220" y="422" width="12" height="56" fill="#2c3138"/>
  <rect x="1010" y="440" width="210" height="10" fill="#2c3138"/>
  <rect x="1020" y="386" width="40" height="16" rx="2" fill="#7a2a22"/><circle cx="1090" cy="396" r="7" fill="#8a8f96"/>
  <path d="M1110 402 l14 -20 l6 4 l-12 18z" fill="#9aa2a8"/>
</g>

<!-- the rug, one floor, one light story -->
<ellipse cx="830" cy="690" rx="600" ry="176" fill="#000" opacity=".22"/>
<ellipse cx="830" cy="686" rx="600" ry="176" fill="url(#ws-g-rug)"/>
<ellipse cx="830" cy="686" rx="560" ry="156" fill="none" stroke="#c9963f" stroke-opacity=".35" stroke-width="3" stroke-dasharray="2 10"/>
<ellipse cx="830" cy="686" rx="520" ry="140" fill="none" stroke="#c9963f" stroke-opacity=".22" stroke-width="2"/>

<!-- reading nook, left: wingback chair, side table, floor lamp -->
<g class="ws-nook">
  <path d="M60 300 h56 l-13 -58 h-30z" class="ws-lampshade"/><rect x="86" y="300" width="4" height="306" fill="#23272d"/>
  <ellipse cx="88" cy="608" rx="30" ry="7" fill="#23272d"/>
  <ellipse cx="200" cy="612" rx="120" ry="16" fill="#000" opacity=".35"/>
  <path d="M112 540 V418 Q112 376 154 376 H246 Q288 376 288 418 V540Z" fill="#6a2328"/>
  <path d="M112 540 V418 Q112 376 154 376 H172 Q132 382 132 422 V540Z" fill="#000" opacity=".18"/>
  <path d="M150 392 Q200 384 250 392" stroke="#8a3a3f" stroke-width="3" fill="none" opacity=".6"/>
  <rect x="118" y="510" width="164" height="42" rx="10" fill="#7a2a2f"/>
  <rect x="112" y="546" width="176" height="54" rx="6" fill="#5e1e23"/>
  <path d="M92 604 V478 Q92 456 114 456 H124 Q138 456 138 478 V604Z" fill="#58191e"/>
  <path d="M262 604 V478 Q262 456 276 456 H286 Q308 456 308 478 V604Z" fill="#4a1519"/>
  <rect x="100" y="600" width="9" height="14" fill="#23272d"/><rect x="292" y="600" width="9" height="14" fill="#23272d"/>
  <ellipse cx="354" cy="520" rx="38" ry="10" fill="#3a4048"/><rect x="350" y="520" width="8" height="88" fill="#2c3138"/>
  <ellipse cx="354" cy="608" rx="20" ry="5" fill="#23272d"/>
</g>
</svg>`;
}

// The fire, drawn in its own layer so it can flicker on the compositor (box: 1370,330 80x92).
export const FLAMES = `<svg viewBox="0 0 80 92" width="80" height="92" aria-hidden="true" focusable="false">
<path d="M14 90 q-6 -50 20 -82 q-2 34 18 46 q6 -40 26 -62 q4 50 -10 98z" fill="#ffb347"/>
<path d="M28 90 q2 -30 18 -48 q2 24 14 30 q6 -16 12 -22 q2 26 -8 40z" fill="#ffe08a"/></svg>`;

// Furniture that people stand behind or in front of. Each piece is stacked by its front edge.
export const PIECES = [
  {
    // TOP DAWG's round table: top at standing-hip height, footprint centred at (800, 680).
    id: 'table', front: 690, box: [620, 470, 360, 290],
    svg: `<ellipse cx="180" cy="210" rx="96" ry="18" fill="#000" opacity=".45"/>
<path d="M164 104 h32 l8 100 h-48z" fill="#2c3138"/><path d="M164 104 h10 l-4 100 h-14z" fill="#000" opacity=".25"/>
<path d="M128 206 q52 -18 104 0 v6 h-104z" fill="#22262c"/>
<ellipse cx="180" cy="88" rx="172" ry="62" fill="#1d2025"/>
<ellipse cx="180" cy="78" rx="172" ry="62" fill="url(#ws-g-table)"/>
<ellipse cx="180" cy="74" rx="150" ry="50" fill="#fff" opacity=".04"/>
<path d="M92 66 l124 -28 l70 36 l-128 32z" fill="url(#ws-g-paper)" opacity=".95"/>
<path d="M118 70 q30 -14 62 0 t72 2" stroke="#6b8a5a" stroke-width="3" fill="none" opacity=".7"/>
<path d="M150 90 q20 -10 42 -4" stroke="#7a2a22" stroke-width="2" fill="none" stroke-dasharray="4 4"/>
<circle cx="216" cy="70" r="4" fill="#7a2a22"/><circle cx="60" cy="92" r="9" fill="#c9c2b2"/><circle cx="60" cy="92" r="6" fill="#444b55"/>`,
  },
  {
    // The Architect's drafting table, board tilted toward the room.
    id: 'drafting', front: 700, box: [190, 470, 310, 280],
    svg: `<ellipse cx="150" cy="268" rx="130" ry="12" fill="#000" opacity=".35"/>
<path d="M50 268 L84 150 M252 268 L230 150 M84 214 h150" stroke="#2c3138" stroke-width="10" stroke-linecap="round"/>
<path d="M10 90 L230 14 L300 112 L60 196z" fill="#3a4048"/>
<path d="M26 92 L226 24 L284 110 L66 182z" fill="url(#ws-g-blue)"/>
<g stroke="#cfe0f2" stroke-opacity=".75" fill="none" stroke-width="1.8"><path d="M86 110 L196 72 L218 108 L106 148z"/><path d="M140 92 L158 132 M86 110 L52 102"/><circle cx="186" cy="94" r="12"/></g>
<path d="M60 196 L300 112 L300 120 L62 206z" fill="#22262c"/>`,
  },
  {
    id: 'lectern', front: 790, box: [1066, 600, 110, 200],
    svg: `<ellipse cx="56" cy="190" rx="40" ry="8" fill="#000" opacity=".4"/>
<path d="M56 50 V186 M28 188 h56" stroke="#2c3138" stroke-width="10" stroke-linecap="round"/>
<path d="M8 34 L96 18 L104 54 L14 70z" fill="#444b55"/><path d="M14 70 L104 54 L104 60 L16 77z" fill="#22262c"/>`,
  },
];
