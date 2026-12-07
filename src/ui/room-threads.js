export const ROOM_ORDER = ['daily', 'build', 'debate', 'dot-architect'];

export function unreadLabel(count) {
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  return `${n} unread`;
}

export function renderRoomNav(nav, threads, { currentId = null, query = '', onOpen, bind } = {}) {
  const needle = query.trim().toLowerCase();
  const rows = ROOM_ORDER
    .map((room) => (threads ?? []).find((thread) => thread.room === room))
    .filter((thread) => thread && (!needle || `${thread.title} ${thread.room}`.toLowerCase().includes(needle)));
  nav.replaceChildren(...rows.map((thread) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'row';
    button.dataset.key = `room:${thread.room}`;
    button.setAttribute('data-door', 'circle');
    button.setAttribute('aria-current', String(currentId === thread.id));
    const name = document.createElement('strong');
    name.textContent = thread.title;
    const badge = document.createElement('span');
    badge.className = 'unread';
    badge.textContent = unreadLabel(thread.unread);
    const meta = document.createElement('small');
    meta.textContent = thread.room === 'dot-architect' ? 'Dot and Architect · mention only' : 'Mention only';
    button.append(name, badge, meta);
    button.onclick = () => onOpen?.(thread.id);
    bind?.(button, thread.id);
    return button;
  }));
}
