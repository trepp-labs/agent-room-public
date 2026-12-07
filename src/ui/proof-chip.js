// S3: a "proven: PR #214" / "no proof" chip on each Done row of the sitting handoff list.
// app.js paints the list; this only watches it and adds chips, so app.js stays untouched.

export function chipText(proof) {
  if (!proof?.proven) return 'no proof';
  if (proof.kind === 'commit') return `proven: commit ${String(proof.evidence).slice(0, 7)}`;
  if (proof.kind === 'link') return 'proven: link';
  return `proven: ${proof.evidence}`;
}

function chip(proof) {
  const span = document.createElement('span');
  span.className = 'proof-chip';
  span.dataset.proven = String(Boolean(proof.proven));
  span.textContent = chipText(proof);
  if (proof.proven) span.title = proof.evidence;
  return span;
}

// Done rows come in the same store order as /api/proof, and a row line is "seat · title · grade · effort".
// A row gets a task only when that title is one of the line's parts and no other done task shares it:
// no chip beats a chip on the wrong task when the two reads raced or two titles match.
export function rowProofs(lines, tasks) {
  const seen = new Map();
  for (const task of tasks) seen.set(task.title, (seen.get(task.title) ?? 0) + 1);
  return lines.map((line, i) => {
    const task = tasks[i];
    return task && seen.get(task.title) === 1 && line.split(' · ').includes(task.title) ? task : null;
  });
}

export function paintProofChips(root, tasks) {
  const rows = [...root.querySelectorAll('li[data-handoff="done"]')]
    .filter((row) => row.querySelector('span:not(.handoff)'));
  for (const row of rows) row.querySelector('.proof-chip')?.remove();
  const lines = rows.map((row) => row.querySelector('span:not(.handoff)').textContent);
  rowProofs(lines, tasks).forEach((task, i) => { if (task) rows[i].append(chip(task)); });
}

function watch(root) {
  let generation = 0;
  const paint = async () => {
    const mine = ++generation;
    if (root.hidden || !root.querySelector('li[data-handoff="done"] span:not(.handoff)')) return;
    try {
      const response = await fetch('/api/proof', { headers: { accept: 'application/json' } });
      if (!response.ok || mine !== generation) return;
      const { tasks } = await response.json();
      if (mine === generation) paintProofChips(root, Array.isArray(tasks) ? tasks : []);
    } catch {
      // No chip beats a wrong chip; the next repaint tries again.
    }
  };
  // childList on the list itself only: the chips land inside rows, so they never retrigger this.
  new MutationObserver(paint).observe(root, { childList: true });
  void paint();
}

const root = typeof document === 'undefined' ? null : document.getElementById('sitting-handoff');
if (root) watch(root);
