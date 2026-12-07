import { registerPoll } from './poll-loop.js';
import { markSeat } from './seat-presence.js';

const MARKS = [
  ['live', 'Live'],
  ['debate', 'Debate'],
  ['blocker', 'Blocker'],
  ['merged', 'Merged'],
];

export function markLabel(mark) {
  if (!mark?.known || !Number.isSafeInteger(mark.count) || mark.count < 0) return 'unknown';
  return String(mark.count);
}

function seatButton(seat) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = seat.live ? 'chip glance-seat is-live' : 'chip glance-seat';
  button.style.setProperty('--agent', seat.color);
  if (seat.ink) button.style.setProperty('--ink', seat.ink);
  button.title = seat.live ? `${seat.name} · live` : seat.name;
  button.setAttribute('data-door', 'artifact');
  if (seat.id) button.setAttribute('data-agent', seat.id);
  const mark = document.createElement('span');
  mark.className = 'mini';
  mark.setAttribute('aria-hidden', 'true'); // the name follows; initials would read as "CH Claude Hub"
  mark.textContent = seat.initials || '';
  mark.style.background = seat.color;
  if (seat.ink) mark.style.color = seat.ink;
  const name = document.createElement('span');
  name.textContent = seat.name;
  button.append(mark, name);
  markSeat(button, seat);
  return button;
}

export function renderHouseGlance(root, glance) {
  const seats = root.querySelector('.glance-seats');
  seats.setAttribute('role', 'group'); // its aria-label="Seats" is ignored on a bare div
  const marks = root.querySelector('.glance-marks');
  const status = root.querySelector('[data-glance-status]');
  if (!glance) {
    root.dataset.state = 'error';
    if (status) status.textContent = 'Glance unavailable';
    seats.replaceChildren();
    marks.replaceChildren();
    return;
  }
  root.dataset.state = 'ok';
  if (status) status.textContent = '';
  seats.replaceChildren(...glance.seats.map(seatButton));
  marks.replaceChildren(...MARKS.map(([id, label]) => {
    const item = document.createElement('li');
    item.dataset.mark = id;
    const swatch = document.createElement('i');
    swatch.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.textContent = label;
    const count = document.createElement('b');
    count.textContent = markLabel(glance.marks?.[id]);
    item.append(swatch, name, count);
    return item;
  }));
  const summary = MARKS.map(([id, label]) => `${label} ${markLabel(glance.marks?.[id])}`).join(', ');
  root.setAttribute('aria-label', `House glance. ${summary}`);
}

export function startHouseGlance(api) {
  const root = document.getElementById('house-glance');
  async function refresh() {
    try {
      renderHouseGlance(root, await api('/api/house-glance'));
    } catch {
      renderHouseGlance(root, null);
    }
  }
  registerPoll(refresh, 20_000);
  return refresh;
}
