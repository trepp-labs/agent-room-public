import { paintHearthPaper, paperStamp, startHearthPaper } from './hearth-paper.js';
import { paintHouseWeather } from './house-weather.js';
import { postHouseLine, speakHouseLine } from './house-voice.js';

export { paintHearthPaper };

// House Hours. One module for the Pacific clock and the table note.
// The clock lights a room. It does not fetch, and it does not move the brief or the note.
// The first look lays the brief for the hour. Open the house and Last light move those papers and keep them there.
// A house read that was already in flight must not put them back. The note editor is the labeled field.

export const HOUSE_TZ = 'America/Los_Angeles';

const PHASE_LABEL = {
  night: 'Night',
  morning: 'Morning',
  afternoon: 'Afternoon',
  'last-light': 'Last light',
};

const LIT = {
  morning: 'table',
  afternoon: 'table',
  'last-light': 'night-desk',
  night: 'night-desk',
};

const PLACES = new Set(['table', 'night-desk']);

// Building a formatter costs far more than using one; each page paint reads the clock several times.
let partsFormat;
let labelFormat;

function parts(now) {
  partsFormat ??= new Intl.DateTimeFormat('en-US', {
    timeZone: HOUSE_TZ,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  });
  const list = partsFormat.formatToParts(now);
  const bag = {};
  for (const part of list) if (part.type !== 'literal') bag[part.type] = part.value;
  let hour = Number(bag.hour);
  if (hour === 24) hour = 0;
  return { hour, minute: Number(bag.minute) };
}

export function pacificClock(now = new Date()) {
  const { hour, minute } = parts(now);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) throw new Error('Pacific clock unavailable');
  return { hour, minute, tz: HOUSE_TZ };
}

export function phaseOf(hour, minute = 0) {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error(`bad hour ${hour}`);
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) throw new Error(`bad minute ${minute}`);
  const clock = hour + minute / 60;
  if (clock >= 18 || clock < 7) return 'night';
  if (clock < 12) return 'morning';
  if (clock < 17) return 'afternoon';
  return 'last-light';
}

export function phaseLabel(phase) {
  const label = PHASE_LABEL[phase];
  if (!label) throw new Error(`unknown house phase ${phase}`);
  return label;
}

export function litRoom(phase) {
  const room = LIT[phase];
  if (!room) throw new Error(`unknown house phase ${phase}`);
  return room;
}

export function clockLabel(now = new Date()) {
  labelFormat ??= new Intl.DateTimeFormat('en-US', {
    timeZone: HOUSE_TZ,
    hour: 'numeric',
    minute: '2-digit',
  });
  return labelFormat.format(now);
}

function find(root, id) {
  return root.getElementById?.(id) ?? root.querySelector?.(`#${id}`) ?? null;
}

// The spoken line stays in the house. The thread log is only the fallback the tests build.
function houseTranscript(root) {
  return find(root, 'house-transcript') ?? find(root, 'log');
}

function emptyNote(place) {
  switch (place) {
    case 'night-desk':
      return 'Nothing on the night desk.';
    case 'table':
      return 'Nothing on the table.';
    default:
      return 'Nothing on the table.';
  }
}

function placeCaption(place, object) {
  switch (place) {
    case 'table':
      return object === 'brief' ? 'The brief is on the table.' : 'On the table';
    case 'night-desk':
      return object === 'brief' ? 'The brief is on the night desk.' : 'On the night desk';
    default:
      return object === 'brief' ? 'The brief stays where it is.' : 'On the table';
  }
}

const PAPER_SLOT = {
  table: 'table-papers',
  'night-desk': 'night-desk-papers',
};

function paperSlot(root, place) {
  if (!PLACES.has(place) || !root.querySelectorAll) return null;
  const papers = root.querySelector?.(`#${PAPER_SLOT[place]}`);
  if (papers) return papers;
  const bodies = [...root.querySelectorAll('[data-room-body]')];
  const body = bodies.find((node) => node.getAttribute('data-room-body') === place);
  if (body) return body;
  const rooms = [...root.querySelectorAll('[data-room]')];
  return rooms.find((node) => node.getAttribute('data-room') === place) ?? null;
}

function movePaper(element, place, root) {
  const slot = paperSlot(root, place);
  if (slot && element.parentNode !== slot) slot.append(element);
}

function isHouseState(value) {
  return Boolean(value)
    && typeof value === 'object'
    && (Object.hasOwn(value, 'brief') || Object.hasOwn(value, 'note'))
    && typeof value.querySelector !== 'function';
}

function paintClock(root, now) {
  const clock = pacificClock(now);
  const phase = phaseOf(clock.hour, clock.minute);
  const lit = litRoom(phase);
  root.dataset.phase = phase;
  const time = root.querySelector('#house-clock');
  if (time) {
    const label = clockLabel(now);
    if (time.textContent !== label) time.textContent = label;
    const stamp = `${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`;
    if (time.dateTime !== stamp) time.dateTime = stamp;
  }
  const phaseEl = root.querySelector('#house-phase');
  const label = phaseLabel(phase);
  if (phaseEl && phaseEl.textContent !== label) phaseEl.textContent = label;
  for (const room of root.querySelectorAll('[data-room]')) {
    const name = room.dataset.room;
    const on = name === lit && name !== 'porch';
    const litValue = on ? 'true' : 'false';
    if (room.dataset.lit !== litValue) room.dataset.lit = litValue;
    if (name === 'porch') room.dataset.dim = 'true';
    const mark = room.querySelector('.house-lit');
    if (mark) mark.hidden = !on;
  }
  const lamp = root.querySelector('#night-desk-lamp');
  if (lamp) {
    const text = lit === 'night-desk' ? 'Lamp on' : 'Lamp out';
    if (lamp.textContent !== text) lamp.textContent = text;
  }
  const phaseButton = phase === 'morning' || phase === 'afternoon' ? 'open-the-house' : 'last-light';
  for (const id of ['open-the-house', 'last-light']) {
    const button = root.querySelector(`#${id}`);
    if (!button?.classList) continue;
    const on = id === phaseButton;
    button.classList.toggle('go', on);
    button.classList.toggle('ghost', !on);
  }
  return { ...clock, phase, lit };
}

function paintPapers(house, root, { noteFromServer = false } = {}) {
  const input = find(root, 'house-note');
  const line = find(root, 'house-note-line');
  const notePlace = find(root, 'house-note-place');
  const briefPlace = find(root, 'house-brief-place');
  const brief = root.querySelector?.('morning-brief') ?? null;
  const active = root.activeElement ?? globalThis.document?.activeElement;
  if (input && (noteFromServer || active !== input)) input.value = house.note?.value ?? '';
  if (line && house.note) {
    const value = house.note.value ?? '';
    const place = house.note.place || 'table';
    line.textContent = value || emptyNote(place);
    line.classList.toggle('is-empty', !value);
    line.setAttribute('data-label', house.note.label || 'table');
    line.setAttribute('data-place', place);
    movePaper(line, place, root);
  }
  if (notePlace) notePlace.textContent = placeCaption(house.note?.place, 'note');
  if (brief) {
    if (house.brief?.place) {
      brief.setAttribute('data-place', house.brief.place);
      brief.setAttribute('data-house-object', 'brief');
      movePaper(brief, house.brief.place, root);
    } else {
      brief.removeAttribute('data-place');
    }
  }
  if (briefPlace) briefPlace.textContent = placeCaption(house.brief?.place, 'brief');
}

// Clock paint is paintHouse(root, date). Paper paint is paintHouse(houseState, root).
export function paintHouse(first, second, third) {
  if (isHouseState(first)) return paintPapers(first, second ?? globalThis.document, third ?? {});
  return paintClock(first, second instanceof Date ? second : new Date());
}

export function startHouseClock(doc = globalThis.document, {
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = () => new Date(),
} = {}) {
  const root = doc.getElementById('house');
  if (!root || root.dataset.bound === '1') return;
  root.dataset.bound = '1';
  const stopSubmit = (event) => event.preventDefault();
  doc.getElementById('house-note')?.addEventListener?.('submit', stopSubmit);
  doc.getElementById('house-note-form')?.addEventListener?.('submit', stopSubmit);
  let timer;
  const arm = () => {
    clearTimer(timer);
    timer = undefined;
    paintClock(root, now());
    if (doc.visibilityState === 'hidden') return;
    const wait = 60_000 - (Date.now() % 60_000) + 25;
    timer = setTimer(arm, wait);
  };
  doc.addEventListener('visibilitychange', arm);
  doc.defaultView?.addEventListener('pagehide', () => {
    clearTimer(timer);
    timer = undefined;
  });
  arm();
}

export function startHouseHours({ api, speak, prepareVoice, root = document } = {}) {
  const form = find(root, 'house-note-form');
  const input = find(root, 'house-note');
  const submit = form?.querySelector?.('button[type="submit"]');
  const open = find(root, 'open-the-house');
  const last = find(root, 'last-light');
  const status = find(root, 'house-status');
  if (!form || !open || !last) return Promise.resolve();
  let busy = false;
  let noteReady = false;
  // presses counts rituals that have landed. A house read from before the press must not paint over it.
  let presses = 0;
  let heldRead = null;
  let openedAt = 0;

  function lock(value) {
    busy = value;
    open.disabled = value;
    last.disabled = value;
  }

  function setNoteReady(ready) {
    noteReady = ready;
    if (input) input.disabled = !ready;
    if (submit) submit.disabled = !ready;
  }

  setNoteReady(false);

  function paintRead(house, paperAt = paperStamp()) {
    if (presses !== 0) return;
    paintPapers(house, root, { noteFromServer: true });
    setNoteReady(true);
    if (paperAt === paperStamp()) paintHearthPaper(house.paper, root);
    paintHouseWeather(root, house.weather);
  }

  // The paper module binds the form. This read still paints the lines the house already holds.
  startHearthPaper({ api, root, read: false });

  async function save(event) {
    event.preventDefault();
    if (busy || !noteReady) return;
    const seen = presses;
    const paperAt = paperStamp();
    lock(true);
    setNoteReady(false);
    try {
      const house = await api('/api/house/note', { method: 'PUT', body: { value: input?.value ?? '' } });
      if (seen === presses) {
        paintPapers(house, root, { noteFromServer: true });
        if (paperAt === paperStamp()) paintHearthPaper(house.paper, root);
        if (status) status.textContent = '';
      }
    } catch (err) {
      if (seen === presses && status) status.textContent = err.message;
    } finally {
      setNoteReady(true);
      lock(false);
    }
  }

  function press(path) {
    const ready = prepareVoice?.() ?? null;
    return run(path, ready);
  }

  async function run(path, ready) {
    if (busy) return;
    const paperAt = paperStamp();
    lock(true);
    try {
      const house = await api(path, { method: 'POST', body: {} });
      presses += 1;
      const landed = presses;
      heldRead = null;
      paintPapers(house, root);
      setNoteReady(true);
      if (paperAt === paperStamp()) paintHearthPaper(house.paper, root);
      if (path === '/api/house/open') paintHouseWeather(root, house.weather);
      // The line is on the page before any speech. A missing voice leaves it there, and the papers have already moved.
      if (status) status.textContent = house.speech ?? '';
      lock(false);
      if (ready) await ready.catch(() => {});
      if (landed !== presses) return;
      const line = house.speech;
      postHouseLine(line, houseTranscript(root));
      try {
        await speakHouseLine(line, { speak, voice: house.voice });
      } catch (err) {
        if (landed === presses && status) status.textContent = `${line ?? ''} ${err.message}`.trim();
      }
    } catch (err) {
      if (status) status.textContent = err.message;
      lock(false);
      // The press did not land. A read that arrived during it still has the brief's place.
      if (presses === 0 && heldRead) paintRead(heldRead, openedAt);
    }
  }

  form.onsubmit = save;
  open.onclick = () => press('/api/house/open');
  last.onclick = () => press('/api/house/last-light');
  openedAt = paperStamp();
  return api('/api/house').then((house) => {
    if (presses !== 0) return;
    heldRead = house;
    if (!busy) paintRead(house, openedAt);
  }).catch((err) => {
    if (presses !== 0 || busy) return;
    if (status) status.textContent = err.message;
    const note = find(root, 'house-note-line');
    if (note) note.textContent = 'Note unavailable.';
  });
}
