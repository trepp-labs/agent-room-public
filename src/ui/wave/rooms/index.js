// Rooms: the house light follows the hour, and the weather follows the pulls and the corrections.
// html[data-room-time] is the room (morning, afternoon, evening, night). It follows the Pacific house hour
// (html[data-house], painted by house-light.js) unless Warren picks a room (roomTime, a core setting).
// html[data-room-sky] is Warren's metaphor sky, only from real evidence. No evidence: no attribute, and the word is Unknown.
// html[data-weather] is what the window shows: the metaphor sky, always.
// html[data-outside] is the real sky outside (liveWeather on), shown only on the porch, labelled Outside.
// html[data-room-alert="flood"] holds the flash flood advisory until the reading drops it. It is not a banner.
// Room light and weather are scoped to place mode in CSS, and nothing here asks the server while in work mode.
import { houseLightName, housePhase } from '../../house-light.js';
import { roomFieldset, roomPill } from './controls.js';
import { ROOMS, buildFx, paintAdvisory, paintChip, paintOutside, skyChip } from './weather-fx.js';

export { ROOMS };
export const DEFAULTS = Object.freeze({ roomTime: 'auto', liveWeather: false, weatherLat: null, weatherLon: null });
export const SKY_READ_MS = 60_000;
export const LIVE_READ_MS = 15 * 60_000;
const SKIES = new Set(['sun', 'cloud', 'rain', 'fog', 'overcast', 'clearing', 'gray']);
const LIVE = new Set(['clear', 'cloud', 'rain', 'fog', 'snow', 'storm']);
const WINDOW = { sun: 'clear', clearing: 'clear', cloud: 'cloud', overcast: 'cloud', gray: 'cloud', rain: 'rain', fog: 'fog' };

// One validator per key, the same function every time, as core settings.define requires.
const CHECKS = Object.freeze({
  roomTime: (value) => value === 'auto' || ROOMS.includes(value),
  liveWeather: (value) => typeof value === 'boolean',
  weatherLat: (value) => value === null || (Number.isFinite(value) && Math.abs(value) <= 90),
  weatherLon: (value) => value === null || (Number.isFinite(value) && Math.abs(value) <= 180),
});

export function validSetting(key, value) {
  return Object.hasOwn(CHECKS, key) && CHECKS[key](value);
}

// A manual pick wins. Otherwise the house hour the header already shows. Without one, the same Pacific calculation.
export function roomFor({ pick = 'auto', house, now = Date.now() } = {}) {
  if (ROOMS.includes(pick)) return pick;
  if (ROOMS.includes(house)) return house;
  return housePhase(now);
}

// The metaphor sky as the window shows it. Unknown stays unknown.
export function windowWeather(sky) {
  return WINDOW[sky] ?? null;
}

export function skyFrom(reading) {
  const sky = SKIES.has(reading?.sky) ? reading.sky : null;
  const flood = typeof reading?.flood === 'string' && reading.flood ? reading.flood : null;
  const word = sky ? reading.word || sky[0].toUpperCase() + sky.slice(1) : 'Unknown';
  return { sky, word, flood };
}

// A live reading for the porch. The server's static fallback is not a sky: the porch says Unknown.
export function readLive(reading) {
  if (!LIVE.has(reading?.weather)) return null;
  if (reading.source !== 'live') return { weather: null, word: 'Unknown' };
  const word = reading.weather[0].toUpperCase() + reading.weather.slice(1);
  return { weather: reading.weather, word: reading.stale ? `${word}, earlier` : word };
}

// Core settings own persistence: the keys are defined there once. An older core without define keeps a pick
// for this page only and saves nothing.
export function createRoomsStore(settings) {
  const shared = typeof settings?.define === 'function';
  if (shared) for (const [key, check] of Object.entries(CHECKS)) settings.define(key, DEFAULTS[key], check);
  let values = { ...DEFAULTS };
  return {
    shared,
    get: (key) => (shared ? settings.get(key) : values[key]),
    set(key, value) {
      if (!validSetting(key, value)) throw new TypeError(`invalid rooms setting: ${key}`);
      if (shared) settings.set(key, value);
      else values = { ...values, [key]: value };
    },
  };
}

// The app's work routes (app.js route()): a thread, the room inbox, ACP. Everything else, a seat's profile
// (#/agents/<id>) included, is a place: core mode never counts #view-agent as work.
export function workRoute(hash = '') {
  return /^#\/(threads\/|inbox$|acp)/.test(hash);
}

// The view app.js shows for a work route once that route has resolved.
export function routeView(hash = '') {
  if (/^#\/threads\//.test(hash)) return '#view-thread';
  if (hash === '#/inbox') return '#view-room-inbox';
  if (/^#\/acp/.test(hash)) return '#view-acp';
  return null;
}

// The place Warren typed, as a query. No place: the server uses its own setting or the fixed fallback.
export function placeQuery(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) ? `?lat=${lat}&lon=${lon}` : '';
}

async function getJson(path) {
  const response = await fetch(path, { headers: { accept: 'application/json' }, cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// The live API for other lanes, as an ES module: import { rooms } from '/ui/wave/rooms/index.js'.
export const rooms = { get: () => undefined, set() {}, setPlace() {} };

export default function mount(ctx, {
  page = globalThis.window,
  fetchJson = getJson,
  now = () => Date.now(),
  Observer = page?.MutationObserver,
} = {}) {
  const { bus, mode, settings } = ctx;
  const doc = page.document;
  const root = doc.documentElement;
  const store = createRoomsStore(settings);
  const fx = buildFx(doc);
  const pills = [];
  const fieldsets = [];
  let room = null;
  let skyAt = -Infinity;
  let liveAt = -Infinity;
  let skySeq = 0;
  let liveSeq = 0;
  let sceneWeather = false;
  let placeQueued = false;
  let owed = false;
  let metaphor = { sky: null, word: 'Unknown', flood: null };
  let slateFlood = null;
  let live = null;
  let starting = true;

  function set(name, value) {
    if (value == null) delete root.dataset[name];
    else if (root.dataset[name] !== value) root.dataset[name] = value;
  }

  const cut = () => (settings?.get?.('transitions') === false || settings?.reducedMotion?.() ? 'cut' : null);
  // Requests belong to a visible place: never in work mode, never while hidden. On a cold start a work route
  // counts as work until its navigation completes: the route's own view is showing, or the route failed and the
  // app fell back to Home (its "Could not open…" notice). A mode change alone (focus in Steer and out again) does
  // not count, and there is no timer: a slow thread stays quiet for as long as it loads. From then on core mode
  // (html[data-room-mode]) alone decides.
  const routeFailed = () => {
    const notice = doc.querySelector?.('#notice');
    return Boolean(notice && !notice.hidden && /^Could not /.test(notice.textContent ?? ''));
  };
  const routeShown = (hash) => {
    const view = routeView(hash) && doc.querySelector?.(routeView(hash));
    return Boolean(view && !view.hidden && !view.closest?.('[hidden]'));
  };
  function guarded() {
    const hash = page.location?.hash;
    if (!starting || !workRoute(hash)) return false;
    if (routeFailed() || routeShown(hash)) {
      starting = false;
      return false;
    }
    return true;
  }
  const visiblePlace = () => mode?.getMode?.() !== 'work' && !guarded() && doc.visibilityState !== 'hidden';
  // A scene store is the sky's one producer. Ours adds only Warren's correction flood on top of it.
  const sceneProducer = () => Boolean(ctx.scene ?? page.__agentRoomWave?.scene);
  // Either rule raises the advisory: the scene's (open pulls) or Warren's (two corrections, then a bad one).
  const flood = () => metaphor.flood ?? (sceneWeather || sceneProducer() ? slateFlood : null);

  function paintRoom(reason) {
    const next = roomFor({ pick: store.get('roomTime'), house: root.dataset.house, now: now() });
    for (const pill of pills) pill.paint(houseLightName(next));
    if (next === room) return;
    const from = room;
    room = next;
    // A pick or an hour crossing cross-fades; transitions off or reduced motion cut.
    set('roomFade', cut());
    set('roomTime', next);
    if (from) bus.emit('room:time', { from, to: next, reason });
  }

  function paintWeather() {
    set('roomSky', metaphor.sky);
    set('weather', windowWeather(metaphor.sky));
    set('roomAlert', flood() ? 'flood' : null);
    const outside = store.get('liveWeather') ? live : null;
    set('outside', outside?.weather ?? null);
    paintChip(fx, metaphor.word);
    paintAdvisory(fx, flood());
    paintOutside(fx, outside);
  }

  function paintPause() {
    set('roomPaused', visiblePlace() ? null : 'true');
  }

  // With a scene store: only the slate's flood (no Board read). Without one: the whole metaphor sky.
  // On a scene update, a return to the page or a move between places, at most once a minute.
  async function fetchSky(force = false) {
    if (!visiblePlace()) {
      owed = true;
      return;
    }
    if (!force && now() - skyAt < SKY_READ_MS) return;
    skyAt = now();
    const scene = sceneWeather || sceneProducer();
    const seq = ++skySeq;
    try {
      const reading = await fetchJson(scene ? '/api/room-weather?part=flood' : '/api/room-weather');
      if (seq !== skySeq) return;
      if (scene) {
        // An unreadable slate keeps the advisory as it was.
        if (reading?.slate !== 'unreadable') slateFlood = skyFrom(reading).flood;
      } else if (!sceneWeather) {
        metaphor = skyFrom(reading);
      }
      paintWeather();
    } catch {
      // A missed read keeps the last sky and the advisory. A failed read is not a dry day.
    }
  }

  async function readLiveWeather(force = false) {
    if (!store.get('liveWeather')) {
      liveSeq += 1;
      live = null;
      paintWeather();
      return;
    }
    if (!visiblePlace()) {
      owed = true;
      return;
    }
    if (!force && now() - liveAt < LIVE_READ_MS) return;
    liveAt = now();
    const seq = ++liveSeq;
    try {
      const reading = await fetchJson(`/api/local-weather${placeQuery(store.get('weatherLat'), store.get('weatherLon'))}`);
      if (seq !== liveSeq || !store.get('liveWeather')) return;
      live = readLive(reading);
      paintWeather();
    } catch {
      // Keep the last outside sky.
    }
  }

  function backInPlace() {
    paintPause();
    if (!visiblePlace()) return;
    paintRoom('clock');
    const force = owed;
    owed = false;
    void fetchSky(force);
    void readLiveWeather(force);
  }

  function onScene(snapshot) {
    if (snapshot && Object.hasOwn(snapshot, 'weather')) {
      sceneWeather = true;
      metaphor = skyFrom(snapshot.weather);
      paintWeather();
    }
    void fetchSky();
    void readLiveWeather();
  }

  function onSetting(key) {
    if (!Object.hasOwn(CHECKS, key) && key !== 'transitions' && key !== 'motion') return;
    for (const box of [...pills, ...fieldsets]) box.sync();
    if (key === 'roomTime') paintRoom('pick');
    // The switch and the place (setPlace writes both numbers) share one read, taken once every change is in.
    if ((key === 'liveWeather' || key === 'weatherLat' || key === 'weatherLon') && !placeQueued) {
      placeQueued = true;
      queueMicrotask(() => {
        placeQueued = false;
        void readLiveWeather(true);
      });
    }
    if (key === 'transitions' || key === 'motion') set('roomFade', cut());
  }

  const api = {
    keys: Object.keys(DEFAULTS),
    get: (key) => store.get(key),
    set(key, value) {
      const previous = store.get(key);
      store.set(key, value);
      if (store.shared || previous === store.get(key)) return;
      bus.emit('rooms:setting', { key, value, previous });
      onSetting(key);
    },
    // The pair is written together, so a read never sees a new latitude with an old longitude.
    setPlace(lat, lon) {
      if (!validSetting('weatherLat', lat) || !validSetting('weatherLon', lon) || (lat === null) !== (lon === null)) {
        throw new TypeError('a place is two numbers, or none');
      }
      api.set('weatherLat', lat);
      api.set('weatherLon', lon);
    },
  };
  Object.assign(rooms, api);

  // The header label is the room pill: it follows the picked room, carries the sky word, and opens the controls.
  const legacy = doc.querySelector('#house-light');
  if (legacy && !legacy.dataset.roomPill) {
    legacy.dataset.roomPill = '1';
    // The header keeps the old label's width: the sky is the pane icon here, and its word is read out, not shown.
    const chip = skyChip(doc);
    chip.classList.add('room-sky--icon');
    fx.chips.push(chip);
    const pill = roomPill(doc, api, chip);
    legacy.after(pill.node);
    pills.push(pill);
  }

  // The Settings panel offers a slot; fill each one it creates.
  function fillSlots() {
    for (const slot of doc.querySelectorAll?.('[data-wave-settings-slot]') ?? []) {
      if (slot.querySelector('[data-room-settings]')) continue;
      const set = roomFieldset(doc, api);
      slot.append(set.node);
      fieldsets.push(set);
    }
  }

  // The legacy house label defaults to "Sun" with no evidence and follows only the clock; the pill replaces both.
  set('rooms', 'on');
  paintRoom('clock');
  paintPause();
  paintWeather();
  fillSlots();
  if (Observer) {
    new Observer(() => paintRoom('clock')).observe(root, { attributes: true, attributeFilter: ['data-house'] });
    if (doc.body) new Observer(fillSlots).observe(doc.body, { childList: true, subtree: true });
  }
  doc.addEventListener('visibilitychange', backInPlace);
  // The app's failed route: Home is shown and the notice says so (app.js route() catch, or a failed start).
  const notice = doc.querySelector?.('#notice');
  if (notice && Observer) {
    const watch = new Observer(() => {
      if (!starting) watch.disconnect();
      else if (routeFailed()) {
        watch.disconnect();
        backInPlace();
      }
    });
    watch.observe(notice, { attributes: true, attributeFilter: ['hidden'], childList: true, characterData: true, subtree: true });
  }
  bus.on('mode:change', backInPlace);
  // A move off a work route is a return to place: read anything owed.
  bus.on('room:navigate', backInPlace);
  bus.on('scene:update', (detail) => {
    buildFx(doc, fx);
    onScene(detail?.snapshot);
  });
  bus.on('settings:change', ({ key }) => onSetting(key));
  const latest = ctx.scene?.latest?.() ?? page.__agentRoomWave?.scene?.latest?.();
  if (latest) onScene(latest);
  else {
    void fetchSky(true);
    void readLiveWeather(true);
  }
  return api;
}
