import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { createServer, HOST } from '../src/server.js';
import { createBus } from '../src/ui/wave/core/bus.js';
import {
  applyPrefs, createPrefs, DEFAULT_MONO_FONT, DEFAULT_UI_FONT, MONO_FONTS, PREF_DEFAULTS, PREFS_KEY, readPrefs, UI_FONTS, validPref,
} from '../src/ui/wave/settings/index.js';
import { checkName, createNames, NAMES_KEY, paintNames, ROOM, YOU } from '../src/ui/wave/settings/names.js';

const dir = new URL('../src/ui/wave/settings/', import.meta.url);
const read = (file) => readFileSync(new URL(file, dir), 'utf8');

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  };
}

function recorder(bus, type) {
  const seen = [];
  bus.on(type, (detail) => seen.push(detail));
  return seen;
}

// ---- Preferences ---------------------------------------------------------------------------------

test('prefs start at the defaults, persist each change, and emit prefs:change', () => {
  const storage = memoryStorage();
  const bus = createBus();
  const seen = recorder(bus, 'prefs:change');
  const prefs = createPrefs({ storage, bus });
  assert.deepEqual(prefs.all(), PREF_DEFAULTS);
  assert.deepEqual(PREF_DEFAULTS, { theme: 'gunmetal', density: 'comfortable', fontUi: 'openmono', fontMono: 'openmono', fontSize: 13.5, voices: {} });
  prefs.set('theme', 'midnight-steel');
  prefs.set('density', 'compact');
  prefs.set('fontSize', 16.5);
  prefs.set('fontSize', 16.5);
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_KEY)), { theme: 'midnight-steel', density: 'compact', fontSize: 16.5 });
  assert.deepEqual(seen, [
    { key: 'theme', value: 'midnight-steel', previous: 'gunmetal' },
    { key: 'density', value: 'compact', previous: 'comfortable' },
    { key: 'fontSize', value: 16.5, previous: 13.5 },
  ]);
  assert.deepEqual(createPrefs({ storage, bus }).all(), { ...PREF_DEFAULTS, theme: 'midnight-steel', density: 'compact', fontSize: 16.5 });
});

test('a key core settings knows lives in core: set goes there, one stored value moves over once, and core changes emit prefs:change', () => {
  // A stand-in for core/settings.js that has learned `theme` and `voices` (the integration ask).
  const bus = createBus();
  const values = { sound: false, workTheme: 'gunmetal', seatVoices: {} };
  const core = {
    get: (key) => values[key],
    set(key, value) {
      if (!(key in values)) throw new TypeError('invalid wave setting');
      const previous = values[key];
      values[key] = value;
      bus.emit('settings:change', { key, value, previous });
    },
    subscribe: (fn) => bus.on('settings:change', fn),
  };
  const storage = memoryStorage({ [PREFS_KEY]: JSON.stringify({ theme: 'warm-ink', density: 'compact', voices: { architect: 'Rishi' } }) });
  core.set = ((inner) => (key, value) => { inner(key, value); storage.setItem('agentRoom.settings.v1', JSON.stringify(values)); })(core.set);
  const seen = recorder(bus, 'prefs:change');
  const prefs = createPrefs({ storage, bus, core });
  assert.equal(values.workTheme, 'warm-ink', 'the saved theme moved into core');
  assert.deepEqual(values.seatVoices, { architect: 'Rishi' });
  assert.equal(prefs.inCore('density'), false);
  assert.equal(prefs.get('density'), 'compact', 'a key core lacks stays in the lane store');
  prefs.set('theme', 'midnight-steel');
  assert.equal(values.workTheme, 'midnight-steel');
  assert.equal(JSON.parse(storage.getItem(PREFS_KEY)).theme, 'warm-ink', 'the lane store is left as it was, never deleted');
  assert.deepEqual(seen.map((e) => [e.key, e.value]), [['theme', 'warm-ink'], ['voices', { architect: 'Rishi' }], ['theme', 'midnight-steel']]);
  // Core already holds a non-default value: the lane store does not overwrite it.
  values.workTheme = 'gunmetal';
  const again = memoryStorage({ [PREFS_KEY]: JSON.stringify({ theme: 'warm-ink' }) });
  values.workTheme = 'midnight-steel';
  createPrefs({ storage: again, bus: createBus(), core });
  assert.equal(values.workTheme, 'midnight-steel');
});

test('a failed write keeps the edit pending: the next good write carries it, and the failure is reported', () => {
  const storage = memoryStorage();
  let full = true;
  const flaky = { getItem: storage.getItem, setItem: (k, v) => { if (full) throw new Error('QuotaExceededError'); storage.setItem(k, v); } };
  let failures = 0;
  const prefs = createPrefs({ storage: flaky, bus: createBus(), onSaveFail: () => { failures += 1; } });
  const names = createNames({ storage: flaky, bus: createBus(), onSaveFail: () => { failures += 1; } });
  prefs.set('theme', 'warm-ink');
  names.set('architect', 'Rishi');
  names.set('scout', 'Moira');
  names.reset('scout');
  assert.equal(failures, 4);
  full = false;
  prefs.set('density', 'compact');
  names.set('eggbot', 'Tessa');
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_KEY)), { theme: 'warm-ink', density: 'compact' });
  assert.deepEqual(JSON.parse(storage.getItem(NAMES_KEY)), { architect: 'Rishi', eggbot: 'Tessa' });
});

test('a value moves into core once: a later reset in core is not undone by the old lane value', () => {
  const bus = createBus();
  const storage = memoryStorage({ [PREFS_KEY]: JSON.stringify({ voices: { architect: 'Rishi' } }) });
  let coreFull = true;
  let values = { seatVoices: {} };
  // Like core: keeps the value in memory and writes agentRoom.settings.v1 when it can.
  const core = {
    get: (k) => values[k],
    set(k, v) { values[k] = v; if (!coreFull) storage.setItem('agentRoom.settings.v1', JSON.stringify(values)); },
    subscribe: () => () => {},
  };
  createPrefs({ storage, bus, core });
  assert.deepEqual(values.seatVoices, { architect: 'Rishi' });
  assert.equal(JSON.parse(storage.getItem(PREFS_KEY)).movedToCore, undefined, 'core could not save it, so it is not marked moved');
  values = { seatVoices: {} }; // the page reloads; core's unsaved value is gone
  coreFull = false;
  createPrefs({ storage, bus, core });
  assert.deepEqual(values.seatVoices, { architect: 'Rishi' }, 'the move is retried and lands');
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_KEY)).movedToCore, ['voices']);
  core.set('seatVoices', {});
  createPrefs({ storage, bus, core });
  assert.deepEqual(values.seatVoices, {}, 'cleared in core stays cleared');
});

test('a seat voice saved while storage failed lands on the map another tab saved meanwhile', () => {
  const storage = memoryStorage();
  let full = true;
  const flaky = { getItem: storage.getItem, setItem: (k, v) => { if (full) throw new Error('full'); storage.setItem(k, v); } };
  const a = createPrefs({ storage: flaky, bus: createBus() });
  a.setVoice('architect', 'Rishi');
  storage.setItem(PREFS_KEY, JSON.stringify({ voices: { scout: 'Moira' } })); // tab B saves Scout
  a.reload();
  assert.deepEqual(a.get('voices'), { scout: 'Moira', architect: 'Rishi' });
  full = false;
  a.set('theme', 'warm-ink');
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_KEY)), { voices: { scout: 'Moira', architect: 'Rishi' }, theme: 'warm-ink' });
  assert.throws(() => a.setVoice('architect', 'x;y'), TypeError);
  assert.throws(() => a.setVoice('architect', 42), TypeError);
  assert.throws(() => a.setVoice('scout', false), TypeError, 'false never clears a voice');
  assert.throws(() => a.setVoice('scout', ''), TypeError);

  // A reset that could not be saved, then a seat edit: the edit builds on the reset map.
  full = true;
  a.reset();
  a.setVoice('eggbot', 'Tessa');
  assert.deepEqual(a.get('voices'), { eggbot: 'Tessa' });
  full = false;
  a.set('density', 'compact');
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_KEY)).voices, { eggbot: 'Tessa' });
  const memoryOnly = createPrefs({ storage: null, bus: createBus() });
  memoryOnly.setVoice('scout', 'Moira');
  memoryOnly.reset();
  memoryOnly.setVoice('architect', 'Rishi');
  assert.deepEqual(memoryOnly.get('voices'), { architect: 'Rishi' });
});

test('another tab’s save never drops this tab’s pending edits, and seat voices merge seat by seat', () => {
  const storage = memoryStorage();
  let full = true;
  const flaky = { getItem: storage.getItem, setItem: (k, v) => { if (full) throw new Error('full'); storage.setItem(k, v); } };
  const prefs = createPrefs({ storage: flaky, bus: createBus() });
  const names = createNames({ storage: flaky, bus: createBus() });
  prefs.set('theme', 'warm-ink');
  names.set('architect', 'Rishi');
  // The other tab writes successfully, then this tab hears the storage event.
  storage.setItem(PREFS_KEY, JSON.stringify({ density: 'compact' }));
  storage.setItem(NAMES_KEY, JSON.stringify({ scout: 'Moira' }));
  prefs.reload();
  names.reload();
  assert.deepEqual([prefs.get('theme'), prefs.get('density')], ['warm-ink', 'compact']);
  assert.deepEqual([names.get('architect'), names.get('scout')], ['Rishi', 'Moira']);
  full = false;
  prefs.set('fontUi', 'system');
  names.set('eggbot', 'Tessa');
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_KEY)), { density: 'compact', theme: 'warm-ink', fontUi: 'system' });
  assert.deepEqual(JSON.parse(storage.getItem(NAMES_KEY)), { scout: 'Moira', architect: 'Rishi', eggbot: 'Tessa' });

  // Tab A saved Architect's voice; tab B, not yet told, sets Scout's. Both survive.
  const shared = memoryStorage();
  const a = createPrefs({ storage: shared, bus: createBus() });
  const b = createPrefs({ storage: shared, bus: createBus() });
  a.setVoice('architect', 'Rishi');
  b.setVoice('scout', 'Moira');
  assert.deepEqual(JSON.parse(shared.getItem(PREFS_KEY)).voices, { architect: 'Rishi', scout: 'Moira' });
  b.setVoice('architect', null);
  assert.deepEqual(JSON.parse(shared.getItem(PREFS_KEY)).voices, { scout: 'Moira' });
});

test('seat voices: a map of seat id to a plain voice name, nothing else', () => {
  assert.equal(validPref('voices', {}), true);
  assert.equal(validPref('voices', { architect: 'Rishi', gpt: 'af_heart', scout: 'Moira 2.0' }), true);
  for (const bad of [null, [], 'Rishi', { Architect: 'Rishi' }, { architect: '' }, { architect: '-x' }, { architect: 'a'.repeat(41) },
    { architect: 'Rishi; rm -rf' }, { architect: 'R\nishi' }, { architect: 3 }]) {
    assert.equal(validPref('voices', bad), false, JSON.stringify(bad));
  }
  const prefs = createPrefs({ storage: memoryStorage(), bus: createBus() });
  prefs.set('voices', { eggbot: 'Tessa' });
  assert.deepEqual(prefs.get('voices'), { eggbot: 'Tessa' });
});

test('prefs reject bad values, and reset returns every key to its default', () => {
  const prefs = createPrefs({ storage: memoryStorage(), bus: createBus() });
  for (const [key, value] of [['theme', 'light'], ['density', 'cozy'], ['fontUi', 'comic'], ['fontMono', 'courier'],
    ['fontSize', 11.5], ['fontSize', 18.5], ['fontSize', 14.25], ['fontSize', '14'], ['nope', 1]]) {
    assert.equal(validPref(key, value), false, `${key}=${value}`);
    assert.throws(() => prefs.set(key, value), TypeError);
  }
  for (const value of [12, 12.5, 18]) assert.equal(validPref('fontSize', value), true);
  prefs.set('fontUi', 'system');
  prefs.set('fontMono', 'menlo');
  prefs.reset();
  assert.deepEqual(prefs.all(), PREF_DEFAULTS);
});

test('prefs keep keys they do not know, ignore bad stored values one by one, and merge another tab’s write', () => {
  const storage = memoryStorage({ [PREFS_KEY]: JSON.stringify({ theme: 'warm-ink', density: 'airy', future: { a: 1 } }) });
  const prefs = createPrefs({ storage, bus: createBus() });
  assert.equal(prefs.get('theme'), 'warm-ink');
  assert.equal(prefs.get('density'), 'comfortable');
  // Another tab saves a font choice; this tab then changes density. Neither loses the other.
  storage.setItem(PREFS_KEY, JSON.stringify({ ...JSON.parse(storage.getItem(PREFS_KEY)), fontUi: 'system' }));
  prefs.set('density', 'compact');
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_KEY)), { theme: 'warm-ink', density: 'compact', future: { a: 1 }, fontUi: 'system' });
  assert.deepEqual(prefs.reload(), ['fontUi']);
  prefs.reset();
  assert.deepEqual(JSON.parse(storage.getItem(PREFS_KEY)).future, { a: 1 });
});

test('corrupt prefs fall back to the defaults, keep the bad text beside the key, and say so once', () => {
  for (const bad of ['{not json', '[1,2]', '"theme"', 'null']) {
    const storage = memoryStorage({ [PREFS_KEY]: bad });
    let notices = 0;
    const prefs = createPrefs({ storage, bus: createBus(), onCorrupt: () => { notices += 1; } });
    assert.deepEqual(prefs.all(), PREF_DEFAULTS, bad);
    assert.equal(notices, 1);
    assert.equal(storage.getItem(`${PREFS_KEY}.corrupt`), bad);
    assert.equal(storage.getItem(PREFS_KEY), bad, 'nothing is overwritten until a setting changes');
  }
  const blocked = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  const prefs = createPrefs({ storage: blocked, bus: createBus() });
  prefs.set('theme', 'warm-ink');
  assert.equal(prefs.get('theme'), 'warm-ink', 'blocked storage still applies for this page');
  assert.equal(readPrefs(blocked).unavailable, true);
});

test('applyPrefs writes data-theme and data-density, and font tokens only when they differ from fonts.css', () => {
  const props = new Map();
  const root = { dataset: {}, style: { setProperty: (k, v) => props.set(k, v), removeProperty: (k) => props.delete(k) } };
  const doc = { documentElement: root };
  applyPrefs(doc, PREF_DEFAULTS);
  assert.deepEqual(root.dataset, { theme: 'gunmetal', density: 'comfortable' });
  assert.equal(props.size, 0);
  applyPrefs(doc, { theme: 'warm-ink', density: 'compact', fontUi: 'system', fontMono: 'jetbrains', fontSize: 15 });
  assert.deepEqual(root.dataset, { theme: 'warm-ink', density: 'compact' });
  assert.deepEqual(Object.fromEntries(props), {
    '--ar-font-ui': UI_FONTS.find((f) => f.id === 'system').stack,
    '--ar-font-mono': '"JetBrains Mono", ui-monospace, Menlo, monospace',
    '--ar-font-size-base': '15px',
  });
  applyPrefs(doc, PREF_DEFAULTS);
  assert.equal(props.size, 0);
});

// ---- Fonts ---------------------------------------------------------------------------------------

test('one default UI font constant, used by the code, the default choices and fonts.css', () => {
  assert.equal(DEFAULT_UI_FONT, '"OpenMono Kinky", "OpenMono Nerd", -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif');
  assert.equal(UI_FONTS[0].stack, DEFAULT_UI_FONT);
  assert.equal(MONO_FONTS[0].stack, DEFAULT_MONO_FONT);
  assert.ok(DEFAULT_MONO_FONT.startsWith('"OpenMono Kinky", "OpenMono Nerd",') && DEFAULT_MONO_FONT.endsWith('monospace'));
  const css = read('fonts.css');
  assert.ok(css.includes(`--ar-font-ui: ${DEFAULT_UI_FONT};`));
  assert.ok(css.includes(`--ar-font-mono: ${DEFAULT_MONO_FONT};`));
  assert.ok(css.includes('--ar-font-size-base: 13.5px;'));
  assert.ok(css.includes('font-family: var(--ar-font-ui);') && css.includes('font-family: var(--ar-font-mono);'));
  // The family name appears nowhere else in the lane: the constant is the one source.
  for (const file of ['panel.js', 'names.js', 'speak.js', 'themes.css', 'index.css']) {
    assert.ok(!read(file).includes('OpenMono'), file);
  }
  for (const line of read('index.js').split('\n').filter((l) => l.includes('OpenMono'))) {
    assert.match(line, /^export const OPENMONO = |name: 'OpenMono Kinky', family: null, stack: DEFAULT_(UI|MONO)_FONT/, line);
  }
});

test('no font or asset is downloaded: font faces name installed copies only, no url(), no outside host', () => {
  for (const file of readdirSync(dir)) {
    const text = read(file);
    assert.doesNotMatch(text, /url\((?!"\.\/[a-z-]+\.css"\))/, file);
    // Kokoro on this Mac (127.0.0.1) is the one host besides the room itself.
    assert.doesNotMatch(text, /https?:\/\/(?!www\.w3\.org\/2000\/svg|127\.0\.0\.1:18793\/)/, file);
    for (const [face] of text.matchAll(/@font-face\s*\{[^}]*\}/g)) {
      assert.match(face, /src: local\("[^"]+"\), local\("[^"]+"\); \}$/, `${file}: a font face only names installed copies`);
    }
    assert.doesNotMatch(text, /innerHTML|insertAdjacentHTML|outerHTML/, `${file} sets text with textContent only`);
  }
});

// ---- Themes and density --------------------------------------------------------------------------

function tokens(css, selectorStart) {
  const at = css.indexOf(selectorStart);
  assert.ok(at >= 0, selectorStart);
  const block = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
  return Object.fromEntries([...block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map(([, k, v]) => [k, v.trim()]));
}
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('each alternate theme keeps every text token at 4.5:1 or better on every ground, and only colors work mode', () => {
  const css = read('themes.css');
  for (const theme of ['midnight-steel', 'warm-ink', 'gunmetal']) {
    const t = tokens(css, `:root[data-room-mode="work"][data-theme="${theme}"]`);
    for (const ground of ['--bg', '--side', '--top', '--panel', '--card', '--field']) {
      // Gunmetal keeps the room's own accent, link and focus (app.css), checked in Chrome.
      for (const ink of ['--text', '--dim', '--faint', '--link', '--focus', '--accent', '--sev-stale'].filter((k) => t[k])) {
        const ratio = contrast(t[ink], t[ground]);
        assert.ok(ratio >= 4.5, `${theme} ${ink} on ${ground}: ${ratio.toFixed(2)}`);
      }
    }
    // The conversation's own ground under the theme: --bg with the thread's #c8c6d0 muted text.
    assert.ok(contrast('#c8c6d0', t['--bg']) >= 4.5);
    assert.ok(contrast('#f4f1ea', t['--bg']) >= 4.5);
  }
  // Every rule that recolors the room is scoped to work mode; the place keeps the hour's light.
  for (const [, selector] of css.matchAll(/(?:^|\n)(:root[^{,\n]*)/g)) {
    assert.match(selector, /^:root\[data-room-mode="work"\]/, selector);
  }
  // Gunmetal pins the polish lane's steel at work (#252), so no hour's browns show there.
  const steel = tokens(css, ':root[data-room-mode="work"][data-theme="gunmetal"]');
  assert.deepEqual([steel['--bg'], steel['--card'], steel['--panel'], steel['--field']], ['#101216', '#23262d', '#1c1f25', '#0c0d10']);
});

test('compact density tightens every spacing token and never the 44px touch size', () => {
  const css = read('index.css');
  const comfortable = tokens(css, ':root {');
  const compact = tokens(css, ':root[data-density="compact"]');
  assert.deepEqual(Object.keys(compact).sort(), Object.keys(comfortable).sort());
  for (const [key, value] of Object.entries(compact)) assert.ok(parseFloat(value) < parseFloat(comfortable[key]), key);
  assert.match(css, /@media \(pointer: coarse\), \(max-width: 720px\) \{\n {2}:root, :root\[data-density="compact"\] \{ --ar-row-h: 44px; \}/);
});

// ---- Names ---------------------------------------------------------------------------------------

test('names are trimmed, 1 to 32 visible characters, and free of control and format characters', () => {
  assert.deepEqual(checkName('  Rishi  '), { ok: true, value: 'Rishi' });
  assert.equal(checkName('x'.repeat(32)).ok, true);
  assert.equal(checkName('x'.repeat(33)).ok, false);
  assert.equal(checkName('👩‍💻'.repeat(32)).ok, true, 'a joined emoji counts once');
  assert.equal(checkName('👩‍💻'.repeat(33)).ok, false);
  assert.equal(checkName('Moira ✦ Scout').ok, true);
  for (const bad of ['', '   ', 'a\nb', 'a\tb', 'a\u0000b', 'a‮b', 'a​b', 'a b', 'a⁦b', '‍', '‍ ‍', '️', null, 7]) {
    assert.equal(checkName(bad).ok, false, JSON.stringify(bad));
    assert.ok(checkName(bad).error);
  }
});

test('names API: get, all, set, reset, resetAll and names:change; ids never change', () => {
  const storage = memoryStorage();
  const bus = createBus();
  const seen = recorder(bus, 'names:change');
  const names = createNames({ storage, bus });
  assert.equal(names.get(ROOM), 'Agent Room');
  assert.equal(names.get(YOU), 'Warren');
  assert.equal(names.get('architect'), null);
  names.setDefaults({ architect: 'Architect', scout: 'Scout', 'Bad Id': 'x', [YOU]: 'Not Warren' });
  assert.equal(names.get(YOU), 'Warren', 'the roster never renames Warren');
  assert.deepEqual(seen.splice(0), [
    { id: 'architect', name: 'Architect', previous: null },
    { id: 'scout', name: 'Scout', previous: null },
  ]);
  names.set('architect', '  Rishi ');
  names.set(YOU, 'W.');
  names.set('scout', 'Scout');
  assert.deepEqual(names.all(), { [ROOM]: 'Agent Room', [YOU]: 'W.', architect: 'Rishi', scout: 'Scout' });
  assert.equal(names.isCustom('scout'), false, 'a name equal to its default is not stored');
  assert.deepEqual(JSON.parse(storage.getItem(NAMES_KEY)), { architect: 'Rishi', [YOU]: 'W.' });
  assert.deepEqual(seen.splice(0), [
    { id: 'architect', name: 'Rishi', previous: 'Architect' },
    { id: YOU, name: 'W.', previous: 'Warren' },
  ]);
  assert.throws(() => names.set('architect', ''), TypeError);
  assert.throws(() => names.set('Architect', 'x'), TypeError);
  assert.throws(() => names.set('../x', 'x'), TypeError);
  names.reset('architect');
  assert.equal(names.get('architect'), 'Architect');
  names.set(ROOM, 'The Den');
  names.resetAll();
  assert.deepEqual(names.all(), { [ROOM]: 'Agent Room', [YOU]: 'Warren', architect: 'Architect', scout: 'Scout' });
  assert.deepEqual(JSON.parse(storage.getItem(NAMES_KEY)), {});
  assert.deepEqual(seen.map((e) => e.id), ['architect', ROOM, YOU, ROOM]);
  // Reset all applies to the names that were confirmed, not one renamed in the meantime.
  names.set('architect', 'Rishi');
  names.set('scout', 'Moira');
  names.resetAll(['architect']);
  assert.deepEqual([names.get('architect'), names.get('scout')], ['Architect', 'Moira']);
  names.reset('scout');
  const off = names.subscribe(() => assert.fail('unsubscribed'));
  off();
  names.set('scout', 'Moira');
});

test('names survive a reload, keep entries they cannot read, and a corrupt store falls back with a notice', () => {
  const storage = memoryStorage({ [NAMES_KEY]: JSON.stringify({ architect: 'Rishi', ghost: 'x'.repeat(40), 'BAD ID': 'y', [YOU]: 'W' }) });
  const names = createNames({ storage, bus: createBus() });
  assert.equal(names.get('architect'), 'Rishi');
  assert.equal(names.get('ghost'), null);
  names.set('scout', 'Moira');
  assert.deepEqual(JSON.parse(storage.getItem(NAMES_KEY)),
    { architect: 'Rishi', ghost: 'x'.repeat(40), 'BAD ID': 'y', [YOU]: 'W', scout: 'Moira' });
  let notices = 0;
  const bad = memoryStorage({ [NAMES_KEY]: '{oops' });
  const fallback = createNames({ storage: bad, bus: createBus(), onCorrupt: () => { notices += 1; } });
  assert.equal(fallback.get(YOU), 'Warren');
  assert.equal(notices, 1);
  assert.equal(bad.getItem(`${NAMES_KEY}.corrupt`), '{oops');
});

test('another tab’s rename reaches this tab through reload and names:change', () => {
  const storage = memoryStorage();
  const bus = createBus();
  const names = createNames({ storage, bus });
  names.setDefaults({ eggbot: 'dr eggbot' });
  const seen = recorder(bus, 'names:change');
  storage.setItem(NAMES_KEY, JSON.stringify({ eggbot: 'Tessa' }));
  names.reload();
  assert.deepEqual(seen, [{ id: 'eggbot', name: 'Tessa', previous: 'dr eggbot' }]);
});

test('paintNames updates elements marked data-seat-name, the room title and the tab title', () => {
  const marked = [{ id: 'architect', textContent: 'Architect' }, { id: 'nobody', textContent: 'Kept' }]
    .map((el) => ({ ...el, getAttribute: () => el.id }));
  const brand = { textContent: 'Agent Room' };
  const doc = {
    title: 'Agent Room',
    querySelectorAll: (selector) => (selector === '[data-seat-name]' ? marked : []),
    querySelector: (selector) => (selector === '.room-header .brand strong' ? brand : null),
  };
  const names = createNames({ storage: memoryStorage(), bus: createBus() });
  names.setDefaults({ architect: 'Architect' });
  names.set('architect', 'Rishi');
  names.set(ROOM, 'The Den');
  paintNames(doc, names);
  assert.deepEqual(marked.map((el) => el.textContent), ['Rishi', 'Kept']);
  assert.equal(brand.textContent, 'The Den');
  assert.equal(doc.title, 'The Den');
});

// ---- Chrome: the real dialog ---------------------------------------------------------------------

const chrome = process.env.CHROME;

async function waitFor(readValue, what = 'the settings panel') {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = await readValue();
    if (value) return value;
    await delay(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const KEYS = {
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
  ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  End: { code: 'End', windowsVirtualKeyCode: 35 },
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  ',': { code: 'Comma', windowsVirtualKeyCode: 188 },
};
async function press(tab, key, modifiers = 0) {
  const info = KEYS[key];
  await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key, modifiers, ...info });
  await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers, code: info.code, windowsVirtualKeyCode: info.windowsVirtualKeyCode });
}

test('Chrome: the Settings dialog traps focus, closes on Esc, restores focus, applies instantly and survives reload', {
  skip: chrome ? false : 'set CHROME to run the settings dialog check',
  timeout: 90_000,
}, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wave-settings-chrome-'));
  const at = '2026-12-04T17:00:00.000Z';
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{ id: 'shots', agent: 'claude', project: { kind: 'new', name: 'Shots' }, createdAt: at,
    messages: [{ id: 's1', role: 'user', at, text: 'Settings check.' }] }]));
  const boardClient = { async getJson() { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } };
  const server = createServer({ dataDir, boardClient });
  const profile = join(dataDir, 'chrome');
  const portFile = join(profile, 'DevToolsActivePort');
  const browser = spawn(chrome, ['--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    await waitFor(() => existsSync(portFile), 'Chrome');
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    const url = `http://${HOST}:${server.address().port}/#/threads/shots`;
    const load = async () => {
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url });
      await waitFor(() => tab.eval("!!document.querySelector('#log .msg') && !!document.getElementById('wave-settings-open') && window.__agentRoomWave?.names"), 'the room');
    };
    // Errors from this lane: any page exception, and any failed request to its routes or files.
    const errors = [];
    await tab.send('Runtime.enable');
    await tab.send('Log.enable');
    tab.ws.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
      if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error' && /\/api\/voice|\/api\/agents|\/ui\/wave\/settings/.test(msg.params.entry.url ?? '')) {
        errors.push(`${msg.params.entry.text} ${msg.params.entry.url}`);
      }
    });
    await load();
    const state = () => tab.eval(`({ open: document.querySelector('dialog.wave-settings')?.open ?? false, active: document.activeElement?.id || document.activeElement?.tagName })`);

    // The lane's ES module API, and the extension slot other lanes fill.
    assert.deepEqual(await tab.eval(`(async () => {
      const { settingsReady } = await import('/ui/wave/settings/index.js');
      const { names, speak, slot } = await settingsReady;
      const tab = document.getElementById('ws-tab-more');
      // Lanes that fill the slot (rooms, banners, stage) may already be installed; the tab shows
      // exactly when the slot has content, before and after this probe.
      const filled = slot.children.length > 0;
      const before = tab.hidden === !filled;
      const h3 = document.createElement('h3'); h3.textContent = 'Room and weather';
      slot.append(h3);
      await new Promise((r) => setTimeout(r));
      const shown = !tab.hidden && tab.textContent;
      h3.remove();
      await new Promise((r) => setTimeout(r));
      return [names.get('@you'), typeof speak.speak, slot === document.querySelector('dialog.wave-settings [data-wave-settings-slot]'), before, shown, tab.hidden === !filled];
    })()`), ['Warren', 'function', true, true, 'Room and alerts', true]);

    // The header row stays one line with the search placeholder whole, at 1280 and 1600.
    for (const width of [1600, 1280]) {
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height: width === 1600 ? 1000 : 900, deviceScaleFactor: 1, mobile: false });
      await delay(150);
      assert.deepEqual(await tab.eval(`(() => {
        const top = document.querySelector('.room-header .top');
        const input = document.getElementById('q');
        const probe = document.createElement('span');
        probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
        probe.style.font = getComputedStyle(input).font;
        probe.textContent = input.placeholder;
        document.body.append(probe);
        const need = probe.getBoundingClientRect().width;
        probe.remove();
        const kbd = document.getElementById('palette-trigger').getBoundingClientRect();
        const room = kbd.left - input.getBoundingClientRect().left - parseFloat(getComputedStyle(input).paddingLeft);
        return [top.getBoundingClientRect().height <= 52, need <= room, document.documentElement.scrollWidth <= innerWidth];
      })()`), [true, true, true], `header at ${width}`);
    }

    // Open from the gear with the keyboard; focus starts on the selected section tab.
    await tab.eval("document.getElementById('wave-settings-open').focus()");
    await press(tab, 'Enter');
    await waitFor(async () => (await state()).open, 'the dialog to open');
    assert.deepEqual(await state(), { open: true, active: 'ws-tab-names' });
    assert.equal(await tab.eval("document.getElementById(document.querySelector('dialog.wave-settings').getAttribute('aria-labelledby')).textContent"), 'Settings');
    assert.equal(await tab.eval("document.getElementById('wave-settings-open').getAttribute('aria-label') ?? document.getElementById('wave-settings-open').textContent"), 'Settings');

    // Arrow keys move between sections, and only the selected panel shows.
    await press(tab, 'ArrowDown');
    assert.deepEqual(await tab.eval(`[document.activeElement.id, ...[...document.querySelectorAll('.ws-panel')].map((p) => p.hidden)]`),
      ['ws-tab-theme', true, false, true, true, true, true]);
    // In Theme the last real stop is the checked density radio, not the unchecked one after it.
    await tab.eval("document.getElementById('ws-density-comfortable').focus()");
    await press(tab, 'Tab');
    assert.equal(await tab.eval('document.activeElement.className'), 'ws-close');
    await press(tab, 'Tab', 8);
    assert.equal(await tab.eval('document.activeElement.id'), 'ws-density-comfortable');
    await tab.eval("document.getElementById('ws-tab-theme').focus()");
    await press(tab, 'End');
    // End lands on the last shown tab: More once a lane has filled the slot, Voice otherwise.
    assert.equal(await tab.eval('document.activeElement.id'), await tab.eval("document.getElementById('ws-tab-more').hidden ? 'ws-tab-voice' : 'ws-tab-more'"));
    assert.equal(await tab.eval("document.querySelector('.ws-engine').textContent"), 'Kokoro on this Mac (browser voice when Kokoro is not running)');

    // Voice: per-seat overrides persist, and Test speaks through the hook with that voice.
    await waitFor(() => tab.eval("!!document.getElementById('ws-voice-architect')"), 'the voice rows');
    assert.equal(await tab.eval("document.querySelectorAll('#ws-voice-list option').length"), 28, 'Kokoro’s English voices are listed');
    const heard = await tab.eval(`(async () => {
      const lines = [];
      const off = window.__agentRoomWave.speak.register({ name: 'Fake native voice', speak: async (text, o) => { lines.push([text, o.seatId, o.voice]); } });
      const engine = document.querySelector('.ws-engine').textContent;
      const input = document.getElementById('ws-voice-architect');
      input.focus(); input.value = ' bm_george '; input.dispatchEvent(new Event('input'));
      const bad = document.getElementById('ws-voice-scout');
      bad.focus(); bad.value = 'x;y'; bad.dispatchEvent(new Event('input'));
      [...document.querySelectorAll('#ws-panel-voice button')].find((b) => b.getAttribute('aria-label') === 'Test Architect voice').click();
      await new Promise((r) => setTimeout(r, 50));
      off();
      return { lines, engine, after: document.querySelector('.ws-engine').textContent,
        stored: JSON.parse(localStorage.getItem('agentRoom.settings.v1')).seatVoices, invalid: bad.getAttribute('aria-invalid') };
    })()`);
    assert.deepEqual(heard, {
      lines: [['This is Architect.', 'architect', 'bm_george']], engine: 'Fake native voice',
      after: 'Kokoro on this Mac (browser voice when Kokoro is not running)', stored: { architect: 'bm_george' }, invalid: 'true',
    });

    // Tab wraps inside the dialog in both directions.
    await tab.eval(`(() => {
      const list = [...document.querySelectorAll('dialog.wave-settings :is(button, input, select, [tabindex]:not([tabindex="-1"]))')]
        .filter((n) => !n.disabled && !n.closest('[hidden]') && n.getClientRects().length);
      window.__ends = [list[0], list.at(-1)];
      list.at(-1).focus();
    })()`);
    await press(tab, 'Tab');
    assert.equal(await tab.eval('document.activeElement === window.__ends[0] && document.activeElement.className'), 'ws-close');
    await press(tab, 'Tab', 8);
    assert.equal(await tab.eval('document.activeElement === window.__ends[1]'), true);

    // Esc closes and focus goes back to the gear.
    await press(tab, 'Escape');
    assert.deepEqual(await state(), { open: false, active: 'wave-settings-open' });

    // Cmd+, opens and closes; the bus event opens too.
    await press(tab, ',', 4);
    assert.equal((await state()).open, true);
    await press(tab, ',', 4);
    assert.equal((await state()).open, false);
    // At the entrance the tableau hides the page, so Settings never opens there.
    await tab.eval("document.documentElement.classList.add('tableau-open')");
    await press(tab, ',', 4);
    await tab.eval("window.__agentRoomWave.bus.emit('settings:open')");
    await delay(100);
    assert.equal((await state()).open, false);
    await tab.eval("document.documentElement.classList.remove('tableau-open')");
    await tab.eval("window.__agentRoomWave.bus.emit('settings:open')");
    await waitFor(async () => (await state()).open, 'settings:open');

    // Theme, density and fonts apply on change, in work mode, with no Save.
    await tab.eval("document.getElementById('ws-tab-theme').click(); document.querySelector('label[for=\"ws-theme-midnight-steel\"]').click(); document.querySelector('label[for=\"ws-density-compact\"]').click()");
    const look = () => tab.eval(`(() => {
      const root = getComputedStyle(document.documentElement);
      return {
        mode: document.documentElement.dataset.roomMode, theme: document.documentElement.dataset.theme,
        density: document.documentElement.dataset.density, bg: root.getPropertyValue('--bg').trim(),
        row: root.getPropertyValue('--ar-row-h').trim(), thread: getComputedStyle(document.getElementById('view-thread')).backgroundColor,
        font: getComputedStyle(document.body).fontFamily.split(',')[0], size: getComputedStyle(document.body).fontSize,
        log: getComputedStyle(document.getElementById('log')).fontSize,
      };
    })()`);
    assert.deepEqual(await look(), {
      mode: 'work', theme: 'midnight-steel', density: 'compact', bg: '#090c12', row: '26px',
      thread: 'rgb(9, 12, 18)', font: '"OpenMono Kinky"', size: '13.5px', log: '14px',
    });
    await tab.eval(`(() => {
      document.getElementById('ws-tab-fonts').click();
      const ui = document.getElementById('ws-font-ui');
      ui.value = 'system'; ui.dispatchEvent(new Event('change'));
      const size = document.getElementById('ws-font-size');
      size.value = '16'; size.dispatchEvent(new Event('input'));
    })()`);
    const fonts = await look();
    assert.equal(fonts.font, '-apple-system');
    assert.equal(fonts.size, '16px');
    assert.equal(fonts.log, '16.5px');
    assert.equal(await tab.eval("document.querySelector('.ws-output').textContent"), '16 px');
    assert.equal(await tab.eval('document.documentElement.scrollWidth <= innerWidth'), true);

    // Motion writes the core setting. Controls whose lane is not installed here (the crossing
    // reads sound, music, transitions and skip entrance; the help corner runs the tour) are
    // disabled and say so, instead of saving a choice nothing uses.
    await tab.eval("document.getElementById('ws-tab-motion').click(); document.getElementById('ws-motion-reduced').click()");
    assert.deepEqual(await tab.eval("[window.__agentRoomWave.settings.get('motion'), document.documentElement.dataset.motion]"), ['reduced', 'reduced']);
    // Which lanes this build mounts decides the expectation, so the check holds alone and with
    // Crossing or Help merged.
    const mounted = await tab.eval("fetch('/api/wave/manifest').then((r) => r.json()).then((m) => (m?.mounts ?? []).filter((x) => x?.js).map((x) => x.dir))");
    const crossing = mounted.includes('crossing');
    const help = mounted.includes('help');
    const lanes = () => tab.eval(`[
      ['ws-sound', 'ws-music', 'ws-transitions', 'ws-skipEntrance'].map((id) => document.getElementById(id).disabled),
      document.getElementById(document.getElementById('ws-sound').getAttribute('aria-describedby'))?.textContent ?? '',
      [...document.querySelectorAll('#ws-panel-motion button')].find((b) => b.textContent === 'Replay tour').disabled,
      document.getElementById('ws-note-help').textContent,
    ]`);
    const expected = [Array(4).fill(!crossing), crossing ? '' : 'Not in use yet: the room crossing is not installed.',
      !help, help ? '' : 'Not in use yet: the help corner is not installed.'];
    await waitFor(async () => JSON.stringify(await lanes()) === JSON.stringify(expected), 'the lane check');
    assert.deepEqual(await lanes(), expected);
    await tab.eval("document.querySelector('dialog.wave-settings').close()");

    // Names: a rename paints marked elements and the room title at once; a bad name is refused in place.
    await tab.eval(`(() => {
      const mark = document.createElement('span'); mark.id = 'mark'; mark.setAttribute('data-seat-name', 'architect'); mark.textContent = 'Architect';
      document.body.append(mark);
      window.__agentRoomWave.bus.emit('settings:open');
      document.getElementById('ws-tab-names').click();
    })()`);
    await waitFor(() => tab.eval("!!document.getElementById('ws-name-architect')"), 'the seat rows');
    await tab.eval(`(() => {
      const type = (id, value) => { const input = document.getElementById(id); input.focus(); input.value = value; input.dispatchEvent(new Event('input')); };
      type('ws-name-architect', '  Rishi ');
      type('ws-name-_room', 'The Den');
      type('ws-name-scout', '   ');
    })()`);
    assert.deepEqual(await tab.eval(`[document.getElementById('mark').textContent, document.querySelector('.room-header .brand strong').textContent, document.title,
      window.__agentRoomWave.names.get('architect'), window.__agentRoomWave.names.get('scout'),
      document.getElementById('ws-name-scout').getAttribute('aria-invalid'), document.getElementById('ws-name-scout-err').textContent]`),
    ['Rishi', 'The Den', 'The Den', 'Rishi', 'Scout', 'true', 'Enter a name.']);

    // Everything survives a reload.
    await load();
    assert.deepEqual(await tab.eval(`[document.documentElement.dataset.theme, document.documentElement.dataset.density, getComputedStyle(document.body).fontSize,
      window.__agentRoomWave.names.get('architect'), document.querySelector('.room-header .brand strong').textContent, window.__agentRoomWave.settings.get('motion')]`),
    ['midnight-steel', 'compact', '16px', 'Rishi', 'The Den', 'reduced']);
    // With core's settings.define (#263) every pref and the names live in core's own key.
    assert.deepEqual(await tab.eval("(({ workTheme, uiDensity, fontUi, fontSize, displayNames }) => [workTheme, uiDensity, fontUi, fontSize, displayNames])(JSON.parse(localStorage.getItem('agentRoom.settings.v1')))"),
      ['midnight-steel', 'compact', 'system', 16, { architect: 'Rishi', '@room': 'The Den' }]);

    // A corrupt lane key: a one-line notice and the bad value kept; values already in core stay.
    await tab.eval(`localStorage.setItem('${PREFS_KEY}', '{broken')`);
    await load();
    await tab.eval("window.__agentRoomWave.bus.emit('settings:open')");
    await waitFor(async () => (await state()).open, 'the dialog after corruption');
    assert.deepEqual(await tab.eval(`[document.documentElement.dataset.theme, document.querySelector('.ws-notice').hidden, document.querySelector('.ws-notice').textContent,
      localStorage.getItem('${PREFS_KEY}.corrupt')]`),
    ['midnight-steel', false, 'Some saved settings could not be read, so those use their defaults. The old value is kept beside them.', '{broken']);

    assert.deepEqual(errors, [], "no page errors and no failed settings requests");

    // Phone: full-screen dialog, no sideways scroll, 44px targets.
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await delay(200);
    assert.deepEqual(await tab.eval(`(() => {
      const box = document.querySelector('dialog.wave-settings').getBoundingClientRect();
      const tab = document.getElementById('ws-tab-names').getBoundingClientRect();
      return [Math.round(box.width), document.documentElement.scrollWidth <= innerWidth, tab.height >= 44, document.getElementById('ws-name-architect').getBoundingClientRect().height >= 44];
    })()`), [390, true, true, true]);
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await browserStopped;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Chrome: a real tap on the gear opens Settings at 1280, 1600 and 390 (also over a held thread at 17.5 px); renames and Compact reach the live room', {
  skip: chrome ? false : 'set CHROME to run the settings dialog check',
  timeout: 90_000,
}, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wave-settings-tap-'));
  const at = '2026-12-04T17:00:00.000Z';
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{ id: 'shots', agent: 'claude', project: { kind: 'new', name: 'Shots' }, createdAt: at, messages: [
    { id: 's1', role: 'user', at, text: 'Settings check.' },
    { id: 's2', role: 'agent', agent: 'claude', at, text: 'Here.' },
  ] }]));
  const boardClient = { async getJson() { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } };
  const server = createServer({ dataDir, boardClient });
  const profile = join(dataDir, 'chrome');
  const portFile = join(profile, 'DevToolsActivePort');
  const browser = spawn(chrome, ['--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    await waitFor(() => existsSync(portFile), 'Chrome');
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    const url = `http://${HOST}:${server.address().port}/#/threads/shots`;
    const open = () => tab.eval("document.querySelector('dialog.wave-settings')?.open ?? false");
    const tapGear = async () => {
      const box = await tab.eval("(() => { const b = document.getElementById('wave-settings-open').getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })()");
      for (const type of ['mousePressed', 'mouseReleased']) {
        await tab.send('Input.dispatchMouseEvent', { type, x: box[0], y: box[1], button: 'left', clickCount: 1 });
      }
      await waitFor(open, 'the dialog from a tap');
      await tab.eval("document.querySelector('dialog.wave-settings').close()");
    };
    for (const [width, height] of [[1280, 900], [1600, 1000], [390, 844]]) {
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url });
      await waitFor(() => tab.eval("document.querySelectorAll('#log .msg').length === 2 && !!document.getElementById('wave-settings-open')"), 'the room');
      await tapGear();
    }
    // A thread held from home covers the phone screen, header included; the gear floats over it.
    await tab.eval(`localStorage.setItem('${PREFS_KEY}', JSON.stringify({ fontSize: 17.5 }))`);
    await tab.send('Page.navigate', { url: 'about:blank' });
    await tab.send('Page.navigate', { url });
    await waitFor(() => tab.eval("document.querySelectorAll('#log .msg').length === 2 && !!document.getElementById('wave-settings-open')"), 'the room');
    await tab.eval("document.documentElement.classList.add('is-held')");
    await delay(150);
    assert.equal(await tab.eval("getComputedStyle(document.getElementById('view-thread')).position"), 'fixed');
    // Nothing floats over the gear: with the room crossing mounted its mode pill shares this strip,
    // and the thread title stops short of both.
    assert.deepEqual(await tab.eval(`(() => {
      const gear = document.getElementById('wave-settings-open').getBoundingClientRect();
      const hit = document.elementFromPoint(gear.left + gear.width / 2, gear.top + gear.height / 2);
      const apart = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
      const pill = document.querySelector('.crossing-pill')?.getBoundingClientRect();
      const title = document.querySelector('#thread-head h2').getBoundingClientRect();
      return [!!hit?.closest('#wave-settings-open'), pill ? apart(gear, pill) : true, title.right <= gear.left, gear.left >= 0];
    })()`), [true, true, true, true]);
    await tapGear();

    // Renames reach the roster, the awareness cards and the transcript; Compact reaches the log.
    await waitFor(() => tab.eval("!!document.querySelector('.agent-row[data-agent=\"architect\"] b') && !!document.querySelector('#live-status-awareness > li[data-agent=\"claude\"] .agent-card-name')"), 'roster and cards');
    await tab.eval(`(() => {
      const { names } = window.__agentRoomWave;
      names.set('architect', 'Rishi');
      names.set('claude', 'Hub');
      names.set('@you', 'W. Trepp');
    })()`);
    await delay(50);
    assert.deepEqual(await tab.eval(`[
      document.querySelector('.agent-row[data-agent="architect"] b').textContent,
      document.querySelector('#live-status-awareness > li[data-agent="claude"] .agent-card-name').textContent,
      document.querySelector('#log .msg.user header b').textContent,
      document.querySelector('#log .msg.agent header b').textContent,
    ]`), ['Rishi', 'Hub', 'W. Trepp', 'Hub']);
    await tab.eval("window.__agentRoomWave.names.reset('claude')");
    await delay(50);
    assert.equal(await tab.eval("document.querySelector('#log .msg.agent header b').textContent"), 'Claude Hub');
    const gap = () => tab.eval("getComputedStyle(document.getElementById('log')).rowGap");
    const before = await gap();
    await tab.eval(`(async () => { const { settingsReady } = await import('/ui/wave/settings/index.js'); })()`);
    await tab.eval("document.documentElement.dataset.density = 'compact'");
    assert.notEqual(before, await gap());
    assert.equal(await gap(), '14px');

    // With the crossing and help lanes installed, the same controls are live: sound writes core,
    // Replay tour emits tour:start and closes the panel.
    assert.deepEqual(await tab.eval(`(async () => {
      const real = window.fetch;
      window.fetch = (input, init) => String(input).endsWith('/api/wave/manifest')
        ? Promise.resolve(new Response(JSON.stringify({ mounts: [{ dir: 'crossing', js: '/x.js' }, { dir: 'help', js: '/y.js' }] }), { headers: { 'content-type': 'application/json' } }))
        : real(input, init);
      window.__agentRoomWave.bus.emit('settings:open');
      document.getElementById('ws-tab-motion').click();
      await new Promise((r) => setTimeout(r, 100));
      const sound = document.getElementById('ws-sound');
      const enabled = !sound.disabled;
      sound.click();
      let tours = 0;
      window.__agentRoomWave.bus.on('tour:start', () => { tours += 1; });
      [...document.querySelectorAll('#ws-panel-motion button')].find((b) => b.textContent === 'Replay tour').click();
      window.fetch = real;
      return [enabled, window.__agentRoomWave.settings.get('sound'), tours, document.querySelector('dialog.wave-settings').open];
    })()`), [true, true, 1, false]);
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await browserStopped;
    rmSync(dataDir, { recursive: true, force: true });
  }
});
