// House hours: one table note, and two rituals Warren presses by hand.
// The note is a labeled line shown in the room. Saving it does not post, and it is not added to a prompt.
// The first look lays the brief on the table by day and on the night desk from last light through night, and saves that place.
// A later read does not move it. Open the house and Last light put the brief and the note where Warren pressed, and that place stays.
// Each ritual returns one short line for TOP DAWG. The caller speaks it through /api/voice/speak.
// The note's text stays out of that line. Neither ritual starts a timer or wakes a seat.

import fs from 'node:fs';
import path from 'node:path';
import { emptyPaper, normalizePaper, recordPass, stopPaper } from './paper.js';
import { readHouseWeather } from './weather.js';
import { pacificClock } from '../hot/path.js';
import { requireSlateLoopback } from '../slate/http.js';
import { litRoom, phaseOf } from '../ui/house-hours.js';
import { writeAtomicTmp } from '../durable.js';

const NOTE_LIMIT = 160;
const VOICE = { agent: 'grok', path: '/api/voice/speak' };

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function knownPlace(value) {
  switch (value) {
    case 'table':
    case 'night-desk':
      return value;
    default:
      return null;
  }
}

function placeForPhase(when) {
  const clock = pacificClock(when);
  return litRoom(phaseOf(clock.hour, clock.minute));
}

// One calm line each, spoken as TOP DAWG. The note's words stay on the page and out of the line.
export function houseSpeech({ ritual } = {}) {
  switch (ritual) {
    case 'open':
      return 'The house is open. The brief is on the table.';
    case 'last-light':
      return 'The brief and the note are on the night desk.';
    default: {
      const unexpected = ritual;
      throw new Error(`unexpected ritual: ${unexpected}`);
    }
  }
}

function emptyHouse() {
  return {
    brief: { place: null, pressed: false },
    note: { label: 'table', value: '', limit: NOTE_LIMIT, read_only: true, place: 'table' },
    paper: emptyPaper(),
  };
}

function normalize(raw) {
  const house = emptyHouse();
  const briefPlace = knownPlace(raw?.brief?.place);
  if (briefPlace) house.brief.place = briefPlace;
  // pressed is the button. The hour that first laid the paper is not a press.
  house.brief.pressed = raw?.brief?.pressed === true;
  const notePlace = knownPlace(raw?.note?.place) ?? 'table';
  const value = typeof raw?.note?.value === 'string' ? raw.note.value.replaceAll('\0', '').trim().slice(0, NOTE_LIMIT) : '';
  house.note = { label: 'table', value, limit: NOTE_LIMIT, read_only: true, place: notePlace };
  house.paper = normalizePaper(raw?.paper);
  if (house.paper.stopped && typeof raw?.paper?.stoppedAt === 'string') house.paper.stoppedAt = raw.paper.stoppedAt;
  return house;
}

function readHouse(file) {
  if (!file || !fs.existsSync(file)) return emptyHouse();
  try {
    return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return emptyHouse();
  }
}

export function createHouseHours({ dataDir, readJson, now = () => new Date() } = {}) {
  const file = dataDir ? path.join(dataDir, 'house.json') : null;
  let state = readHouse(file);

  function save(next) {
    if (file) writeAtomicTmp(file, `${JSON.stringify(next, null, 2)}\n`);
    state = next;
  }

  function shown(extra) {
    return {
      brief: { place: state.brief.place },
      note: { ...state.note },
      paper: { ...state.paper },
      weather: readHouseWeather(dataDir),
      ...extra,
    };
  }

  // The first look lays the brief for the hour. A later read leaves it, and a press keeps the place.
  function view(extra, when = now()) {
    if (!state.brief.pressed && !state.brief.place) {
      save({ ...state, brief: { ...state.brief, place: placeForPhase(when) } });
    }
    return shown(extra);
  }

  function setNote(value) {
    if (typeof value !== 'string' || value.includes('\0')) throw fail(400, 'Table note must be a string.');
    const text = value.trim();
    if (text.length > NOTE_LIMIT) throw fail(400, 'Table note is limited to 160 characters.');
    save({ ...state, note: { ...state.note, value: text } });
    return shown();
  }

  function ritual(name) {
    const speech = houseSpeech({ ritual: name });
    const place = name === 'open' ? 'table' : 'night-desk';
    // The ritual moves the brief and the note. The hearth paper stays where it was written.
    save({ brief: { place, pressed: true }, note: { ...state.note, place }, paper: state.paper });
    return shown({
      speech,
      voice: { ...VOICE },
    });
  }

  function send(res, code, data) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  async function handle(req, res, url) {
    const { pathname } = url;
    if (pathname === '/api/house' && req.method === 'GET') {
      send(res, 200, view());
      return true;
    }
    if (pathname === '/api/house/note' && req.method === 'PUT') {
      try {
        requireSlateLoopback(req);
      } catch (err) {
        send(res, err.status, { error: err.message });
        return true;
      }
      const body = await readJson(req);
      send(res, 200, setNote(body?.value));
      return true;
    }
    if (req.method === 'POST' && ['/api/house/open', '/api/house/last-light', '/api/house/paper'].includes(pathname)) {
      if (pathname === '/api/house/paper' && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
        throw fail(403, 'Hearth paper is loopback only.');
      }
      try {
        requireSlateLoopback(req);
      } catch (err) {
        send(res, err.status, { error: err.message });
        return true;
      }
    }
    if (pathname === '/api/house/open' && req.method === 'POST') {
      send(res, 200, ritual('open'));
      return true;
    }
    if (pathname === '/api/house/last-light' && req.method === 'POST') {
      send(res, 200, ritual('last-light'));
      return true;
    }
    if (pathname === '/api/house/paper' && req.method === 'POST') {
      const body = await readJson(req);
      const hasStop = body?.stop === true;
      const hasPass = body?.pass !== undefined || body?.text !== undefined;
      if (hasStop && hasPass) throw fail(400, 'Stop is its own request.');
      const paper = hasStop ? { ...stopPaper(state.paper), stoppedAt: now().toISOString() } : recordPass(state.paper, body);
      state.paper = paper;
      save(state);
      send(res, 200, shown());
      return true;
    }
    if (pathname === '/api/house' || pathname === '/api/house/note' || pathname === '/api/house/open' || pathname === '/api/house/last-light' || pathname === '/api/house/paper') {
      const allow = pathname === '/api/house' ? 'GET' : pathname === '/api/house/note' ? 'PUT' : 'POST';
      res.setHeader('allow', allow);
      send(res, 405, { error: 'method not allowed' });
      return true;
    }
    return false;
  }

  return { handle, view, setNote, ritual };
}
