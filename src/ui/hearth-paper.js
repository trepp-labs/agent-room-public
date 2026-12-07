// The paper on the hearth. Three lines and a stop: the idea, the outcome or the split, and the word stopped.
// A fight that already ended is written here. A third pass has nowhere to go.
// Nothing here names a seat, wakes one, calls a model, or starts a timer. The house stays where it is.

import { api as roomApi } from './app-core.js';

let paperWrites = 0;

// A house read that started before a line was written must not paint over that line.
export function paperStamp() {
  return paperWrites;
}

function find(root, id) {
  return root.getElementById?.(id) ?? root.querySelector?.(`#${id}`) ?? null;
}

function hide(node, value) {
  if (!node) return;
  node.hidden = value;
  if (value) node.setAttribute('hidden', '');
  else node.removeAttribute('hidden');
}

// The three lines stay on the hearth. Writing one does not speak and does not fetch by itself.
export function paintHearthPaper(paper, root = globalThis.document) {
  const idea = find(root, 'hearth-idea');
  if (!idea) return;
  const view = paper ?? { idea: '', outcome: '', split: '', stopped: false, word: 'stopped', passes: 0 };
  idea.textContent = view.idea ?? '';
  // An empty line would only repeat the field's label ("Idea" twice): show each line once it has words.
  hide(find(root, 'hearth-idea-line'), !idea.textContent);
  const second = find(root, 'hearth-second');
  const secondLabel = find(root, 'hearth-second-label');
  const split = view.split ?? '';
  if (second) second.textContent = split || view.outcome || '';
  if (secondLabel) secondLabel.textContent = split ? 'Split' : 'Outcome';
  hide(find(root, 'hearth-second-line'), !(split || view.outcome));
  const word = find(root, 'hearth-stopped-line');
  if (word) {
    word.textContent = view.word || 'stopped';
    word.setAttribute('data-stopped', view.stopped ? 'true' : 'false');
  }
  const passes = view.passes ?? 0;
  const stopped = view.stopped === true;
  hide(find(root, 'hearth-paper-form'), stopped);
  hide(find(root, 'hearth-text-field'), stopped || passes >= 2);
  hide(find(root, 'hearth-pass-field'), stopped || passes !== 1);
  hide(find(root, 'hearth-pass'), stopped || passes !== 1);
  hide(find(root, 'hearth-write'), stopped || passes >= 2);
  hide(find(root, 'hearth-stop'), stopped);
  const label = find(root, 'hearth-text-label');
  // On the second pass the select carries "Outcome or split"; the text field is just the line, so the words are said once.
  if (label) label.textContent = passes === 0 ? 'Idea' : 'Line';
}

// Binds the paper that is already on the hearth. A second start does nothing.
// read is for the first look. A house read that paints the same lines can pass read: false.
export function startHearthPaper({ api = roomApi, root = globalThis.document, read = true } = {}) {
  const form = find(root, 'hearth-paper-form');
  if (!form || form.dataset.bound === '1') return;
  form.dataset.bound = '1';
  const paperText = find(root, 'hearth-text');
  const paperPass = find(root, 'hearth-pass');
  const paperStop = find(root, 'hearth-stop');
  const paperStatus = find(root, 'hearth-paper-status');
  let busy = false;
  let writes = 0;

  async function postPaper(body) {
    if (busy) return;
    busy = true;
    writes += 1;
    paperWrites += 1;
    if (paperStop) paperStop.disabled = true;
    if (paperText) paperText.disabled = true;
    try {
      const house = await api('/api/house/paper', { method: 'POST', body });
      paintHearthPaper(house.paper, root);
      if (paperText) paperText.value = '';
      if (paperStatus) paperStatus.textContent = '';
    } catch (err) {
      if (paperStatus) paperStatus.textContent = err.message;
    } finally {
      busy = false;
      if (paperStop) paperStop.disabled = false;
      if (paperText) paperText.disabled = false;
    }
  }

  form.onsubmit = (event) => {
    event?.preventDefault?.();
    const pass = paperPass && !paperPass.hidden ? paperPass.value : 'idea';
    postPaper({ pass, text: paperText?.value ?? '' });
    return false;
  };
  if (paperStop) paperStop.onclick = () => postPaper({ stop: true });

  if (!read) return;
  const seen = writes;
  api('/api/house').then((house) => {
    if (seen !== writes) return;
    paintHearthPaper(house?.paper, root);
  }).catch(() => {});
}

const page = globalThis.document;
if (page?.getElementById?.('hearth-paper-form')) {
  // House Hours paints the paper from its startup read when its controls are present.
  const hasHouseHours = ['house-note-form', 'open-the-house', 'last-light'].every((id) => find(page, id));
  startHearthPaper({ root: page, read: !hasHouseHours });
}
