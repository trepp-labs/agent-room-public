// An open lease lies on the table. Closing the claim takes it off.
// The folder path is a label. Nothing here opens that folder or runs a timer.

function find(root, id) {
  return root.getElementById?.(id) ?? root.querySelector?.(`#${id}`) ?? null;
}

function isOpenLease(task) {
  return task?.status === 'claimed'
    && Boolean(task.claim)
    && task.handoff?.status === 'running'
    && task.handoff?.label === 'Running';
}

function line(part, text) {
  const node = document.createElement('p');
  node.setAttribute('data-lease-part', part);
  node.textContent = text;
  return node;
}

function paper(task) {
  const article = document.createElement('article');
  article.className = 'table-lease';
  article.setAttribute('data-house-object', 'lease');
  article.setAttribute('data-lease', task.id);
  article.setAttribute('data-handoff', task.handoff.status);
  const title = document.createElement('h3');
  title.id = `table-lease-title-${task.id}`;
  title.textContent = task.title;
  article.setAttribute('aria-labelledby', title.id);
  const kicker = document.createElement('p');
  kicker.className = 'kicker';
  kicker.textContent = 'Lease';
  const status = document.createElement('p');
  status.className = 'handoff';
  status.setAttribute('data-handoff', task.handoff.status);
  status.textContent = task.handoff.label;
  article.append(kicker, title, status);
  const who = typeof task.holder === 'string' ? task.holder.trim() : '';
  if (who) article.append(line('holder', who));
  if (typeof task.folder === 'string' && task.folder) article.append(line('folder', task.folder));
  return article;
}

function hide(node, value) {
  node.hidden = value;
  if (value) node.setAttribute('hidden', '');
  else node.removeAttribute('hidden');
}

export function paintTableLeases(root, tasks) {
  const slot = find(root, 'table-leases');
  if (!slot) return;
  const open = (Array.isArray(tasks) ? tasks : []).filter(isOpenLease);
  slot.replaceChildren(...open.map(paper));
  hide(slot, open.length === 0);
}

export function startTableLeases({ api, root = document, events, onTasks } = {}) {
  const status = find(root, 'table-lease-status');
  let generation = 0;

  async function load() {
    const mine = ++generation;
    try {
      const tasks = await api('/api/coordinator/tasks');
      if (mine !== generation) return;
      paintTableLeases(root, tasks);
      if (status) status.textContent = '';
      onTasks?.(tasks);
    } catch (err) {
      if (mine !== generation) return;
      if (status) status.textContent = err?.message || 'Leases unavailable.';
    }
  }

  const source = events ?? new EventSource('/api/coordinator/events');
  source.addEventListener('message', () => { void load(); });
  return load();
}
