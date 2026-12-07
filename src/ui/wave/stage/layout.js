// Pure layout: one scene snapshot in, one placement per seat out. No DOM and no clock
// reads (the caller passes `now`), so the same snapshot always lays out the same way.
// Snapshot shape: docs/room-scene.md (scene lane).

export const WORLD = { width: 1600, height: 900 };
// Figures are drawn about 262 units tall; this sizes them against the furniture.
export const FIGURE_SCALE = 1.35;

// Seats the room knows by id, in registry order. Others still render, at a spare spot.
export const SEATS = [
  { id: 'claude', name: 'Claude Hub', color: '#d08a4c', home: 'nook' },
  { id: 'architect', name: 'Architect', color: '#6e8eae', home: 'drafting' },
  { id: 'scout', name: 'Scout', color: '#e06ca0', home: 'window' },
  { id: 'grok', name: 'TOP DAWG', color: '#e2b34d', home: 'table' },
  { id: 'gpt', name: 'ChatGPT Dot', color: '#3dbe86', home: 'table' },
  { id: 'steward', name: 'Floor Steward', color: '#c084fc', home: 'lectern' },
  { id: 'eggbot', name: 'dr eggbot', color: '#5ec8d8', home: 'bench' },
];

// Stations in world space (feet positions). `face` is 1 when the figure looks right.
export const STATIONS = {
  table: { label: 'at the table', slots: [
    { x: 800, y: 640, face: 1 }, { x: 1018, y: 650, face: -1 }, { x: 582, y: 650, face: 1 },
    { x: 905, y: 760, face: -1 }, { x: 695, y: 760, face: 1 }] },
  drafting: { label: 'at the drafting desk', slots: [{ x: 500, y: 730, face: -1 }, { x: 160, y: 740, face: 1 }, { x: 420, y: 790, face: -1 }] },
  window: { label: 'at the window', slots: [{ x: 560, y: 486, face: -1 }, { x: 660, y: 496, face: -1 }, { x: 460, y: 500, face: 1 }] },
  nook: { label: 'in the reading chair', slots: [{ x: 200, y: 612, face: 1 }, { x: 410, y: 610, face: -1 }, { x: 120, y: 690, face: 1 }] },
  bench: { label: 'at the tinker bench', slots: [{ x: 1116, y: 506, face: 1 }, { x: 1024, y: 516, face: 1 }, { x: 1206, y: 522, face: -1 }] },
  lectern: { label: 'at the clipboard stand', slots: [{ x: 1010, y: 812, face: 1 }, { x: 1110, y: 830, face: -1 }, { x: 910, y: 830, face: 1 }] },
  spare: { label: 'by the back wall', slots: [
    { x: 940, y: 470, face: -1 }, { x: 380, y: 500, face: 1 }, { x: 1290, y: 520, face: -1 }, { x: 700, y: 470, face: 1 }] },
};

// The hearth circle: stools on an ellipse on the rug in front of the fire.
export const CIRCLE = { x: 1300, y: 640, rx: 150, ry: 66, label: 'in the circle by the hearth' };

// The scene contract's activity enum. Anything else reads as unknown.
const ACTIVITIES = new Set(['working', 'waiting', 'discussing', 'blocked', 'failed', 'idle', 'unknown']);
// Observed work: only these seats may join a mini-group.
const BUSY = new Set(['working', 'waiting', 'discussing', 'blocked', 'failed']);

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export function activityOf(seat) {
  const word = text(seat?.activity).toLowerCase();
  return ACTIVITIES.has(word) ? word : 'unknown';
}

// Only observed work animates; waiting, blocked, failed and unknown stand still.
function poseOf(activity) {
  if (activity === 'working' || activity === 'discussing') return 'work';
  if (activity === 'idle') return 'rest';
  return 'still';
}

// "4 min", "2 h", "3 d". A missing or future stamp gives no age.
export function ageOf(at, now) {
  const then = typeof at === 'number' ? at : Date.parse(at ?? '');
  if (!Number.isFinite(then) || !Number.isFinite(now) || then > now + 60000) return '';
  const minutes = Math.max(0, Math.floor((now - then) / 60000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / 1440)} d`;
}

export function evidenceLine(seat, now) {
  const first = Array.isArray(seat?.evidence) ? seat.evidence[0] : null;
  const words = text(first?.text);
  if (!words) return 'Unknown';
  const age = ageOf(first.at, now);
  return age ? `${words} · ${age}` : words;
}

function discussionsOf(snapshot, order) {
  const list = Array.isArray(snapshot?.discussions) ? snapshot.discussions : [];
  // One entry per thread; a repeated thread merges its seats, so input order never matters.
  const threads = new Map();
  for (const item of list) {
    const key = text(item?.threadId);
    if (!key) continue;
    if (!threads.has(key)) threads.set(key, new Set());
    for (const id of Array.isArray(item.seats) ? item.seats : []) threads.get(key).add(id);
  }
  const out = [];
  for (const [key, wanted] of threads) {
    // Registry order, so a thread seats the same way whatever order the producer used.
    const seats = order.filter((id) => wanted.has(id));
    // The circle rule: two distinct seats in the same shared thread, or it is not a discussion.
    if (seats.length >= 2) out.push({ key, seats });
  }
  return out.sort((a, b) => b.seats.length - a.seats.length || byKey(a, b));
}

export function circleSlots(count) {
  // Evenly round the ellipse, offset half a step so nobody sits dead centre at the front.
  const slots = [];
  for (let i = 0; i < count; i += 1) {
    const angle = Math.PI / 2 + Math.PI / count + (i * 2 * Math.PI) / count;
    const x = Math.round(CIRCLE.x + CIRCLE.rx * Math.cos(angle));
    const y = Math.round(CIRCLE.y + CIRCLE.ry * Math.sin(angle));
    slots.push({ x, y, face: x < CIRCLE.x ? 1 : -1 });
  }
  return slots;
}

export function seatList(snapshot) {
  const given = Array.isArray(snapshot?.seats) ? snapshot.seats : [];
  const byId = new Map(given.filter((seat) => text(seat?.id)).map((seat) => [seat.id, seat]));
  const extra = [...byId.keys()].filter((id) => !SEATS.some((seat) => seat.id === id)).sort();
  return [...SEATS.map((seat) => seat.id), ...extra].map((id) => {
    const base = SEATS.find((seat) => seat.id === id);
    const live = byId.get(id) ?? null;
    return {
      id,
      name: text(live?.name) || base?.name || id,
      color: /^#[0-9a-f]{6}$/i.test(text(live?.color)) ? live.color : base?.color ?? '#c8c6d0',
      home: base?.home ?? 'spare',
      live,
    };
  });
}

/**
 * @param {object|null} snapshot the scene snapshot (null before the first reading)
 * @param {{now?: number, error?: string|null}} [options] error: the last read failed
 */
export function computeLayout(snapshot, { now = Date.parse(snapshot?.generatedAt ?? ''), error = null } = {}) {
  const seats = seatList(snapshot);
  const ids = seats.map((seat) => seat.id);
  const seatOf = (id) => seats.find((seat) => seat.id === id);
  // A failed read keeps everyone where they were last seen but claims no live activity.
  const stale = Boolean(error);
  const used = new Map(Object.keys(STATIONS).map((key) => [key, new Set()]));
  const placed = new Map();

  // The table's head slot belongs to TOP DAWG: the focal point of the room.
  const fits = (station, i, id) => station !== 'table' || (i === 0) === (id === 'grok');
  const take = (station, id) => {
    const slots = STATIONS[station].slots;
    const taken = used.get(station);
    const index = slots.findIndex((_, i) => !taken.has(i) && fits(station, i, id));
    if (index < 0) return null;
    taken.add(index);
    return { station, ...slots[index] };
  };
  const roomFor = (station, members) => {
    const open = STATIONS[station].slots.map((_, i) => i).filter((i) => !used.get(station).has(i));
    return members.every((id) => {
      const i = open.findIndex((slot) => fits(station, slot, id));
      return i >= 0 && open.splice(i, 1);
    });
  };

  // 1. One circle, for the largest real discussion.
  // A failed read keeps nobody in the circle or a group: those would be claims about now.
  const discussions = stale ? [] : discussionsOf(snapshot, ids);
  const circle = discussions[0] ?? null;
  if (circle) {
    const slots = circleSlots(circle.seats.length);
    // The circle is where they sit; what they are doing stays the scene's own activity.
    circle.seats.forEach((id, i) => placed.set(id, {
      station: 'circle', ...slots[i], pose: poseOf(activityOf(seatOf(id).live)), group: circle.key,
    }));
  }

  // 2. Mini-groups: the other discussions, then shared group keys. A seat joins one group only.
  const groups = [];
  const grouped = new Set(placed.keys());
  for (const extra of discussions.slice(1)) {
    const members = extra.seats.filter((id) => !grouped.has(id));
    if (members.length < 2) continue;
    members.forEach((id) => grouped.add(id));
    groups.push({ key: extra.key, seats: members });
  }
  const shared = new Map();
  for (const seat of seats) {
    const key = stale ? '' : text(seat.live?.group?.key);
    if (!key || grouped.has(seat.id) || !BUSY.has(activityOf(seat.live))) continue;
    if (!shared.has(key)) shared.set(key, { key, seats: [] });
    shared.get(key).seats.push(seat.id);
  }
  groups.push(...[...shared.values()].filter((group) => group.seats.length >= 2));
  // TOP DAWG's group owns the table; other groups gather at a member's own station first,
  // so two groups never share one table and read as one.
  const hasDawg = (group) => (group.seats.includes('grok') ? 0 : 1);
  groups.sort((a, b) => hasDawg(a) - hasDawg(b) || b.seats.length - a.seats.length || byKey(a, b));
  for (const group of groups) {
    const homes = group.seats.map((id) => seatOf(id).home).filter((home) => home !== 'table' && home !== 'spare');
    const order = hasDawg(group) === 0 ? ['table', ...Object.keys(STATIONS)]
      : [...new Set([...homes, 'bench', 'lectern', 'drafting', 'window', 'nook', 'table', 'spare'])];
    const station = order.find((key) => roomFor(key, group.seats));
    for (const id of group.seats) {
      const slot = (station && take(station, id)) ?? take('spare', id);
      if (slot) placed.set(id, { ...slot, pose: poseOf(activityOf(seatOf(id).live)), group: group.key });
    }
  }

  // 3. Everyone else at home: working seats work, idle seats rest, the rest stand still.
  for (const seat of seats) {
    if (placed.has(seat.id)) continue;
    const slot = take(seat.home, seat.id) ?? take('spare', seat.id)
      ?? { station: 'spare', ...STATIONS.spare.slots[placed.size % STATIONS.spare.slots.length] };
    placed.set(seat.id, { ...slot, pose: poseOf(activityOf(seat.live)), group: null });
  }

  const out = seats.map((seat) => {
    const spot = placed.get(seat.id);
    const inCircle = spot.station === 'circle';
    const state = stale ? 'unknown' : activityOf(seat.live);
    return {
      id: seat.id,
      name: seat.name,
      color: seat.color,
      station: spot.station,
      x: spot.x,
      y: spot.y,
      face: spot.face,
      pose: stale ? 'still' : spot.pose,
      state,
      group: spot.group,
      where: inCircle ? CIRCLE.label : STATIONS[spot.station].label,
      evidence: seat.live && !stale ? evidenceLine(seat.live, now) : 'Unknown',
      depth: depthAt(spot.y),
    };
  });

  spaceOut(out);
  return { ...statusOf(snapshot, out, circle, error, now), circle, seats: out };
}

// Depth: figures further back are smaller.
const depthAt = (y) => Math.round(FIGURE_SCALE * (0.74 + ((y - 460) / 320) * 0.3) * 1000) / 1000;

const MAX_OVERLAP = 0.15;
const SHIFTS = [];
for (const dy of [0, 26, -26]) for (let step = 0; step <= 10; step += 1) for (const sign of step ? [1, -1] : [1]) SHIFTS.push([sign * step * 30, dy]);

// Keep figures from hiding each other: the circle and TOP DAWG's head of the table hold their
// spots, everyone else in registry order steps aside until no one covers more than 15% of
// anyone. Seats in the circle may overlap one another, as people around a fire do.
function spaceOut(list) {
  const fixed = (seat) => seat.station === 'circle' || (seat.id === 'grok' && seat.station === 'table');
  const settled = list.filter(fixed);
  const worst = (seat) => Math.max(0, ...settled.map((other) => overlapRatio(boxOf(seat), boxOf(other))));
  for (const seat of list) {
    if (fixed(seat)) continue;
    const home = { x: seat.x, y: seat.y };
    let best = { ...home, cost: Infinity };
    for (const [dx, dy] of SHIFTS) {
      seat.x = Math.min(Math.max(home.x + dx, 110), 1490);
      seat.y = Math.min(Math.max(home.y + dy, 470), 830);
      seat.depth = depthAt(seat.y);
      const cost = worst(seat);
      if (cost < best.cost - 0.001) best = { x: seat.x, y: seat.y, cost };
      if (cost <= MAX_OVERLAP) break;
    }
    seat.x = best.x;
    seat.y = best.y;
    seat.depth = depthAt(seat.y);
    settled.push(seat);
  }
}

function statusOf(snapshot, seats, circle, error, now) {
  const count = (states) => seats.filter((seat) => states.includes(seat.state)).length;
  const working = count(['working']);
  const blocked = count(['blocked', 'failed']);
  const unknown = count(['unknown']);
  const groups = new Set(seats.filter((seat) => seat.group && seat.station !== 'circle').map((seat) => seat.group)).size;
  const board = boardLine(snapshot);
  const withBoard = (line) => [line, board].filter(Boolean).join(' · ');
  if (error) {
    const age = snapshot ? ageOf(snapshot.generatedAt, now) : '';
    return {
      roomState: 'unknown',
      status: 'Room activity unavailable.',
      detail: !snapshot ? 'No reading has come in. Last seen: Unknown.'
        : `Last reading ${age && age !== 'now' ? `${age} ago` : 'just now'}. Nothing here is shown as current.`,
    };
  }
  if (!snapshot) return { roomState: 'unknown', status: 'Loading room activity.', detail: 'Everyone stands still until the room reports.' };
  if (circle) {
    const names = circle.seats.map((id) => seats.find((seat) => seat.id === id).name);
    const parts = [`${listOf(names)} in one thread`, blocked ? `${blocked} blocked` : '', unknown ? `${unknown} unknown` : ''];
    return { roomState: 'discussing', status: 'The room is talking it through.', detail: withBoard(parts.filter(Boolean).join(' · ')) };
  }
  if (working) {
    const parts = [`${working} at work`, groups ? `${groups} ${groups === 1 ? 'group' : 'groups'}` : '',
      blocked ? `${blocked} blocked` : '', unknown ? `${unknown} unknown` : ''];
    return { roomState: 'working', status: 'The room is working.', detail: withBoard(parts.filter(Boolean).join(' · ')) };
  }
  if (unknown === seats.length) {
    return { roomState: 'unknown', status: 'Room activity unknown.', detail: withBoard('No seat has reported what it is doing') };
  }
  const parts = [blocked ? `${blocked} blocked` : 'Nobody at work', unknown ? `${unknown} unknown` : ''];
  return { roomState: 'quiet', status: 'The room is quiet.', detail: withBoard(parts.filter(Boolean).join(' · ')) };
}

function boardLine(snapshot) {
  const board = snapshot?.sources?.board;
  if (board?.state === 'down') return 'Board unreachable';
  if (board?.state === 'unconfigured') return 'Board not connected';
  if (board?.state === 'stale') {
    const minutes = Number.isFinite(board.ageMs) ? Math.floor(board.ageMs / 60000) : null;
    return minutes ? `Board reading ${minutes} min old` : 'Board reading stale';
  }
  return '';
}

export function listOf(names) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

export function stateWord(state) {
  return {
    working: 'working', waiting: 'waiting', discussing: 'in the discussion', blocked: 'blocked',
    failed: 'failed', idle: 'resting', unknown: 'Unknown',
  }[state] ?? 'Unknown';
}

// What changed between two layouts, for the live region. Ambient motion never reaches here.
export function changesBetween(before, after) {
  if (!after) return [];
  const lines = [];
  const members = (layout) => layout?.circle?.seats.join(',') ?? '';
  if (!before || before.roomState !== after.roomState || before.circle?.key !== after.circle?.key
    || members(before) !== members(after)) {
    lines.push(`${after.status} ${after.detail}.`.replace(/\.\.$/, '.'));
  }
  if (before) {
    for (const seat of after.seats) {
      const was = before.seats.find((item) => item.id === seat.id);
      if (!was) continue;
      // Walking into the circle is told by the status line; a state change there is told here.
      const moved = was.station !== seat.station && seat.station !== 'circle';
      if (moved || was.state !== seat.state) lines.push(`${seat.name}, ${seat.where}, ${stateWord(seat.state)}.`);
    }
  }
  return lines;
}

// A placed figure's body, and its head-and-torso part, in world units (feet at seat.x, seat.y).
export function boxOf(seat) {
  const w = 64 * seat.depth;
  const h = 270 * seat.depth;
  return { x: seat.x - w / 2, y: seat.y - h, w, h };
}
export function upperBoxOf(seat) {
  const w = 46 * seat.depth;
  return { x: seat.x - w / 2, y: seat.y - 270 * seat.depth, w, h: 150 * seat.depth };
}
// Shared area as a share of the smaller box.
export function overlapRatio(a, b) {
  const w = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const h = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return (w * h) / Math.min(a.w * a.h, b.w * b.h);
}

// Roving focus across seats: arrows step, Home/End jump. Returns the new index or -1.
export function rovingIndex(key, index, count) {
  if (count <= 0) return -1;
  if (key === 'ArrowRight' || key === 'ArrowDown') return (index + 1) % count;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (index - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return -1;
}

// Walk duration from distance, held to the 600-900 ms band. 0 means no walk.
export function walkMs(from, to) {
  if (!from) return 0;
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  if (distance < 4) return 0;
  return Math.round(Math.min(900, Math.max(600, 600 + distance * 0.45)));
}
