// Five seats show who they are by color and voice. An active one takes a heavier
// weight and plays one small motion, then stays still.

export const SEAT_PRESENCE = {
  architect: { voice: 'Rishi', color: '#6e8eae', weight: 720, motion: 'lean' },
  scout: { voice: 'Moira', color: '#e06ca0', weight: 700, motion: 'drift' },
  steward: { voice: 'Karen', color: '#c084fc', weight: 780, motion: 'stamp' },
  eggbot: { voice: 'Tessa', color: '#5ec8d8', weight: 740, motion: 'flicker' },
  gpt: { voice: 'Dot', color: '#3dbe86', weight: 690, motion: 'small', size: 'small' },
};

function statusOf(agent) {
  if (agent?.live === true) return 'online';
  const presence = agent?.presence;
  if (typeof presence === 'string') return presence;
  return presence?.status || '';
}

export function presenceFor(agent) {
  const known = SEAT_PRESENCE[agent?.id];
  if (!known) return null;
  return { ...known, active: statusOf(agent) === 'online' };
}

export function markSeat(node, agent) {
  if (!node?.setAttribute) return null;
  const presence = presenceFor(agent);
  if (!presence) {
    node.removeAttribute('data-voice');
    node.removeAttribute('data-motion');
    node.removeAttribute('data-active');
    node.removeAttribute('data-size');
    return null;
  }
  node.setAttribute('data-voice', presence.voice);
  node.setAttribute('data-motion', presence.motion);
  if (presence.size) node.setAttribute('data-size', presence.size);
  else node.removeAttribute('data-size');
  node.style?.setProperty?.('--agent', presence.color);
  const mini = node.querySelector?.('.mini');
  if (mini?.style?.setProperty) mini.style.setProperty('background', presence.color);
  if (presence.active) {
    node.setAttribute('data-active', 'true');
    node.style?.setProperty?.('--seat-weight', String(presence.weight));
  } else {
    node.removeAttribute('data-active');
    node.style?.removeProperty?.('--seat-weight');
  }
  return presence;
}
