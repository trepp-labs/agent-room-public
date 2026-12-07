import assert from 'node:assert/strict';
import test from 'node:test';
import { createBus } from '../src/ui/wave/core/bus.js';
import { createSettings } from '../src/ui/wave/core/settings.js';

function page(saved) {
  const target = new EventTarget();
  const media = Object.assign(new EventTarget(), { matches: false });
  const store = { value: saved };
  Object.assign(target, {
    document: { documentElement: { dataset: {} } },
    matchMedia: () => media,
    localStorage: { getItem: () => store.value, setItem: (_key, value) => { store.value = value; } },
  });
  return { target, store };
}

const ROOMS = ['auto', 'morning', 'afternoon', 'evening', 'night'];
const roomTime = (v) => ROOMS.includes(v);
const bool = (v) => typeof v === 'boolean';

test('a lane can define its own setting, read the saved value and persist changes', () => {
  const { target, store } = page('{"roomTime":"night","osNotices":"yes"}');
  const bus = createBus();
  const settings = createSettings(bus, target);
  assert.equal(settings.get('roomTime'), undefined);
  assert.throws(() => settings.set('roomTime', 'night'), TypeError);
  assert.equal(settings.define('roomTime', 'auto', roomTime), 'night');
  assert.equal(settings.define('osNotices', false, bool), false, 'invalid saved value falls back');
  const seen = [];
  settings.subscribe((d) => seen.push(d.key));
  settings.set('roomTime', 'morning');
  assert.equal(settings.get('roomTime'), 'morning');
  assert.equal(JSON.parse(store.value).roomTime, 'morning');
  assert.deepEqual(seen, ['roomTime']);
  assert.throws(() => settings.set('roomTime', 'noon'), TypeError);
  settings.set('sound', true);
  assert.equal(JSON.parse(store.value).roomTime, 'morning', 'core writes keep lane keys');
});

test('define refuses core keys, bad names, bad defaults and conflicting redefinition', () => {
  const settings = createSettings(createBus(), page(null).target);
  assert.throws(() => settings.define('sound', false, bool), TypeError);
  assert.throws(() => settings.define('Bad-Name', false, bool), TypeError);
  assert.throws(() => settings.define('liveWeather', 'no', bool), TypeError);
  assert.equal(settings.define('liveWeather', false, bool), false);
  assert.equal(settings.define('liveWeather', false, bool), false, 'same definition is idempotent');
  assert.throws(() => settings.define('liveWeather', true, bool), TypeError);
});

test('a core write before a lane registers keeps that lane\'s saved value', () => {
  // A key no other test registers: the registry is module-wide.
  const { target, store } = page('{"lateLaneShelf":"open"}');
  const settings = createSettings(createBus(), target);
  assert.equal(settings.get('lateLaneShelf'), undefined, 'not registered yet');
  assert.throws(() => settings.set('lateLaneShelf', 'open'), TypeError);
  settings.set('sound', true);
  assert.equal(JSON.parse(store.value).lateLaneShelf, 'open');
  const shelf = (v) => v === 'open' || v === 'closed';
  assert.equal(settings.define('lateLaneShelf', 'closed', shelf), 'open');
  assert.equal(settings.get('sound'), true);
});
