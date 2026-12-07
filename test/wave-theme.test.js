// The gunmetal theme (src/ui/wave/theme/index.css): no brown in any colour it resolves to, AA contrast for
// every house hour, a steel lamp and no idle motion in WORK, and the painted-pixel contrast table measured in
// headless Chrome. The last test drives Chrome itself when CHROME is set.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const css = fs.readFileSync(new URL('../src/ui/wave/theme/index.css', import.meta.url), 'utf8');
const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
  // `:root:root` is the theme's one-class weight bump (it must win before boot); it scopes like `:root`.
  selectors: sel.split(',').map((s) => s.trim().replace(/^:root:root/, ':root')),
  decls: Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)].map(([, k, v]) => [k, v.trim()])),
}));

// Colour resolution: hex, rgb()/hsl() (commas, spaces, %, slash alpha), named colours, var() against a token
// scope, and color-mix(in srgb, ...) with premultiplied alpha. Returns [r, g, b, a] or null when unresolvable.
const NAMED = {
  transparent: [0, 0, 0, 0], white: [255, 255, 255, 1], black: [0, 0, 0, 1], brown: [165, 42, 42, 1],
  saddlebrown: [139, 69, 19, 1], sienna: [160, 82, 45, 1], chocolate: [210, 105, 30, 1], peru: [205, 133, 63, 1],
  maroon: [128, 0, 0, 1], olive: [128, 128, 0, 1], darkgoldenrod: [184, 134, 11, 1], goldenrod: [218, 165, 32, 1],
  tan: [210, 180, 140, 1], burlywood: [222, 184, 135, 1], rosybrown: [188, 143, 143, 1], sandybrown: [244, 164, 96, 1],
  darkolivegreen: [85, 107, 47, 1], orange: [255, 165, 0, 1], darkorange: [255, 140, 0, 1], gold: [255, 215, 0, 1],
};
function args(inner) {
  const out = []; let depth = 0, cur = '';
  for (const ch of inner) {
    if (ch === '(') depth++; else if (ch === ')') depth--;
    if (depth === 0 && (ch === ',' || ch === ' ' || ch === '/')) { if (cur) out.push(cur); if (ch === '/') out.push('/'); cur = ''; } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
const num = (s, scale) => s.endsWith('%') ? parseFloat(s) / 100 * scale : parseFloat(s);
function hslToRgb(h, s, l) {
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  return [0, 8, 4].map((n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)))));
}
function color(expr, scope = {}, depth = 0) {
  const v = String(expr).trim().toLowerCase();
  if (depth > 12) return null;
  const fn = v.match(/^([a-z-]+)\((.*)\)$/s);
  if (fn) {
    const [, name, inner] = fn;
    if (name === 'var') {
      const [ref, ...fallback] = inner.split(',');
      const value = scope[ref.trim()];
      return value !== undefined ? color(value, scope, depth + 1) : fallback.length ? color(fallback.join(','), scope, depth + 1) : null;
    }
    if (name === 'color-mix') {
      const parts = []; let d = 0, cur = '';
      for (const ch of inner) { if (ch === '(') d++; else if (ch === ')') d--; if (d === 0 && ch === ',') { parts.push(cur.trim()); cur = ''; } else cur += ch; }
      parts.push(cur.trim());
      if (parts[0] !== 'in srgb' || parts.length !== 3) return null;
      const side = (p) => { const m = p.match(/^(.*?)(?:\s+([\d.]+)%)?$/s); return { c: color(m[1], scope, depth + 1), p: m[2] === undefined ? null : +m[2] / 100 }; };
      const a = side(parts[1]), b = side(parts[2]);
      if (!a.c || !b.c) return null;
      let p = a.p ?? (b.p === null ? 0.5 : 1 - b.p), q = b.p ?? 1 - p;
      const sum = p + q; const scale = Math.min(1, sum); p /= sum; q /= sum;
      const alpha = a.c[3] * p + b.c[3] * q;
      if (!alpha) return [0, 0, 0, 0];
      return [0, 1, 2].map((i) => Math.round((a.c[i] * a.c[3] * p + b.c[i] * b.c[3] * q) / alpha)).concat(alpha * scale);
    }
    if (/^rgba?$|^hsla?$/.test(name)) {
      if (inner.includes('var(') || inner.includes('calc(')) return null;
      const list = args(inner); const slash = list.indexOf('/');
      const ch = slash < 0 ? list.slice(0, 3) : list.slice(0, slash);
      const alphaText = slash < 0 ? list[3] : list[slash + 1];
      const alpha = alphaText === undefined ? 1 : num(alphaText, 1);
      if (name.startsWith('rgb')) return ch.map((c) => Math.round(num(c, 255))).concat(alpha);
      return hslToRgb(parseFloat(ch[0]), num(ch[1], 1), num(ch[2], 1)).concat(alpha);
    }
    return null;
  }
  const hex = v.match(/^#([0-9a-f]{3,8})$/);
  if (hex) {
    let h = hex[1]; if (h.length <= 4) h = [...h].map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return null;
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1);
  }
  return NAMED[v] ?? null;
}
// Every colour expression in a declaration value, at any depth of gradients and shadows.
function colorsIn(value) {
  const out = []; let i = 0;
  while (i < value.length) {
    const rest = value.slice(i);
    const fn = rest.match(/^(color-mix|rgba?|hsla?|var)\(/i);
    if (fn) {
      let d = 0, j = i;
      for (; j < value.length; j++) { if (value[j] === '(') d++; else if (value[j] === ')' && --d === 0) break; }
      out.push(value.slice(i, j + 1)); i = j + 1; continue;
    }
    const word = rest.match(/^#[0-9a-f]{3,8}\b|^[a-z]+/i);
    if (word) { if (word[0].startsWith('#') || (NAMED[word[0].toLowerCase()] && word[0].toLowerCase() !== 'transparent')) out.push(word[0]); i += word[0].length; continue; }
    i++;
  }
  return out;
}
const over = (c, ground) => c.slice(0, 3).map((v, i) => Math.round(v * c[3] + ground[i] * (1 - c[3])));
function hsl([r, g, b]) {
  [r, g, b] = [r / 255, g / 255, b / 255];
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (!d) return [0, 0, l];
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return [h < 0 ? h + 360 : h, d / (1 - Math.abs(2 * l - 1)), l];
}
const isBrown = (rgb3) => { const [h, s, l] = hsl(rgb3); return h >= 15 && h <= 50 && s > 0.12 && l < 0.5; };
// A colour as painted: composited over the scope's --bg when translucent.
const paintedBrown = (expr, scope) => { const c = color(expr, scope); if (!c || c[3] < 0.02) return false; return isBrown(over(c, color(scope['--bg'] ?? '#101216', scope))); };
const rgb = (v) => { const c = color(v); return c && c.slice(0, 3); };
const brown = (v) => isBrown(typeof v === 'string' ? rgb(v) : v);
const lin = (c) => (c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const ratio = (a, b) => { const [x, y] = [lum(typeof a === 'string' ? rgb(a) : a), lum(typeof b === 'string' ? rgb(b) : b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// The header lamp and the stage wash are steel at every hour, in both modes (Dec 5: the lamp read brown on Home after
// the Inbox return at 17:30 and 20:00; review v4 #1).
const LAMP = new Set(['--house-lamp']);
const HOURS = ['morning', 'afternoon', 'evening', 'night'];
const tokens = (selector) => Object.assign({}, ...rules.filter((r) => r.selectors.includes(selector)).map((r) => r.decls));
const at = (hour) => ({ ...tokens(':root'), ...tokens(':root[data-house]'), ...tokens(`:root[data-house="${hour}"]`) });
const work = (hour) => ({ ...at(hour), ...tokens(':root[data-room-mode="work"][data-house]') });
const resolved = (scope, name) => over(color(scope[name], scope), color(scope['--bg'], scope));

test('the brown detector resolves every colour form and flags the old browns', () => {
  for (const old of ['#3a2c1c', '#42321f', '#4a3824', '#16130f', '#2a241c', '#14110e', '#2a1c14', '#6a5424', '#826f47',
    'hsl(30 40% 20%)', 'hsla(35, 45%, 22%, 1)', 'rgb(40% 30% 20%)', 'saddlebrown', 'sienna',
    'color-mix(in srgb, #e2b34d 45%, #2f343d)', 'color-mix(in srgb, var(--gold) 45%, var(--line))']) {
    assert.ok(paintedBrown(old, { '--gold': '#e2b34d', '--line': '#2f343d', '--bg': '#101216' }), old);
  }
  // A translucent gold wash over charcoal paints brown: atmosphere only, never a functional fill.
  assert.ok(paintedBrown('rgb(226 179 77 / .2)', { '--bg': '#101216' }));
  for (const steel of ['#101216', '#1c1f25', '#2a2e36', '#7a8190', '#e2b34d', 'hsl(220 12% 20%)', 'rgb(255 255 255 / .05)', 'var(--card)']) {
    assert.ok(!paintedBrown(steel, { '--card': '#23262d', '--bg': '#101216' }), steel);
  }
  assert.deepEqual(color('color-mix(in srgb, #ff0000 25%, transparent)'), [255, 0, 0, 0.25]);
  assert.deepEqual(colorsIn('linear-gradient(180deg, color-mix(in srgb, var(--top) 96%, #fff), var(--top)) , 0 1px 0 rgb(0 0 0 / .3)'),
    ['color-mix(in srgb, var(--top) 96%, #fff)', 'var(--top)', 'rgb(0 0 0 / .3)']);
});

test('no custom property resolves brown at any hour, in PLACE or WORK, the lamp included', () => {
  let checked = 0;
  for (const hour of HOURS) {
    for (const [scope, mode] of [[at(hour), 'place'], [work(hour), 'work']]) {
      for (const [name, value] of Object.entries(scope)) {
        if (!name.startsWith('--') || !color(value, scope)) continue;
        checked++;
        assert.ok(!paintedBrown(value, scope), `${hour} ${mode} ${name}: ${value}`);
      }
    }
  }
  assert.ok(checked >= 150, `checked ${checked} resolved tokens`);
});

test('component colours resolve to no brown at any hour; only the tableau lamp, window and fire glows are warm', () => {
  const warmAllowed = /^(:root )?(#tableau|(html|:root)\[data-tableau-phase=.*\] #tableau|\.tableau-hearth)$/;
  let checked = 0;
  for (const { selectors, decls } of rules) {
    for (const [name, value] of Object.entries(decls)) {
      if (name.startsWith('--')) continue;
      for (const expr of colorsIn(value)) {
        for (const hour of HOURS) for (const scope of [at(hour), work(hour)]) {
          if (!color(expr, scope)) continue;
          checked++;
          if (paintedBrown(expr, scope)) assert.match(selectors[0], warmAllowed, `${hour} ${selectors[0]} ${name}: ${expr}`);
        }
      }
    }
  }
  assert.ok(checked >= 200, `checked ${checked} component colours`);
});

test('text tokens clear 4.5:1 and control edges and focus clear 3:1 on every surface, every hour, both modes', () => {
  for (const hour of HOURS) {
    for (const t of [at(hour), work(hour)]) {
      for (const surface of ['--bg', '--side', '--top', '--field', '--panel', '--card']) {
        const ground = resolved(t, surface);
        assert.ok(!isBrown(ground), `${hour} ${surface}`);
        for (const text of ['--text', '--dim', '--faint']) {
          assert.ok(ratio(resolved(t, text), ground) >= 4.5, `${hour} ${text} on ${surface}: ${ratio(resolved(t, text), ground).toFixed(2)}`);
        }
        for (const edge of ['--control-border', '--focus']) {
          assert.ok(ratio(resolved(t, edge), ground) >= 3, `${hour} ${edge} on ${surface}: ${ratio(resolved(t, edge), ground).toFixed(2)}`);
        }
        // --line is a decorative seam; it must still read as a line.
        if (surface !== '--card') assert.ok(ratio(resolved(t, '--line'), ground) >= 1.15, `${hour} --line on ${surface}`);
      }
    }
  }
});

test('the primary button rim clears 3:1 against every surface and its label 4.5:1 across the fill', () => {
  const go = rules.find((r) => r.selectors.includes('.shelf .go') && r.selectors.includes('.go'));
  assert.ok(go, 'one rule covers .go and .shelf .go');
  const rim = colorsIn(go.decls.border)[0];
  const stops = colorsIn(go.decls.background);
  for (const hour of HOURS) {
    for (const t of [at(hour), work(hour)]) {
      for (const surface of ['--bg', '--side', '--top', '--panel', '--card']) assert.ok(ratio(rgb(rim), resolved(t, surface)) >= 3, `${hour} rim on ${surface}`);
    }
  }
  for (const stop of stops) assert.ok(ratio('#ffffff', stop) >= 4.5, `label on ${stop}`);
});

test('WORK neutralises the lamp and the wash for every hour and stops every looping or ambient animation', () => {
  for (const hour of HOURS) {
    const t = work(hour);
    for (const name of LAMP) {
      const c = color(t[name], t); const [, s] = hsl(c);
      assert.ok(s < 0.25 && !paintedBrown(t[name], t), `${hour} ${name} ${t[name]} is not steel`);
    }
  }
  const still = rules.filter((r) => r.decls.animation === 'none').flatMap((r) => r.selectors);
  // Each out-ranks the legacy rule that loops it (house-hours, hearth-pulse, house-weather, acp, tableau, app).
  for (const sel of ['.house-light::before', '.stage::after', '.house-hearth[class]', '.house[data-sky]::before',
    '.evening-visit', '.banner-scene', '.acp-run[data-run] .acp-run-icon', '#tableau *']) {
    assert.ok(still.includes(`:root[data-room-mode="work"] ${sel}`), sel);
  }
});

test('the header lamp is steel at every hour in PLACE too: no warm hue the backdrop can darken into brown', () => {
  for (const hour of HOURS) {
    for (const t of [at(hour), work(hour)]) {
      const c = color(t['--house-lamp'], t); const [h, s] = hsl(c);
      assert.ok(s < 0.12 || h < 15 || h > 50, `${hour} lamp ${t['--house-lamp']} hue ${h} sat ${s}`);
      // Dimmed to a quarter (a dialog backdrop over a faint glow) it still reads steel.
      assert.ok(!isBrown(c.slice(0, 3).map((v) => v * 0.25)), `${hour} lamp dimmed`);
    }
  }
});

test('functional fills and borders are graphite: gold appears only in a narrow rail or as text', () => {
  for (const { selectors, decls } of rules) {
    for (const prop of ['background', 'background-color', 'border-color', 'border']) {
      if (!decls[prop]) continue;
      assert.doesNotMatch(decls[prop], /--gold|--house-lamp|#e2b34d/, `${selectors[0]} ${prop}`);
    }
  }
});

// Painted pixels from headless Chrome (clock pinned to 9:00, 14:00, 17:30, 22:00; 1280x900 and 390x844): the worst row
// per element, hour and viewport; the full table is in the lane scratch contrast.md.
// Sections: thread, home (Shelf expanded, Steer), keyboard-focused #q, ACP, open palette, inbox dialog, agent card,
// archive actions (incl. the armed Delete), tableau.
// [viewport view-hour, element, before ratio, after ratio, painted fg, painted bg, target]
const PAINTED = [
  ["1280 home-morning", "body text", 7.88, 15.46, "#f4f1ea", "#171a1f", 4.5],
  ["1280 home-morning", "dim text", 6.48, 9.45, "#c8c6d0", "#1f2227", 4.5],
  ["1280 thread-morning", "faint text (kbd)", 7.43, 8.66, "#a9adb8", "#0c0d10", 4.5],
  ["1280 home-morning", "header pill", 6.93, 14.13, "#f4f1ea", "#1f2228", 4.5],
  ["1280 home-morning", "header pill edge", 1.26, 4.17, "#7a8190", "#1e2025", 3],
  ["1280 home-morning", "link", 6.93, 14.3, "#f4f1ea", "#1e2127", 4.5],
  ["1280 thread-morning", "body text (thread)", 17.33, 17.33, "#f4f1ea", "#0c0c0e", 4.5],
  ["1280 home-morning", "search field edge", 1.95, 4.12, "#7a8190", "#1f2126", 3],
  ["1280 home-morning", "select edge", 1.95, 4.46, "#7a8190", "#171a1f", 3],
  ["1280 thread-morning", "composer edge", 1.53, 5, "#7a8190", "#0c0c0e", 3],
  ["1280 home-morning", "secondary button edge", 1.71, 4.18, "#7a8190", "#1d2025", 3],
  ["1280 thread-morning", "palette trigger edge", 2.75, 4.97, "#7a8190", "#0c0d10", 3],
  ["1280 thread-morning", "primary label (New chat)", 4.02, 5.06, "#ffffff", "#d12c41", 4.5],
  ["1280 home-morning", "primary edge (New chat)", 8.89, 6.21, "#ff6674", "#16191e", 3],
  ["1280 thread-morning", "primary edge (Send)", 17.35, 6.93, "#ff6674", "#0b0b0d", 3],
  ["1280 agent-morning", "live card text", 5.7, 8.54, "#c8c6d0", "#262a31", 4.5],
  ["1280 home-morning", "primary label (Shelf)", 8.64, 5.04, "#ffffff", "#d12d41", 4.5],
  ["1280 palette-morning", "primary edge (Shelf)", 7.82, 5.62, "#ff6674", "#1f2228", 3],
  ["1280 palette-morning", "shelf label", 6.93, 14.13, "#f4f1ea", "#1f2228", 4.5],
  ["1280 home-morning", "shelf field edge", 1.71, 4.08, "#7a8190", "#1f2228", 3],
  ["1280 palette-morning", "steer name", 6.93, 14.13, "#f4f1ea", "#1f2228", 4.5],
  ["1280 palette-morning", "steer hint", 4.63, 9.44, "#c8c6d0", "#1f2228", 4.5],
  ["1280 home-morning", "Queue note label", 6.93, 12.77, "#f4f1ea", "#262a31", 4.5],
  ["1280 palette-morning", "Queue note edge", 1.44, 4.08, "#7a8190", "#1f2228", 3],
  ["1280 acp-morning", "ACP heading", 7.4, 11.11, "#c8c6d0", "#101216", 4.5],
  ["1280 acp-morning", "ACP text", 13.64, 11.08, "#c8c6d0", "#121215", 4.5],
  ["1280 acp-morning", "ACP chip label", 12.91, 10.49, "#c8c6d0", "#18181c", 4.5],
  ["1280 acp-morning", "ACP chip edge", 1.63, 4.69, "#7a8190", "#151418", 3],
  ["1280 acp-morning", "ACP primary edge", 7.96, 5.41, "#ff6674", "#22252c", 3],
  ["1280 palette-morning", "palette input text", 6.93, 14.13, "#f4f1ea", "#1f2228", 4.5],
  ["1280 palette-morning", "palette input edge", 6.93, 4.08, "#7a8190", "#1f2228", 3],
  ["1280 palette-morning", "palette option", 13.86, 13.86, "#f4f1ea", "#3c1820", 4.5],
  ["1280 palette-morning", "inbox text", 4.78, 5.62, "#ff6674", "#1f2228", 4.5],
  ["1280 inbox-morning", "inbox title", 13.16, 10.69, "#c8c6d0", "#16161a", 4.5],
  ["1280 inbox-morning", "inbox control edge", 3.95, 4.61, "#7a8190", "#16161a", 3],
  ["1280 agent-morning", "agent card name", 6.93, 12.77, "#f4f1ea", "#262a31", 4.5],
  ["1280 agent-morning", "agent card text", 5.7, 8.54, "#c8c6d0", "#262a31", 4.5],
  ["1280 home-afternoon", "body text", 10.9, 15.74, "#f4f1ea", "#16181d", 4.5],
  ["1280 home-afternoon", "dim text", 8.71, 9.66, "#c8c6d0", "#1e2025", 4.5],
  ["1280 thread-afternoon", "faint text (kbd)", 8.51, 8.66, "#a9adb8", "#0c0d10", 4.5],
  ["1280 home-afternoon", "header pill", 9.89, 14.3, "#f4f1ea", "#1e2127", 4.5],
  ["1280 home-afternoon", "header pill edge", 1.09, 4.22, "#7a8190", "#1d1f24", 3],
  ["1280 home-afternoon", "link", 9.89, 14.47, "#f4f1ea", "#1d2026", 4.5],
  ["1280 thread-afternoon", "body text (thread)", 17.33, 17.33, "#f4f1ea", "#0c0c0e", 4.5],
  ["1280 home-afternoon", "search field edge", 2.15, 4.17, "#7a8190", "#1e2025", 3],
  ["1280 home-afternoon", "select edge", 2.15, 4.54, "#7a8190", "#16181d", 3],
  ["1280 thread-afternoon", "composer edge", 1.53, 5, "#7a8190", "#0c0c0e", 3],
  ["1280 home-afternoon", "secondary button edge", 1.95, 4.23, "#7a8190", "#1c1f24", 3],
  ["1280 thread-afternoon", "palette trigger edge", 2.79, 4.97, "#7a8190", "#0c0d10", 3],
  ["1280 thread-afternoon", "primary label (New chat)", 4.02, 5.06, "#ffffff", "#d12c41", 4.5],
  ["1280 home-afternoon", "primary edge (New chat)", 11.16, 6.32, "#ff6674", "#15171c", 3],
  ["1280 thread-afternoon", "primary edge (Send)", 17.35, 6.93, "#ff6674", "#0b0b0d", 3],
  ["1280 agent-afternoon", "live card text", 7.91, 8.74, "#c8c6d0", "#25282f", 4.5],
  ["1280 home-afternoon", "primary label (Shelf)", 8.64, 5.04, "#ffffff", "#d12d41", 4.5],
  ["1280 palette-afternoon", "primary edge (Shelf)", 11.16, 5.69, "#ff6674", "#1e2127", 3],
  ["1280 palette-afternoon", "shelf label", 9.89, 14.3, "#f4f1ea", "#1e2127", 4.5],
  ["1280 home-afternoon", "shelf field edge", 1.95, 4.12, "#7a8190", "#1e2127", 3],
  ["1280 palette-afternoon", "steer name", 9.89, 14.3, "#f4f1ea", "#1e2127", 4.5],
  ["1280 palette-afternoon", "steer hint", 6.61, 9.56, "#c8c6d0", "#1e2127", 4.5],
  ["1280 home-afternoon", "Queue note label", 9.89, 13.08, "#f4f1ea", "#25282f", 4.5],
  ["1280 palette-afternoon", "Queue note edge", 1.01, 4.12, "#7a8190", "#1e2127", 3],
  ["1280 acp-afternoon", "ACP heading", 9.56, 11.02, "#c8c6d0", "#111317", 4.5],
  ["1280 acp-afternoon", "ACP text", 13.25, 11.08, "#c8c6d0", "#121215", 4.5],
  ["1280 acp-afternoon", "ACP chip label", 12.55, 10.49, "#c8c6d0", "#18181c", 4.5],
  ["1280 acp-afternoon", "ACP chip edge", 1.63, 4.69, "#7a8190", "#151418", 3],
  ["1280 acp-afternoon", "ACP primary edge", 10.32, 5.41, "#ff6674", "#22252c", 3],
  ["1280 palette-afternoon", "palette input text", 9.89, 14.3, "#f4f1ea", "#1e2127", 4.5],
  ["1280 palette-afternoon", "palette input edge", 9.89, 4.12, "#7a8190", "#1e2127", 3],
  ["1280 palette-afternoon", "palette option", 13.86, 13.86, "#f4f1ea", "#3c1820", 4.5],
  ["1280 palette-afternoon", "inbox text", 4.95, 5.69, "#ff6674", "#1e2127", 4.5],
  ["1280 inbox-afternoon", "inbox title", 12.79, 10.69, "#c8c6d0", "#16161a", 4.5],
  ["1280 inbox-afternoon", "inbox control edge", 3.15, 4.61, "#7a8190", "#16161a", 3],
  ["1280 agent-afternoon", "agent card name", 9.89, 13.08, "#f4f1ea", "#25282f", 4.5],
  ["1280 agent-afternoon", "agent card text", 7.91, 8.74, "#c8c6d0", "#25282f", 4.5],
  ["1280 thread-last-light", "body text", 15.64, 16.04, "#f4f1ea", "#14161b", 4.5],
  ["1280 thread-last-light", "dim text", 6.28, 9.88, "#c8c6d0", "#1c1e23", 4.5],
  ["1280 thread-last-light", "faint text (kbd)", 5.9, 8.66, "#a9adb8", "#0c0d10", 4.5],
  ["1280 thread-last-light", "header pill", 14.69, 14.63, "#f4f1ea", "#1c1f25", 4.5],
  ["1280 thread-last-light", "header pill edge", 1.67, 4.31, "#7a8190", "#1b1d22", 3],
  ["1280 thread-last-light", "link", 14.69, 14.8, "#f4f1ea", "#1b1e24", 4.5],
  ["1280 thread-last-light", "body text (thread)", 17.33, 17.33, "#f4f1ea", "#0c0c0e", 4.5],
  ["1280 thread-last-light", "search field edge", 1.51, 4.26, "#7a8190", "#1c1e23", 3],
  ["1280 inbox-last-light", "select edge", 1.45, 4.61, "#7a8190", "#16161a", 3],
  ["1280 thread-last-light", "composer edge", 1.53, 5, "#7a8190", "#0c0c0e", 3],
  ["1280 thread-last-light", "secondary button edge", 1.33, 4.32, "#7a8190", "#1a1d22", 3],
  ["1280 thread-last-light", "palette trigger edge", 1.55, 4.97, "#7a8190", "#0c0d10", 3],
  ["1280 thread-last-light", "primary label (New chat)", 4.02, 5.06, "#ffffff", "#d12c41", 4.5],
  ["1280 inbox-last-light", "primary edge (New chat)", 18.04, 6.36, "#ff6674", "#16161a", 3],
  ["1280 thread-last-light", "primary edge (Send)", 17.35, 6.93, "#ff6674", "#0b0b0d", 3],
  ["1280 agent-last-light", "live card text", 5.47, 8.97, "#c8c6d0", "#23262d", 4.5],
  ["1280 home-last-light", "primary label (Shelf)", 8.64, 5.04, "#ffffff", "#d12d41", 4.5],
  ["1280 palette-last-light", "primary edge (Shelf)", 18.68, 5.82, "#ff6674", "#1c1f25", 3],
  ["1280 palette-last-light", "shelf label", 17.95, 14.63, "#f4f1ea", "#1c1f25", 4.5],
  ["1280 home-last-light", "shelf field edge", 1.33, 4.22, "#7a8190", "#1c1f25", 3],
  ["1280 palette-last-light", "steer name", 17.65, 14.63, "#f4f1ea", "#1c1f25", 4.5],
  ["1280 palette-last-light", "steer hint", 11.8, 9.78, "#c8c6d0", "#1c1f25", 4.5],
  ["1280 home-last-light", "Queue note label", 13.61, 13.43, "#f4f1ea", "#23262d", 4.5],
  ["1280 palette-last-light", "Queue note edge", 1.77, 4.22, "#7a8190", "#1c1f25", 3],
  ["1280 acp-last-light", "ACP heading", 6.59, 11.11, "#c8c6d0", "#101216", 4.5],
  ["1280 acp-last-light", "ACP text", 6.66, 11.08, "#c8c6d0", "#121215", 4.5],
  ["1280 acp-last-light", "ACP chip label", 6.3, 10.49, "#c8c6d0", "#18181c", 4.5],
  ["1280 acp-last-light", "ACP chip edge", 1.63, 4.69, "#7a8190", "#151418", 3],
  ["1280 acp-last-light", "ACP primary edge", 13.59, 5.41, "#ff6674", "#22252c", 3],
  ["1280 palette-last-light", "palette input text", 14.69, 14.63, "#f4f1ea", "#1c1f25", 4.5],
  ["1280 palette-last-light", "palette input edge", 14.69, 4.22, "#7a8190", "#1c1f25", 3],
  ["1280 palette-last-light", "palette option", null, 13.86, "#f4f1ea", "#3c1820", 4.5],
  ["1280 palette-last-light", "inbox text", 5.9, 5.82, "#ff6674", "#1c1f25", 4.5],
  ["1280 inbox-last-light", "inbox title", 6.43, 10.69, "#c8c6d0", "#16161a", 4.5],
  ["1280 inbox-last-light", "inbox control edge", 1.45, 4.61, "#7a8190", "#16161a", 3],
  ["1280 agent-last-light", "agent card name", 13.61, 13.43, "#f4f1ea", "#23262d", 4.5],
  ["1280 agent-last-light", "agent card text", 5.47, 8.97, "#c8c6d0", "#23262d", 4.5],
  ["1280 thread-night", "body text", 17.63, 16.04, "#f4f1ea", "#14161b", 4.5],
  ["1280 thread-night", "dim text", 7.08, 9.88, "#c8c6d0", "#1c1e23", 4.5],
  ["1280 thread-night", "faint text (kbd)", 5.73, 8.66, "#a9adb8", "#0c0d10", 4.5],
  ["1280 thread-night", "header pill", 17.1, 14.63, "#f4f1ea", "#1c1f25", 4.5],
  ["1280 thread-night", "header pill edge", 1.78, 4.31, "#7a8190", "#1b1d22", 3],
  ["1280 thread-night", "link", 17.1, 14.8, "#f4f1ea", "#1b1e24", 4.5],
  ["1280 thread-night", "body text (thread)", 17.33, 17.33, "#f4f1ea", "#0c0c0e", 4.5],
  ["1280 thread-night", "search field edge", 1.33, 4.26, "#7a8190", "#1c1e23", 3],
  ["1280 inbox-night", "select edge", 1.2, 4.61, "#7a8190", "#16161a", 3],
  ["1280 thread-night", "composer edge", 1.53, 5, "#7a8190", "#0c0c0e", 3],
  ["1280 thread-night", "secondary button edge", 1.28, 4.32, "#7a8190", "#1a1d22", 3],
  ["1280 thread-night", "palette trigger edge", 1.24, 4.97, "#7a8190", "#0c0d10", 3],
  ["1280 thread-night", "primary label (New chat)", 4.02, 5.06, "#ffffff", "#d12c41", 4.5],
  ["1280 inbox-night", "primary edge (New chat)", 18.04, 6.36, "#ff6674", "#16161a", 3],
  ["1280 thread-night", "primary edge (Send)", 17.35, 6.93, "#ff6674", "#0b0b0d", 3],
  ["1280 agent-night", "live card text", 6.55, 9.44, "#c8c6d0", "#1f2228", 4.5],
  ["1280 home-night", "primary label (Shelf)", 8.64, 5.04, "#ffffff", "#d12d41", 4.5],
  ["1280 home-steer-rain-night", "primary edge (Shelf)", 17.12, 5.89, "#ff6674", "#1b1e24", 3],
  ["1280 palette-night", "shelf label", 17.1, 15.3, "#f4f1ea", "#181b20", 4.5],
  ["1280 home-steer-rain-night", "shelf field edge", 1.28, 4.22, "#7a8190", "#1c1f25", 3],
  ["1280 palette-night", "steer name", 17.1, 15.3, "#f4f1ea", "#181b20", 4.5],
  ["1280 palette-night", "steer hint", 11.43, 10.23, "#c8c6d0", "#181b20", 4.5],
  ["1280 home-steer-rain-night", "Queue note label", 16.29, 13.43, "#f4f1ea", "#23262d", 4.5],
  ["1280 palette-night", "Queue note edge", 1.72, 4.41, "#7a8190", "#181b20", 3],
  ["1280 acp-night", "ACP heading", 7.21, 11.11, "#c8c6d0", "#101216", 4.5],
  ["1280 acp-night", "ACP text", 6.66, 11.08, "#c8c6d0", "#121215", 4.5],
  ["1280 acp-night", "ACP chip label", 6.3, 10.49, "#c8c6d0", "#18181c", 4.5],
  ["1280 acp-night", "ACP chip edge", 1.63, 4.69, "#7a8190", "#151418", 3],
  ["1280 acp-night", "ACP primary edge", 16.23, 5.41, "#ff6674", "#22252c", 3],
  ["1280 palette-night", "palette input text", 17.1, 15.3, "#f4f1ea", "#181b20", 4.5],
  ["1280 palette-night", "palette input edge", 17.1, 4.41, "#7a8190", "#181b20", 3],
  ["1280 palette-night", "palette option", 13.86, 13.86, "#f4f1ea", "#3c1820", 4.5],
  ["1280 palette-night", "inbox text", 6.8, 6.09, "#ff6674", "#181b20", 4.5],
  ["1280 inbox-night", "inbox title", 6.43, 10.69, "#c8c6d0", "#16161a", 4.5],
  ["1280 inbox-night", "inbox control edge", 1.2, 4.61, "#7a8190", "#16161a", 3],
  ["1280 agent-night", "agent card name", 16.29, 14.13, "#f4f1ea", "#1f2228", 4.5],
  ["1280 agent-night", "agent card text", 6.55, 9.44, "#c8c6d0", "#1f2228", 4.5],
  ["1280 archive-morning", "archived row", 7.88, 16.04, "#f4f1ea", "#14161b", 4.5],
  ["1280 archive-morning", "Restore label", 5.7, 8.97, "#c8c6d0", "#23262d", 4.5],
  ["1280 archive-morning", "Restore edge", 1.95, 4.63, "#7a8190", "#14161b", 3],
  ["1280 archive-confirm-morning", "Delete label", 13.86, 13.86, "#f4f1ea", "#3c1820", 4.5],
  ["1280 archive-confirm-morning", "Delete edge", 2.09, 4.24, "#e4364a", "#14161b", 3],
  ["1280 archive-afternoon", "archived row", 10.9, 16.04, "#f4f1ea", "#14161b", 4.5],
  ["1280 archive-afternoon", "Restore label", 7.91, 8.97, "#c8c6d0", "#23262d", 4.5],
  ["1280 archive-afternoon", "Restore edge", 2.15, 4.63, "#7a8190", "#14161b", 3],
  ["1280 archive-confirm-afternoon", "Delete label", 13.86, 13.86, "#f4f1ea", "#3c1820", 4.5],
  ["1280 archive-confirm-afternoon", "Delete edge", 2.88, 4.24, "#e4364a", "#14161b", 3],
  ["1280 archive-last-light", "archived row", 15.64, 16.04, "#f4f1ea", "#14161b", 4.5],
  ["1280 archive-last-light", "Restore label", 5.47, 8.97, "#c8c6d0", "#23262d", 4.5],
  ["1280 archive-last-light", "Restore edge", 1.42, 4.63, "#7a8190", "#14161b", 3],
  ["1280 archive-confirm-last-light", "Delete label", 13.86, 13.86, "#f4f1ea", "#3c1820", 4.5],
  ["1280 archive-confirm-last-light", "Delete edge", 4.14, 4.24, "#e4364a", "#14161b", 3],
  ["1280 archive-night", "archived row", 17.63, 16.04, "#f4f1ea", "#14161b", 4.5],
  ["1280 archive-night", "Restore label", 6.55, 8.97, "#c8c6d0", "#23262d", 4.5],
  ["1280 archive-night", "Restore edge", 1.32, 4.63, "#7a8190", "#14161b", 3],
  ["1280 archive-confirm-night", "Delete label", 13.86, 13.86, "#f4f1ea", "#3c1820", 4.5],
  ["1280 archive-confirm-night", "Delete edge", 4.67, 4.24, "#e4364a", "#14161b", 3],
  ["1280 focus-q-morning", "focus outline (painted)", 5.44, 6.01, "#ff6674", "#1a1c21", 3],
  ["1280 focus-q-afternoon", "focus outline (painted)", 5.46, 6.01, "#ff6674", "#1a1c21", 3],
  ["1280 focus-q-last-light", "focus outline (painted)", 6.63, 6.2, "#ff6674", "#17191e", 3],
  ["1280 focus-q-night", "focus outline (painted)", 7.06, 6.37, "#ff6674", "#15161a", 3],
  ["390 thread-morning", "faint text (kbd)", 7.43, 11.52, "#c8c6d0", "#0c0d10", 4.5],
  ["390 home-morning", "header pill", 6.93, 14.13, "#f4f1ea", "#1f2228", 4.5],
  ["390 home-morning", "header pill edge", 1.26, 4.41, "#7a8190", "#191b20", 3],
  ["390 home-morning", "link", 6.93, 14.47, "#f4f1ea", "#1d2026", 4.5],
  ["390 thread-morning", "body text (thread)", 17.33, 17.33, "#f4f1ea", "#0c0c0e", 4.5],
  ["390 home-morning", "search field edge", 1.95, 4.31, "#7a8190", "#1b1d22", 3],
  ["390 thread-morning", "composer edge", 1.53, 5, "#7a8190", "#0c0c0e", 3],
  ["390 home-morning", "secondary button edge", 1.95, 4.22, "#7a8190", "#1d1f24", 3],
  ["390 thread-morning", "palette trigger edge", 2.75, 4.97, "#7a8190", "#0c0d10", 3],
  ["390 thread-morning", "primary edge (Send)", 18.62, 6.93, "#ff6674", "#0b0b0d", 3],
  ["390 home-morning", "primary label (Shelf)", 8.64, 5.04, "#ffffff", "#d12d41", 4.5],
  ["390 home-morning", "primary edge (Shelf)", 7.96, 5.69, "#ff6674", "#1e2127", 3],
  ["390 home-morning", "shelf label", 11.12, 17.23, "#f4f1ea", "#0c0d10", 4.5],
  ["390 home-morning", "shelf field edge", 1.71, 4.08, "#7a8190", "#1f2228", 3],
  ["390 home-morning", "steer hint", 5.16, 10.82, "#c8c6d0", "#13151a", 4.5],
  ["390 thread-afternoon", "faint text (kbd)", 9.45, 11.52, "#c8c6d0", "#0c0d10", 4.5],
  ["390 home-afternoon", "header pill", 9.89, 14.3, "#f4f1ea", "#1e2127", 4.5],
  ["390 home-afternoon", "header pill edge", 1.09, 4.45, "#7a8190", "#181a1f", 3],
  ["390 home-afternoon", "link", 9.89, 14.63, "#f4f1ea", "#1c1f25", 4.5],
  ["390 thread-afternoon", "body text (thread)", 17.33, 17.33, "#f4f1ea", "#0c0c0e", 4.5],
  ["390 home-afternoon", "search field edge", 2.15, 4.36, "#7a8190", "#1a1c21", 3],
  ["390 thread-afternoon", "composer edge", 1.53, 5, "#7a8190", "#0c0c0e", 3],
  ["390 home-afternoon", "secondary button edge", 2.15, 4.26, "#7a8190", "#1c1e23", 3],
  ["390 thread-afternoon", "palette trigger edge", 2.79, 4.97, "#7a8190", "#0c0d10", 3],
  ["390 thread-afternoon", "primary edge (Send)", 18.62, 6.93, "#ff6674", "#0b0b0d", 3],
  ["390 home-afternoon", "primary label (Shelf)", 8.64, 5.04, "#ffffff", "#d12d41", 4.5],
  ["390 home-afternoon", "primary edge (Shelf)", 10.32, 5.75, "#ff6674", "#1d2026", 3],
  ["390 home-afternoon", "shelf label", 14.14, 17.23, "#f4f1ea", "#0c0d10", 4.5],
  ["390 home-afternoon", "shelf field edge", 1.95, 4.12, "#7a8190", "#1e2127", 3],
  ["390 home-afternoon", "steer hint", 7.53, 10.93, "#c8c6d0", "#121418", 4.5],
  ["390 thread-last-light", "faint text (kbd)", 11.42, 11.52, "#c8c6d0", "#0c0d10", 4.5],
  ["390 thread-last-light", "header pill", 14.69, 14.63, "#f4f1ea", "#1c1f25", 4.5],
  ["390 thread-last-light", "header pill edge", 1.67, 4.5, "#7a8190", "#17191e", 3],
  ["390 thread-last-light", "link", 14.69, 14.97, "#f4f1ea", "#1a1d23", 4.5],
  ["390 thread-last-light", "body text (thread)", 17.33, 17.33, "#f4f1ea", "#0c0c0e", 4.5],
  ["390 thread-last-light", "search field edge", 1.51, 4.4, "#7a8190", "#1a1b20", 3],
  ["390 thread-last-light", "composer edge", 1.53, 5, "#7a8190", "#0c0c0e", 3],
  ["390 home-last-light", "secondary button edge", 1.51, 4.36, "#7a8190", "#1a1c21", 3],
  ["390 thread-last-light", "palette trigger edge", 1.55, 4.97, "#7a8190", "#0c0d10", 3],
  ["390 thread-last-light", "primary edge (Send)", 18.62, 6.93, "#ff6674", "#0b0b0d", 3],
  ["390 home-last-light", "primary label (Shelf)", 8.64, 5.04, "#ffffff", "#d12d41", 4.5],
  ["390 home-last-light", "primary edge (Shelf)", 14.55, 5.89, "#ff6674", "#1b1e24", 3],
  ["390 home-last-light", "shelf label", 17.08, 17.23, "#f4f1ea", "#0c0d10", 4.5],
  ["390 home-last-light", "shelf field edge", 1.33, 4.22, "#7a8190", "#1c1f25", 3],
  ["390 home-last-light", "steer hint", 10.97, 11.01, "#c8c6d0", "#121316", 4.5],
  ["390 thread-night", "faint text (kbd)", 11.09, 11.52, "#c8c6d0", "#0c0d10", 4.5],
  ["390 thread-night", "header pill", 17.1, 14.63, "#f4f1ea", "#1c1f25", 4.5],
  ["390 thread-night", "header pill edge", 1.78, 4.5, "#7a8190", "#17191e", 3],
  ["390 thread-night", "link", 17.1, 14.97, "#f4f1ea", "#1a1d23", 4.5],
  ["390 thread-night", "body text (thread)", 17.33, 17.33, "#f4f1ea", "#0c0c0e", 4.5],
  ["390 thread-night", "search field edge", 1.33, 4.4, "#7a8190", "#1a1b20", 3],
  ["390 thread-night", "composer edge", 1.53, 5, "#7a8190", "#0c0c0e", 3],
  ["390 thread-night", "secondary button edge", 1.33, 4.41, "#7a8190", "#191b20", 3],
  ["390 thread-night", "palette trigger edge", 1.24, 4.97, "#7a8190", "#0c0d10", 3],
  ["390 thread-night", "primary edge (Send)", 18.62, 6.93, "#ff6674", "#0b0b0d", 3],
  ["390 home-night", "primary label (Shelf)", 8.64, 5.04, "#ffffff", "#d12d41", 4.5],
  ["390 home-night", "primary edge (Shelf)", 17.12, 6.15, "#ff6674", "#171a1f", 3],
  ["390 home-night", "shelf label", 16.6, 17.34, "#f4f1ea", "#0b0c0f", 4.5],
  ["390 home-night", "shelf field edge", 1.28, 4.41, "#7a8190", "#181b20", 3],
  ["390 home-night", "steer hint", 12, 11.37, "#c8c6d0", "#0d0f12", 4.5],
  ["390 focus-q-morning", "focus outline (painted)", 5.44, 6.02, "#ff6674", "#1a1c20", 3],
  ["390 focus-q-afternoon", "focus outline (painted)", 5.46, 6.08, "#ff6674", "#191b1f", 3],
  ["390 focus-q-last-light", "focus outline (painted)", 6.63, 6.2, "#ff6674", "#17191e", 3],
  ["390 focus-q-night", "focus outline (painted)", 7.06, 6.39, "#ff6674", "#14161a", 3],
  ["1280 tableau-morning", "tableau title", 15.9, 15.6, "#f4f1ea", "#17191d", 4.5],
  ["1280 tableau-morning", "tableau kicker", 6.93, 6.78, "#9b99a3", "#0f1013", 4.5],
  ["1280 tableau-morning", "tableau Enter", 17.08, 16.48, "#f4f1ea", "#111317", 4.5],
  ["1280 tableau-afternoon", "tableau title", 17.31, 17.11, "#f4f1ea", "#0d0e11", 4.5],
  ["1280 tableau-afternoon", "tableau kicker", 7, 6.87, "#9b99a3", "#0d0e11", 4.5],
  ["1280 tableau-afternoon", "tableau Enter", 17.19, 16.62, "#f4f1ea", "#101216", 4.5],
  ["1280 tableau-last-light", "tableau title", 17.26, 17.11, "#f4f1ea", "#0d0e11", 4.5],
  ["1280 tableau-last-light", "tableau kicker", 6.98, 6.87, "#9b99a3", "#0d0e11", 4.5],
  ["1280 tableau-last-light", "tableau Enter", 17.14, 16.75, "#f4f1ea", "#0f1115", 4.5],
  ["1280 tableau-night", "tableau title", 17.31, 17.11, "#f4f1ea", "#0d0e11", 4.5],
  ["1280 tableau-night", "tableau kicker", 7, 6.87, "#9b99a3", "#0d0e11", 4.5],
  ["1280 tableau-night", "tableau Enter", 17.19, 16.62, "#f4f1ea", "#101216", 4.5],
];

test('the painted contrast table holds: every row meets its target and matches its colours', () => {
  assert.ok(PAINTED.length > 150);
  for (const [view, element, , after, fg, bg, need] of PAINTED) {
    assert.ok(Math.abs(ratio(fg, bg) - after) < 0.02, `${view} ${element}: recorded ${after}, colours give ${ratio(fg, bg).toFixed(2)}`);
    assert.ok(after >= need, `${view} ${element}: ${after} < ${need}`);
    if (need > 1) assert.ok(!brown(bg), `${view} ${element}: painted ground ${bg} is brown`);
  }
  for (const section of ['acp', 'palette', 'inbox', 'agent', 'archive', 'focus-q', 'tableau']) {
    assert.ok(PAINTED.some(([view]) => view.includes(` ${section}-`)), `${section} is measured`);
  }
  for (const element of ['Queue note edge', 'Restore edge', 'Delete edge', 'palette trigger edge', 'primary edge (New chat)', 'primary edge (Shelf)', 'focus outline (painted)']) {
    assert.ok(PAINTED.some(([, e]) => e === element), `${element} is measured`);
  }
});

test('WORK pins one surface set at every hour, so no morning lift or blue slate bleeds in', () => {
  const surfaces = ['--bg', '--side', '--top', '--field', '--panel', '--card', '--line', '--line-2'];
  const pinned = surfaces.map((name) => work('morning')[name]);
  for (const hour of HOURS) {
    assert.deepEqual(surfaces.map((name) => work(hour)[name]), pinned, hour);
    for (const surface of ['--bg', '--panel', '--card']) {
      assert.ok(ratio(work(hour)['--text'], work(hour)[surface]) >= 4.5, `${hour} text on ${surface}`);
      assert.ok(ratio(work(hour)['--dim'], work(hour)[surface]) >= 4.5, `${hour} dim on ${surface}`);
    }
  }
});

test('the wave layer tokens stack sky < weather < room < figures < nameplates < banner < crossing < help < dialog', () => {
  const order = ['sky', 'weather', 'room', 'figures', 'nameplates', 'banner', 'crossing', 'help', 'dialog'];
  const z = order.map((name) => Number(tokens(':root')[`--wave-z-${name}`]));
  assert.ok(z.every(Number.isInteger), z.join(','));
  for (let i = 1; i < z.length; i++) assert.ok(z[i] > z[i - 1], `${order[i]} above ${order[i - 1]}`);
});

const chrome = process.env.CHROME;
test('Chrome: thread, home and ACP at 14:00 resolve no brown, meet contrast, and WORK runs no looping animation', {
  skip: chrome ? false : 'set CHROME to run the painted theme check',
  timeout: 90_000,
}, async () => {
  const { Tab } = await import('../scripts/shots.mjs');
  const { createServer, HOST } = await import('../src/server.js');
  const { loadRegistry } = await import('../src/agents/registry.js');
  const dir = fs.mkdtempSync(join(tmpdir(), 'wave-theme-'));
  const dataDir = join(dir, 'data');
  fs.mkdirSync(dataDir);
  const at = '2026-12-04T17:00:00.000Z';
  fs.writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{ id: 'theme', agent: 'claude', project: { kind: 'new', name: 'Theme' }, createdAt: at,
    messages: [{ id: 't1', role: 'user', at, text: 'A line to read.' }, { id: 't2', role: 'agent', agent: 'claude', at, text: 'A reply to read.' }] }]));
  // No live integrations: an offline Board client and the fixture registry, on 127.0.0.1 with a free port.
  const boardClient = { origin: null, async getJson() { throw new Error('Board unavailable in theme test'); } };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir, env: {} }), boardClient });
  const profile = join(dir, 'chrome');
  const browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  const until = async (read, what) => {
    for (let i = 0; i < 300; i += 1) { const v = await read().catch(() => null); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
    assert.fail(`timed out waiting for ${what}`);
  };
  let tab;
  const failures = [];
  try {
    await once(server.listen(0, HOST), 'listening');
    const portFile = join(profile, 'DevToolsActivePort');
    await until(async () => fs.existsSync(portFile), 'Chrome');
    const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
    const pages = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(pages.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.enable');
    // Headless pages are not focused, so :focus-visible (and its outline) never matches without this.
    await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    const target = Date.UTC(2026, 11, 4, 14 + 8, 0);
    await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { const Real = Date; const shift = ${target} - Real.now();
      class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
      globalThis.Date = Pinned; })();` });
    const base = `http://${HOST}:${server.address().port}`;
    const VIEWS = {
      thread: { url: '/#/threads/theme', ready: "!!document.querySelector('#log .msg') && !!document.querySelector('link[href*=\"/wave/theme/\"]')?.sheet", mode: 'work' },
      home: { url: '/?entry=room#/', ready: "!!document.querySelector('morning-brief') && !!document.querySelector('link[href*=\"/wave/theme/\"]')?.sheet", mode: 'place' },
      acp: { url: '/?entry=room#/acp', ready: "!document.querySelector('#view-acp').hidden && !!document.querySelector('link[href*=\"/wave/theme/\"]')?.sheet", mode: 'work' },
    };
    for (const [view, { url, ready, mode }] of Object.entries(VIEWS)) {
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: base + url });
      await until(() => tab.eval(ready), view);
      await until(() => tab.eval(`document.documentElement.dataset.house === 'afternoon' && document.documentElement.dataset.roomMode === '${mode}'`), `${view} at 14:00 in ${mode}`);
      await new Promise((r) => setTimeout(r, 400));
      const got = await tab.eval(`(() => {
        const root = getComputedStyle(document.documentElement);
        const tok = (n) => root.getPropertyValue(n).trim();
        const cs = (s) => { const e = document.querySelector(s); return e && e.getClientRects().length ? getComputedStyle(e) : null; };
        const q = document.querySelector('#q'); q.focus();
        const out = {
          tokens: Object.fromEntries(['--bg', '--side', '--top', '--panel', '--card', '--field', '--text', '--dim', '--faint', '--control-border', '--focus', '--house-wash', '--house-lamp'].map((n) => [n, tok(n)])),
          pairs: [
            ['side hint', cs('.side .hint')?.color, cs('.side')?.backgroundColor, 4.5],
            ['thread title', cs('.side .row strong')?.color, cs('.side')?.backgroundColor, 4.5],
            ['message text', cs('#log .msg p')?.color, cs('#view-thread')?.backgroundColor, 4.5],
            ['composer edge', cs('#text')?.borderTopColor, cs('#view-thread')?.backgroundColor, 3],
            ['select edge', cs('#project')?.borderTopColor, cs('.side')?.backgroundColor, 3],
            ['search edge', cs('#q')?.borderTopColor, tok('--top'), 3],
            ['New chat rim', cs('.side .go')?.borderTopColor, cs('.side')?.backgroundColor, 3],
            ['focused #q outline', cs('#q')?.outlineStyle === 'none' ? null : cs('#q')?.outlineColor, tok('--top'), 3],
          ],
          fills: [...document.querySelectorAll('body *')].filter((e) => e.getClientRects().length && !e.closest('[hidden], #tableau, [style*="--agent"], .mini, .avatar'))
            .flatMap((e) => { const s = getComputedStyle(e); return [['background', s.backgroundColor], ['border', s.borderTopWidth !== '0px' ? s.borderTopColor : null]]
              .filter(([, c]) => c).map(([k, c]) => [e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.className && typeof e.className === 'string' ? '.' + e.className.split(' ')[0] : ''), k, c]); }),
          loops: document.getAnimations().filter((a) => a.playState === 'running' && a.effect.getComputedTiming().iterations === Infinity)
            .map((a) => (a.animationName || 'animation') + '@' + (a.effect.target?.className || a.effect.target?.tagName)),
          // Regression (TOP DAWG visual QA): the control-size rule once centred list rows and dropped disclosure markers.
          layout: (() => {
            const row = document.querySelector('#room-threads .row');
            const inbox = document.getElementById('lane9-open');
            const left = (sel, box) => { const e = box?.querySelector(sel); if (!e) return null; const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().left - box.getBoundingClientRect().left; };
            const inboxText = (() => { if (!inbox) return null; const r = document.createRange(); r.selectNodeContents(inbox); return r.getBoundingClientRect().left - inbox.getBoundingClientRect().left; })();
            const summary = document.querySelector('#shelf-add > summary');
            return { title: left('strong', row), meta: left('small', row), inboxText, summary: summary && getComputedStyle(summary).display };
          })(),
        };
        q.blur();
        return out;
      })()`);
      const t = got.tokens;
      for (const [name, value] of Object.entries(t)) {
        if (value && paintedBrown(value, t)) failures.push(`${view} ${name} ${value} is brown`);
      }
      for (const [label, fg, bg, need] of got.pairs) {
        if (!fg || !bg) { if (view === 'thread' || !/message|composer/.test(label)) failures.push(`${view} ${label}: not painted`); continue; }
        const ground = over(color(bg), color(t['--bg']));
        const r = ratio(over(color(fg), ground), ground);
        if (r < need) failures.push(`${view} ${label}: ${fg} on ${bg} = ${r.toFixed(2)} < ${need}`);
      }
      for (const [where, kind, c] of got.fills) if (paintedBrown(c, t)) failures.push(`${view} ${where} ${kind} ${c} is brown`);
      if (mode === 'work' && got.loops.length) failures.push(`${view} WORK runs looping animations: ${got.loops.join(', ')}`);
      const { title, meta, inboxText, summary } = got.layout;
      if (title == null || title > 24) failures.push(`${view} thread row title is not left-aligned: ${title}px in`);
      if (meta != null && Math.abs(meta - title) > 2) failures.push(`${view} thread row lines do not share a left edge: ${title} vs ${meta}`);
      if (inboxText == null || inboxText > 24) failures.push(`${view} Inbox label is not left-aligned: ${inboxText}px in`);
      if (view === 'home' && summary !== 'list-item') failures.push(`home Shelf disclosure lost its marker: display ${summary}`);
    }
  } finally {
    tab?.ws.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    browser.kill();
    await stopped;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(failures, []);
});
