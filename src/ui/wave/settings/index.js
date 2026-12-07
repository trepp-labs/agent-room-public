// Settings lane: one calm panel for names, theme, density, fonts, sound and motion, and voice.
// Sound and motion live in the core settings (agentRoom.settings.v1). Core rewrites that key with
// only its own keys, so this lane keeps its own under agentRoom.wave.prefs.v1:
//   { theme: 'gunmetal'|'midnight-steel'|'warm-ink', density: 'comfortable'|'compact',
//     fontUi: 'openmono'|'system'|'inter', fontMono: 'openmono'|'sf-mono'|'jetbrains'|'menlo',
//     fontSize: 12..18 in half pixels }
// Keys this version does not know are written back untouched.
import { CORE_KEY, CORE_NAMES, createNames, isNameMap, NAMES_KEY, paintNames, rebasing, sameMap, storedCore, watchNames } from './names.js';
import { createPanel } from './panel.js';
import { createSpeak } from './speak.js';

// The lane's API as an ES module (window.__agentRoomWave is frozen):
//   import { settingsReady } from '/ui/wave/settings/index.js';
//   const { names, speak, slot } = await settingsReady;
let resolveReady;
export const settingsReady = new Promise((resolve) => { resolveReady = resolve; });

export const PREFS_KEY = 'agentRoom.wave.prefs.v1';
// Names these prefs take in core settings (settings.define, #263); namespaced so no other lane's
// key can collide with them.
export const CORE_PREFS = Object.freeze({
  theme: 'workTheme', density: 'uiDensity', fontUi: 'fontUi', fontMono: 'fontMono', fontSize: 'fontSize', voices: 'seatVoices',
});

// The room's one UI font. fonts.css carries the same string as the --ar-font-ui default.
export const OPENMONO = '"OpenMono Kinky", "OpenMono Nerd"';
export const DEFAULT_UI_FONT = `${OPENMONO}, -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif`;
// Same family for code; the fallbacks stay monospace when that family is missing.
export const DEFAULT_MONO_FONT = `${OPENMONO}, ui-monospace, "SF Mono", Menlo, monospace`;
export const DEFAULT_FONT_SIZE = 13.5;

export const THEMES = Object.freeze([
  { id: 'gunmetal', name: 'Gunmetal', note: 'The room default.' },
  { id: 'midnight-steel', name: 'Midnight Steel', note: 'Cooler blue-black.' },
  { id: 'cool-slate', name: 'Cool Slate', note: 'Charcoal with a cool slate accent.' },
]);
export const THEME_ALIASES = Object.freeze({ 'warm-ink': 'cool-slate' });
export const resolveTheme = (id) => THEME_ALIASES[id] ?? id;
export const DENSITIES = Object.freeze([
  { id: 'comfortable', name: 'Comfortable' },
  { id: 'compact', name: 'Compact' },
]);
// `family` is what must be installed for the choice to be offered; null means always offered.
export const UI_FONTS = Object.freeze([
  { id: 'openmono', name: 'OpenMono Kinky', family: null, stack: DEFAULT_UI_FONT },
  { id: 'system', name: 'System (SF)', family: null, stack: '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif' },
  { id: 'inter', name: 'Inter', family: 'Inter', stack: '"Inter", -apple-system, BlinkMacSystemFont, system-ui, sans-serif' },
]);
export const MONO_FONTS = Object.freeze([
  { id: 'openmono', name: 'OpenMono Kinky', family: null, stack: DEFAULT_MONO_FONT },
  { id: 'sf-mono', name: 'SF Mono', family: 'SF Mono', stack: '"SF Mono", ui-monospace, Menlo, monospace' },
  { id: 'jetbrains', name: 'JetBrains Mono', family: 'JetBrains Mono', stack: '"JetBrains Mono", ui-monospace, Menlo, monospace' },
  { id: 'menlo', name: 'Menlo', family: 'Menlo', stack: 'Menlo, ui-monospace, monospace' },
]);

export const PREF_DEFAULTS = Object.freeze({
  theme: 'gunmetal', density: 'comfortable', fontUi: 'openmono', fontMono: 'openmono', fontSize: DEFAULT_FONT_SIZE,
  voices: Object.freeze({}),
});
const CHOICES = {
  theme: [...THEMES.map((t) => t.id), ...Object.keys(THEME_ALIASES)],
  density: DENSITIES.map((d) => d.id),
  fontUi: UI_FONTS.map((f) => f.id),
  fontMono: MONO_FONTS.map((f) => f.id),
};
const SEAT = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// A voice is a name the server's reader knows (Rishi, Samantha, af_heart). Nothing else gets through.
export const VOICE = /^[A-Za-z0-9][A-Za-z0-9_ .-]{0,39}$/;

export function validPref(key, value) {
  if (key === 'fontSize') return typeof value === 'number' && value >= 12 && value <= 18 && Number.isInteger(value * 2);
  if (key === 'voices') {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
      Object.entries(value).every(([seat, voice]) => SEAT.test(seat) && typeof voice === 'string' && VOICE.test(voice));
  }
  return Object.hasOwn(CHOICES, key) && CHOICES[key].includes(value);
}
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

export function readPrefs(storage) {
  let text;
  try { text = storage?.getItem(PREFS_KEY) ?? null; } catch { return { raw: {}, prefs: { ...PREF_DEFAULTS }, corrupt: false, unavailable: true }; }
  let raw = {};
  let corrupt = false;
  if (text !== null) {
    try { raw = JSON.parse(text); } catch { raw = null; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { raw = {}; corrupt = true; }
  }
  const prefs = { ...PREF_DEFAULTS };
  for (const key of Object.keys(PREF_DEFAULTS)) if (validPref(key, raw[key])) prefs[key] = raw[key];
  return { raw, prefs, corrupt, text };
}

// Each key lives in core settings as soon as core knows it (core.get(key) !== undefined); until
// then it lives in this lane's own key. A value saved here moves into core once, the first time
// core knows the key and still holds its default, so an upgrade loses nothing.
export function createPrefs({ storage, bus, core = null, onCorrupt = () => {}, onSaveFail = () => {} } = {}) {
  let { raw, prefs, corrupt, text } = readPrefs(storage);
  if (corrupt) {
    try { storage?.setItem(`${PREFS_KEY}.corrupt`, text); } catch { /* storage full or blocked */ }
    onCorrupt();
  }
  const inCore = (key) => Boolean(core) && core.get(CORE_PREFS[key]) !== undefined;
  // Core announces its keys on settings:change; appearance listeners only hear prefs:change.
  core?.subscribe?.(({ key: coreKey, value, previous }) => {
    const key = Object.keys(CORE_PREFS).find((k) => CORE_PREFS[k] === coreKey);
    if (key) bus?.emit('prefs:change', { key, value, previous });
  });
  // Each key moves at most once, recorded under movedToCore, so a later reset in core is never
  // undone by the old lane value. A key is marked only once core's own saved copy holds it.
  const moved = new Set(Array.isArray(raw.movedToCore) ? raw.movedToCore : []);
  const coreSaved = () => {
    try { return JSON.parse(storage?.getItem(CORE_KEY)) ?? {}; } catch { return {}; }
  };
  const moving = Object.keys(PREF_DEFAULTS).filter((key) => inCore(key) && !moved.has(key));
  for (const key of moving) {
    const value = raw[key];
    if (!Object.hasOwn(raw, key) || !validPref(key, value) || !same(core.get(CORE_PREFS[key]), PREF_DEFAULTS[key])) { moved.add(key); continue; }
    try { core.set(CORE_PREFS[key], value); } catch { continue; /* core refuses the value: try again next load */ }
    if (same(coreSaved()[CORE_PREFS[key]], value)) moved.add(key);
  }
  if (moving.some((key) => moved.has(key))) {
    raw = { ...raw, movedToCore: [...moved] };
    try { storage?.setItem(PREFS_KEY, JSON.stringify(raw)); } catch { /* moves again next load; core is not at default then */ }
  }

  // Changes this page made that have not reached storage yet. Seat voices are kept as per-seat
  // operations, so they land on whatever map another tab saved meanwhile.
  const unsaved = new Set();
  const voiceOps = new Map();
  let voicesBase = null; // a whole map set on purpose (reset), which seat operations then build on
  const withVoiceOps = (base) => {
    const from = voicesBase ?? base;
    const next = { ...(validPref('voices', from) ? from : {}) };
    for (const [seat, voice] of voiceOps) { if (voice) next[seat] = voice; else delete next[seat]; }
    return next;
  };
  const mine = (base) => Object.fromEntries([...unsaved].map((key) =>
    [key, key === 'voices' ? withVoiceOps(base?.voices) : prefs[key]]));
  const voicesOk = (value) => validPref('voices', value);
  const savedVoices = (fallback) => storedCore(storage, CORE_PREFS.voices, voicesOk, fallback);
  const pendingVoices = () => voiceOps.size > 0 || voicesBase !== null;
  // While seat voices are pending, this tab shows the newest saved map with its own seats on top.
  const get = (key) => {
    if (!inCore(key)) return prefs[key];
    if (key === 'voices' && pendingVoices()) return withVoiceOps(savedVoices(core.get(CORE_PREFS.voices)));
    return core.get(CORE_PREFS[key]);
  };

  function write(key, value) {
    const previous = prefs[key];
    // Write on top of what another tab saved since, keeping keys this version does not know.
    const fresh = storage ? readPrefs(storage) : null;
    if (fresh && !fresh.corrupt && !fresh.unavailable) raw = { ...fresh.raw, ...mine(fresh.raw) };
    unsaved.add(key);
    if (key === 'voices') value = withVoiceOps(fresh?.raw?.voices ?? prefs.voices);
    raw = { ...raw, [key]: value };
    prefs = { ...prefs, [key]: value };
    try {
      storage?.setItem(PREFS_KEY, JSON.stringify(raw));
      if (storage) { unsaved.clear(); voiceOps.clear(); voicesBase = null; }
    } catch {
      onSaveFail();
    }
    if (!same(previous, value)) bus?.emit('prefs:change', { key, value, previous });
  }
  // Seat voices in core: the pending seat operations go on the newest saved map, and stay pending
  // until storage really holds the result (core swallows a failed write and keeps only the last
  // whole map it was handed, which a later write for another seat would replace).
  function saveVoicesInCore() {
    const snapshot = withVoiceOps(savedVoices(core.get(CORE_PREFS.voices)));
    // Whenever core writes this map (now, or later with any other key), it is rebuilt from the
    // newest saved map with the pending seats on top (see rebasing in names.js).
    const next = rebasing({ ...snapshot }, () => withVoiceOps(savedVoices(snapshot)));
    core.set(CORE_PREFS.voices, next);
    if (!storage || sameMap(savedVoices(null), snapshot)) { voiceOps.clear(); voicesBase = null; } else onSaveFail();
  }
  // Pending seats that storage now holds (any core write may have carried them) stop being pending.
  core?.subscribe?.(() => {
    if (!inCore('voices') || !pendingVoices()) return;
    const saved = savedVoices(null);
    if (!saved) return;
    if (voicesBase !== null) {
      if (sameMap(saved, withVoiceOps(saved))) { voiceOps.clear(); voicesBase = null; }
      return;
    }
    for (const [seat, voice] of [...voiceOps]) if ((saved[seat] ?? null) === voice) voiceOps.delete(seat);
  });

  function set(key, value) {
    if (!validPref(key, value)) throw new TypeError(`invalid setting: ${key}`);
    if (inCore(key) && key === 'voices') { voiceOps.clear(); voicesBase = value; saveVoicesInCore(); return; }
    if (inCore(key)) { core.set(CORE_PREFS[key], value); return; }
    if (key === 'voices') { voiceOps.clear(); voicesBase = value; }
    write(key, value);
  }
  return {
    get,
    all: () => Object.fromEntries(Object.keys(PREF_DEFAULTS).map((key) => [key, get(key)])),
    set,
    reset() { for (const [key, value] of Object.entries(PREF_DEFAULTS)) set(key, value); },
    // One seat's voice, applied to the newest saved map so two tabs never erase each other.
    setVoice(seat, voice) {
      // null clears the seat; anything else must be a valid voice name (false or '' never clear by accident).
      if (typeof seat !== 'string' || !SEAT.test(seat) || (voice !== null && (typeof voice !== 'string' || !VOICE.test(voice)))) throw new TypeError('invalid seat voice');
      if (inCore('voices')) {
        // On the newest saved map, not core's copy, which may not have heard another tab's save yet.
        voiceOps.set(seat, voice);
        saveVoicesInCore();
        return;
      }
      voiceOps.set(seat, voice);
      write('voices', null);
    },
    reload() {
      const next = readPrefs(storage);
      if (next.corrupt || next.unavailable) return [];
      // Our own changes that have not reached storage yet stay on top of the other tab's.
      const merged = { ...next.prefs, ...mine(next.raw) };
      const changed = Object.keys(PREF_DEFAULTS).filter((key) => !inCore(key) && !same(merged[key], prefs[key]));
      raw = { ...next.raw, ...mine(next.raw) };
      prefs = merged;
      return changed;
    },
    inCore,
    corrupt: () => corrupt,
  };
}

const stackOf = (list, id) => (list.find((f) => f.id === id) ?? list[0]).stack;

// The defaults live in fonts.css; an inline property only appears when a choice differs from them.
export function applyPrefs(doc, prefs) {
  const root = doc.documentElement;
  root.dataset.theme = prefs.theme;
  root.dataset.density = prefs.density;
  const prop = (name, value, fallback) => {
    if (value === fallback) root.style.removeProperty(name);
    else root.style.setProperty(name, value);
  };
  prop('--ar-font-ui', stackOf(UI_FONTS, prefs.fontUi), DEFAULT_UI_FONT);
  prop('--ar-font-mono', stackOf(MONO_FONTS, prefs.fontMono), DEFAULT_MONO_FONT);
  prop('--ar-font-size-base', `${prefs.fontSize}px`, `${DEFAULT_FONT_SIZE}px`);
}

// document.fonts.check() answers true for a family that is not installed at all, so it cannot
// tell what is on this Mac. Compare rendered widths against each generic fallback instead.
export function fontInstalled(doc, family) {
  const ctx = doc.createElement('canvas').getContext?.('2d');
  if (!ctx) return false;
  const sample = 'mmmmmmmmmlli10WQ@#';
  return ['monospace', 'serif', 'sans-serif'].some((generic) => {
    ctx.font = `72px ${generic}`;
    const base = ctx.measureText(sample).width;
    ctx.font = `72px "${family}", ${generic}`;
    return ctx.measureText(sample).width !== base;
  });
}

function addGear(doc, open) {
  const top = doc.querySelector('.room-header .top');
  if (!top || doc.getElementById('wave-settings-open')) return null;
  const gear = doc.createElement('button');
  gear.type = 'button';
  gear.id = 'wave-settings-open';
  gear.className = 'wave-settings-gear';
  gear.setAttribute('aria-haspopup', 'dialog');
  gear.setAttribute('aria-keyshortcuts', 'Meta+Comma Control+Comma');
  gear.title = 'Settings (⌘,)';
  const icon = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 16 16');
  icon.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M6.6 1h2.8l.4 1.9 1.3.6 1.7-1 2 2-1 1.7.5 1.3 1.9.4v2.8l-1.9.4-.5 1.3 1 1.7-2 2-1.7-1-1.3.5-.4 2H6.6l-.4-2-1.3-.5-1.7 1-2-2 1-1.7-.5-1.3L1 9.4V6.6l1.9-.4.5-1.3-1-1.7 2-2 1.7 1 1.3-.6zM8 5.6a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8z');
  icon.append(path);
  const label = doc.createElement('span');
  label.textContent = 'Settings';
  gear.append(icon, label);
  gear.addEventListener('click', () => open(gear));
  top.append(gear);
  return gear;
}

export default async function mount(ctx, { doc = document, page = window } = {}) {
  let storage = null;
  try { storage = page.localStorage; } catch { /* blocked storage: settings last for this page only */ }
  // When core can hold lane keys (settings.define, #263), every pref and the names live there.
  if (typeof ctx.settings.define === 'function') {
    const keys = [
      ...Object.entries(CORE_PREFS).map(([key, coreKey]) => [coreKey, PREF_DEFAULTS[key], (value) => validPref(key, value)]),
      [CORE_NAMES, {}, isNameMap],
    ];
    for (const [key, fallback, check] of keys) {
      try { ctx.settings.define(key, fallback, check); } catch { /* another lane took the name: this one stays in the lane key */ }
    }
  }
  let panel = null;
  let notice = '';
  const showNotice = (message) => { notice = message; panel?.showNotice(message); };
  const corrupt = () => showNotice('Some saved settings could not be read, so those use their defaults. The old value is kept beside them.');
  const saveFail = () => showNotice('Settings could not be saved. Changes last until this page reloads.');
  const prefs = createPrefs({ storage, bus: ctx.bus, core: ctx.settings, onCorrupt: corrupt, onSaveFail: saveFail });
  const names = createNames({ storage, bus: ctx.bus, core: ctx.settings, onCorrupt: corrupt, onSaveFail: saveFail });
  const speak = createSpeak({
    voiceFor: (seatId) => prefs.get('voices')[seatId],
    mayPlay: () => ctx.settings.userHasInteracted?.() ?? false,
    onChange: (engine) => ctx.bus.emit('speak:engine', { engine }),
  });

  applyPrefs(doc, prefs.all());
  ctx.bus.on('prefs:change', () => applyPrefs(doc, prefs.all()));
  // Watch first: it reads the roster's default names before the first repaint changes them.
  names.subscribe(watchNames(doc, names));
  paintNames(doc, names);

  // Core freezes its context, so publish a fresh frozen copy that adds names and speak.
  const current = page.__agentRoomWave ?? ctx;
  page.__agentRoomWave = Object.freeze({ ...current, names, speak });

  page.addEventListener('storage', (event) => {
    if (event.key === PREFS_KEY || event.key === null) {
      for (const key of prefs.reload()) ctx.bus.emit('prefs:change', { key, value: prefs.get(key) });
    }
    // Another tab saved core settings: show its seats, with this tab's pending ones still on top
    // (core announces nothing for a key it still holds unsaved).
    if (event.key === NAMES_KEY || event.key === null || (event.key === CORE_KEY && names.inCore())) names.reload();
    if (event.key === CORE_KEY || event.key === null) ctx.bus.emit('prefs:change', { key: 'voices', value: prefs.get('voices') });
  });

  // The entrance hides every body child but the tableau, so a modal there would be invisible
  // and would leave Enter inert. Settings opens only once the room is showing.
  const atEntrance = () => doc.documentElement.classList.contains('tableau-open');
  // Built now (closed and empty of requests) so other lanes can fill the extension slot early.
  panel = createPanel({ doc, page, ctx, prefs, names, speak, notice: () => notice });
  function open(opener = doc.activeElement) {
    if (atEntrance()) return;
    panel.open(opener);
  }
  const gear = addGear(doc, open);
  ctx.bus.on('settings:open', () => { void open(); });
  doc.addEventListener('keydown', (event) => {
    // event.code, not event.key, so the shortcut holds on every keyboard layout.
    if (event.code !== 'Comma' || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
    if (panel?.isOpen()) { event.preventDefault(); panel.close(); return; }
    // Another dialog (the palette, a seat card) owns the keyboard while it is open.
    if (atEntrance() || doc.querySelector('dialog[open]')) return;
    event.preventDefault();
    void open();
  });
  const slot = panel.dialog.querySelector('[data-wave-settings-slot]');
  const slots = Object.freeze({
    sounds: panel.dialog.querySelector('[data-settings-slot="sounds"]'),
    labs: panel.dialog.querySelector('[data-settings-slot="labs"]'),
  });
  resolveReady({ names, speak, slot, slots });
  ctx.bus.emit('settings:ready', { slot, slots });
  return { prefs, names, speak, open, gear, panel: () => panel };
}
