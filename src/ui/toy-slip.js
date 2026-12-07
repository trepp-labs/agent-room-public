// The slip on the table. The lines are the seat, the toy, the object, the receipt, and the stop.
// The receipt is touched, left, or refused, written when the move ends.
// A slip that already stopped without one still shows its own lines.
// The sent move is the one sentence under those lines. It names no one.
// Leaving one posts that record and sets a line above the slip. The line names the seat and fades.
// It does not enter the slip. It does not wake a seat.

import { placeFadeBanner, seatStopped } from './fade-banner.js';

const KINDS = new Set(['lease', 'card', 'inbox']);

function find(root, id) {
  return root.getElementById?.(id) ?? root.querySelector?.(`#${id}`) ?? null;
}

function option(value, label) {
  const node = document.createElement('option');
  node.value = value;
  node.textContent = label;
  return node;
}

function fillSelect(select, items, placeholder) {
  const current = select.value;
  select.replaceChildren();
  if (!items.length) {
    const empty = option('', placeholder);
    empty.disabled = true;
    select.append(empty);
    select.value = '';
    select.disabled = true;
    return;
  }
  select.disabled = false;
  for (const item of items) select.append(option(item.value, item.label));
  select.value = items.some((item) => item.value === current) ? current : items[0].value;
}

function receiptWord(receipt) {
  switch (receipt) {
    case 'touched':
    case 'left':
    case 'refused':
      return receipt;
    default:
      return '';
  }
}

function slipLines(slip) {
  const row = document.createElement('li');
  row.setAttribute('data-seat', slip.seat);
  row.setAttribute('data-stopped', 'true');
  const lines = [
    ['seat', slip.name],
    ['toy', slip.toy],
    ['object', slip.object.label],
  ];
  const receipt = receiptWord(slip.receipt);
  if (receipt) lines.push(['receipt', receipt]);
  lines.push(['stop', 'Stopped.']);
  for (const [part, text] of lines) {
    const line = document.createElement('p');
    line.setAttribute('data-slip', part);
    line.textContent = text;
    row.append(line);
  }
  if (typeof slip.text === 'string' && slip.text) {
    const move = document.createElement('p');
    move.setAttribute('data-move', 'sent');
    move.textContent = slip.text;
    row.append(move);
  }
  return row;
}

export function paintToySlip(root, view) {
  const paper = find(root, 'toy-slip');
  const list = find(root, 'toy-slip-lines');
  const seat = find(root, 'toy-slip-seat');
  const object = find(root, 'toy-slip-object');
  const button = find(root, 'toy-slip-leave');
  const slips = Array.isArray(view?.slips) ? view.slips : [];
  const taken = new Set(slips.map((slip) => `${slip.object.kind}\n${slip.object.id}`));
  if (paper) paper.hidden = slips.length === 0;
  if (list) list.replaceChildren(...slips.map(slipLines));
  if (seat) {
    const seats = Array.isArray(view?.seats) ? view.seats : [];
    fillSelect(seat, seats.map((item) => ({
      value: item.id,
      label: `${item.name}, ${item.toy}`,
    })), 'No seat');
  }
  const objects = (Array.isArray(view?.objects) ? view.objects : [])
    .filter((item) => KINDS.has(item.kind) && !taken.has(`${item.kind}\n${item.id}`));
  if (object) {
    fillSelect(object, objects.map((item) => ({
      value: JSON.stringify({ kind: item.kind, id: item.id }),
      label: `${item.kind} · ${item.label}`,
    })), 'Nothing open');
  }
  if (button) button.disabled = !seat?.value || !object?.value;
}

function pickedObject(value) {
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed.id !== 'string' || !KINDS.has(parsed.kind)) return null;
    return { kind: parsed.kind, id: parsed.id };
  } catch {
    return null;
  }
}

function placeStoppedBanner(root, slip, setTimer) {
  const line = slip?.stopped === true ? seatStopped(slip.name) : '';
  const paper = find(root, 'toy-slip');
  if (!line || !paper) return null;
  return placeFadeBanner(paper, line, { kind: 'slip', setTimer });
}

export function startToySlip({ api, root = document, setTimer } = {}) {
  const form = find(root, 'toy-slip-form');
  const seat = find(root, 'toy-slip-seat');
  const object = find(root, 'toy-slip-object');
  const button = find(root, 'toy-slip-leave');
  const status = find(root, 'toy-slip-status');
  if (!form || !seat || !object) return Promise.resolve();
  let busy = false;

  async function load() {
    const view = await api('/api/toy-slip');
    paintToySlip(root, view);
    return view;
  }

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (busy) return;
    const choice = pickedObject(object.value);
    if (!seat.value || !choice) {
      if (status) status.textContent = 'Pick a seat and one open object.';
      return;
    }
    busy = true;
    if (button) button.disabled = true;
    try {
      const left = await api('/api/toy-slip', {
        method: 'POST',
        body: { seat: seat.value, kind: choice.kind, id: choice.id },
      });
      await load();
      placeStoppedBanner(root, left?.slip, setTimer);
      if (status) status.textContent = '';
    } catch (err) {
      if (status) status.textContent = err.message;
      if (button) button.disabled = false;
    } finally {
      busy = false;
    }
  };

  return load().catch((err) => {
    if (status) status.textContent = err.message;
  });
}
