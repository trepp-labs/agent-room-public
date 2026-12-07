// Shared fakes for wave lane tests (contract C5). New tests use these instead of inventing their own.
const kebab = (key) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

// A bus like core's, that also records every emit: bus.events is [[type, detail], ...].
export function fakeBus() {
  const handlers = new Map();
  const events = [];
  return {
    events,
    emitted: (type) => events.filter(([t]) => t === type).map(([, detail]) => detail),
    on(type, fn) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(fn);
      return () => handlers.get(type).delete(fn);
    },
    emit(type, detail) {
      events.push([type, detail]);
      for (const fn of [...(handlers.get(type) ?? [])]) fn(detail);
    },
  };
}

// Core settings, minus storage: initial values act as the saved record. interact() is the first trusted press.
// Core keys use the same validators as src/ui/wave/core/settings.js.
const bool = (value) => typeof value === 'boolean';
const CORE = { sound: bool, music: bool, transitions: bool, tourDone: bool, skipEntrance: bool,
  motion: (value) => ['system', 'full', 'reduced'].includes(value),
  tourDismissedAt: (value) => value === null || (Number.isSafeInteger(value) && value >= 0) };
export function fakeSettings(initial = {}, { bus = fakeBus() } = {}) {
  const core = { sound: false, music: false, motion: 'system', transitions: true, tourDone: false, tourDismissedAt: null, skipEntrance: false };
  const checks = new Map(Object.entries(CORE));
  const saved = { ...initial };
  let values = { ...core, ...initial };
  let interacted = false;
  return {
    bus,
    get: (key) => values[key],
    set(key, value) {
      if (!checks.get(key)?.(value)) throw new TypeError(`invalid wave setting: ${key}`);
      const previous = values[key];
      saved[key] = value;
      values = { ...values, [key]: value };
      if (previous !== value) bus.emit('settings:change', { key, value, previous });
    },
    define(key, fallback, check) {
      if (Object.hasOwn(CORE, key) || typeof check !== 'function' || !check(fallback)) throw new TypeError(`invalid wave setting: ${key}`);
      checks.set(key, check);
      values = { ...values, [key]: Object.hasOwn(saved, key) && check(saved[key]) ? saved[key] : fallback };
      return values[key];
    },
    subscribe: (fn) => bus.on('settings:change', fn), all: () => ({ ...values }),
    reducedMotion: () => values.motion === 'reduced',
    userHasInteracted: () => interacted,
    interact() { interacted = true; },
  };
}

// An element with attributes, a dataset that mirrors data-* attributes, children and remove().
export function fakeElement(tag = 'div', attrs = {}) {
  const attributes = new Map(Object.entries(attrs));
  const el = {
    tagName: tag.toUpperCase(),
    children: [],
    parent: null,
    getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
    setAttribute: (name, value) => { attributes.set(name, String(value)); },
    removeAttribute: (name) => { attributes.delete(name); }, hasAttribute: (name) => attributes.has(name),
    append(...nodes) { for (const node of nodes) { node.parent = el; el.children.push(node); } },
    remove() { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); el.parent = null; },
    all: () => el.children.flatMap((child) => [child, ...child.all()]),
  };
  el.dataset = new Proxy({}, {
    get: (_, key) => el.getAttribute(`data-${kebab(String(key))}`) ?? undefined,
    set: (_, key, value) => { el.setAttribute(`data-${kebab(String(key))}`, value); return true; },
    deleteProperty: (_, key) => { el.removeAttribute(`data-${kebab(String(key))}`); return true; },
    has: (_, key) => el.hasAttribute(`data-${kebab(String(key))}`),
  });
  return el;
}

// Selectors: '[data-x]', '[data-x="v"]', 'tag', 'tag[href="v"]'.
function matches(el, selector) {
  const [, tag, attr, value] = /^([a-z]*)(?:\[([a-z-]+)(?:="([^"]*)")?\])?$/.exec(selector) ?? [];
  if (tag === undefined) throw new Error(`fakeDoc cannot select ${selector}`);
  if (tag && el.tagName !== tag.toUpperCase()) return false;
  if (attr && !el.hasAttribute(attr)) return false;
  return value === undefined || el.getAttribute(attr) === value;
}

// A document with <html>, <head> and <body>, events, and hidden/visibility. setHidden() fires visibilitychange.
export function fakeDoc() {
  const listeners = new Map();
  const documentElement = fakeElement('html');
  const head = fakeElement('head');
  const body = fakeElement('body');
  documentElement.append(head, body);
  const doc = {
    documentElement, head, body, hidden: false,
    get visibilityState() { return doc.hidden ? 'hidden' : 'visible'; },
    createElement: (tag) => fakeElement(tag),
    querySelectorAll: (selector) => documentElement.all().filter((el) => matches(el, selector)),
    querySelector: (selector) => doc.querySelectorAll(selector)[0] ?? null,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatch(type, event = { type, isTrusted: true }) { for (const fn of [...(listeners.get(type) ?? [])]) fn(event); },
    setHidden(hidden) { doc.hidden = hidden; doc.dispatch('visibilitychange'); },
  };
  return doc;
}

// A frozen clock with its own timers. tick(ms) advances time and fires every timer that falls due, in order.
export function fixedClock(iso) {
  let at = Date.parse(iso);
  if (!Number.isFinite(at)) throw new TypeError(`fixedClock needs an ISO time: ${iso}`);
  let next = 1;
  const timers = new Map();
  const add = (fn, ms, every) => { const id = next++; timers.set(id, { fn, due: at + Math.max(0, ms || 0), every }); return id; };
  return {
    now: () => at,
    set(when) { at = Date.parse(when); },
    setTimeout: (fn, ms) => add(fn, ms, null),
    setInterval: (fn, ms) => add(fn, ms, Math.max(1, ms || 0)),
    clearTimeout: (id) => { timers.delete(id); }, clearInterval: (id) => { timers.delete(id); },
    tick(ms = 0) {
      const end = at + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
        if (!due) break;
        const [id, timer] = due;
        at = timer.due;
        if (timer.every) timer.due += timer.every;
        else timers.delete(id);
        timer.fn();
      }
      at = end;
    },
  };
}

// A room-scene snapshot with the real shape (src/house/room-scene.js projectRoomScene). Seats may be ids or
// partial seats; missing fields take the server's defaults.
export function fakeScene({ seats = [], events = [], weather = null, seq = 1, generatedAt = '2026-12-06T18:00:00.000Z' } = {}) {
  return {
    seq, generatedAt,
    seats: seats.map((seat) => {
      const { id, ...rest } = typeof seat === 'string' ? { id: seat } : seat;
      return { id, name: id, color: null, activity: 'unknown', group: null, discussing: null, evidence: [],
        freshness: {}, actions: [{ id: 'steer', seatId: id, target: { region: 'steer', action: 'open-steer' } }],
        lastRun: null, ...rest };
    }),
    groups: [], discussions: [], nextMoves: [], events,
    weather: weather ?? { sky: null, word: null, flood: null, openPulls: null, reasons: [] },
    sources: { board: { state: 'down', ageMs: null } },
  };
}
