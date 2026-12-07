// Pose geometry, as data. Coordinates are the standing frame of the 120 x 240 figure viewBox:
// shoulders at (37,94) and (83,94), hips at y 136, feet on the floor at y 238.
// A seated pose draws in the seated frame and drops 34 units so the chair and feet meet the floor.
//
// arms:  sleeve paths from each shoulder and where the hand lands.
// prop:  where the seat's prop goes: x, y (centre), scale, rotation. null hides it.
// lean:  degrees the upper body tips around the hips (positive leans right).
// head:  the head's own transform, in the upper body's frame.
// eyes:  open, down (reading) or shut.

export const SEAT_DROP = 34;

const REST = [
  { d: 'M37,94L31,120L46,129', hand: [47, 129] },
  { d: 'M83,94L89,120L74,129', hand: [73, 129] },
];

export const POSES = Object.freeze({
  standing: {
    legs: 'stand', arms: REST, prop: { x: 60, y: 123, s: 1, r: 0 },
  },
  'working-at-desk': {
    legs: 'sit', seated: true, furniture: 'desk', eyes: 'down', head: 'translate(0 3) rotate(-3 60 84)',
    arms: [
      { d: 'M37,94L34,114L47,121', hand: [48, 122] },
      { d: 'M83,94L86,114L73,121', hand: [72, 122] },
    ],
    prop: { x: 60, y: 119, s: 0.72, r: 0 },
  },
  walking: {
    legs: 'walk', bob: true, head: 'rotate(-2 60 84)',
    arms: [
      { d: 'M37,94L32,116L40,129', hand: [41, 131] },
      { d: 'M83,94L89,116L91,133', hand: [91, 136] },
    ],
    prop: { x: 42, y: 128, s: 0.6, r: -8 },
  },
  'leaning-in': {
    legs: 'stand', lean: 6, head: 'rotate(4 60 84)',
    arms: [
      { d: 'M37,94L34,118L50,126', hand: [51, 126] },
      { d: 'M83,94L93,116L99,103', hand: [99, 100] },
    ],
    prop: { x: 56, y: 122, s: 0.82, r: -6 },
  },
  'seated-circle': {
    legs: 'sit', seated: true, furniture: 'chair', arms: REST, prop: { x: 60, y: 125, s: 0.96, r: 0 },
  },
  pointing: {
    legs: 'stand', head: 'rotate(4 60 84)',
    arms: [
      { d: 'M37,94L33,117L36,133', hand: [36, 135] },
      { d: 'M83,94L95,81L103,68', hand: [104, 66] },
    ],
    finger: 'M105.4,63.4L108.4,57.8',
    prop: { x: 37, y: 141, s: 0.52, r: 0 },
  },
  dozing: {
    legs: 'sit', seated: true, furniture: 'chair', eyes: 'shut', zz: true,
    head: 'translate(0 2.5) rotate(9 60 84)', arms: REST, prop: { x: 58, y: 128, s: 0.94, r: 7 },
  },
});

export const POSE_NAMES = Object.freeze(Object.keys(POSES));
