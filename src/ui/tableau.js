// Opening view. The seats are already in the chairs. A load may lean the room
// and nudge a chair. A click leaves the scene and the chat underneath is the one
// the room already had. The head script in index.html uses these same figures.

export const SHIFT = {
  lean: 1.6,
  lampBase: 16,
  lampSpread: 10,
  x: 14,
  y: 8,
  r: 2.4,
  saltA: 12.9898,
  saltB: 78.233,
  saltC: 43758.5453,
};

function fract(n) {
  return n - Math.floor(n);
}

export function opensAt(hash) {
  return hash == null || hash === '' || hash === '#' || hash === '#/';
}

export function clampSeed(seed) {
  const n = Number(seed);
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1, Math.max(0, n));
}

export function readSeed(root) {
  return clampSeed(root?.dataset?.tableauSeed);
}

export function unit(seed, index) {
  const s = clampSeed(seed);
  return fract(Math.sin(s * SHIFT.saltA + index * SHIFT.saltB) * SHIFT.saltC);
}

export function roomShift(seed) {
  const t = clampSeed(seed);
  return {
    lean: (t - 0.5) * SHIFT.lean,
    lamp: SHIFT.lampBase + (t - 0.5) * SHIFT.lampSpread,
  };
}

export function seatNudge(seed, index) {
  return {
    x: (unit(seed, index) - 0.5) * SHIFT.x,
    y: (unit(seed, index + 40) - 0.5) * SHIFT.y,
    r: (unit(seed, index + 80) - 0.5) * SHIFT.r,
  };
}

export function presenceStatus(agent) {
  const raw = agent?.presence && typeof agent.presence === 'object' ? agent.presence.status : agent?.presence;
  switch (raw) {
    case 'online':
    case 'idle':
    case 'asleep':
    case 'away':
      return raw;
    default:
      return 'idle';
  }
}

export function seatedLine(agents) {
  const names = (agents ?? []).map((agent) => agent?.name).filter(Boolean);
  if (names.length === 0) return 'The seats are in their chairs.';
  if (names.length === 1) return `${names[0]} is in a chair.`;
  const last = names.at(-1);
  return `${names.slice(0, -1).join(', ')}, and ${last} are in their chairs.`;
}

function paintColor(node, color) {
  if (typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color)) node.style.setProperty('--agent', color);
}

function paintSeat(node, agent) {
  node.dataset.presence = presenceStatus(agent);
  paintColor(node, agent.color);
  const name = node.querySelector('.tableau-name');
  if (name && agent.name) name.textContent = agent.name;
}

function createSeat(agent) {
  const seat = document.createElement('li');
  seat.className = 'tableau-seat';
  seat.dataset.seat = agent.id;
  const chair = document.createElement('div');
  chair.className = 'tableau-chair';
  const person = document.createElement('div');
  person.className = 'tableau-person';
  const head = document.createElement('div');
  head.className = 'head';
  const eyeL = document.createElement('i');
  const eyeR = document.createElement('i');
  eyeL.className = 'eye';
  eyeR.className = 'eye';
  head.append(eyeL, eyeR);
  const torso = document.createElement('div');
  torso.className = 'torso';
  const hands = document.createElement('div');
  hands.className = 'hands';
  hands.append(document.createElement('i'), document.createElement('i'));
  person.append(head, torso, hands);
  const back = document.createElement('i');
  back.className = 'back';
  const postL = document.createElement('i');
  postL.className = 'post left';
  const postR = document.createElement('i');
  postR.className = 'post right';
  const armrest = document.createElement('i');
  armrest.className = 'armrest';
  const cushion = document.createElement('i');
  cushion.className = 'cushion pillow';
  cushion.setAttribute('role', 'button');
  cushion.tabIndex = 0;
  cushion.setAttribute('aria-label', 'Seat pillow');
  const trousers = document.createElement('i');
  trousers.className = 'trousers';
  const legs = document.createElement('i');
  legs.className = 'legs';
  chair.append(postL, postR, back, person, armrest, cushion, trousers, legs);
  const name = document.createElement('p');
  name.className = 'tableau-name';
  seat.append(chair, name);
  paintSeat(seat, agent);
  return seat;
}

function seatsOf(list) {
  return [...list.children].filter((node) => node.dataset?.seat);
}

// Fills variables the head script did not set. Leaves a value already painted, so the
// first frame does not jump when the module catches up.
export function ensureShift(root, seed, count) {
  if (!root?.style) return;
  const shift = roomShift(seed);
  if (!root.style.getPropertyValue('--tableau-lean')) {
    root.style.setProperty('--tableau-lean', `${shift.lean.toFixed(3)}deg`);
  }
  if (!root.style.getPropertyValue('--tableau-lamp')) {
    root.style.setProperty('--tableau-lamp', `${shift.lamp.toFixed(2)}%`);
  }
  for (let index = 0; index < count; index += 1) {
    const nudge = seatNudge(seed, index);
    const key = `--n${index}`;
    if (!root.style.getPropertyValue(`${key}-x`)) root.style.setProperty(`${key}-x`, `${nudge.x.toFixed(2)}px`);
    if (!root.style.getPropertyValue(`${key}-y`)) root.style.setProperty(`${key}-y`, `${nudge.y.toFixed(2)}px`);
    if (!root.style.getPropertyValue(`${key}-r`)) root.style.setProperty(`${key}-r`, `${nudge.r.toFixed(2)}deg`);
  }
}

export function settleTableau(root, agents, seed, phase) {
  if (!root || !Array.isArray(agents) || agents.length === 0) return;
  const page = document.documentElement;
  if (page) {
    if (phase) page.dataset.tableauPhase = phase;
    ensureShift(page, seed, Math.max(agents.length, 8));
  }
  const list = root.querySelector('[data-tableau-seats]');
  if (!list) return;
  // The chairs stay in the order they were painted. The roster order is not the seating.
  const wanted = new Set(agents.map((agent) => agent.id));
  for (const node of seatsOf(list)) {
    if (!wanted.has(node.dataset.seat)) node.remove();
  }
  const seated = new Map(seatsOf(list).map((node) => [node.dataset.seat, node]));
  for (const agent of agents) {
    const node = seated.get(agent.id);
    if (node) paintSeat(node, agent);
    else list.append(createSeat(agent));
  }
  const described = root.querySelector('#tableau-described');
  if (described) {
    described.textContent = seatedLine(seatsOf(list).map((node) => ({
      name: node.querySelector('.tableau-name')?.textContent,
    })));
  }
}

export function bindTableau(root, { onEnter } = {}) {
  if (!root || root.dataset.bound === 'true') return;
  root.dataset.bound = 'true';
  const button = root.querySelector('#tableau-enter');
  const page = document.documentElement;
  let leaving = false;
  let settled = false;
  let timer;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    root.hidden = true;
    root.classList.remove('is-leaving');
    page.classList.remove('tableau-open');
    onEnter?.();
  };
  const leave = () => {
    if (leaving) return;
    leaving = true;
    page.classList.remove('tableau-open');
    root.classList.add('is-leaving');
    root.addEventListener('animationend', finish, { once: true });
    timer = setTimeout(finish, 700);
  };
  button?.addEventListener('click', leave);
  root.addEventListener('click', (event) => {
    const pillow = event.target?.closest?.('.pillow');
    if (!pillow || !root.contains(pillow)) return;
    event.stopPropagation();
    pillow.classList.add('is-settled');
    setTimeout(() => pillow.classList.remove('is-settled'), 420);
  });
  root.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const pillow = event.target?.closest?.('.pillow');
    if (!pillow || !root.contains(pillow)) return;
    event.preventDefault();
    pillow.click();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!page.classList.contains('tableau-open') && !root.classList.contains('is-leaving')) return;
    event.preventDefault?.();
    leave();
  });
  if (page.classList.contains('tableau-open')) button?.focus?.();
}
