// Display names. Ids never change; only the words shown for them do.
// Storage: localStorage['agentRoom.wave.names.v1'] = { [id]: name } holding overrides only.
// Ids are seat ids from GET /api/agents, plus '@room' (room title) and '@you' (Warren's own name).
// Entries this version cannot read are kept as they are, so an older or newer room loses nothing.

export const NAMES_KEY = 'agentRoom.wave.names.v1';
export const ROOM = '@room';
export const YOU = '@you';
export const MAX_NAME = 32;
const BUILT_IN = Object.freeze({ [ROOM]: 'Agent Room', [YOU]: 'Warren' });
const ID = /^(?:@room|@you|[a-z0-9][a-z0-9_-]{0,63})$/;
// Control and format characters (bidi overrides, zero-width marks, line breaks) would let a name
// hide or reorder text. The zero-width joiner stays allowed so joined emoji still work.
const HIDDEN = /[\p{Cc}\u2028\u2029]|(?!\u200d)\p{Cf}/u;
// At least one character a reader can see: a letter, digit, mark of punctuation or symbol (emoji count).
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

// Count what a reader sees as one character, so a joined emoji counts once.
const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
export const nameLength = (value) => graphemes ? [...graphemes.segment(value)].length : [...value].length;

export function checkName(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Enter a name.' };
  const value = raw.trim();
  if (!value) return { ok: false, error: 'Enter a name.' };
  if (HIDDEN.test(value) || !VISIBLE.test(value)) return { ok: false, error: 'Use letters, numbers, spaces and punctuation only.' };
  if (nameLength(value) > MAX_NAME) return { ok: false, error: `Keep it to ${MAX_NAME} characters.` };
  return { ok: true, value };
}

export const validId = (id) => typeof id === 'string' && ID.test(id);

// Core settings key for names once core can hold lane keys (settings.define, #263).
export const CORE_NAMES = 'displayNames';
export const isNameMap = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
  Object.entries(value).every(([id, name]) => validId(id) && checkName(name).value === name);

// Core's own storage key. Core's copy of a value catches up with another tab only on that tab's
// storage event, which may not have arrived yet; a map edited one entry at a time (names, seat
// voices) is read straight from storage right before each write, so the write changes only that
// entry and never erases what the other tab saved meanwhile.
export const CORE_KEY = 'agentRoom.settings.v1';
export function storedCore(storage, key, check, fallback) {
  try {
    const value = JSON.parse(storage?.getItem(CORE_KEY) ?? 'null')?.[key];
    if (check(value)) return value;
  } catch { /* unreadable or blocked: core's copy stands */ }
  return fallback;
}
// A per-seat map handed to core settings. Core keeps the last map it could not write and writes it
// out with its next save of ANY key (a click-sound toggle included), by which time another tab may
// have saved other seats. So the map carries a hidden toJSON: whenever core writes it, it is
// rebuilt right then from the newest saved map with only this tab's pending seats on top, and a
// whole stale map never reaches storage. Core keeps this same object as its live value, so its
// own entries are refreshed to what was just written too: core.get (and every voice or name
// lookup through it) then matches storage once the pending seats are cleared. Core's check sees an
// ordinary map.
export function rebasing(map, rebase) {
  Object.defineProperty(map, 'toJSON', {
    value: () => {
      const written = rebase();
      for (const id of Object.keys(map)) if (!Object.hasOwn(written, id)) delete map[id];
      Object.assign(map, written);
      return written;
    },
    enumerable: false,
  });
  return map;
}

// Two maps hold the same entries, in any order.
export const sameMap = (a, b) => Boolean(a) && Boolean(b) &&
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

function fromObject(raw) {
  const names = {};
  for (const [id, value] of Object.entries(raw)) {
    const check = validId(id) && checkName(value);
    if (check?.ok) names[id] = check.value;
  }
  return { raw, names, corrupt: false };
}

export function readNames(storage) {
  let text;
  try { text = storage?.getItem(NAMES_KEY) ?? null; } catch { return { raw: {}, names: {}, corrupt: false, unavailable: true }; }
  if (text === null) return { raw: {}, names: {}, corrupt: false };
  let raw;
  try { raw = JSON.parse(text); } catch { raw = null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { raw: {}, names: {}, corrupt: true, text };
  return fromObject(raw);
}

export function createNames({ storage, bus, core = null, onCorrupt = () => {}, onSaveFail = () => {} } = {}) {
  let { raw, names, corrupt, text } = readNames(storage);
  if (corrupt) keepCorrupt(text);
  let defaults = { ...BUILT_IN };
  // Names live in core once core knows displayNames. The lane's saved names move over once, and
  // the lane key is marked movedToCore only after core's own saved settings hold them.
  const viaCore = () => Boolean(core) && core.get(CORE_NAMES) !== undefined;
  if (viaCore() && !raw.movedToCore) {
    if (!Object.keys(core.get(CORE_NAMES)).length && Object.keys(names).length) {
      try { core.set(CORE_NAMES, { ...names }); } catch { /* core refuses: try again next load */ }
    }
    let saved = {};
    try { saved = JSON.parse(storage?.getItem(CORE_KEY))?.[CORE_NAMES] ?? {}; } catch { /* unreadable */ }
    if (JSON.stringify(saved) === JSON.stringify(core.get(CORE_NAMES))) {
      try { storage?.setItem(NAMES_KEY, JSON.stringify({ ...raw, movedToCore: true })); } catch { /* moves again next load */ }
    }
  }
  const read = () => (viaCore() ? fromObject({ ...storedCore(storage, CORE_NAMES, isNameMap, core.get(CORE_NAMES)) }) : readNames(storage));
  if (viaCore()) ({ raw, names } = read());

  function keepCorrupt(bad) {
    // Keep the unreadable value beside the key instead of throwing it away.
    try { storage?.setItem(`${NAMES_KEY}.corrupt`, bad); } catch { /* storage full or blocked */ }
    onCorrupt();
  }

  const unsaved = new Set(); // ids this page changed but could not write yet
  function save() {
    try {
      if (viaCore()) {
        const snapshot = { ...names };
        const pendingOn = (base) => {
          const out = { ...base };
          for (const id of unsaved) { if (Object.hasOwn(names, id)) out[id] = names[id]; else delete out[id]; }
          return out;
        };
        const next = rebasing({ ...names }, () => pendingOn(storedCore(storage, CORE_NAMES, isNameMap, snapshot)));
        core.set(CORE_NAMES, next);
        // Core keeps a failed write in memory and says nothing, and its next write (for any key)
        // carries whatever map it was last given. So the ids stay pending here until storage
        // really holds them, and every later write puts them back on the newest saved map.
        if (!storage || sameMap(storedCore(storage, CORE_NAMES, isNameMap, null), next)) unsaved.clear();
        else onSaveFail();
        return;
      }
      storage?.setItem(NAMES_KEY, JSON.stringify(raw));
      if (storage) unsaved.clear();
    } catch {
      onSaveFail();
    }
  }

  const get = (id) => names[id] ?? defaults[id] ?? null;
  function emit(id, previous) {
    const name = get(id);
    if (name !== previous) bus?.emit('names:change', { id, name, previous });
  }

  function set(id, value) {
    if (!validId(id)) throw new TypeError(`invalid name id: ${id}`);
    const previous = get(id);
    const before = { ...defaults, ...names };
    // Write on top of what another tab saved since, keeping every earlier change of ours that has
    // not reached storage yet; only this id changes.
    const fresh = viaCore() || storage ? read() : null;
    if (fresh && !fresh.corrupt && !fresh.unavailable) {
      raw = { ...fresh.raw };
      for (const mine of unsaved) { if (Object.hasOwn(names, mine)) raw[mine] = names[mine]; else delete raw[mine]; }
      names = fromObject(raw).names;
    }
    unsaved.add(id);
    if (value === null || value === undefined) {
      delete raw[id];
      delete names[id];
    } else {
      const check = checkName(value);
      if (!check.ok) throw new TypeError(check.error);
      // A name equal to the default is not an override.
      if (check.value === defaults[id]) { delete raw[id]; delete names[id]; } else { raw[id] = check.value; names[id] = check.value; }
    }
    raw = { ...raw };
    save();
    // The other tab's renames picked up on the way show now too.
    for (const other of new Set([...Object.keys(before), ...Object.keys(names)])) if (other !== id) emit(other, before[other] ?? null);
    emit(id, previous);
  }

  const api = {
    get,
    all: () => ({ ...defaults, ...names }),
    set,
    reset: (id) => set(id, null),
    // Pass the ids a person confirmed, so a rename that lands meanwhile is not swept up.
    resetAll(ids = Object.keys(names)) {
      for (const id of ids) if (Object.hasOwn(names, id)) set(id, null);
    },
    isCustom: (id) => Object.hasOwn(names, id),
    defaultOf: (id) => defaults[id] ?? null,
    // Seat names come from the roster; the built-in room title and "Warren" stay underneath.
    setDefaults(map) {
      const before = Object.fromEntries(Object.keys({ ...defaults, ...map }).map((id) => [id, get(id)]));
      defaults = { ...defaults };
      for (const [id, name] of Object.entries(map)) {
        if (validId(id) && id !== ROOM && id !== YOU && typeof name === 'string' && name.trim()) defaults[id] = name.trim();
      }
      for (const [id, previous] of Object.entries(before)) emit(id, previous);
    },
    // Another tab changed the names.
    reload() {
      const before = { ...defaults, ...names };
      const next = read();
      if (next.corrupt || next.unavailable) return;
      // Our own changes that have not reached storage yet stay on top of the other tab's; one that
      // storage now holds (a later write carried it) is no longer pending. In core, only storage's
      // own copy counts: core's copy holds our failed write too.
      const held = viaCore() ? storedCore(storage, CORE_NAMES, isNameMap, null) : next.names;
      for (const id of [...unsaved]) {
        if (held && (held[id] ?? null) === (names[id] ?? null)) { unsaved.delete(id); continue; }
        if (Object.hasOwn(names, id)) { next.raw[id] = names[id]; next.names[id] = names[id]; } else { delete next.raw[id]; delete next.names[id]; }
      }
      ({ raw, names } = next);
      for (const id of new Set([...Object.keys(before), ...Object.keys(names)])) emit(id, before[id] ?? null);
    },
    subscribe: (fn) => bus.on('names:change', fn),
    corrupt: () => corrupt,
    inCore: viaCore,
  };
  // A pending id that storage now holds (any core write may have carried it) is no longer pending.
  function prune() {
    if (!viaCore() || !unsaved.size) return;
    const stored = storedCore(storage, CORE_NAMES, isNameMap, null);
    if (!stored) return;
    for (const id of [...unsaved]) if ((stored[id] ?? null) === (names[id] ?? null)) unsaved.delete(id);
  }
  core?.subscribe?.(({ key }) => { if (key === CORE_NAMES) api.reload(); else prune(); });
  return api;
}

// Paint names into existing DOM: any element marked data-seat-name="<id>", plus the room title.
export function paintNames(doc, names) {
  for (const el of doc.querySelectorAll('[data-seat-name]')) {
    const name = names.get(el.getAttribute('data-seat-name'));
    if (name && el.textContent !== name) el.textContent = name;
  }
  const title = names.get(ROOM);
  const brand = doc.querySelector('.room-header .brand strong');
  if (brand && brand.textContent !== title) brand.textContent = title;
  // Nothing else in the room sets the tab title, so it follows the room title.
  if (title && doc.title !== title) doc.title = title;

  // Display-only name text the room already renders. Nothing reads these back (mentions come
  // from ids and the composer, never from this text), so repainting them is safe.
  // shortcut: matched by position and default name until roster.js, live-status.js and app.js
  // mark their name text with data-seat-name (Integration ask 4); drop this block then.
  const paint = (el, id) => {
    const name = names.get(id);
    if (!name) return;
    el.setAttribute('data-wave-name', id);
    if (el.textContent !== name) el.textContent = name;
  };
  for (const row of doc.querySelectorAll('.agent-row[data-agent]')) {
    const b = row.querySelector('b');
    if (b) paint(b, row.getAttribute('data-agent'));
  }
  for (const card of doc.querySelectorAll('#live-status-awareness > li[data-agent] .agent-card-name')) {
    paint(card, card.closest('li').getAttribute('data-agent'));
  }
  const byDefault = new Map(Object.keys(names.all()).filter((id) => id !== ROOM)
    .map((id) => [names.defaultOf(id), id]).filter(([name]) => name));
  for (const who of doc.querySelectorAll('#log .msg > div > header > b:first-child')) {
    const id = who.getAttribute('data-wave-name') ?? byDefault.get(who.textContent);
    if (id) paint(who, id);
  }
  // The new-chat seat picker: one pill per seat, keyed pill:<id>, its name in the last span.
  for (const pill of doc.querySelectorAll('#pills [data-key^="pill:"]')) {
    const text = pill.querySelector('span:last-child:not(.mini)');
    if (text) paint(text, pill.dataset.key.slice('pill:'.length));
  }
  // A one-seat thread is headed by its seat's name (app.js openThread), with "where · grade · effort"
  // under it. A held thread is headed by its project or "Shared thread", with the quiet-room line
  // under it and sometimes its seat list, so its heading is never read as a seat name.
  const head = doc.querySelector('#thread-head');
  const heading = head?.querySelector('h2');
  if (heading && !head.querySelector('.shared-seats') && heading.nextElementSibling?.textContent.includes(' · ')) {
    const id = heading.getAttribute('data-wave-name') ?? byDefault.get(heading.textContent);
    if (id) paint(heading, id);
  }
}

// Repaint when the room re-renders those parts, at most once per frame of changes.
export function watchNames(doc, names) {
  let queued = false;
  const again = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; paintNames(doc, names); });
  };
  const view = doc.defaultView;
  if (typeof view?.MutationObserver === 'function') {
    for (const id of ['agent-list', 'live-status-awareness', 'log', 'pills', 'thread-head']) {
      const el = doc.getElementById(id);
      if (el) new view.MutationObserver(again).observe(el, { childList: true, subtree: true });
    }
  }
  // Seat names the roster already shows (before any repaint) are the defaults until the room's
  // next home read hands over its seat list.
  const shown = [...doc.querySelectorAll('.agent-row[data-agent]')]
    .map((row) => [row.getAttribute('data-agent'), row.querySelector('b:not([data-wave-name])')?.textContent])
    .filter(([, name]) => name);
  if (shown.length) names.setDefaults(Object.fromEntries(shown));
  // The room hands over its seat list on every home read; that is where default names come from.
  doc.addEventListener('agent-room:home', (event) => {
    const agents = event.detail?.agents;
    if (Array.isArray(agents)) names.setDefaults(Object.fromEntries(agents.filter((a) => typeof a?.id === 'string').map((a) => [a.id, String(a.name ?? a.id)])));
    again();
  });
  return again;
}
