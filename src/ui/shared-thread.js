export const QUIET = 'Mention who should answer. The others stay quiet.';
export const NO_WAKE = 'Nothing wakes.';
export const EMPTY = 'The room is quiet until you mention someone.';
export const PLACEHOLDER = 'Mention who should answer…';
export const COMPOSER = 'Enter sends. Shift+Enter starts a new line. A mention pulls that seat. The others stay quiet.';
export const SOLO_PLACEHOLDER = 'Message this agent…';
export const SOLO_COMPOSER = 'Enter sends. Shift+Enter starts a new line.';

export function markSpeaker(article, { name, tell }) {
  article.title = tell ? `${name}. ${tell}` : name;
  article.dataset.speaker = name;
}

export function tellLine(tell, color) {
  const line = document.createElement('p');
  line.className = 'tell';
  line.textContent = tell;
  if (color) line.style.color = color;
  return line;
}

export const NO_CIRCLE = 'No one is in the circle.';

export function seatedList(seats, agentById) {
  if (!seats?.length) {
    const line = document.createElement('p');
    line.className = 'hint';
    line.textContent = NO_CIRCLE;
    return line;
  }
  const list = document.createElement('ul');
  list.className = 'shared-seats';
  list.setAttribute('aria-label', 'Seated');
  for (const id of seats ?? []) {
    const agent = agentById(id);
    const item = document.createElement('li');
    item.textContent = agent?.name ?? id;
    if (agent?.color) item.style.color = agent.color;
    list.append(item);
  }
  return list;
}
