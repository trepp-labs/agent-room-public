import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import {
  PREF_DEFAULTS, PREFS_KEY, THEMES, createPrefs, resolveTheme, validPref,
} from '../src/ui/wave/settings/index.js';
import { countSectionItems, paintSection } from '../src/ui/wave/layout/index.js';

const CSS_DIRS = ['settings', 'theme', 'layout'].map((d) => new URL(`../src/ui/wave/${d}/`, import.meta.url));

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return [0, 0, l * 100];
  const d = max - min, s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? ((g - b) / d + (g < b ? 6 : 0)) : max === g ? ((b - r) / d + 2) : ((r - g) / d + 4);
  return [h * 60, s * 100, l * 100];
}

function parseColor(token) {
  if (token.startsWith('#')) {
    const s = token.slice(1);
    if (s.length === 3) return [0, 1, 2].map((i) => parseInt(s[i] + s[i], 16));
    return (s.length === 6 || s.length === 8) ? [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16)) : null;
  }
  const nums = token.match(/\d+(?:\.\d+)?/g)?.map(Number);
  if (!nums || nums.length < 3) return null;
  return token.startsWith('hsl') ? { hsl: [nums[0] % 360, nums[1], nums[2]] } : nums.slice(0, 3);
}

test('no brown hue (HSL 15-45, S > 20%) appears in settings, theme, or layout CSS', () => {
  const hits = [];
  for (const dir of CSS_DIRS) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.css'))) {
      const clean = readFileSync(new URL(file, dir), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const [token] of clean.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)|hsla?\([^)]+\)/g)) {
        const parsed = parseColor(token);
        if (!parsed) continue;
        const [h, s] = parsed.hsl ?? rgbToHsl(...parsed);
        if (h >= 15 && h <= 45 && s > 20) hits.push(`${dir.pathname.split('/').slice(-2, -1)[0]}/${file}: ${token} (H=${h.toFixed(1)}, S=${s.toFixed(1)}%)`);
      }
    }
  }
  assert.deepEqual(hits, []);
});

test('defaults are gunmetal and openmono (local() only), and Warm Ink is replaced by Cool Slate with alias', () => {
  assert.equal(PREF_DEFAULTS.theme, 'gunmetal');
  assert.equal(PREF_DEFAULTS.fontUi, 'openmono');
  assert.equal(PREF_DEFAULTS.fontMono, 'openmono');
  assert.deepEqual(THEMES.map((t) => t.id), ['gunmetal', 'midnight-steel', 'cool-slate']);
  assert.equal(resolveTheme('warm-ink'), 'cool-slate');
  assert.equal(validPref('theme', 'cool-slate'), true);
  assert.equal(validPref('theme', 'warm-ink'), true);

  const map = new Map([[PREFS_KEY, JSON.stringify({ theme: 'warm-ink' })]]);
  const storage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)) };
  const prefs = createPrefs({ storage });
  assert.equal(resolveTheme(prefs.get('theme')), 'cool-slate');

  const themesCss = readFileSync(new URL('../src/ui/wave/settings/themes.css', import.meta.url), 'utf8');
  assert.match(themesCss, /\[data-theme="cool-slate"\],\s*:root\[data-room-mode="work"\]\[data-theme="warm-ink"\]/);
  const fontsCss = readFileSync(new URL('../src/ui/wave/settings/fonts.css', import.meta.url), 'utf8');
  assert.doesNotMatch(fontsCss, /url\(/);
  assert.match(fontsCss, /local\("OpenMono Kinky Regular"\)/);
});

test('settings panel defines empty C6 host slots for sounds and labs', () => {
  const panelSrc = readFileSync(new URL('../src/ui/wave/settings/panel.js', import.meta.url), 'utf8');
  assert.match(panelSrc, /'data-settings-slot': 'sounds'/);
  assert.match(panelSrc, /'data-settings-slot': 'labs'/);
  assert.match(panelSrc, /resolveTheme\(prefs\.get\('theme'\)\)/);
});

test('collapsed center sections show a count badge of hidden items and hide it when open', () => {
  const mk = () => {
    const m = new Map();
    return {
      hidden: false, textContent: '', children: [],
      setAttribute: (k, v) => m.set(k, String(v)), getAttribute: (k) => m.get(k) ?? null,
      removeAttribute: (k) => m.delete(k), hasAttribute: (k) => m.has(k), querySelectorAll: () => [],
    };
  };
  const list = { children: [{ hidden: false }, { hidden: false }, { hidden: true }, { hidden: false }] };
  const section = mk();
  section.querySelectorAll = (sel) => (sel === '#shelf-rows' ? [list] : []);
  assert.equal(countSectionItems(section, { lists: '#shelf-rows' }), 3);

  const badge = Object.assign(mk(), { hidden: true });
  const entry = { key: 'shelf', def: { lists: '#shelf-rows', noun: ['page', 'pages'] }, section, head: mk(), toggle: mk(), badge };
  paintSection(entry, { collapsed: { shelf: true } }, null);
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '3 pages');
  assert.equal(badge.getAttribute('aria-label'), '3 pages hidden');

  paintSection(entry, { collapsed: {} }, null);
  assert.equal(badge.hidden, true);
  assert.equal(badge.textContent, '');

  // Collapsing an empty inline Away section must not re-mutate hidden/textContent (avoids MutationObserver loop).
  let writes = 0;
  const emptyBadge = {
    _h: true, _t: '',
    get hidden() { return this._h; }, set hidden(v) { writes++; this._h = v; },
    get textContent() { return this._t; }, set textContent(v) { writes++; this._t = v; },
    getAttribute: () => null, hasAttribute: () => false, setAttribute: () => { writes++; }, removeAttribute: () => { writes++; },
  };
  const away = { key: 'away', def: { inline: true, body: '.away-paper-sections', items: '.away-paper-sections li' }, section: mk(), head: mk(), toggle: mk(), badge: emptyBadge };
  paintSection(away, { collapsed: { away: true } }, null);
  paintSection(away, { collapsed: { away: true } }, null);
  assert.equal(writes, 0);
});
