// The four handoff words, on the open sitting.
// The seat who has the work, the grade, and the effort ride along. Model names do not.

const WORDS = [
  ['queued', 'Queued'],
  ['running', 'Running'],
  ['review', 'Review'],
  ['done', 'Done'],
];

function word(label, status) {
  const chip = document.createElement('span');
  chip.className = 'handoff';
  chip.dataset.handoff = status;
  chip.textContent = label;
  return chip;
}

function detail(task) {
  const who = typeof task.holder === 'string' ? task.holder.trim() : '';
  const parts = [task.title, task.handoff.grade, task.handoff.effort];
  if (who) parts.unshift(who);
  return parts.join(' · ');
}

export function paintHandoff(root, tasks) {
  const shown = (Array.isArray(tasks) ? tasks : []).filter((task) =>
    WORDS.some(([status]) => task?.handoff?.status === status));
  const items = [];
  for (const [status, label] of WORDS) {
    const group = shown.filter((task) => task.handoff.status === status);
    if (!group.length) {
      const item = document.createElement('li');
      item.dataset.handoff = status;
      item.append(word(label, status));
      items.push(item);
      continue;
    }
    for (const task of group) {
      const item = document.createElement('li');
      item.dataset.handoff = status;
      const title = document.createElement('span');
      title.textContent = detail(task);
      item.append(word(label, status), title);
      items.push(item);
    }
  }
  root.replaceChildren(...items);
}
