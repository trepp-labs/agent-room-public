// Property tests for wave settings (#263: core refused any key outside its fixed defaults, so lane
// keys such as roomTime and osNotices could not persist). Random operation sequences across two
// tabs that share one localStorage check what must always hold, not one hand-picked path.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createBus } from '../src/ui/wave/core/bus.js';
import { createSettings } from '../src/ui/wave/core/settings.js';

const STORAGE_KEY = 'agentRoom.settings.v1';

// Small seeded PRNG so a failure names a seed that replays exactly.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rand, list) => list[Math.floor(rand() * list.length)];

// Two tabs on one origin: one localStorage, and a write in one tab fires 'storage' in the other.
function browser(initial) {
  const tabs = [];
  const storage = {
    value: initial,
    getItem: () => storage.value,
    setItem(_key, value) {
      storage.value = value;
      const writer = tabs.find((tab) => tab.writing);
      for (const tab of tabs) {
        if (tab === writer) continue;
        tab.target.dispatchEvent(Object.assign(new Event('storage'), { key: STORAGE_KEY, storageArea: storage }));
      }
    },
  };
  const tab = () => {
    const target = new EventTarget();
    const media = Object.assign(new EventTarget(), { matches: false });
    Object.assign(target, {
      document: { documentElement: { dataset: {} } },
      matchMedia: () => media,
      localStorage: storage,
    });
    const bus = createBus();
    const changes = [];
    bus.on('settings:change', (change) => changes.push(change));
    const entry = { target, writing: false, changes };
    entry.settings = createSettings(bus, target);
    entry.set = (key, value) => {
      entry.writing = true;
      try { entry.settings.set(key, value); } finally { entry.writing = false; }
    };
    tabs.push(entry);
    return entry;
  };
  return { storage, tab, saved: () => JSON.parse(storage.value) };
}

// A tab that only reads: its own page, the same stored text, no storage events.
function reader(value) {
  const target = new EventTarget();
  Object.assign(target, {
    document: { documentElement: { dataset: {} } },
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
    localStorage: { getItem: () => value, setItem() {} },
  });
  return createSettings(createBus(), target);
}

const CORE = {
  sound: [true, false], music: [true, false], transitions: [true, false], skipEntrance: [true, false],
  motion: ['system', 'full', 'reduced'], tourDismissedAt: [null, 0, 1733400000000],
};
const BAD = {
  sound: ['yes', 1, null], motion: ['slow', '', null], tourDismissedAt: [-1, 1.5, '0', Number.MAX_SAFE_INTEGER + 2],
};

test('random writes from two tabs: every key keeps its last written value, and the store never loses a key', () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    const rand = rng(seed);
    // A lane key per seed, because definitions are module-wide.
    const lane = `propLane${seed}`;
    const laneValues = ['auto', 'morning', 'night'];
    // Real tabs each load their own module; here they share one, so they share one check too.
    const laneCheck = (v) => laneValues.includes(v);
    const foreign = { propUnregistered: `kept-${seed}`, [`laterLane${seed}`]: 3 };
    const b = browser(JSON.stringify(foreign));
    const tabs = [b.tab(), b.tab()];
    const expected = { ...foreign };
    const definedIn = new Set();
    for (let step = 0; step < 40; step += 1) {
      const tab = pick(rand, tabs);
      const roll = rand();
      const where = `seed ${seed} step ${step}`;
      if (roll < 0.15 && !definedIn.has(tab)) {
        const value = tab.settings.define(lane, 'auto', laneCheck);
        definedIn.add(tab);
        assert.equal(value, expected[lane] ?? 'auto', `${where}: define reads the saved lane value`);
      } else if (roll < 0.35) {
        const key = pick(rand, Object.keys(BAD));
        const before = b.storage.value;
        assert.throws(() => tab.set(key, pick(rand, BAD[key])), TypeError, `${where}: bad ${key}`);
        assert.equal(b.storage.value, before, `${where}: a refused write leaves storage alone`);
      } else if (roll < 0.5) {
        const value = pick(rand, laneValues);
        if (definedIn.size > 0) {
          // Definitions are module-wide: once any tab defines the key, every tab may write it.
          tab.set(lane, value);
          expected[lane] = value;
        } else {
          assert.throws(() => tab.set(lane, value), TypeError, `${where}: unregistered key`);
        }
      } else {
        const key = pick(rand, Object.keys(CORE));
        const value = pick(rand, CORE[key]);
        tab.set(key, value);
        expected[key] = value;
      }
      // A tab opened now reads back every value written so far, and no foreign key was dropped.
      const saved = b.storage.value ? b.saved() : {};
      for (const [key, value] of Object.entries(foreign)) assert.deepEqual(saved[key], value, `${where}: kept ${key}`);
      const fresh = reader(b.storage.value);
      for (const [key, value] of Object.entries(expected)) {
        if (key in foreign) continue;
        if (key === lane && definedIn.size === 0) continue;
        assert.deepEqual(fresh.get(key), value, `${where}: a new tab reads ${key}`);
      }
      // Both tabs agree with storage on every key they know.
      for (const other of tabs) {
        for (const [key, value] of Object.entries(expected)) {
          if (key in foreign) continue;
          if (key === lane && !definedIn.has(other)) continue; // that tab's lane has not mounted
          assert.deepEqual(other.settings.get(key), value, `${where}: tab sees ${key}`);
        }
      }
    }
  }
});

test('settings:change fires once per real change and never for a repeat of the same value', () => {
  for (let seed = 100; seed < 130; seed += 1) {
    const rand = rng(seed);
    const b = browser(null);
    const tab = b.tab();
    let current = tab.settings.all();
    for (let step = 0; step < 30; step += 1) {
      const key = pick(rand, Object.keys(CORE));
      const value = pick(rand, CORE[key]);
      const before = tab.changes.length;
      tab.set(key, value);
      const fired = tab.changes.slice(before);
      if (current[key] === value) assert.deepEqual(fired, [], `seed ${seed}: repeat of ${key}`);
      else assert.deepEqual(fired, [{ key, value, previous: current[key] }], `seed ${seed}: change of ${key}`);
      current = tab.settings.all();
    }
  }
});

test('any stored garbage reads as the defaults plus whatever is still valid, and never throws', () => {
  const garbage = [
    'null', '[]', '"x"', '42', '{', '{"sound":"yes"}', '{"__proto__":{"sound":true}}',
    '{"sound":true,"motion":"warp"}', '{"tourDismissedAt":-5}', JSON.stringify({ sound: true, extra: { deep: 1 } }),
  ];
  for (const raw of garbage) {
    const b = browser(raw);
    const tab = b.tab();
    const all = tab.settings.all();
    assert.equal(typeof all.sound, 'boolean', raw);
    assert.ok(['system', 'full', 'reduced'].includes(all.motion), raw);
    assert.ok(all.tourDismissedAt === null || Number.isSafeInteger(all.tourDismissedAt), raw);
    assert.equal(Object.getPrototypeOf(all), Object.prototype, `${raw}: no prototype pollution`);
    assert.equal({}.sound, undefined, `${raw}: Object.prototype untouched`);
    tab.set('music', true);
    const saved = b.saved();
    assert.equal(saved.music, true, raw);
    assert.equal(typeof saved, 'object', raw);
    assert.ok(!Array.isArray(saved), `${raw}: a stored array is replaced by a record`);
  }
});
