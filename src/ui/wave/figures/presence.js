// Seat presence signatures: how a seat looks when it is active. Data the stage plays; the figure kit
// paints it when a figure has data-active (figure(id, {active: true}) or setActive(svg, true)).
// Source: Warren's vision item 9 and the voices in config/voices.yaml (README "Voice on this Mac").
// Claude Hub and TOP DAWG have no presence line there, so they get a steady glow and no motion.
//
// color:      the seat colour.  accent: the glow colour.  shift: extra glow colours Scout cross-fades through.
// nameWeight: font weight for the seat's HTML nameplate while active.
// motion:     the named motion (null = none). Motion is transform and opacity only; reduced motion and
//             work mode keep only the static glow.
// scale:      figure scale, anchored at the floor.

export const PRESENCE = Object.freeze({
  claude: { voice: null, color: '#d08a4c', accent: '#f0b47a', nameWeight: 600, motion: null, scale: 1, note: 'No presence line in the vision; steady glow.' },
  grok: { voice: null, color: '#e2b34d', accent: '#f4d38a', nameWeight: 700, motion: null, scale: 1.08, note: 'No presence line in the vision; larger, tall chair, steady glow.' },
  architect: { voice: 'Rishi', color: '#6e8eae', accent: '#9a7bea', nameWeight: 600, motion: 'lamp', scale: 1, note: 'Steel blue with a purple, mysterious lamp.' },
  scout: { voice: 'Moira', color: '#e06ca0', accent: '#e06ca0', shift: ['#e8826a', '#c76ad0'], nameWeight: 600, motion: 'chameleon', scale: 1, note: 'Rose glow that cross-fades through coral and orchid, like a chameleon.' },
  steward: { voice: 'Karen', color: '#c084fc', accent: '#c084fc', nameWeight: 700, motion: 'still', scale: 1, note: 'Violet; stern principal. While active nothing on her moves: no sway, blink or bob.' },
  eggbot: { voice: 'Tessa', color: '#5ec8d8', accent: '#7fe3f0', nameWeight: 600, motion: 'pulse', scale: 1, note: 'Cyan, a slow pulse.' },
  gpt: { voice: 'Samantha', color: '#3dbe86', accent: '#7fe0b4', nameWeight: 500, motion: 'hover', scale: 0.88, note: 'Green, small and low, floats like EVE.' },
});

for (const entry of Object.values(PRESENCE)) {
  if (entry.shift) Object.freeze(entry.shift);
  Object.freeze(entry);
}

export function presenceOf(seatId) {
  return Object.hasOwn(PRESENCE, seatId) ? PRESENCE[seatId] : null;
}

// Mark a figure active or not. The look comes from index.css, keyed on data-seat and data-active.
export function setActive(svg, on) {
  if (on) svg.setAttribute('data-active', 'true');
  else svg.removeAttribute('data-active');
  return svg;
}
