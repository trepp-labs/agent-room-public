const STORAGE_KEY = 'agentRoom.settings.v1';
const DEFAULTS = Object.freeze({
  sound: false, music: false, motion: 'system', transitions: true,
  tourDone: false, tourDismissedAt: null, skipEntrance: false,
});

// Lanes register their own keys with settings.define(); core keys stay fixed.
const defined = new Map();
const keys = () => [...Object.keys(DEFAULTS), ...defined.keys()];

function valid(key, value) {
  if (defined.has(key)) return defined.get(key).check(value);
  if (!Object.hasOwn(DEFAULTS, key)) return false;
  if (key === 'motion') return ['system', 'full', 'reduced'].includes(value);
  if (key === 'tourDismissedAt') return value === null || (Number.isSafeInteger(value) && value >= 0);
  return typeof value === 'boolean';
}

function readSettings(page, fallback = DEFAULTS) {
  const values = { ...fallback };
  for (const [key, entry] of defined) if (!Object.hasOwn(values, key)) values[key] = entry.fallback;
  try {
    const saved = JSON.parse(page.localStorage.getItem(STORAGE_KEY));
    for (const key of keys()) {
      if (valid(key, saved?.[key])) values[key] = saved[key];
    }
  } catch {
    // Keep the fallback when storage is unavailable or corrupt.
  }
  return values;
}

// Keys a lane has not registered yet stay in the record, so an early core
// write never erases a preference that a later-mounting lane will read.
function savedRecord(page) {
  try {
    const saved = JSON.parse(page.localStorage.getItem(STORAGE_KEY));
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

export function createSettings(bus, page = window) {
  let values = readSettings(page);
  let unsaved = {};
  const media = page.matchMedia('(prefers-reduced-motion: reduce)');
  const reducedMotion = () => values.motion === 'reduced' || (values.motion === 'system' && media.matches);
  const paintMotion = () => {
    page.document.documentElement.dataset.motion = reducedMotion() ? 'reduced' : 'full';
  };
  media.addEventListener('change', paintMotion);
  paintMotion();

  function apply(next) {
    const previous = values;
    values = next;
    if (next.motion !== previous.motion) paintMotion();
    for (const key of keys()) {
      if (next[key] !== previous[key]) bus.emit('settings:change', { key, value: next[key], previous: previous[key] });
    }
  }
  page.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    try {
      if (event.storageArea !== page.localStorage) return;
    } catch {
      return;
    }
    apply({ ...readSettings(page), ...unsaved });
  });

  let interacted = false;
  function unlock(event) {
    if (!event.isTrusted) return;
    interacted = true;
    page.removeEventListener('pointerdown', unlock, true);
    page.removeEventListener('keydown', unlock, true);
  }
  page.addEventListener('pointerdown', unlock, true);
  page.addEventListener('keydown', unlock, true);

  return {
    get: (key) => Object.hasOwn(values, key) ? values[key] : undefined,
    set(key, value) {
      if (!valid(key, value)) throw new TypeError(`invalid wave setting: ${key}`);
      const stored = readSettings(page, values);
      if (stored[key] !== value || Object.hasOwn(unsaved, key)) unsaved[key] = value;
      const next = { ...stored, ...unsaved };
      if (Object.keys(unsaved).length) {
        try {
          page.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...savedRecord(page), ...next }));
          unsaved = {};
        } catch {
          // The current page keeps the change if storage is unavailable.
        }
      }
      apply(next);
    },
    define(key, fallback, check) {
      if (typeof key !== 'string' || !/^[a-z][A-Za-z0-9]*$/.test(key)) throw new TypeError(`invalid wave setting name: ${key}`);
      if (Object.hasOwn(DEFAULTS, key)) throw new TypeError(`core wave setting: ${key}`);
      if (typeof check !== 'function' || !check(fallback)) throw new TypeError(`invalid default for wave setting: ${key}`);
      const known = defined.get(key);
      if (known && (known.fallback !== fallback || known.check !== check)) throw new TypeError(`wave setting already defined: ${key}`);
      if (!known) defined.set(key, { fallback, check });
      values = { ...readSettings(page, values), ...unsaved };
      return values[key];
    },
    subscribe: (fn) => bus.on('settings:change', fn),
    all: () => ({ ...values }),
    reducedMotion,
    userHasInteracted: () => interacted,
  };
}
