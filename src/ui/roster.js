// The roster shows a seat's side, tell, and fight under its name before anyone is mentioned.

import { markSeat } from './seat-presence.js';
import { seatGlanceLabel } from './seat-glance.js';

export function startRoster(doc) {
  const list = doc.getElementById('agent-list');
  if (!list) return;
  const state = doc.createElement('div');
  state.className = 'roster-loading';
  const status = doc.createElement('span');
  status.setAttribute('role', 'status');
  status.textContent = 'Loading agents…';
  const skeleton = doc.createElement('div');
  skeleton.className = 'roster-skeleton';
  skeleton.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 7; i++) skeleton.append(doc.createElement('div'));
  state.append(status, skeleton);
  list.replaceChildren(state);

  const notice = doc.getElementById('notice');
  // Boot reports a failed Home read through the room notice and emits agent-room:home on success.
  const observer = notice && new MutationObserver(() => {
    if (notice.hidden || !notice.textContent.startsWith('Could not load the room:')) return;
    observer.disconnect();
    state.className = 'roster-error';
    status.textContent = 'Roster unavailable.';
    skeleton.remove();
  });
  if (observer) observer.observe(notice, { attributes: true, childList: true, attributeFilter: ['hidden'] });
  doc.addEventListener('agent-room:home', () => {
    observer?.disconnect();
    state.remove();
  }, { once: true });
}

function castLine(className, value) {
  if (!value) return null;
  const line = document.createElement('span');
  line.className = className;
  line.textContent = value;
  return line;
}

export function rosterButton(agent, meta) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'agent-row';
  if (agent.color) button.style.setProperty('--agent', agent.color);
  if (agent.appearance?.ink) button.style.setProperty('--ink', agent.appearance.ink);

  const mark = document.createElement('span');
  mark.className = 'mini';
  mark.textContent = agent.avatar || agent.initials || '';
  if (agent.color) mark.style.background = agent.color;
  if (agent.appearance?.ink) mark.style.color = agent.appearance.ink;

  const text = document.createElement('span');
  const name = document.createElement('b');
  name.textContent = agent.name;
  text.append(name);
  for (const line of [
    castLine('seat-side', agent.side),
    castLine('tell', agent.tell),
    castLine('seat-fight', agent.fight),
  ]) {
    if (line) text.append(line);
  }
  const small = document.createElement('small');
  small.textContent = meta;
  text.append(small);
  if (agent.kind !== 'guest') text.append(seatGlanceLabel(agent.id));
  button.setAttribute('data-door', 'artifact');
  if (agent.id) button.setAttribute('data-agent', agent.id);
  button.append(mark, text);
  markSeat(button, agent);
  return button;
}
