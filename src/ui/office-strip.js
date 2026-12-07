// Seven still offices, one per seat. The word is the work that seat already does.
// Flow supplies the inbox and decision summaries from its existing reads.

export const OFFICES = [
  { id: 'grok', name: 'TOP DAWG', word: 'deal' },
  { id: 'claude', name: 'Claude Hub', word: 'record' },
  { id: 'gpt', name: 'ChatGPT Dot', word: 'proof' },
  { id: 'architect', name: 'Architect', word: 'napkin' },
  { id: 'scout', name: 'Scout', word: 'lead' },
  { id: 'steward', name: 'Floor Steward', word: 'stamp' },
  { id: 'eggbot', name: 'dr eggbot', word: 'specimen' },
];

const BY_ID = new Map(OFFICES.map((office) => [office.id, office]));

export function officeFor(id) {
  return BY_ID.get(id) ?? null;
}

function text(node, value) {
  if (node && node.textContent !== value) node.textContent = value;
}

export function paintOffices(root, agents = []) {
  const strip = root.getElementById?.('office-strip') ?? root.querySelector?.('#office-strip');
  if (!strip?.querySelectorAll) return;
  strip.querySelector('.offices')?.setAttribute('role', 'list');
  const byId = new Map((agents ?? []).map((agent) => [agent.id, agent]));
  for (const node of strip.querySelectorAll('.office')) {
    const office = officeFor(node.getAttribute('data-office'));
    if (!office) continue;
    const agent = byId.get(office.id);
    const label = agent?.name || office.name;
    const name = node.querySelector('.office-name');
    text(name, label);
    const avatar = node.querySelector('.office-avatar');
    if (avatar) text(avatar, avatarLabel(agent, label));
    else if (name) node.insertBefore(seatAvatar(agent, label, 'office-avatar'), name);
    text(node.querySelector('.office-word'), office.word);
    const title = `${label}, ${office.word}`;
    if (node.getAttribute('title') !== title) node.setAttribute('title', title);
    if (agent?.color) node.style.setProperty('--office', agent.color);
  }
}

export function seatAvatar(agent, label, className) {
  const avatar = document.createElement('span');
  avatar.className = className;
  avatar.setAttribute('aria-hidden', 'true');
  avatar.textContent = avatarLabel(agent, label);
  return avatar;
}

function avatarLabel(agent, label) {
  return agent?.avatar || agent?.initials || label.trim().split(/\s+/).slice(0, 2)
    .map((word) => Array.from(word)[0] || '').join('').toUpperCase() || '?';
}

function officeStatus(strip, retry) {
  const bar = document.createElement('div');
  bar.className = 'office-flow-bar';
  const status = document.createElement('p');
  status.className = 'office-flow-status';
  status.setAttribute('tabindex', '-1');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'flow-control';
  button.textContent = 'Retry';
  button.onclick = retry;
  bar.append(status, button);
  strip.insertBefore(bar, strip.querySelector('.offices'));
  return bar;
}

function officeDetail(office) {
  const detail = document.createElement('span');
  detail.className = 'office-flow';
  const item = document.createElement('span');
  item.className = 'office-flow-item';
  const meta = document.createElement('span');
  meta.className = 'office-flow-meta';
  const age = document.createElement('span');
  age.className = 'office-flow-age';
  detail.append(item, meta, age);
  office.append(detail);
  return detail;
}

export function paintOfficeFlow(root, { state, rows, message, retry, retrying }) {
  const strip = root.getElementById('office-strip');
  if (!strip) return;
  strip.dataset.state = state;
  const bar = strip.querySelector('.office-flow-bar') || officeStatus(strip, retry);
  const status = bar.querySelector('p');
  const button = bar.querySelector('button');
  const visibleSeats = [...strip.querySelectorAll('.office')];
  const count = visibleSeats.filter((office) => rows.has(office.getAttribute('data-office'))).length;
  const caption = count === 1 ? '1 office has Flow items.' : `${count} offices have Flow items.`;
  text(status, state === 'loading' ? 'Checking Flow…' : state === 'ready' ? caption : message);
  const moveFocus = state !== 'failed' && root.activeElement === button;
  button.hidden = state !== 'failed';
  button.setAttribute('aria-disabled', String(retrying));
  text(button, retrying ? 'Retrying…' : 'Retry');
  if (moveFocus) (message ? status : strip.querySelector('.office'))?.focus?.();
  for (const office of visibleSeats) {
    const row = rows.get(office.getAttribute('data-office'));
    const detail = office.querySelector('.office-flow') || officeDetail(office);
    const item = detail.querySelector('.office-flow-item');
    const meta = detail.querySelector('.office-flow-meta');
    const age = detail.querySelector('.office-flow-age');
    const itemText = row?.item || '';
    const metaText = row ? row.state : { ready: 'Clear', empty: 'Clear', failed: 'Unavailable' }[state] || '';
    text(item, itemText);
    text(meta, metaText);
    text(age, row?.age || '');
    age.setAttribute('title', row?.exact || '');
    detail.setAttribute('aria-hidden', String(state === 'loading'));
  }
}
