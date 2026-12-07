import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { HOST, createServer } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { createHouseHours, houseSpeech } from '../src/house/hours.js';
import {
  HOUSE_TZ, clockLabel, litRoom, pacificClock, paintHouse, phaseLabel, phaseOf, startHouseClock, startHouseHours,
} from '../src/ui/house-hours.js';
import { installDom } from './helpers.js';

const NOTE = 'leave the kettle on';

function listen(dir) {
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  return new Promise((resolve) => {
    server.listen(0, HOST, () => resolve(server));
  });
}

async function call(server, method, pathname, body, headers) {
  const response = await fetch(`http://${HOST}:${server.address().port}${pathname}`, {
    method,
    headers: body ? { 'content-type': 'application/json', ...headers } : headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  return { status: response.status, data };
}

test('posting a hearth paper requires a loopback socket address', async (t) => {
  const server = await listen(fs.mkdtempSync(path.join(os.tmpdir(), 'house-hours-paper-')));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // Exercise the route with peers the loopback-only test server cannot accept directly.
  let remoteAddress = '192.0.2.10';
  const setPeer = (req) => Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress, configurable: true });
  server.prependListener('request', setPeer);
  const post = (body, headers) => call(server, 'POST', '/api/house/paper', body, headers);

  const idea = { pass: 'idea', text: 'Keep one note on the table.' };
  const denied = { status: 403, data: { error: 'Hearth paper is loopback only.' } };
  assert.deepEqual(await post(idea), denied);
  assert.deepEqual(await post(idea, { 'x-forwarded-for': HOST }), denied);
  remoteAddress = HOST;
  assert.equal((await post(idea, { 'x-forwarded-for': '192.0.2.10' })).status, 200);
  remoteAddress = '::1';
  assert.equal((await post({ pass: 'outcome', text: 'Keep the note short.' })).status, 200);
  remoteAddress = '::ffff:127.0.0.1';
  assert.equal((await post({ stop: true })).status, 200);
});

test('house writes require a local Host and same-origin browser requests', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-hours-origin-'));
  const server = await listen(dir);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const localHost = `${HOST}:${port}`;
  const file = path.join(dir, 'house.json');
  const paperPath = '/api/house/paper';
  const notePath = '/api/house/note';
  const idea = { pass: 'idea', text: 'Keep one note on the table.' };
  assert.equal((await call(server, 'POST', paperPath, idea, { origin: `http://${localHost}` })).status, 200);
  const saved = await call(server, 'PUT', notePath, { value: NOTE }, { origin: `http://${localHost}` });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.note.value, NOTE);
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(JSON.parse(before).note.value, NOTE);

  // node:http lets the test supply Host while connecting to the real loopback socket.
  function write(method, pathname, headers, body = {}) {
    const payload = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request({
        host: HOST,
        port,
        path: pathname,
        method,
        headers: { 'content-length': Buffer.byteLength(payload), ...headers },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(payload);
    });
  }

  const crossSite = { origin: 'http://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' };
  for (const pathname of [paperPath, '/api/house/open', '/api/house/last-light']) {
    assert.equal(await write('POST', pathname, { ...crossSite, host: 'evil.example' }), 403, `${pathname} rejects an untrusted Host`);
    assert.equal(await write('POST', pathname, { ...crossSite, host: localHost }), 403, `${pathname} rejects a cross-origin request`);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  }
  assert.equal(JSON.parse(before).paper.stoppedAt, undefined);

  const replacement = { value: 'replace the table note' };
  await t.test('PUT rejects an untrusted Host', async () => {
    assert.equal(await write('PUT', notePath, { host: 'evil.example', 'content-type': 'application/json' }, replacement), 403);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });
  await t.test('PUT rejects a cross-origin text/plain request', async () => {
    assert.equal(await write('PUT', notePath, { ...crossSite, host: localHost }, replacement), 403);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });
});

test('phase edges match the brief: night, morning, afternoon, last light', () => {
  assert.equal(HOUSE_TZ, 'America/Los_Angeles');
  assert.equal(phaseOf(18, 0), 'night');
  assert.equal(phaseOf(23, 59), 'night');
  assert.equal(phaseOf(0, 0), 'night');
  assert.equal(phaseOf(6, 59), 'night');
  assert.equal(phaseOf(7, 0), 'morning');
  assert.equal(phaseOf(11, 59), 'morning');
  assert.equal(phaseOf(12, 0), 'afternoon');
  assert.equal(phaseOf(16, 59), 'afternoon');
  assert.equal(phaseOf(17, 0), 'last-light');
  assert.equal(phaseOf(17, 59), 'last-light');
  assert.throws(() => phaseOf(24, 0), /bad hour/);
  assert.throws(() => phaseOf(7, 60), /bad minute/);
});

test('morning and afternoon light the table; last light and night light the night desk', () => {
  assert.equal(litRoom('morning'), 'table');
  assert.equal(litRoom('afternoon'), 'table');
  assert.equal(litRoom('last-light'), 'night-desk');
  assert.equal(litRoom('night'), 'night-desk');
  assert.equal(phaseLabel('last-light'), 'Last light');
  assert.throws(() => litRoom('porch'), /unknown house phase/);
});

test('Pacific wall clock, including daylight time', () => {
  const winter = new Date('2026-12-02T10:37:00Z'); // 2:37 AM PST
  assert.deepEqual(pacificClock(winter), { hour: 2, minute: 37, tz: HOUSE_TZ });
  assert.equal(phaseOf(pacificClock(winter).hour, pacificClock(winter).minute), 'night');
  assert.match(clockLabel(winter), /2:37\s*AM/);

  const summerMorning = new Date('2026-07-02T18:30:00Z'); // 11:30 AM PDT
  const summer = pacificClock(summerMorning);
  assert.equal(summer.hour, 11);
  assert.equal(summer.minute, 30);
  assert.equal(phaseOf(summer.hour, summer.minute), 'morning');

  const seven = pacificClock(new Date('2026-07-02T14:00:00Z')); // 7:00 AM PDT
  assert.equal(phaseOf(seven.hour, seven.minute), 'morning');
  const stillNight = pacificClock(new Date('2026-07-02T13:59:00Z')); // 6:59 AM PDT
  assert.equal(phaseOf(stillNight.hour, stillNight.minute), 'night');
  const last = pacificClock(new Date('2026-07-03T00:30:00Z')); // 5:30 PM PDT
  assert.equal(phaseOf(last.hour, last.minute), 'last-light');
  const dusk = pacificClock(new Date('2026-07-03T01:00:00Z')); // 6:00 PM PDT
  assert.equal(phaseOf(dusk.hour, dusk.minute), 'night');
});

function roomStub(name, body) {
  return {
    dataset: { room: name, lit: '' },
    body,
    litMark: { hidden: true },
    querySelector(selector) { return selector === '.house-lit' ? this.litMark : null; },
  };
}

function houseStub() {
  const rooms = ['porch', 'table', 'hearth', 'night-desk'].map((name) => roomStub(name, `${name} seat`));
  const time = { textContent: '', dateTime: '' };
  const phaseEl = { textContent: '' };
  const root = {
    dataset: {},
    rooms,
    querySelector(selector) {
      if (selector === '#house-clock') return time;
      if (selector === '#house-phase') return phaseEl;
      return null;
    },
    querySelectorAll(selector) {
      return selector === '[data-room]' ? rooms : [];
    },
  };
  return { root, time, phaseEl, rooms };
}

test('paint sets the Pacific hour and the lit room without touching room bodies', () => {
  const { root, time, phaseEl, rooms } = houseStub();
  const painted = paintHouse(root, new Date('2026-12-02T20:05:00Z')); // 12:05 PM PST
  assert.equal(painted.phase, 'afternoon');
  assert.equal(painted.lit, 'table');
  assert.equal(root.dataset.phase, 'afternoon');
  assert.equal(phaseEl.textContent, 'Afternoon');
  assert.equal(time.dateTime, '12:05');
  assert.match(time.textContent, /12:05\s*PM/);
  assert.deepEqual(rooms.map((room) => room.dataset.lit), ['false', 'true', 'false', 'false']);
  assert.deepEqual(rooms.map((room) => room.litMark.hidden), [true, false, true, true]);
  assert.deepEqual(rooms.map((room) => room.body), ['porch seat', 'table seat', 'hearth seat', 'night-desk seat']);

  paintHouse(root, new Date('2026-12-03T01:10:00Z')); // 5:10 PM PST
  assert.equal(root.dataset.phase, 'last-light');
  assert.equal(rooms.find((room) => room.dataset.room === 'night-desk').dataset.lit, 'true');
  assert.equal(rooms.find((room) => room.dataset.room === 'table').dataset.lit, 'false');
});

test('a hidden page keeps no clock timer, and the note form does not navigate', () => {
  const { root } = houseStub();
  const note = { listeners: [], addEventListener(type, fn) { this.listeners.push([type, fn]); } };
  let ticks = 0;
  let scheduled;
  const doc = {
    visibilityState: 'hidden',
    defaultView: { addEventListener() {} },
    getElementById(id) {
      if (id === 'house') return root;
      if (id === 'house-note') return note;
      return null;
    },
    addEventListener() {},
  };
  startHouseClock(doc, {
    now: () => new Date('2026-12-02T10:37:00Z'),
    setTimer(fn) { ticks += 1; scheduled = fn; return ticks; },
    clearTimer() {},
  });
  assert.equal(ticks, 0);
  assert.equal(typeof scheduled, 'undefined');
  assert.equal(root.dataset.phase, 'night');
  assert.equal(note.listeners[0][0], 'submit');
  const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  note.listeners[0][1](event);
  assert.equal(event.defaultPrevented, true);
});

test('a visible tab schedules one repaint and that repaint does not fetch', () => {
  const { root } = houseStub();
  root.dataset = {};
  let scheduled;
  const doc = {
    visibilityState: 'visible',
    defaultView: null,
    getElementById: (id) => (id === 'house' ? root : null),
    addEventListener() {},
  };
  startHouseClock(doc, {
    now: () => new Date('2026-07-03T00:30:00Z'),
    setTimer(fn) { scheduled = fn; return 1; },
    clearTimer() {},
  });
  assert.equal(typeof scheduled, 'function');
  assert.equal(root.dataset.phase, 'last-light');
  const fetchCalls = [];
  const original = globalThis.fetch;
  globalThis.fetch = () => { fetchCalls.push(1); throw new Error('clock must not fetch'); };
  try {
    scheduled();
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(fetchCalls.length, 0);
  assert.equal(root.dataset.phase, 'last-light');
});

test('the shell source does not poll, speak, or wake', () => {
  const src = fs.readFileSync(new URL('../src/ui/house-hours.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /registerPoll|setInterval|EventSource|child_process|launchd|\bsay\b|\bfetch\(/);
});

test('each ritual is one calm line, and the note stays out of it', () => {
  const open = houseSpeech({ ritual: 'open', note: { value: `@Claude ${NOTE}` } });
  assert.equal(open, 'The house is open. The brief is on the table.');
  assert.equal(open.includes(NOTE), false);
  assert.equal(open.includes('@'), false);
  const dark = houseSpeech({ ritual: 'last-light', note: { value: NOTE } });
  assert.equal(dark, 'The brief and the note are on the night desk.');
  assert.equal(dark.includes(NOTE), false);
  assert.equal(dark.includes('@'), false);
  assert.equal(houseSpeech({ ritual: 'last-light', note: { value: '   ' } }), dark);
  assert.throws(() => houseSpeech({ ritual: 'dawn' }), /unexpected ritual: dawn/);
});

test('the note is one labeled line, and the buttons move the brief and the note without posting or waking', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-hours-'));
  const server = await listen(dir);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const first = await call(server, 'GET', '/api/house');
  assert.equal(first.status, 200);
  const clock = pacificClock();
  const phasePlace = litRoom(phaseOf(clock.hour, clock.minute));
  assert.deepEqual(first.data, {
    brief: { place: phasePlace },
    note: { label: 'table', value: '', limit: 160, read_only: true, place: 'table' },
    paper: { idea: '', outcome: '', split: '', stopped: false, word: 'stopped', passes: 0 },
    weather: { sky: 'sun', word: 'Sun', flood: null },
  });

  const saved = await call(server, 'PUT', '/api/house/note', { value: `  ${NOTE}  `, read_only: false, label: 'persona' });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.note.value, NOTE);
  assert.equal(saved.data.note.label, 'table');
  assert.equal(saved.data.note.read_only, true);
  assert.equal(saved.data.note.limit, 160);
  assert.equal(saved.data.note.place, 'table');
  assert.equal(saved.data.speech, undefined);

  const tooLong = await call(server, 'PUT', '/api/house/note', { value: 'x'.repeat(161) });
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.data.error, /160/);
  const blank = await call(server, 'PUT', '/api/house/note', { value: 4 });
  assert.equal(blank.status, 400);
  assert.equal((await call(server, 'GET', '/api/house')).data.note.value, NOTE);

  const opened = await call(server, 'POST', '/api/house/open');
  assert.equal(opened.status, 200);
  assert.equal(opened.data.brief.place, 'table');
  assert.equal(opened.data.note.place, 'table');
  assert.equal(opened.data.note.value, NOTE);
  assert.equal(opened.data.voice.agent, 'grok');
  assert.equal(opened.data.voice.path, '/api/voice/speak');
  assert.equal(opened.data.speech, 'The house is open. The brief is on the table.');
  assert.equal(opened.data.speech.includes(NOTE), false);
  assert.equal(opened.data.speech.includes('@'), false);

  const closed = await call(server, 'POST', '/api/house/last-light');
  assert.equal(closed.data.brief.place, 'night-desk');
  assert.equal(closed.data.note.place, 'night-desk');
  assert.equal(closed.data.speech, 'The brief and the note are on the night desk.');
  assert.equal(closed.data.speech.includes(NOTE), false);
  assert.equal(closed.data.speech.includes('@'), false);
  assert.equal(closed.data.voice.agent, 'grok');
  assert.equal(closed.data.voice.path, '/api/voice/speak');

  const reopened = await call(server, 'POST', '/api/house/open');
  assert.equal(reopened.data.brief.place, 'table');
  assert.equal(reopened.data.note.place, 'table');

  assert.equal((await call(server, 'POST', '/api/house/note', { value: 'nope' })).status, 405);
  assert.equal((await call(server, 'GET', '/api/house/open')).status, 405);
  const chats = (await call(server, 'GET', '/api/chats')).data;
  assert.deepEqual(chats.filter((chat) => !chat.room), []);
  assert.ok(chats.length > 0 && chats.every((chat) => chat.room && chat.count === 0));
  const prompt = (await call(server, 'GET', '/api/agents/grok/prompt')).data.systemPrompt;
  assert.equal(prompt.includes(NOTE), false);
  for (const agent of server.registry.list()) {
    assert.deepEqual(server.mentions.list(agent.id), { agent: agent.id, open: 0, items: [] });
  }
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8'));
  assert.equal(stored.note.value, NOTE);
  assert.equal(stored.note.read_only, true);
  assert.equal(stored.brief.place, 'table');
  assert.equal(stored.note.place, 'table');
  assert.equal(JSON.stringify(stored).includes('messages'), false);

  await new Promise((resolve) => server.close(resolve));
  const again = await listen(dir);
  t.after(() => new Promise((resolve) => again.close(resolve)));
  const restored = await call(again, 'GET', '/api/house');
  assert.equal(restored.data.note.value, NOTE);
  assert.equal(restored.data.note.place, 'table');
  assert.equal(restored.data.brief.place, 'table');
  const restoredFile = JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8'));
  assert.equal(restoredFile.brief.place, 'table');
  assert.equal(restoredFile.brief.pressed, true);
  assert.equal(restoredFile.note.place, 'table');
});

test('a read lays the brief for the hour, and a reload keeps that surface', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-brief-paper-'));
  const night = new Date('2026-12-02T10:37:00Z'); // 2:37 AM PST
  const morning = new Date('2026-12-02T16:00:00Z'); // 8:00 AM PST
  const afternoon = new Date('2026-12-02T20:30:00Z'); // 12:30 PM PST
  const lastLight = new Date('2026-12-03T01:15:00Z'); // 5:15 PM PST
  const summerNight = new Date('2026-07-16T01:00:00Z'); // 6:00 PM PDT
  fs.writeFileSync(path.join(dir, 'house.json'), `${JSON.stringify({
    brief: { place: 'table' },
    note: { label: 'persona', value: `  ${NOTE}  `, place: 'night-desk', read_only: false },
  })}\n`);

  const hours = createHouseHours({ dataDir: dir, now: () => night, readJson: async () => ({}) });
  const read = hours.view();
  assert.equal(read.brief.place, 'table');
  assert.equal(read.note.value, NOTE);
  assert.equal(read.note.place, 'night-desk');
  assert.equal(read.note.label, 'table');
  assert.equal(read.note.read_only, true);

  const opened = hours.ritual('open');
  assert.equal(opened.brief.place, 'table');
  assert.equal(opened.note.place, 'table');
  assert.equal(hours.view().brief.place, 'table');
  assert.equal(hours.view().note.place, 'table');

  const again = createHouseHours({ dataDir: dir, now: () => night, readJson: async () => ({}) });
  assert.equal(again.view().brief.place, 'table');
  assert.equal(again.view().note.value, NOTE);

  const surfaces = [
    [morning, 'table'],
    [afternoon, 'table'],
    [lastLight, 'night-desk'],
    [night, 'night-desk'],
    [summerNight, 'night-desk'],
  ];
  for (const [at, surface] of surfaces) {
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'house-brief-paper-'));
    const house = createHouseHours({ dataDir: fresh, now: () => at, readJson: async () => ({}) });
    assert.equal(house.view().brief.place, surface, at.toISOString());
    const reloaded = createHouseHours({ dataDir: fresh, now: () => at, readJson: async () => ({}) });
    assert.equal(reloaded.view().brief.place, surface, `reload ${at.toISOString()}`);
    const stored = JSON.parse(fs.readFileSync(path.join(fresh, 'house.json'), 'utf8'));
    assert.equal(stored.brief.place, surface);
  }
});

test('a ritual speaks one line and does not read the roster, the brief, or the network', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-hours-brief-'));
  let fetches = 0;
  let reads = 0;
  const hours = createHouseHours({
    dataDir: dir,
    registry: { list() { reads += 1; return [{ name: 'TOP DAWG' }]; } },
    brief: { last() { reads += 1; return { merges: { count: 4 } }; } },
    readJson: async () => { fetches += 1; return { value: `@TOP DAWG ${NOTE}` }; },
  });
  hours.setNote(`@TOP DAWG ${NOTE}`);
  const opened = hours.ritual('open');
  assert.equal(opened.speech, 'The house is open. The brief is on the table.');
  assert.equal(opened.voice.agent, 'grok');
  assert.equal(opened.voice.path, '/api/voice/speak');
  assert.equal(opened.speech.includes(NOTE), false);
  assert.equal(opened.speech.includes('@'), false);
  assert.equal(opened.brief.place, 'table');
  assert.equal(opened.note.place, 'table');
  const dark = hours.ritual('last-light');
  assert.equal(dark.speech, 'The brief and the note are on the night desk.');
  assert.equal(dark.brief.place, 'night-desk');
  assert.equal(dark.note.place, 'night-desk');
  assert.equal(reads, 0);
  assert.equal(fetches, 0);
  const source = fs.readFileSync(new URL('../src/house/hours.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /setInterval|setTimeout|launchd|fetch\s*\(|enqueue\(|\.wake\(|mentions/);
});

test('the room shows the note and moves it when a room slot is already there', async (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const brief = dom.add('morning-brief', null, home);
  const hours = dom.add('div', 'house-hours', home);
  const form = dom.add('form', 'house-note-form', hours);
  const input = dom.add('input', 'house-note', form);
  dom.add('p', 'house-note-place', hours);
  const line = dom.add('p', 'house-note-line', hours);
  const briefPlace = dom.add('p', 'house-brief-place', hours);
  const open = dom.add('button', 'open-the-house', hours);
  const last = dom.add('button', 'last-light', hours);
  const status = dom.add('p', 'house-status', hours);
  const table = dom.add('section', null, home);
  table.setAttribute('data-room', 'table');
  const tableBody = dom.add('div', null, table);
  tableBody.setAttribute('data-room-body', 'table');
  const desk = dom.add('section', null, home);
  desk.setAttribute('data-room', 'night-desk');
  const papers = dom.add('div', 'night-desk-papers', desk);

  const spoken = [];
  let prepared = 0;
  const house = {
    brief: { place: null },
    note: { label: 'table', value: '', limit: 160, read_only: true, place: 'table' },
  };
  const api = async (url, options = {}) => {
    if (url === '/api/house') return house;
    if (url === '/api/house/note') {
      house.note = { ...house.note, value: options.body.value.trim() };
      return structuredClone(house);
    }
    if (url === '/api/house/open') {
      house.brief = { place: 'table' };
      return { ...structuredClone(house), speech: 'The house is open. The brief is on the table.', voice: { agent: 'grok', path: '/api/voice/speak' } };
    }
    if (url === '/api/house/last-light') {
      house.brief = { place: 'night-desk' };
      house.note = { ...house.note, place: 'night-desk' };
      return { ...structuredClone(house), speech: 'The brief and the note are on the night desk.', voice: { agent: 'grok', path: '/api/voice/speak' } };
    }
    throw new Error(`unexpected ${url}`);
  };

  await startHouseHours({
    api,
    root: dom.body,
    prepareVoice: () => { prepared += 1; return Promise.resolve(); },
    speak: async (agent, text) => { spoken.push([agent, text]); return true; },
  });
  assert.equal(line.parentNode, tableBody);
  assert.equal(line.textContent, 'Nothing on the table.');
  assert.equal(brief.parentNode, home);
  assert.equal(brief.getAttribute('data-place'), null);

  input.value = `  ${NOTE}  `;
  await form.onsubmit({ preventDefault() {} });
  assert.equal(input.value, NOTE);
  assert.equal(line.textContent, NOTE);
  assert.equal(line.getAttribute('data-label'), 'table');
  assert.deepEqual(spoken, []);

  await open.onclick();
  assert.equal(prepared, 1);
  assert.equal(brief.parentNode, tableBody);
  assert.equal(brief.getAttribute('data-place'), 'table');
  assert.equal(briefPlace.textContent, 'The brief is on the table.');
  assert.equal(line.parentNode, tableBody);
  assert.deepEqual(spoken, [['grok', 'The house is open. The brief is on the table.']]);
  assert.equal(status.textContent, 'The house is open. The brief is on the table.');

  spoken.length = 0;
  await last.onclick();
  assert.equal(brief.parentNode, papers);
  assert.equal(line.parentNode, papers);
  paintHouse(dom.body, new Date('2026-12-02T20:00:00Z'));
  assert.equal(brief.parentNode, papers);
  assert.equal(line.parentNode, papers);
  assert.equal(line.getAttribute('data-place'), 'night-desk');
  assert.equal(briefPlace.textContent, 'The brief is on the night desk.');
  assert.deepEqual(spoken, [['grok', 'The brief and the note are on the night desk.']]);
  assert.equal(spoken.some(([, text]) => text.includes(NOTE)), false);
});

test('a voice failure still leaves the brief and the note where the button put them', async (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const brief = dom.add('morning-brief', null, home);
  const hours = dom.add('div', 'house-hours', home);
  dom.add('form', 'house-note-form', hours);
  dom.add('input', 'house-note', hours);
  const line = dom.add('p', 'house-note-line', hours);
  dom.add('p', 'house-brief-place', hours);
  const open = dom.add('button', 'open-the-house', hours);
  dom.add('button', 'last-light', hours);
  const status = dom.add('p', 'house-status', hours);
  const table = dom.add('section', null, home);
  table.setAttribute('data-room', 'table');
  const house = {
    brief: { place: null },
    note: { label: 'table', value: NOTE, limit: 160, read_only: true, place: 'table' },
  };
  await startHouseHours({
    root: dom.body,
    api: async (url) => {
      if (url === '/api/house') return house;
      return {
        brief: { place: 'table' },
        note: house.note,
        speech: 'The house is open. The brief is on the table.',
        voice: { agent: 'grok', path: '/api/voice/speak' },
      };
    },
    speak: async () => { throw new Error('Local read-aloud requires macOS say.'); },
  });
  await open.onclick();
  assert.equal(brief.parentNode, table);
  assert.equal(line.textContent, NOTE);
  assert.match(status.textContent, /The house is open\. The brief is on the table\. Local read-aloud requires macOS say\./);
});

test('a missing voice leaves the line on the page and the papers where the button put them', async (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const brief = dom.add('morning-brief', null, home);
  const hours = dom.add('div', 'house-hours', home);
  dom.add('form', 'house-note-form', hours);
  dom.add('input', 'house-note', hours);
  const line = dom.add('p', 'house-note-line', hours);
  dom.add('p', 'house-brief-place', hours);
  const open = dom.add('button', 'open-the-house', hours);
  const last = dom.add('button', 'last-light', hours);
  const status = dom.add('p', 'house-status', hours);
  const table = dom.add('section', null, home);
  table.setAttribute('data-room', 'table');
  const desk = dom.add('section', null, home);
  desk.setAttribute('data-room', 'night-desk');
  const papers = dom.add('div', 'night-desk-papers', desk);
  const house = {
    brief: { place: null },
    note: { label: 'table', value: NOTE, limit: 160, read_only: true, place: 'table' },
  };
  await startHouseHours({
    root: dom.body,
    api: async (url) => {
      if (url === '/api/house') return house;
      if (url === '/api/house/open') {
        return {
          brief: { place: 'table' },
          note: { ...house.note, place: 'table' },
          speech: 'The house is open. The brief is on the table.',
          voice: { agent: 'grok', path: '/api/voice/speak' },
        };
      }
      return {
        brief: { place: 'night-desk' },
        note: { ...house.note, place: 'night-desk' },
        speech: 'The brief and the note are on the night desk.',
      };
    },
  });
  await open.onclick();
  assert.equal(brief.parentNode, table);
  assert.equal(line.textContent, NOTE);
  assert.equal(status.textContent, 'The house is open. The brief is on the table.');
  await last.onclick();
  assert.equal(brief.parentNode, papers);
  assert.equal(line.parentNode, papers);
  assert.equal(status.textContent, 'The brief and the note are on the night desk.');
});

test('the brief is a paper on the table by day and on the night desk after last light', (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const brief = dom.add('morning-brief', null, home);
  const line = dom.add('p', 'house-note-line', home);
  const briefPlace = dom.add('p', 'house-brief-place', home);
  const table = dom.add('section', null, home);
  table.setAttribute('data-room', 'table');
  const tablePapers = dom.add('div', 'table-papers', table);
  const tableBody = dom.add('div', null, table);
  tableBody.setAttribute('data-room-body', 'table');
  const desk = dom.add('section', null, home);
  desk.setAttribute('data-room', 'night-desk');
  const deskPapers = dom.add('div', 'night-desk-papers', desk);
  const deskBody = dom.add('div', null, desk);
  deskBody.setAttribute('data-room-body', 'night-desk');

  const day = {
    brief: { place: 'table' },
    note: { label: 'table', value: '', limit: 160, read_only: true, place: 'table' },
  };
  paintHouse(day, dom.body);
  assert.equal(brief.parentNode, tablePapers);
  assert.equal(line.parentNode, tablePapers);
  assert.equal(tableBody.childNodes.includes(brief), false);
  assert.equal(brief.getAttribute('data-place'), 'table');
  assert.equal(brief.getAttribute('data-house-object'), 'brief');
  assert.equal(briefPlace.textContent, 'The brief is on the table.');

  paintHouse(dom.body, new Date('2026-12-03T02:00:00Z')); // 6:00 PM PST, night. The clock does not move the paper.
  assert.equal(brief.parentNode, tablePapers);
  assert.equal(line.parentNode, tablePapers);

  home.append(brief);
  home.append(line);
  paintHouse(day, dom.body);
  assert.equal(brief.parentNode, tablePapers);
  assert.equal(line.parentNode, tablePapers);

  paintHouse({
    brief: { place: 'night-desk' },
    note: { label: 'table', value: NOTE, limit: 160, read_only: true, place: 'night-desk' },
  }, dom.body);
  assert.equal(brief.parentNode, deskPapers);
  assert.equal(line.parentNode, deskPapers);
  assert.equal(deskBody.childNodes.includes(brief), false);
  assert.equal(brief.getAttribute('data-place'), 'night-desk');
  assert.equal(briefPlace.textContent, 'The brief is on the night desk.');
  assert.equal(line.textContent, NOTE);

  paintHouse(dom.body, new Date('2026-12-02T18:00:00Z')); // 10:00 AM PST. Still no timer, so the paper stays.
  assert.equal(brief.parentNode, deskPapers);
  assert.equal(line.parentNode, deskPapers);
});

test('a press keeps the brief when the hour changes, and a press with no place still blocks the clock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-hours-press-'));
  let now = new Date('2026-12-02T20:05:00Z'); // 12:05 PM PST, afternoon, the clock would light the table
  const hours = createHouseHours({ dataDir: dir, now: () => now });
  assert.equal(hours.view().brief.place, 'table');
  now = new Date('2026-12-03T01:10:00Z'); // 5:10 PM PST, last light, the clock would light the night desk
  assert.equal(hours.view().brief.place, 'table');
  assert.equal(hours.view().note.place, 'table');

  const closed = hours.ritual('last-light');
  assert.equal(closed.brief.place, 'night-desk');
  assert.equal(closed.note.place, 'night-desk');
  now = new Date('2026-07-02T18:30:00Z'); // 11:30 AM PDT, morning, the clock would light the table
  assert.equal(hours.view().brief.place, 'night-desk');
  assert.equal(hours.view().note.place, 'night-desk');

  const again = createHouseHours({ dataDir: dir, now: () => now });
  assert.equal(again.view().brief.place, 'night-desk');
  now = new Date('2026-12-02T10:37:00Z'); // 2:37 AM PST, night
  assert.equal(again.ritual('open').brief.place, 'table');
  assert.equal(again.view().note.place, 'table');
  assert.equal(again.view().brief.place, 'table');
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'house.json'), 'utf8'));
  assert.equal(stored.brief.place, 'table');
  assert.equal(stored.brief.pressed, true);

  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'house-hours-pressed-'));
  fs.writeFileSync(path.join(bare, 'house.json'), `${JSON.stringify({
    brief: { pressed: true },
    note: { value: '' },
  })}\n`);
  const blocked = createHouseHours({ dataDir: bare, now: () => new Date('2026-12-03T01:10:00Z') });
  assert.equal(blocked.view().brief.place, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(bare, 'house.json'), 'utf8')).brief.place ?? null, null);
});

function markRoom(node, name) {
  node.setAttribute('data-room', name);
  node.dataset.room = name;
}

test('a house read already in flight does not undo the press, and the clock still lights the room', async (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const brief = dom.add('morning-brief', null, home);
  const hours = dom.add('div', 'house-hours', home);
  const form = dom.add('form', 'house-note-form', hours);
  const input = dom.add('input', 'house-note', form);
  const line = dom.add('p', 'house-note-line', hours);
  const briefPlace = dom.add('p', 'house-brief-place', hours);
  const open = dom.add('button', 'open-the-house', hours);
  const last = dom.add('button', 'last-light', hours);
  const status = dom.add('p', 'house-status', hours);
  const table = dom.add('section', null, home);
  markRoom(table, 'table');
  const tableBody = dom.add('div', null, table);
  tableBody.setAttribute('data-room-body', 'table');
  const desk = dom.add('section', null, home);
  markRoom(desk, 'night-desk');
  const papers = dom.add('div', 'night-desk-papers', desk);
  const clock = dom.add('time', 'house-clock', home);
  dom.add('p', 'house-phase', home);

  let releaseRead;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  const read = {
    brief: { place: 'night-desk' },
    note: { label: 'table', value: 'stale line', limit: 160, read_only: true, place: 'night-desk' },
  };
  const api = async (url) => {
    if (url === '/api/house') {
      await gate;
      return structuredClone(read);
    }
    if (url === '/api/house/open') {
      return {
        brief: { place: 'table' },
        note: { label: 'table', value: NOTE, limit: 160, read_only: true, place: 'table' },
        speech: 'Open the house. The brief is on the table.',
        voice: { agent: 'grok', path: '/api/voice/speak' },
      };
    }
    throw new Error(`unexpected ${url}`);
  };

  const started = startHouseHours({
    api,
    root: dom.body,
    speak: async () => true,
  });
  await open.onclick();
  assert.equal(brief.parentNode, tableBody);
  assert.equal(brief.getAttribute('data-place'), 'table');
  assert.equal(line.parentNode, tableBody);
  assert.equal(input.value, NOTE);
  assert.equal(briefPlace.textContent, 'The brief is on the table.');

  releaseRead();
  await started;
  assert.equal(brief.parentNode, tableBody);
  assert.equal(brief.getAttribute('data-place'), 'table');
  assert.equal(line.parentNode, tableBody);
  assert.equal(line.getAttribute('data-place'), 'table');
  assert.equal(input.value, NOTE);
  assert.equal(status.textContent, 'Open the house. The brief is on the table.');

  paintHouse(dom.body, new Date('2026-12-02T10:37:00Z')); // 2:37 AM PST, night lights the night desk
  assert.equal(dom.body.dataset.phase, 'night');
  assert.equal(table.dataset.lit, 'false');
  assert.equal(desk.dataset.lit, 'true');
  assert.equal(last.classList.contains('go'), true);
  assert.equal(open.classList.contains('ghost'), true);
  assert.equal(brief.parentNode, tableBody);
  assert.equal(line.parentNode, tableBody);

  paintHouse(dom.body, new Date('2026-12-02T20:05:00Z')); // 12:05 PM PST, afternoon lights the table
  assert.equal(dom.body.dataset.phase, 'afternoon');
  assert.equal(table.dataset.lit, 'true');
  assert.equal(desk.dataset.lit, 'false');
  assert.equal(open.classList.contains('go'), true);
  assert.equal(last.classList.contains('ghost'), true);
  assert.equal(brief.parentNode, tableBody);
  assert.equal(line.parentNode, tableBody);
  assert.equal(clock.getAttribute('datetime'), '12:05');
});

test('a failed press still accepts the house read that arrived while it was in flight', async (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const brief = dom.add('morning-brief', null, home);
  const hours = dom.add('div', 'house-hours', home);
  const form = dom.add('form', 'house-note-form', hours);
  dom.add('input', 'house-note', form);
  const open = dom.add('button', 'open-the-house', hours);
  dom.add('button', 'last-light', hours);
  const status = dom.add('p', 'house-status', hours);
  const desk = dom.add('section', null, home);
  markRoom(desk, 'night-desk');
  const papers = dom.add('div', 'night-desk-papers', desk);

  let releaseRead;
  let releasePress;
  const readGate = new Promise((resolve) => { releaseRead = resolve; });
  const pressGate = new Promise((resolve) => { releasePress = resolve; });
  const started = startHouseHours({
    api: async (url) => {
      if (url === '/api/house') {
        await readGate;
        return {
          brief: { place: 'night-desk' },
          note: { label: 'table', value: '', limit: 160, read_only: true, place: 'table' },
        };
      }
      await pressGate;
      throw new Error('The house did not open.');
    },
    root: dom.body,
  });
  const pressing = open.onclick();
  releaseRead();
  await started;
  assert.equal(brief.parentNode, home);
  releasePress();
  await pressing;
  assert.equal(brief.parentNode, papers);
  assert.equal(brief.getAttribute('data-place'), 'night-desk');
  assert.equal(status.textContent, 'The house did not open.');
});

test('paintHouse leaves the brief in place until a ritual names one', (t) => {
  const dom = installDom(t);
  const home = dom.add('section', 'view-home');
  const brief = dom.add('morning-brief', null, home);
  const line = dom.add('p', 'house-note-line', home);
  paintHouse({
    brief: { place: null },
    note: { label: 'table', value: '', limit: 160, read_only: true, place: 'table' },
  }, dom.body);
  assert.equal(brief.parentNode, home);
  assert.equal(line.textContent, 'Nothing on the table.');
  assert.equal(line.classList.contains('is-empty'), true);
});
