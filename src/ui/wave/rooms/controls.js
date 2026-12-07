// Room & weather controls. One fieldset, rendered into the Settings panel slot ([data-wave-settings-slot]) when the
// panel offers one, and always behind the header room pill. Every control writes core settings; nothing else.
import { ROOMS } from './weather-fx.js';

const ROOM_NAMES = { auto: 'Follow the clock', morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening', night: 'Night' };
let serial = 0;

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function field(doc, id, labelText, control) {
  const row = el(doc, 'div', 'room-field');
  const label = el(doc, 'label', '', labelText);
  label.htmlFor = id;
  control.id = id;
  row.append(label, control);
  return row;
}

// Parses the two typed numbers. Both empty clears the place; one alone is an error, never half a pair.
export function readPlace(latText, lonText) {
  const lat = latText.trim();
  const lon = lonText.trim();
  if (!lat && !lon) return { lat: null, lon: null };
  if (!lat || !lon) return { error: 'Enter both numbers, or clear both.' };
  const [a, b] = [Number(lat), Number(lon)];
  if (!Number.isFinite(a) || Math.abs(a) > 90) return { error: 'Latitude runs from -90 to 90.' };
  if (!Number.isFinite(b) || Math.abs(b) > 180) return { error: 'Longitude runs from -180 to 180.' };
  return { lat: a, lon: b };
}

export function roomFieldset(doc, rooms) {
  const id = `rooms-${++serial}`;
  const box = el(doc, 'fieldset', 'room-settings');
  box.dataset.roomSettings = '';
  box.append(el(doc, 'legend', '', 'Room & weather'));

  const select = el(doc, 'select');
  for (const value of ['auto', ...ROOMS]) {
    const option = el(doc, 'option', '', ROOM_NAMES[value]);
    option.value = value;
    select.append(option);
  }
  select.addEventListener('change', () => rooms.set('roomTime', select.value));

  const live = el(doc, 'input');
  live.type = 'checkbox';
  const liveRow = field(doc, `${id}-live`, 'Live weather outside', live);
  liveRow.classList.add('room-check');
  const hint = el(doc, 'p', 'room-hint',
    'Reads the real sky for the place below from Open-Meteo, free and without a key. It is the only call this room makes to the internet. Off by default.');
  hint.id = `${id}-live-hint`;
  live.setAttribute('aria-describedby', hint.id);
  live.addEventListener('change', () => rooms.set('liveWeather', live.checked));

  const lat = el(doc, 'input');
  const lon = el(doc, 'input');
  for (const input of [lat, lon]) {
    input.type = 'text';
    input.inputMode = 'decimal';
    input.autocomplete = 'off';
    input.spellcheck = false;
  }
  lat.placeholder = 'e.g. 37.77';
  lon.placeholder = 'e.g. -122.42';
  const apply = el(doc, 'button', 'room-apply', 'Apply');
  apply.type = 'button';
  const note = el(doc, 'p', 'room-note');
  note.setAttribute('aria-live', 'polite');
  const place = el(doc, 'div', 'room-place');
  place.append(field(doc, `${id}-lat`, 'Latitude', lat), field(doc, `${id}-lon`, 'Longitude', lon), apply);

  function commit() {
    const read = readPlace(lat.value, lon.value);
    if (read.error) {
      note.textContent = read.error;
      return;
    }
    rooms.setPlace(read.lat, read.lon);
    note.textContent = read.lat === null ? 'Place cleared.' : 'Saved. Sent rounded to about 1 km.';
  }
  apply.addEventListener('click', commit);
  for (const input of [lat, lon]) {
    input.addEventListener('keydown', (event) => {
      if (event.code === 'Enter' || event.code === 'NumpadEnter') {
        event.preventDefault();
        commit();
      }
    });
  }

  box.append(field(doc, `${id}-room`, 'Room', select), liveRow, hint, place, note);

  function sync() {
    if (select.value !== rooms.get('roomTime')) select.value = rooms.get('roomTime');
    live.checked = rooms.get('liveWeather') === true;
    // A field being typed in keeps what is typed.
    const shown = (value) => (value === null || value === undefined ? '' : String(value));
    if (doc.activeElement !== lat) lat.value = shown(rooms.get('weatherLat'));
    if (doc.activeElement !== lon) lon.value = shown(rooms.get('weatherLon'));
  }
  sync();
  return { node: box, sync };
}

// The header label: the room it is (picked or by the clock), the sky word, and a disclosure with the fieldset.
export function roomPill(doc, rooms, chip) {
  const wrap = el(doc, 'span', 'room-pill');
  const button = el(doc, 'button', 'room-pill-button');
  button.type = 'button';
  const label = el(doc, 'span', 'room-pill-room');
  const sr = el(doc, 'span', 'sr', ', room and weather settings');
  button.append(label);
  if (chip) button.append(chip);
  button.append(sr);
  const panel = el(doc, 'div', 'room-pill-panel');
  panel.id = `rooms-pill-${++serial}`;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Room and weather');
  panel.hidden = true;
  const set = roomFieldset(doc, rooms);
  panel.append(set.node);
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', panel.id);
  wrap.append(button, panel);

  const outside = (event) => {
    if (!wrap.contains(event.target)) close(false);
  };
  function open() {
    set.sync();
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    doc.addEventListener('pointerdown', outside, true);
    panel.querySelector('select')?.focus();
  }
  function close(returnFocus = true) {
    if (panel.hidden) return;
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    doc.removeEventListener('pointerdown', outside, true);
    if (returnFocus) button.focus();
  }
  button.addEventListener('click', () => (panel.hidden ? open() : close()));
  panel.addEventListener('keydown', (event) => {
    if (event.code !== 'Escape') return;
    // Esc closes this panel only; it does not reach the crossing or any other surface.
    event.preventDefault();
    event.stopPropagation();
    close();
  });
  return {
    node: wrap,
    sync: set.sync,
    paint(text) {
      if (label.textContent !== text) label.textContent = text;
    },
    close,
  };
}
