import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { installDom } from './helpers.js';
import { createBus } from '../src/ui/wave/core/bus.js';
import { createSettings } from '../src/ui/wave/core/settings.js';
import mount, {
  DEFAULTS, LIVE_READ_MS, placeQuery, readLive, ROOMS, roomFor, rooms, SKY_READ_MS, skyFrom, validSetting, windowWeather,
} from '../src/ui/wave/rooms/index.js';
import { readPlace } from '../src/ui/wave/rooms/controls.js';
import { buildFx, paintAdvisory, paintChip, paintOutside } from '../src/ui/wave/rooms/weather-fx.js';

const CSS = fs.readFileSync(new URL('../src/ui/wave/rooms/index.css', import.meta.url), 'utf8');
const FLOOD = 'Flash flood. The day is drowning in pulls that will not move.';
// December is Pacific standard time, UTC-8.
const pst = (hour, minute = 0) => Date.UTC(2026, 11, 5, hour + 8, minute);

test('the hour picks the room at every boundary, Pacific time', () => {
  const cases = [
    [0, 0, 'night'], [5, 59, 'night'], [6, 0, 'morning'], [11, 59, 'morning'], [12, 0, 'afternoon'],
    [16, 59, 'afternoon'], [17, 0, 'evening'], [20, 59, 'evening'], [21, 0, 'night'], [23, 59, 'night'],
  ];
  for (const [hour, minute, room] of cases) assert.equal(roomFor({ now: pst(hour, minute) }), room, `${hour}:${minute}`);
});

test('daylight saving moves the room with the Pacific clock, not with UTC', () => {
  // 13:30 UTC is 05:30 PST the day before spring forward and 06:30 PDT the day after.
  assert.equal(roomFor({ now: Date.UTC(2026, 2, 7, 13, 30) }), 'night');
  assert.equal(roomFor({ now: Date.UTC(2026, 2, 8, 13, 30) }), 'morning');
  // On the fall-back day 13:30 UTC is 05:30 PST again, and the repeated 1 a.m. hour is night both times.
  assert.equal(roomFor({ now: Date.UTC(2026, 10, 1, 13, 30) }), 'night');
  assert.equal(roomFor({ now: Date.UTC(2026, 9, 31, 13, 30) }), 'morning');
  assert.equal(roomFor({ now: Date.UTC(2026, 10, 1, 8, 30) }), 'night');
  assert.equal(roomFor({ now: Date.UTC(2026, 10, 1, 9, 30) }), 'night');
});

test('a manual pick wins over the hour; auto follows the house light the header shows', () => {
  assert.equal(roomFor({ pick: 'night', house: 'morning', now: pst(9) }), 'night');
  assert.equal(roomFor({ pick: 'auto', house: 'evening', now: pst(9) }), 'evening');
  assert.equal(roomFor({ pick: 'auto', house: 'nonsense', now: pst(9) }), 'morning');
  assert.deepEqual(DEFAULTS, { roomTime: 'auto', liveWeather: false, weatherLat: null, weatherLon: null });
  for (const room of ['auto', ...ROOMS]) assert.equal(validSetting('roomTime', room), true);
  for (const bad of ['dusk', '', null, true]) assert.equal(validSetting('roomTime', bad), false);
  assert.equal(validSetting('liveWeather', 'yes'), false);
  assert.equal(validSetting('sound', true), false);
});

test('the metaphor sky maps to the window, and missing evidence is Unknown, not sun', () => {
  assert.deepEqual(['sun', 'clearing', 'cloud', 'overcast', 'gray', 'rain', 'fog'].map(windowWeather),
    ['clear', 'clear', 'cloud', 'cloud', 'cloud', 'rain', 'fog']);
  assert.equal(windowWeather(null), null);
  assert.equal(windowWeather('snow'), null);
  assert.deepEqual(skyFrom(null), { sky: null, word: 'Unknown', flood: null });
  assert.deepEqual(skyFrom({ sky: 'hail', word: 'Hail' }), { sky: null, word: 'Unknown', flood: null });
  assert.deepEqual(skyFrom({ sky: 'gray', word: 'Gray', flood: FLOOD }), { sky: 'gray', word: 'Gray', flood: FLOOD });
  assert.deepEqual(skyFrom({ sky: null, flood: FLOOD }), { sky: null, word: 'Unknown', flood: FLOOD },
    'the flood stands on corrections alone');
});

function fakePage({ house = 'afternoon', settings, stored = {} } = {}) {
  const listeners = new Map();
  const storage = new Map(Object.entries(stored));
  const observers = [];
  class Observer {
    constructor(fn) { this.fn = fn; observers.push(this); }
    observe(target, options) { this.target = target; this.options = options; }
  }
  const root = { dataset: house ? { house } : {} };
  const document = {
    documentElement: root,
    visibilityState: 'visible',
    querySelector: () => null,
    addEventListener: (type, fn) => listeners.set(type, fn),
  };
  const page = {
    document,
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  return { page, root, document, storage, listeners, Observer, settings, tick: () => observers.forEach((o) => o.fn()) };
}

function start(env, { fetchJson = async () => ({ sky: null, word: 'Unknown', flood: null }), now = () => pst(14), mode = 'place', scene, core = false } = {}) {
  const bus = createBus();
  const events = [];
  for (const type of ['room:time', 'rooms:setting']) bus.on(type, (detail) => events.push([type, detail]));
  const calls = [];
  const fetcher = async (path) => { calls.push(path); return fetchJson(path); };
  const state = { mode };
  const settings = core ? createSettings(bus, env.page) : env.settings;
  const ctx = { bus, mode: { getMode: () => state.mode }, settings, scene };
  const api = mount(ctx, { page: env.page, fetchJson: fetcher, now, Observer: env.Observer });
  const setMode = (to) => {
    const from = state.mode;
    state.mode = to;
    bus.emit('mode:change', { from, to, reason: 'test' });
  };
  return { bus, events, calls, api, settings, setMode };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('mount paints the room from the house hour and emits room:time when the hour crosses', async () => {
  const env = fakePage({ house: 'afternoon' });
  const { events } = start(env);
  assert.equal(env.root.dataset.roomTime, 'afternoon');
  assert.equal(env.root.dataset.rooms, 'on');
  assert.deepEqual(events, [], 'the first paint is not a crossing');
  env.root.dataset.house = 'evening';
  env.tick();
  assert.equal(env.root.dataset.roomTime, 'evening');
  assert.deepEqual(events, [['room:time', { from: 'afternoon', to: 'evening', reason: 'clock' }]]);
  assert.equal(env.root.dataset.roomFade, undefined, 'full motion cross-fades');
  env.tick();
  assert.equal(events.length, 1, 'no event without a change');
});

test('the four keys are defined in core settings, persist there, and the pick survives a reload', async () => {
  const env = fakePage({ house: 'morning' });
  const { api, settings } = start(env, { core: true });
  assert.deepEqual(api.keys, ['roomTime', 'liveWeather', 'weatherLat', 'weatherLon']);
  for (const key of api.keys) assert.equal(settings.get(key), DEFAULTS[key], key);
  api.set('roomTime', 'night');
  assert.equal(env.root.dataset.roomTime, 'night');
  env.root.dataset.house = 'afternoon';
  env.tick();
  assert.equal(env.root.dataset.roomTime, 'night', 'the clock does not move a picked room');
  assert.deepEqual([...env.storage.keys()], ['agentRoom.settings.v1'], 'only the core settings key is written');
  assert.equal(JSON.parse(env.storage.get('agentRoom.settings.v1')).roomTime, 'night');
  assert.throws(() => api.set('roomTime', 'dusk'), TypeError);
  assert.throws(() => api.set('weatherLat', 120), TypeError);
  assert.equal(rooms.get('roomTime'), 'night', 'the ES module API reads the same setting');

  const reload = fakePage({ house: 'morning', stored: Object.fromEntries(env.storage) });
  start(reload, { core: true });
  assert.equal(reload.root.dataset.roomTime, 'night', 'the picked room survives a reload');
  rooms.set('roomTime', 'auto');
  assert.equal(reload.root.dataset.roomTime, 'morning');
});

test('without core define a pick lasts for the page and nothing is stored', () => {
  const env = fakePage({ house: 'morning', settings: { get: () => undefined, set() { throw new Error('no core key'); } } });
  const { api, events } = start(env);
  api.set('roomTime', 'evening');
  assert.equal(env.root.dataset.roomTime, 'evening');
  assert.equal(env.storage.size, 0);
  assert.deepEqual(events.map(([type]) => type), ['rooms:setting', 'room:time']);
});

test('a place is applied as a pair: one read, never a new latitude with an old longitude', async () => {
  const env = fakePage();
  const reply = async (path) => (path.startsWith('/api/local-weather') ? { source: 'live', weather: 'fog' } : { sky: null });
  const { api, calls } = start(env, { core: true, fetchJson: reply });
  api.setPlace(40.71, -74.01);
  api.set('liveWeather', true);
  await settle();
  api.setPlace(37.77, -122.42);
  await settle();
  assert.deepEqual(calls.filter((p) => p.startsWith('/api/local-weather')),
    ['/api/local-weather?lat=40.71&lon=-74.01', '/api/local-weather?lat=37.77&lon=-122.42']);
  assert.throws(() => api.setPlace(37.77, null), TypeError, 'half a pair is refused');
  api.setPlace(null, null);
  await settle();
  assert.equal(calls.at(-1), '/api/local-weather');
});

test('work mode asks the server for nothing; the room reads again on return to place', async () => {
  const env = fakePage();
  let now = pst(14);
  const reply = async (path) => (path.startsWith('/api/local-weather') ? { source: 'live', weather: 'rain' } : { sky: 'fog', word: 'Fog', flood: null });
  const { api, calls, bus, setMode } = start(env, { core: true, mode: 'work', fetchJson: reply, now: () => now });
  api.set('liveWeather', true);
  bus.emit('scene:update', { snapshot: null, seq: 1 });
  bus.emit('room:navigate', { from: '#/acp', to: '#/threads/x' });
  await settle();
  assert.deepEqual(calls, [], 'no place requests in work mode');
  assert.equal(env.root.dataset.roomPaused, 'true');
  now += 1000;
  setMode('place');
  await settle();
  assert.deepEqual(calls.sort(), ['/api/local-weather', '/api/room-weather']);
  assert.equal(env.root.dataset.roomSky, 'fog');
  assert.equal(env.root.dataset.outside, 'rain');
  setMode('work');
  env.document.visibilityState = 'hidden';
  env.listeners.get('visibilitychange')();
  await settle();
  assert.equal(calls.length, 2);
});

test('with a scene producer the room never reads the sky itself (only the slate flood), and updates in place from scene:update', async () => {
  const env = fakePage();
  const scene = { latest: () => null };
  const { bus, calls } = start(env, { scene });
  await settle();
  assert.deepEqual(calls, ['/api/room-weather?part=flood'], 'the scene store will publish the sky; only the slate flood is read');
  assert.equal(env.root.dataset.roomSky, undefined);
  bus.emit('scene:update', { snapshot: { weather: { sky: 'rain', word: 'Rain', flood: null, openPulls: 3, reasons: [] } }, seq: 1 });
  assert.equal(env.root.dataset.roomSky, 'rain');
  bus.emit('scene:update', { snapshot: { weather: { sky: 'sun', word: 'Sun', flood: FLOOD, openPulls: 12, reasons: [] } }, seq: 2 });
  assert.equal(env.root.dataset.weather, 'clear');
  assert.equal(env.root.dataset.roomAlert, 'flood');
  await settle();
  assert.deepEqual(calls.filter((p) => p === '/api/room-weather'), [], 'never the full sky read');
});
test('reduced motion or transitions off cut between rooms instead of fading', () => {
  for (const settings of [
    { get: () => undefined, reducedMotion: () => true },
    { get: (k) => (k === 'transitions' ? false : undefined), reducedMotion: () => false },
  ]) {
    const env = fakePage({ house: 'morning', settings });
    start(env);
    assert.equal(env.root.dataset.roomFade, 'cut');
  }
});

test('weather paints only from real readings; a failed read keeps the sky and the flood', async () => {
  const env = fakePage();
  let next = { sky: 'gray', word: 'Gray', flood: FLOOD };
  let now = pst(14);
  const { bus, calls } = start(env, { fetchJson: async () => { if (next instanceof Error) throw next; return next; }, now: () => now });
  await settle();
  assert.deepEqual(calls, ['/api/room-weather'], 'live weather is off by default: no outside call');
  assert.equal(env.root.dataset.roomSky, 'gray');
  assert.equal(env.root.dataset.weather, 'cloud');
  assert.equal(env.root.dataset.roomAlert, 'flood');
  next = new Error('offline');
  now += SKY_READ_MS;
  bus.emit('scene:update', { snapshot: null, seq: 1 });
  await settle();
  assert.equal(env.root.dataset.roomAlert, 'flood', 'the water stays until a reading drops it');
  next = { sky: null, word: null, flood: null };
  now += SKY_READ_MS;
  bus.emit('scene:update', { snapshot: null, seq: 2 });
  await settle();
  assert.equal(env.root.dataset.roomSky, undefined);
  assert.equal(env.root.dataset.weather, undefined);
  assert.equal(env.root.dataset.roomAlert, undefined);
  bus.emit('scene:update', { snapshot: null, seq: 3 });
  bus.emit('room:navigate', { from: '#/', to: '#/acp' });
  await settle();
  assert.equal(calls.length, 3, 'at most one fallback read a minute');
  now += SKY_READ_MS;
  bus.emit('room:navigate', { from: '#/acp', to: '#/' });
  await settle();
  assert.equal(calls.length, 4, 'moving between places refreshes a stale sky');
  now += SKY_READ_MS;
  env.listeners.get('visibilitychange')();
  await settle();
  assert.equal(calls.length, 5, 'coming back to the page refreshes a stale sky');
});

test('a scene snapshot that carries weather is used as is, and the full fallback read stops for good', async () => {
  const env = fakePage();
  let now = pst(14);
  const { bus, calls } = start(env, { now: () => now, scene: { latest: () => ({ weather: { sky: 'rain', word: 'Rain', flood: null } }) } });
  await settle();
  assert.deepEqual(calls.filter((p) => p === '/api/room-weather'), []);
  assert.equal(env.root.dataset.roomSky, 'rain');
  assert.equal(env.root.dataset.weather, 'rain');
  bus.emit('scene:update', { snapshot: { weather: { sky: 'fog', word: 'Fog', flood: null } }, seq: 1 });
  now += SKY_READ_MS;
  bus.emit('scene:update', { snapshot: null, seq: 2, error: 'timeout' });
  bus.emit('room:navigate', { from: '#/', to: '#/acp' });
  await settle();
  assert.deepEqual(calls.filter((p) => p === '/api/room-weather'), []);
  assert.equal(env.root.dataset.roomSky, 'fog');
});

test('live weather goes to the porch, labelled Outside; the window keeps the metaphor sky', async () => {
  const env = fakePage();
  let now = pst(14);
  const replies = { '/api/room-weather': { sky: 'sun', word: 'Sun', flood: null } };
  let outside = { source: 'live', weather: 'snow', at: '2026-12-05T22:00:00.000Z' };
  const { api, calls } = start(env, { fetchJson: async (path) => replies[path] ?? outside, now: () => now });
  await settle();
  assert.equal(env.root.dataset.weather, 'clear');
  assert.equal(env.root.dataset.outside, undefined);
  api.set('liveWeather', true);
  await settle();
  assert.equal(env.root.dataset.weather, 'clear', 'never on the window');
  assert.equal(env.root.dataset.outside, 'snow');
  assert.deepEqual(calls.filter((p) => p.startsWith('/api/local-weather')), ['/api/local-weather']);
  api.set('weatherLat', 37.77);
  api.set('weatherLon', -122.42);
  await wait(5);
  await settle();
  assert.equal(calls.at(-1), '/api/local-weather?lat=37.77&lon=-122.42', 'the place Warren typed, and nothing else');
  outside = { source: 'fallback', weather: 'clear', reason: 'no location' };
  now += LIVE_READ_MS;
  api.set('weatherLon', -122.4);
  await wait(5);
  await settle();
  assert.equal(env.root.dataset.outside, undefined, 'the static fallback is not shown as a sky');
  api.set('liveWeather', false);
  assert.equal(env.root.dataset.outside, undefined);
  assert.equal(env.root.dataset.weather, 'clear');
});

test('a live reading reads as a word, a stale one says earlier, and the fallback says Unknown', () => {
  assert.deepEqual(readLive({ source: 'live', weather: 'storm' }), { weather: 'storm', word: 'Storm' });
  assert.deepEqual(readLive({ source: 'live', weather: 'rain', stale: true }), { weather: 'rain', word: 'Rain, earlier' });
  assert.deepEqual(readLive({ source: 'fallback', weather: 'clear' }), { weather: null, word: 'Unknown' });
  assert.equal(readLive({ weather: 'hail' }), null);
  assert.equal(placeQuery(37.77, -122.42), '?lat=37.77&lon=-122.42');
  assert.equal(placeQuery(null, -122.42), '');
});

test('motion pauses when the page is hidden or the room is in work mode', () => {
  const env = fakePage();
  const { bus } = start(env, { mode: 'work' });
  assert.equal(env.root.dataset.roomPaused, 'true');
  const place = fakePage();
  start(place);
  assert.equal(place.root.dataset.roomPaused, undefined);
  place.document.visibilityState = 'hidden';
  place.listeners.get('visibilitychange')();
  assert.equal(place.root.dataset.roomPaused, 'true');
  bus.emit('mode:change', { from: 'work', to: 'place' });
});

test('the layers are built once per host; the advisory is a polite status, exposed before it speaks', (t) => {
  installDom(t);
  const { document } = globalThis;
  const proto = Object.getPrototypeOf(document.createElement('div'));
  proto.prepend ??= function prepend(node) { this.append(node); };
  proto.after ??= function after(...nodes) { this.parentNode.append(...nodes); };
  const tableau = document.createElement('div');
  tableau.id = 'tableau';
  const room = document.createElement('div');
  room.className = 'tableau-room';
  const pane = document.createElement('div');
  pane.className = 'tableau-window';
  room.append(pane);
  tableau.append(room);
  const porch = document.createElement('section');
  porch.id = 'room-porch';
  document.body.append(tableau, porch);
  const doc = { ...document, querySelector: (s) => document.body.querySelector(s) };
  const fx = buildFx(doc);
  buildFx(doc, fx);
  assert.equal(document.body.querySelectorAll('.room-atmos').length, 1);
  assert.equal(document.body.querySelectorAll('.room-glass').length, 1);
  assert.equal(document.body.querySelectorAll('.room-beam').length, 2);
  assert.equal(document.body.querySelectorAll('.room-outside').length, 1);
  assert.equal(document.body.querySelector('.room-atmos').getAttribute('aria-hidden'), 'true');
  const box = document.body.querySelector('.room-advisory');
  const plate = box.querySelector('.room-advisory-plate');
  assert.equal(box.getAttribute('role'), 'status');
  assert.equal(box.parentNode, tableau, 'not inside the aria-hidden room');
  assert.equal(box.hidden, false, 'the live region itself is never hidden');
  assert.equal(plate.hidden, true, 'the hidden plate keeps the dry region silent');
  assert.equal(box.querySelector('.room-advisory-line').textContent, '');
  paintAdvisory(fx, FLOOD);
  assert.equal(plate.hidden, false);
  assert.equal(box.textContent, `Weather alert${FLOOD}`);
  paintAdvisory(fx, null);
  assert.equal(plate.hidden, true);
  assert.equal(box.querySelector('.room-advisory-line').textContent, '');
  const out = porch.querySelector('.room-outside');
  assert.equal(out.hidden, true);
  paintOutside(fx, { weather: 'snow', word: 'Snow' });
  assert.equal(out.hidden, false);
  assert.equal(out.textContent, 'OutsideSnow');
  paintOutside(fx, null);
  assert.equal(out.hidden, true);
  paintChip(fx, 'Unknown');
});

test('every animation moves only transform or opacity, and reduced motion stops them', () => {
  const frames = [...CSS.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\n\}/g)].map((m) => m[1]);
  assert.ok(frames.length >= 4);
  for (const body of frames) {
    const props = [...body.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
    for (const prop of props) assert.ok(['transform', 'opacity'].includes(prop), `keyframes animate ${prop}`);
  }
  const transitions = [...CSS.matchAll(/transition:\s*([a-z-]+)/g)].map((m) => m[1]);
  for (const prop of transitions) assert.ok(['opacity', 'none'].includes(prop), `transition on ${prop}`);
  assert.match(CSS, /:root\[data-motion="reduced"\] :is\(\.room-atmos, \.room-glass, \.room-beam\) \*/);
  assert.match(CSS, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(CSS, /:root\[data-room-paused\]/);
  assert.match(CSS, /:root\[data-room-mode="work"\] :is\(\.room-atmos, \.room-glass, \.room-beam\) \*/);
  assert.doesNotMatch(CSS, /#6f6e78/i, 'no low-contrast faint grey for text');
  assert.match(CSS, /:root:not\(\[data-room-mode="place"\]\) :is\(\.room-atmos, \.room-glass, \.room-beam, \.room-sky, \.room-outside, \.room-advisory-plate\) \{\s*display: none !important;/,
    'work mode never sees room light, weather or the sky chip');
  for (const room of ROOMS) assert.match(CSS, new RegExp(`:root\\[data-room-mode="place"\\]\\[data-room-time="${room}"\\] \\{`), `${room} tokens are place only`);
  assert.doesNotMatch(CSS, /^\.room-(fog i:(first|last)-child|water i) \{[^}]*animation:/m, 'hidden fog and water do not animate');
  assert.doesNotMatch(CSS, /data-outside/, 'the outside sky never paints the window');
});

test('a typed place is two numbers in range, or both empty; half a pair is an error, not a request', () => {
  assert.deepEqual(readPlace(' 37.77 ', '-122.42'), { lat: 37.77, lon: -122.42 });
  assert.deepEqual(readPlace('', '  '), { lat: null, lon: null });
  assert.deepEqual(readPlace('37.7', ''), { error: 'Enter both numbers, or clear both.' });
  assert.deepEqual(readPlace('', '-122'), { error: 'Enter both numbers, or clear both.' });
  assert.deepEqual(readPlace('91', '0'), { error: 'Latitude runs from -90 to 90.' });
  assert.deepEqual(readPlace('north', '0'), { error: 'Latitude runs from -90 to 90.' });
  assert.deepEqual(readPlace('0', '181'), { error: 'Longitude runs from -180 to 180.' });
});
