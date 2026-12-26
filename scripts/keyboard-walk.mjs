#!/usr/bin/env node
// Keyboard-only walk through the room with headless Chrome. No new dependency: Chrome over the DevTools socket.
// node scripts/keyboard-walk.mjs [--out docs/screenshots/c3-d11] [--label after] [--hours 9,14,17.5,22]
//   [--viewports 1280x900,390x844] [--forced-colors] [--shots] [--net-log chrome-netlog.json]
// Seeds a scratch room (the smoke:ui fixture) on 127.0.0.1 with the Board and Deck at a closed port, then presses real
// Tab / Enter / Escape keys: entrance -> Home (skip link, full Tab cycle) -> steer desk (queue a note, discard a refused draft)
// -> inbox dialog (cycle, Escape) -> open a thread from the sidebar -> full Tab cycle -> its Entrance link back out.
// Every focus stop records its role and accessible name (Chrome's accessibility tree), whether it is hidden or under
// 24x24px, and whether focus paints a visible indicator: the stop's box is screenshotted focused and blurred, and the
// indicator counts as visible when at least a 1px ring's worth of pixels changes by 3:1 or more (painted pixels).
// Writes <label>-keyboard-walk.json and .md to --out. Stops the room and Chrome by exact PID.
// Chrome: CHROME_PATH, else CHROME, else google-chrome on PATH; with none it prints "skipped: no Chrome" and exits 0.
// Chrome runs loopback-only (chromeArgs); --net-log keeps its NetLog to prove it. SIGINT/SIGTERM stop both children.
// A cycle is clean only when Tab reaches every expected stop and leaves the page (or a modal) before coming round.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Tab, freePort } from './shots.mjs';
import { seed, luminance, clock } from './ui-smoke.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOURS = [9, 14, 17.5, 22];
export const VIEWPORTS = [{ width: 1280, height: 900, mobile: false }, { width: 390, height: 844, mobile: true }];
export const MIN_TARGET = 24;
export const MIN_INDICATOR_RATIO = 3;
const MAX_STOPS = 400;

export function parseArgs(argv) {
  const opts = { out: 'docs/screenshots/c3-d11', label: 'walk', hours: HOURS, viewports: VIEWPORTS, forcedColors: false, shots: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`); return argv[++i]; };
    if (flag === '--out') opts.out = next();
    else if (flag === '--label') opts.label = next().replace(/[^\w-]/g, '');
    else if (flag === '--hours') {
      opts.hours = next().split(',').map(Number);
      if (opts.hours.some((h) => !(h >= 0 && h < 24))) throw new Error('--hours takes Pacific hours like 9,17.5');
    } else if (flag === '--viewports') {
      opts.viewports = next().split(',').map((v) => {
        const [width, height] = v.split('x').map(Number);
        if (!(width >= 200 && height >= 200)) throw new Error(`bad viewport ${v}`);
        return { width, height, mobile: width <= 720 };
      });
    } else if (flag === '--forced-colors') opts.forcedColors = true;
    else if (flag === '--shots') opts.shots = true;
    else if (flag === '--net-log') opts.netLog = path.resolve(next());
    else throw new Error(`unknown flag ${flag}`);
  }
  return opts;
}

// --- painted pixels ---

// Minimal PNG decoder for what Chrome's Page.captureScreenshot writes: 8-bit RGB or RGBA, not interlaced.
export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let width, height, channels;
  const idat = [];
  for (let at = 8; at < buf.length;) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const body = buf.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4);
      const [depth, color, , , interlace] = body.subarray(8, 13);
      channels = { 2: 3, 6: 4 }[color];
      if (depth !== 8 || !channels || interlace) throw new Error(`unsupported PNG (depth ${depth}, color ${color}, interlace ${interlace})`);
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const px = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[x] = (line[x] + add) & 255;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      px[o] = line[x * channels]; px[o + 1] = line[x * channels + 1]; px[o + 2] = line[x * channels + 2];
      px[o + 3] = channels === 4 ? line[x * channels + 3] : 255;
    }
    prev = line;
  }
  return { width, height, px };
}

const ratioOf = (la, lb) => (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);

// Same pixels focused vs blurred (WCAG 2.4.13's comparison). `need` is how many pixels must change by 3:1 or more:
// a 1px ring around the stop's visible box.
// `inBand(x, y)`, when given, limits the count to the pixels of the focus cue's own band (see cueBands).
export function indicator(focused, blurred, need, inBand) {
  let changed = 0, strong = 0, best = 1;
  for (let o = 0; o < focused.px.length; o += 4) {
    if (inBand && !inBand((o / 4) % focused.width, Math.floor(o / 4 / focused.width))) continue;
    const a = focused.px, b = blurred.px;
    if (Math.abs(a[o] - b[o]) + Math.abs(a[o + 1] - b[o + 1]) + Math.abs(a[o + 2] - b[o + 2]) < 12) continue;
    changed++;
    const r = ratioOf(luminance([a[o], a[o + 1], a[o + 2]]), luminance([b[o], b[o + 1], b[o + 2]]));
    if (r >= MIN_INDICATOR_RATIO) strong++;
    if (r > best) best = r;
  }
  const verdict = strong >= need ? 'visible' : changed === 0 ? 'none' : 'weak';
  return { verdict, changed, strong, need, best: Math.round(best * 100) / 100 };
}

// The focus cue, from computed styles read in the focused (`a`) and blurred (`b`) states of the same elements (the
// stop, its descendants, three ancestors and its labels; see CUES). Only a style that changes and is drawn when
// focused counts: an outline (style not none, width and colour alpha above 0), a box-shadow, a border, or a
// background. Each gives the band of viewport pixels where that cue paints, as { outer, inner } boxes (a pixel
// counts inside `outer` and outside `inner`). No band, no indicator: a repaint near the control is not its cue.
export function cueBands(a, b) {
  const visible = (c) => (colorAlpha(c) ?? 0) > 0;
  const box = (e, d) => ({ l: e.x - d, t: e.y - d, r: e.x + e.w + d, b: e.y + e.h + d });
  const bands = [];
  a.forEach((f, i) => {
    const u = b[i];
    if (!u || f.sig === u.sig) return;
    if ([f.os, f.ow, f.oc, f.oo].join() !== [u.os, u.ow, u.oc, u.oo].join() && f.os !== 'none' && f.ow > 0 && visible(f.oc)) {
      bands.push({ outer: box(f, Math.max(f.oo, 0) + f.ow + 1), inner: box(f, f.oo - 1) });
    }
    // Only painted shadow layers count, and only when the painted layers differ from the blurred state's.
    const shown = paintedShadows(f.sh);
    if (shown.length && shown.map((s) => s.raw).join() !== paintedShadows(u.sh).map((s) => s.raw).join()) {
      const reach = Math.max(...shown.map((s) => s.reach));
      bands.push({ outer: box(f, reach + 1), inner: box(f, -(reach + 1)) });
    }
    // A border counts when one side's colour paints; records without colours (older callers) are taken as painted.
    if (f.bc !== u.bc && f.bw > 0 && (!f.bcol || f.bcol.some(visible))) bands.push({ outer: box(f, 1), inner: box(f, -(f.bw + 1)) });
    if (f.bg !== u.bg && visible(f.bg)) bands.push({ outer: box(f, 1), inner: null });
  });
  return bands;
}

// The alpha (0 to 1) of a CSS colour in any form Chrome computes one: rgb()/rgba() (comma or space syntax),
// hsl()/hwb(), lab(), lch(), oklab(), oklch(), color(<space> ...) and `transparent`. Chrome 158 resolves color-mix(),
// relative colours, light-dark() and currentcolor to one of these. A `none` alpha paints as 0 (CSS Color 4). Null
// for anything else: the callers then count no cue, so an unreadable colour can never earn credit. Contrast is not
// read from the colour at all: indicator() measures the painted pixels.
const COLOR_FN = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)|\btransparent\b/;
export function colorAlpha(text) {
  const s = String(text ?? '').trim().toLowerCase();
  if (s === 'transparent') return 0;
  const m = s.match(/^(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(([^()]*)\)$/);
  if (!m) return null;
  const [fn, body] = [m[1], m[2]];
  let a;
  if (body.includes(',')) {
    // Legacy comma syntax, rgb()/hsl() only: three channels, or three and an alpha.
    const parts = body.split(',');
    if (!/^(rgb|hsl)a?$/.test(fn) || parts.length < 3 || parts.length > 4 || body.includes('/')) return null;
    a = parts[3]?.trim();
  } else {
    const parts = body.split('/');
    if (parts.length > 2) return null;
    a = parts[1]?.trim();
  }
  if (a == null) return 1;
  if (a === 'none') return 0;
  const v = a.endsWith('%') ? parseFloat(a) / 100 : Number(a);
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null;
}

// The layers of a computed box-shadow that paint: colour alpha above 0 (colorAlpha), and blur plus spread above 0 or
// an offset (so neither `transparent 0 0 0 4px` nor `inset 0 0 0 0` counts). `reach` is how far the layer can paint
// from the box, in or out: offsets, blur and spread summed.
export function paintedShadows(shadow) {
  if (!shadow || shadow === 'none') return [];
  return shadow.split(/,(?![^(]*\))/).map((raw) => raw.trim()).filter((raw) => {
    const [x = 0, y = 0, blur = 0, spread = 0] = (raw.match(/-?[\d.]+px/g) ?? []).map(parseFloat);
    const color = raw.match(COLOR_FN)?.[0];
    return (colorAlpha(color) ?? 0) > 0 && (blur + spread > 0 || x !== 0 || y !== 0);
  }).map((raw) => ({ raw, reach: (raw.match(/-?[\d.]+px/g) ?? []).reduce((n, v) => n + Math.abs(parseFloat(v)), 0) }));
}

const inside = (p, x, y) => p && x >= p.l && x < p.r && y >= p.t && y < p.b && p.r > p.l && p.b > p.t;
// Whether viewport pixel (x, y) lies in any band.
export const inBands = (bands, x, y) => bands.some((band) => inside(band.outer, x, y) && !inside(band.inner, x, y));

// --- browser side ---

// Pin the page clock to a Pacific hour (December, UTC-8) and Math.random, before any app script runs. Same as shots.mjs.
function preload(hour) {
  const target = Date.UTC(2026, 11, 4, Math.floor(hour) + 8, Math.round((hour % 1) * 60));
  return `(() => {
    const Real = Date; const shift = ${target} - Real.now();
    class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
    globalThis.Date = Pinned;
    let s = 0.5; Math.random = () => (s = (s * 9301 + 49297) % 233280 / 233280);
  })();`;
}

// The focused element (through open shadow roots), with an id that is stable for this document.
const ACTIVE = `(() => {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
})()`;

const STOP = `(() => {
  const ids = (window.__kwIds ??= new WeakMap());
  window.__kwNext ??= 0;
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body || el === document.documentElement || !document.hasFocus()) return { end: true };
  if (!ids.has(el)) ids.set(el, ++window.__kwNext);
  const parts = [];
  for (let a = el; a && parts.length < 3 && a !== document.body; a = a.parentElement ?? a.getRootNode().host) {
    parts.unshift(a.id ? '#' + a.id : a.localName + (a.classList[0] ? '.' + a.classList[0] : ''));
    if (a.id) break;
  }
  const r = el.getBoundingClientRect();
  const hidden = [];
  if (r.width < 1 || r.height < 1) hidden.push('zero-size');
  else if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) hidden.push('off-screen');
  if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) hidden.push('invisible');
  else if (!hidden.length) {
    // Covered or clipped: nothing of the stop is on top at its center or four inset points of its on-screen part.
    const x0 = Math.max(r.left, 0), x1 = Math.min(r.right, innerWidth), y0 = Math.max(r.top, 0), y1 = Math.min(r.bottom, innerHeight);
    const pts = [[(x0 + x1) / 2, (y0 + y1) / 2], [x0 + 2, y0 + 2], [x1 - 2, y0 + 2], [x0 + 2, y1 - 2], [x1 - 2, y1 - 2]];
    const mine = (hit) => !!hit && (hit === el || el.contains(hit) || hit.closest?.('label')?.control === el);
    if (!pts.some(([x, y]) => mine(el.getRootNode().elementFromPoint?.(x, y) ?? document.elementFromPoint(x, y)))) hidden.push('covered');
  }
  if (el.closest('[aria-hidden="true"]')) hidden.push('aria-hidden');
  if (el.closest('[inert]')) hidden.push('inert');
  const s = getComputedStyle(el);
  // Inline links in running text are exempt from the 24px target size (WCAG 2.5.8).
  const inline = s.display === 'inline' && el.localName === 'a' && /\\S/.test(el.parentElement?.textContent.replace(el.textContent, '') ?? '');
  const modal = el.closest('dialog:modal, [aria-modal="true"]');
  // A checkbox or radio is clicked through its label too, so the target is the box and its labels together.
  let t = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
  if (/^(checkbox|radio)$/.test(el.type)) {
    for (const l of el.labels ?? []) {
      const b = l.getBoundingClientRect();
      t = { left: Math.min(t.left, b.left), top: Math.min(t.top, b.top), right: Math.max(t.right, b.right), bottom: Math.max(t.bottom, b.bottom) };
    }
  }
  return {
    end: false, id: ids.get(el), where: parts.join(' > '), tag: el.localName, inline,
    modal: modal ? (modal.id ? '#' + modal.id : modal.localName) : null,
    rect: { x: r.left, y: r.top, w: r.width, h: r.height }, target: { w: t.right - t.left, h: t.bottom - t.top }, scroll: { x: scrollX, y: scrollY },
    vw: innerWidth, vh: innerHeight, hidden,
    style: { outline: s.outlineStyle === 'none' ? 'none' : s.outlineWidth + ' ' + s.outlineStyle + ' ' + s.outlineColor, offset: s.outlineOffset, shadow: s.boxShadow },
  };
})()`;

const PAGE_FACTS = `(() => {
  const shown = (el) => el.checkVisibility() && !el.closest('[aria-hidden="true"], [inert]');
  const landmarks = [];
  const roleOf = (el) => el.getAttribute('role') || ({ main: 'main', nav: 'navigation', aside: 'complementary', header: el.closest('article, aside, main, nav, section') ? null : 'banner', footer: el.closest('article, aside, main, nav, section') ? null : 'contentinfo' })[el.localName] || null;
  for (const el of document.querySelectorAll('main, nav, aside, header, footer, [role]')) {
    const role = roleOf(el);
    if (!['main', 'navigation', 'complementary', 'banner', 'contentinfo', 'search', 'region'].includes(role) || !shown(el)) continue;
    const label = el.getAttribute('aria-label') || (el.getAttribute('aria-labelledby') || '').split(' ').map((id) => document.getElementById(id)?.textContent.trim()).filter(Boolean).join(' ');
    landmarks.push({ role, where: el.id ? '#' + el.id : el.localName + (el.classList[0] ? '.' + el.classList[0] : ''), label });
  }
  const headings = [];
  for (const el of document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')) {
    if (!el.checkVisibility() && !el.classList.contains('sr')) continue;
    if (el.closest('[aria-hidden="true"], [inert], [hidden]')) continue;
    headings.push({ level: +(el.getAttribute('aria-level') || el.localName.slice(1)), text: el.textContent.trim().replace(/\\s+/g, ' ').slice(0, 60) });
  }
  const skip = document.querySelector('a[href^="#"]');
  return {
    landmarks, headings,
    skipLink: skip && /skip/i.test(skip.textContent) ? { text: skip.textContent.trim(), href: skip.getAttribute('href'), target: !!document.querySelector(skip.getAttribute('href')) } : null,
    scrollWidth: document.documentElement.scrollWidth, innerWidth,
  };
})()`;

// Move the Tab starting point to the top of the document, as a fresh page load has it.
const TOP = `(() => { document.activeElement?.blur(); scrollTo(0, 0); const b = document.body; b.tabIndex = -1; b.focus({ preventScroll: true }); b.removeAttribute('tabindex'); return true; })()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Two frames, or 120 ms if the page stops producing frames (a hidden tab), so a stall cannot hang the walk.
const frame = (tab) => tab.eval('new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(() => r(true))); setTimeout(() => r(true), 120); })');

async function until(tab, expression, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await tab.eval(expression).catch(() => false)) return;
    await sleep(40);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const KEYS = { Tab: 9, Enter: 13, Escape: 27, ' ': 32 };
export async function press(tab, key, { shift = false } = {}) {
  const code = key === ' ' ? 'Space' : key;
  // No nativeVirtualKeyCode: macOS Chrome reads it as a Mac key code, and these Windows codes opened chrome://settings/help mid-walk.
  const base = { key, code, windowsVirtualKeyCode: KEYS[key], modifiers: shift ? 8 : 0 };
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  await tab.send('Input.dispatchKeyEvent', { ...base, type: text ? 'keyDown' : 'rawKeyDown', ...(text ? { text } : {}) });
  await tab.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
}

async function axName(tab) {
  try {
    const { result } = await tab.send('Runtime.evaluate', { expression: ACTIVE });
    if (!result.objectId) return { role: null, name: '' };
    const { nodes } = await tab.send('Accessibility.getPartialAXTree', { objectId: result.objectId, fetchRelatives: false });
    await tab.send('Runtime.releaseObject', { objectId: result.objectId });
    const node = nodes.find((n) => !n.ignored) ?? nodes[0];
    return { role: node?.role?.value ?? null, name: String(node?.name?.value ?? '').trim() };
  } catch { return { role: null, name: '' }; }
}

async function capture(tab, clip, dump) {
  const shot = await tab.send('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } });
  const buf = Buffer.from(shot.data, 'base64');
  // KW_DUMP=<dir> keeps every focused/blurred pair for a look by eye.
  if (process.env.KW_DUMP) fs.writeFileSync(path.join(process.env.KW_DUMP, `${dump}.png`), buf);
  return decodePng(buf);
}

// Computed focus styles of the stop held in window.__kwCue, its descendants (up to 300), three ancestors (for
// :focus-within) and its labels, in one fixed order, so the focused and blurred reads line up (see cueBands).
const CUES = `(() => {
  const el = window.__kwCue;
  if (!el) return [];
  const list = [el, ...[...el.querySelectorAll('*')].slice(0, 300)];
  for (let a = el.parentElement, i = 0; a && i < 3; a = a.parentElement, i++) list.push(a);
  list.push(...(el.labels ?? []));
  return list.map((e) => {
    const s = getComputedStyle(e);
    const r = e.getBoundingClientRect();
    const sides = ['Top', 'Right', 'Bottom', 'Left'];
    const bc = sides.map((k) => s['border' + k + 'Color'] + ' ' + s['border' + k + 'Width'] + ' ' + s['border' + k + 'Style']).join();
    const c = { x: r.left, y: r.top, w: r.width, h: r.height, os: s.outlineStyle, ow: parseFloat(s.outlineWidth) || 0, oc: s.outlineColor,
      oo: parseFloat(s.outlineOffset) || 0, sh: s.boxShadow, bc, bcol: sides.map((k) => s['border' + k + 'Color']), bw: Math.max(...sides.map((k) => s['border' + k + 'Style'] === 'none' ? 0 : parseFloat(s['border' + k + 'Width']) || 0)), bg: s.backgroundColor };
    c.sig = [c.os, c.ow, c.oc, c.oo, c.sh, c.bc, c.bg].join('|');
    return c;
  });
})()`;

// Record the focused stop: name, flags, and painted indicator. The indicator is the stop's focus cue (cueBands:
// a computed outline, shadow, border or background that changes on focus) and must paint 3:1 or more against the
// blurred pixels inside that cue's own band. A stop that moves while it is measured (a live panel above it
// re-renders) is measured again, up to three times.
async function measureStop(tab) {
  let stop;
  for (let attempt = 0; attempt < 3; attempt++) {
    // Bring the whole ring on screen: Tab scrolls the control into view, but a ring outside its box can stay cut
    // at the window edge. A 12px scroll margin is enough for the room's 2px ring at a 2px offset.
    await tab.eval(`(() => { const el = ${ACTIVE}; if (!el || el === document.body) return true; const m = el.style.scrollMargin; el.style.scrollMargin = '12px'; el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' }); el.style.scrollMargin = m; return true; })()`);
    await frame(tab);
    stop = await tab.eval(STOP);
    if (stop.end) return stop;
    await tab.eval(`(() => { window.__kwCue = ${ACTIVE}; return true; })()`);
    const focusedCues = await tab.eval(CUES);
    // The clip holds the stop and every place a focused cue could paint.
    const extent = (c) => Math.max(c.os !== 'none' ? Math.max(c.oo, 0) + c.ow : 0, ...(c.sh.match(/-?[\d.]+px/g) ?? []).map((v) => Math.abs(parseFloat(v)))) + 2;
    let [l, t, r, b] = [stop.rect.x - 6, stop.rect.y - 6, stop.rect.x + stop.rect.w + 6, stop.rect.y + stop.rect.h + 6];
    for (const c of focusedCues) {
      const d = Math.min(extent(c), 40);
      [l, t, r, b] = [Math.min(l, c.x - d), Math.min(t, c.y - d), Math.max(r, c.x + c.w + d), Math.max(b, c.y + c.h + d)];
    }
    const left = Math.max(0, Math.floor(l)), top = Math.max(0, Math.floor(t));
    const right = Math.min(stop.vw, Math.ceil(r)), bottom = Math.min(stop.vh, Math.ceil(b));
    if (right - left < 2 || bottom - top < 2) {
      stop.indicator = { verdict: 'none', changed: 0, strong: 0, need: 0, best: 1, why: 'no visible box' };
      break;
    }
    const clip = { x: left + stop.scroll.x, y: top + stop.scroll.y, width: right - left, height: bottom - top };
    const dump = `${stop.id}-${stop.where.replace(/[^\w-]+/g, '_').slice(0, 40)}`;
    const focused = await capture(tab, clip, `${dump}-a`);
    // Blur without scrolling, read the same styles and capture the same clip, then put focus back where Tab left it.
    await tab.eval(`(() => { window.__kwLast = window.__kwCue; window.__kwLast.blur(); return true; })()`);
    await frame(tab);
    const blurredCues = await tab.eval(CUES);
    const blurred = await capture(tab, clip, `${dump}-b`);
    const moved = await tab.eval(`(() => {
      const el = window.__kwLast; el?.focus({ preventScroll: true });
      const r = el?.getBoundingClientRect();
      return !r || Math.abs(r.left - ${stop.rect.x}) > 1 || Math.abs(r.top - ${stop.rect.y}) > 1 || scrollY !== ${stop.scroll.y};
    })()`);
    const bands = cueBands(focusedCues, blurredCues);
    const visW = Math.min(stop.rect.x + stop.rect.w, stop.vw) - Math.max(stop.rect.x, 0);
    const visH = Math.min(stop.rect.y + stop.rect.h, stop.vh) - Math.max(stop.rect.y, 0);
    // A control that fills most of the screen (the entrance) can only ring its label: it needs 192px, the 2px
    // perimeter of a 24x24 target (WCAG 2.5.8's minimum). shortcut: not WCAG 2.4.13's area rule; measure that
    // per control if it is ever required.
    const ring = Math.max(8, Math.round(2 * (Math.max(visW, 1) + Math.max(visH, 1))));
    stop.indicator = indicator(focused, blurred, visW * visH > 0.5 * stop.vw * stop.vh ? 192 : ring, (x, y) => inBands(bands, left + x, top + y));
    stop.indicator.cues = bands.length;
    if (!bands.length) stop.indicator.why = 'no focus style: no outline, shadow, border or background changes on focus';
    if (!moved) break;
    stop.indicator.moved = attempt + 1;
  }
  Object.assign(stop, await axName(tab));
  return stop;
}


// The stops Tab should reach, read from the DOM before the cycle: inside the open modal when there is one, and
// through every open shadow root (the Morning Brief keeps its links in one). CSS interactivity inherits through
// the flat tree and can be set on a descendant. For the inert attribute, check the slot, parent, or shadow host chain.
// shortcut: closed shadow roots and dialogs inside shadow roots are not seen; nothing in the room uses either.
const EXPECTED = `(() => {
  const ids = (window.__kwIds ??= new WeakMap());
  window.__kwNext ??= 0;
  const modal = [...document.querySelectorAll('dialog:modal, [role="dialog"][aria-modal="true"]')].find((d) => d.checkVisibility());
  const up = (a) => a.assignedSlot ?? a.parentElement ?? a.getRootNode().host ?? null;
  const inert = (el) => {
    if (getComputedStyle(el).interactivity === 'inert') return true;
    for (let a = el; a; a = up(a)) if (a.inert) return true;
    return false;
  };
  const FOCUSABLE = 'a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable="true"], [contenteditable=""]';
  const candidates = [];
  const walk = (root) => {
    candidates.push(...root.querySelectorAll(FOCUSABLE));
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
  };
  walk(modal ?? document);
  const stops = [];
  for (const el of candidates) {
    if (el.tabIndex < 0 || el.disabled || el.type === 'hidden' || !el.checkVisibility({ visibilityProperty: true }) || inert(el)) continue;
    if (el.localName === 'summary' && el.parentElement?.querySelector(':scope > summary') !== el) continue;
    if (el.type === 'radio' && el.name && !el.checked && el.form?.querySelector('input[type="radio"][name="' + CSS.escape(el.name) + '"]:checked')) continue;
    if (!ids.has(el)) ids.set(el, ++window.__kwNext);
    stops.push({ id: ids.get(el), where: el.id ? '#' + el.id : el.localName + (el.classList[0] ? '.' + el.classList[0] : '') + (el.textContent.trim() ? ' "' + el.textContent.trim().slice(0, 30) + '"' : '') });
  }
  return { modal: !!modal, stops };
})()`;


// Tab through one full cycle. It is clean only when focus comes back to the first stop after reaching every expected
// stop once (inside a modal, its own stops; the caller then checks Escape). Coming back any earlier, or to any other
// stop, is a trap. Whether focus also leaves the page at the end is Chrome's choice (headless sometimes wraps), so it
// is counted, not required.
export async function tabCycle(tab, { max = MAX_STOPS } = {}) {
  const expected = await tab.eval(EXPECTED);
  const stops = [];
  const seen = new Set();
  const missing = () => expected.stops.filter((e) => !seen.has(e.id));
  let first = null, ends = 0, trap = null;
  for (let i = 0; ; i++) {
    if (i >= max) { trap = `no full cycle after ${max} Tab presses (last: ${stops.at(-1)?.where})`; break; }
    await press(tab, 'Tab');
    const stop = await measureStop(tab);
    if (stop.end) { if (++ends > 2) break; continue; }
    if (first === null) first = stop.id;
    if (seen.has(stop.id)) {
      const left = missing();
      if (stop.id !== first) trap = `focus came back to ${stop.where} after ${stops.length} stops, before the cycle ended`;
      else if (left.length) trap = `focus came back to ${stop.where} after ${stops.length} stops, with ${left.length} stop(s) never reached (${left.slice(0, 3).map((m) => m.where).join(', ')})`;
      break;
    }
    seen.add(stop.id);
    stops.push(stop);
  }
  return { stops, trap, ends, modal: expected.modal, missing: missing() };
}

// A cycle's trap and every expected stop it never reached.
function cycleFindings(step, cycle) {
  const out = cycle.missing.map((m) => ({ step, where: m.where, check: 'unreached', detail: 'focusable and shown, but Tab never reached it' }));
  if (cycle.trap) out.push({ step, where: 'document', check: 'trap', detail: cycle.trap });
  return out;
}

// Press Tab until the focused element matches `selector`. Returns the number of presses, or null when unreachable.
async function tabTo(tab, selector, max = MAX_STOPS) {
  const matches = `(() => { const el = ${ACTIVE}; return !!el && el.matches(${JSON.stringify(selector)}); })()`;
  if (await tab.eval(matches)) return 0;
  let ends = 0;
  for (let i = 1; i <= max; i++) {
    await press(tab, 'Tab');
    if (await tab.eval(matches)) return i;
    if (await tab.eval(`(${ACTIVE}) === document.body`) && ++ends > 2) return null;
  }
  return null;
}

const activeMatches = (selector) => `(() => { const el = ${ACTIVE}; return !!el && el.matches(${JSON.stringify(selector)}); })()`;
const visible = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.checkVisibility(); })()`;

function stopFindings(step, stops) {
  const out = [];
  for (const s of stops) {
    const at = { step, where: s.where, name: s.name, role: s.role };
    if (s.indicator.verdict !== 'visible' && !s.hidden.length) {
      out.push({ ...at, check: 'focus-indicator', detail: `${s.indicator.verdict}: ${s.indicator.strong}/${s.indicator.need} px at >=3:1 (best ${s.indicator.best}:1), outline ${s.style.outline}${s.indicator.why ? ` (${s.indicator.why})` : ''}` });
    }
    if (s.hidden.length) out.push({ ...at, check: 'hidden-focusable', detail: s.hidden.join(', ') });
    if (!s.hidden.length && !s.inline && (s.target.w < MIN_TARGET || s.target.h < MIN_TARGET)) {
      out.push({ ...at, check: 'target-size', detail: `${Math.round(s.target.w)}x${Math.round(s.target.h)}px` });
    }
    if (!s.name) out.push({ ...at, check: 'no-name', detail: `${s.role ?? s.tag} has no accessible name` });
  }
  return out;
}

function headingFindings(step, headings) {
  const out = [];
  const h1 = headings.filter((h) => h.level === 1).length;
  if (h1 !== 1) out.push({ step, where: 'document', check: 'headings', detail: `${h1} h1 headings` });
  for (let i = 1; i < headings.length; i++) {
    if (headings[i].level > headings[i - 1].level + 1) {
      out.push({ step, where: headings[i].text, check: 'headings', detail: `h${headings[i - 1].level} "${headings[i - 1].text}" jumps to h${headings[i].level}` });
    }
  }
  return out;
}

async function shoot(tab, opts, vp, hour, step) {
  if (!opts.shots) return null;
  // JPEG keeps the committed pictures small; the measurements come from PNG clips above.
  const name = `${opts.label}-${step}-${vp.width}x${vp.height}-${clock(hour).replace(':', '')}.jpg`;
  const shot = await tab.send('Page.captureScreenshot', { format: 'jpeg', quality: 85 });
  fs.writeFileSync(path.join(opts.out, name), Buffer.from(shot.data, 'base64'));
  return name;
}

// One keyboard pass: entrance -> Home -> steer desk -> inbox -> thread -> leave, at one viewport and hour.
async function walkOnce(tab, base, vp, hour, opts) {
  const steps = [];
  const findings = [];
  const shots = [];
  let last = Date.now();
  // Each step keeps how long it took, so a slow or stalled step shows in the report.
  const record = (step, extra) => { const s = { step, ms: Date.now() - last, ...extra }; last = Date.now(); steps.push(s); return s; };
  const need = async (step, selector, what) => {
    const presses = await tabTo(tab, selector);
    if (presses == null) { findings.push({ step, where: selector, check: 'unreachable', detail: `${what} is not reachable with Tab` }); throw Object.assign(new Error(`${what} unreachable`), { reported: true }); }
    return presses;
  };

  // Entrance: the tableau is a modal dialog; Enter goes in.
  opts.at = 'entrance';
  await tab.send('Page.navigate', { url: 'about:blank' });
  await tab.send('Page.navigate', { url: `${base}/` });
  // Wait for the page's own autofocus too: a programmatic focus() landing after the first Tab leaves the button
  // focused without :focus-visible, and the walk would measure a ring nobody pressed a key for.
  await until(tab, `document.documentElement.classList.contains('tableau-open') && ${visible('#tableau-enter')} && document.activeElement?.id === 'tableau-enter'`, 8000, 'the entrance');
  // Start from the top, as Tab from the page start does: a headless Tab that wraps from the autofocused button back
  // to itself keeps its programmatic focus, which never matches :focus-visible.
  await tab.eval(TOP);
  const entrance = await tabCycle(tab, { max: 40 });
  record('entrance', { stops: entrance.stops, trap: entrance.trap });
  findings.push(...stopFindings('entrance', entrance.stops), ...cycleFindings('entrance', entrance));
  await need('entrance', '#tableau-enter', 'the entrance Enter control');
  shots.push(await shoot(tab, opts, vp, hour, 'entrance'));
  await press(tab, 'Enter');
  await until(tab, `!!document.getElementById('tableau')?.hidden && ${visible('#view-home')}`, 8000, 'home');
  await frame(tab);

  // Home: where focus lands, the skip link, then one full Tab cycle.
  opts.at = 'home';
  const landed = await tab.eval(STOP);
  const facts = await tab.eval(PAGE_FACTS);
  await tab.eval(TOP);
  await press(tab, 'Tab');
  const firstStop = await tab.eval(STOP);
  let skipWorks = false;
  if (!firstStop.end && /skip/i.test(await tab.eval(`(${ACTIVE}).textContent`))) {
    await press(tab, 'Enter');
    await frame(tab);
    skipWorks = await tab.eval(`(() => { const el = ${ACTIVE}; return !!el && !!el.closest('main, [role="main"]'); })()`);
  }
  if (!facts.skipLink) findings.push({ step: 'home', where: 'body', check: 'skip-link', detail: 'no skip link' });
  else if (!skipWorks) findings.push({ step: 'home', where: 'a.skip', check: 'skip-link', detail: `skip link is not the first Tab stop or does not move focus into main (first stop: ${firstStop.where ?? 'none'})` });
  for (const role of ['main', 'navigation', 'complementary', 'banner']) {
    if (!facts.landmarks.some((l) => l.role === role)) findings.push({ step: 'home', where: 'document', check: 'landmarks', detail: `no visible ${role} landmark` });
  }
  if (facts.landmarks.filter((l) => l.role === 'main').length > 1) findings.push({ step: 'home', where: 'document', check: 'landmarks', detail: 'more than one main' });
  findings.push(...headingFindings('home', facts.headings));
  const home = await tabCycle(tab);
  record('home', { landedOn: landed.end ? 'body' : landed.where, skipLink: facts.skipLink, skipWorks, landmarks: facts.landmarks, headings: facts.headings, stops: home.stops, trap: home.trap });
  findings.push(...stopFindings('home', home.stops));
  findings.push(...cycleFindings('home', home));
  // Picture: the Shelf's "Add a page" summary, a small target the walk measures, with its ring.
  if (opts.shots && await tabTo(tab, '#shelf-add > summary') != null) shots.push(await shoot(tab, opts, vp, hour, 'home'));

  // Steer desk: queue a note, then discard a draft with a line separator the server refuses.
  opts.at = 'steer';
  try {
    const row = '#steer .steer-row:first-child';
    const input = `${row} .steer-form input`;
    const discardButton = `${row} .steer-discard`;
    await tab.eval(TOP);
    await need('steer', input, 'the steer note field');
    await tab.send('Input.insertText', { text: 'Keyboard walk note' });
    await press(tab, 'Enter');
    await until(tab, `!!document.querySelector('${row} .steer-sent[data-state="queued"]')`, 5000, 'a queued steer note');
    const afterSubmit = await tab.eval(STOP);
    if (!await tab.eval(activeMatches(input))) {
      findings.push({ step: 'steer', where: input, check: 'focus-lost', detail: 'Queue note did not keep focus in the note field' });
      await need('steer', input, 'the steer note field');
    }
    await tab.send('Input.insertText', { text: 'Keyboard walk\u2028refused draft' });
    await press(tab, 'Enter');
    await until(tab, `!!document.querySelector('${discardButton}:not([hidden])')`, 5000, 'the refused draft');
    await need('steer', discardButton, 'the Discard button');
    const discard = await measureStop(tab);
    await press(tab, 'Enter');
    await until(tab, `!!document.querySelector('${row} .steer-sent[data-state="discarded"]')`, 5000, 'the discarded draft');
    await frame(tab);
    const afterDiscard = await tab.eval(STOP);
    record('steer', { focusAfterSubmit: afterSubmit.where ?? 'body', stops: [discard], focusAfterDiscard: afterDiscard.where ?? 'body' });
    findings.push(...stopFindings('steer', [discard]));
    if (!await tab.eval(activeMatches(input))) findings.push({ step: 'steer', where: discardButton, check: 'focus-lost', detail: 'Discard did not return focus to the note field' });
  } catch (err) {
    if (!err.reported) findings.push({ step: 'steer', where: '#steer', check: 'walk', detail: err.message });
  }

  // Phone: the sidebar (threads, Inbox) sits behind the "Chats & agents" toggle.
  const openSidebar = async (step) => {
    if (!await tab.eval(visible('.phone-sidebar-toggle'))) return;
    if (await tab.eval(`!!document.querySelector('#phone-sidebar:popover-open')`)) return;
    await need(step, '.phone-sidebar-toggle', 'the phone sidebar toggle');
    await press(tab, 'Enter');
    await until(tab, `!!document.querySelector('#phone-sidebar:popover-open')`, 4000, 'the phone sidebar');
  };

  // Inbox: open the dialog, Tab through it, Escape out, and check focus returns to the opener.
  opts.at = 'inbox';
  try {
    await tab.eval(TOP);
    await openSidebar('inbox');
    await need('inbox', '#lane9-open', 'the Inbox button');
    await press(tab, 'Enter');
    await until(tab, `!!document.querySelector('#lane9-inbox[open]')`, 5000, 'the inbox dialog');
    const inbox = await tabCycle(tab, { max: 80 });
    const escaped = inbox.stops.filter((s) => !s.modal);
    await press(tab, 'Escape');
    await sleep(100);
    const closed = await tab.eval(`!document.querySelector('#lane9-inbox[open]')`);
    const back = await tab.eval(activeMatches('#lane9-open'));
    record('inbox', { stops: inbox.stops, trap: inbox.trap, escapeCloses: closed, focusReturns: back });
    findings.push(...stopFindings('inbox', inbox.stops), ...cycleFindings('inbox', inbox));
    if (escaped.length) findings.push({ step: 'inbox', where: escaped[0].where, check: 'trap', detail: `Tab leaves the open modal dialog for ${escaped.length} stop(s)` });
    if (!closed) findings.push({ step: 'inbox', where: '#lane9-inbox', check: 'trap', detail: 'Escape does not close the inbox dialog' });
    else if (!back) findings.push({ step: 'inbox', where: '#lane9-open', check: 'focus-lost', detail: 'focus does not return to the Inbox button after Escape' });
  } catch (err) {
    if (!err.reported) findings.push({ step: 'inbox', where: '#lane9-inbox', check: 'walk', detail: err.message });
  }

  // Thread: open it from the sidebar with the keyboard, read the transcript, Tab one full cycle.
  opts.at = 'thread';
  await tab.eval(`document.getElementById('lane9-inbox')?.close()`);
  await tab.eval(TOP);
  await openSidebar('thread');
  await need('thread', '#threads button[data-key="thread:smoke-a"]', 'the sidebar thread');
  await press(tab, 'Enter');
  await until(tab, `${visible('#view-thread')} && !!document.querySelector('#log .msg')`, 8000, 'the thread');
  await frame(tab);
  const threadLanded = await tab.eval(STOP);
  const threadFacts = await tab.eval(PAGE_FACTS);
  if (vp.mobile && await tab.eval(`!!document.querySelector('#phone-sidebar:popover-open')`)) {
    findings.push({ step: 'thread', where: '#phone-sidebar', check: 'focus-order', detail: 'the phone sidebar stays open over the thread after Enter' });
  }
  // The transcript is read where it scrolls: its scroller must hold a focus stop, or be one, for arrow keys and Page Down.
  const transcript = await tab.eval(`(() => {
    const log = document.getElementById('log');
    let s = log;
    while (s && s !== document.documentElement && !/(auto|scroll)/.test(getComputedStyle(s).overflowY)) s = s.parentElement;
    const where = s?.id ? '#' + s.id : s?.localName;
    return { role: log.getAttribute('role'), live: log.getAttribute('aria-live'), label: log.getAttribute('aria-label'), scroller: where, scrollerId: s?.id ?? null };
  })()`);
  const thread = await tabCycle(tab);
  record('thread', { landedOn: threadLanded.end ? 'body' : threadLanded.where, headings: threadFacts.headings, transcript, stops: thread.stops, trap: thread.trap });
  findings.push(...stopFindings('thread', thread.stops));
  findings.push(...headingFindings('thread', threadFacts.headings));
  findings.push(...cycleFindings('thread', thread));
  if (!transcript.live && transcript.role !== 'log') findings.push({ step: 'thread', where: '#log', check: 'transcript', detail: 'new replies are not announced (no role="log" or aria-live)' });
  if (transcript.scrollerId && !thread.stops.some((s) => !s.hidden.length && s.where.includes(transcript.scrollerId))) {
    const inside = await tab.eval(`[...document.getElementById(${JSON.stringify(transcript.scrollerId)}).querySelectorAll('button, a[href], input, textarea, select, [tabindex]')].some((e) => e.checkVisibility())`);
    if (!inside) findings.push({ step: 'thread', where: transcript.scroller, check: 'transcript', detail: 'the transcript scroller holds no focus stop, so Page Down cannot reach it' });
  }


  // Leave: the thread's own Entrance link, back to the house.
  opts.at = 'leave';
  try {
    await tab.eval(TOP);
    await need('leave', '#thread-head a[href="#/"]', "the thread's Entrance link");
    await press(tab, 'Enter');
    await until(tab, `${visible('#view-home')} || document.documentElement.classList.contains('tableau-open')`, 5000, 'the house again');
    await frame(tab);
    const after = await tab.eval(STOP);
    record('leave', { focusAfter: after.end ? 'body' : after.where });
    if (after.end) findings.push({ step: 'leave', where: '#thread-head a[href="#/"]', check: 'focus-lost', detail: 'after leaving the thread, focus falls to <body>' });
  } catch (err) {
    if (!err.reported) findings.push({ step: 'leave', where: '#thread-head', check: 'walk', detail: err.message });
  }

  const sideways = facts.scrollWidth > facts.innerWidth;
  if (sideways) findings.push({ step: 'home', where: 'document', check: 'sideways-scroll', detail: `scrollWidth ${facts.scrollWidth} > ${facts.innerWidth}` });
  return { viewport: `${vp.width}x${vp.height}`, hour: clock(hour), forcedColors: opts.forcedColors, steps, findings, shots: shots.filter(Boolean) };
}

// --- the run ---

// The Chrome to use (CHROME_PATH, else CHROME, else google-chrome on PATH) as an executable path, or null.
export function findChrome(env = process.env) {
  const name = env.CHROME_PATH || env.CHROME || 'google-chrome';
  const runnable = (file) => { try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; } };
  if (name.includes('/')) return runnable(name) ? name : null;
  return (env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, name)).find(runnable) ?? null;
}

// Oldest Chrome major traced with zero non-loopback connect() calls; 151 still made two IPv6 route probes.
export const MIN_CHROME_MAJOR = 158;

// The major version in a `chrome --version` line ("Google Chrome 158.0.8127.108", "Chromium 151.0.7922.108 snap"),
// or null.
export function chromeMajor(versionText) {
  const m = String(versionText ?? '').match(/\b(\d+)\.\d+\.\d+\.\d+\b/);
  return m ? Number(m[1]) : null;
}

// Why this Chrome may not run the walk, or null when it may.
export function chromeRefusal(chrome, versionText, min = MIN_CHROME_MAJOR) {
  const major = chromeMajor(versionText);
  const how = `Point CHROME (or CHROME_PATH) at Chrome ${min} or newer, for example Chrome for Testing: https://googlechromelabs.github.io/chrome-for-testing/`;
  if (major == null) return `could not read a version from "${chrome} --version" (got ${JSON.stringify(String(versionText ?? '').trim().slice(0, 80))}). ${how}`;
  if (major < min) return `Chrome ${major} (${chrome}) is older than ${min}, the oldest build traced with no non-loopback connect() calls. ${how}`;
  return null;
}

// `chrome --version`: prints and exits without opening a window, a page or a socket.
export function chromeVersion(chrome) {
  try {
    return execFileSync(chrome, ['--version', '--use-mock-keychain', '--password-store=basic'], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH ?? '' } });
  } catch (err) {
    return err.stdout ?? '';
  }
}

// Chrome may only reach 127.0.0.1: no name resolves but 127.0.0.1, everything else goes to a dead loopback proxy
// (literal addresses included), WebRTC sends no unproxied UDP, and the background services that phone home are off.
export function chromeArgs(profile, netLog) {
  return [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    // No macOS keychain: Chrome otherwise asks it for the cookie key, which pops a prompt on the Mac's screen.
    '--use-mock-keychain', '--password-store=basic',
    '--no-first-run', '--no-default-browser-check', '--disable-default-apps', '--disable-sync', '--no-pings',
    '--disable-background-networking', '--disable-component-update', '--disable-domain-reliability',
    '--disable-client-side-phishing-detection', '--disable-breakpad', '--disable-crash-reporter', '--no-crashpad',
    // DnsOverHttps/AsyncDns: secure DNS would dial public resolvers by address, past the proxy. The Safe Browsing
    // pair stops its key fetch from www.gstatic.com.
    '--disable-features=NetworkTimeServiceQuerying,OptimizationHints,MediaRouter,Translate,AutofillServerCommunication,CertificateTransparencyComponentUpdater,DnsOverHttps,AsyncDns,UseDnsHttpsSvcb,SafeBrowsingHashPrefixRealTimeLookups,SearchEnginePreconnector,PrivacySandboxSettings4,DeviceBoundSessionsDsePrewarmer,DeviceBoundSessionsDsePrewarmerMac,AimEnabled',
    '--enable-features=SkipListAccountsWithoutGaiaCookies',
    '--safebrowsing-disable-auto-update',
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
    '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1;localhost', '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ...(netLog ? [`--log-net-log=${netLog}`] : []),
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ];
}

// Chrome's environment: only PATH, and HOME, XDG and TMPDIR inside the walker's scratch dir, so nothing Chrome or its
// crash handler writes lands in the real home (Linux Chrome writes ~/.config/chromium/Crash Reports otherwise).
export function chromeEnv(scratch) {
  const env = { PATH: process.env.PATH ?? '' };
  for (const [name, dir] of [['HOME', 'home'], ['XDG_CONFIG_HOME', 'home/.config'], ['XDG_CACHE_HOME', 'home/.cache'], ['XDG_DATA_HOME', 'home/.local/share'], ['TMPDIR', '.']]) {
    env[name] = path.join(scratch, dir);
    fs.mkdirSync(env[name], { recursive: true });
  }
  // Chrome puts a Unix socket at TMPDIR/org.chromium.Chromium.XXXXXX/SingletonSocket and dies when that path
  // passes the socket limit (104 bytes on macOS, 108 on Linux), as CI's TMPDIR does. It then gets a private /tmp/k-XXXXXX,
  // which dropChromeEnv removes with the scratch dir.
  if (process.platform !== 'win32' && Buffer.byteLength(path.join(env.TMPDIR, 'org.chromium.Chromium.XXXXXX', 'SingletonSocket')) > 100) {
    env.TMPDIR = fs.mkdtempSync('/tmp/k-');
  }
  return env;
}

// Remove what chromeEnv made outside the scratch dir (the short Linux TMPDIR), if anything.
export function dropChromeEnv(env, scratch) {
  if (env?.TMPDIR && path.relative(scratch, env.TMPDIR).startsWith('..')) fs.rmSync(env.TMPDIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

// Profile settings no switch covers: no preconnect or prefetch (Chrome opens sockets for those itself), no sign-in
// (its account check calls accounts.google.com), no Safe Browsing and no search suggestions.
export function seedProfile(profile) {
  fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({
    net: { network_prediction_options: 2 }, signin: { allowed: false, allowed_on_next_startup: false },
    safebrowsing: { enabled: false }, search: { suggest_enabled: false }, browser: { enable_spellchecking: false }, spellcheck: { dictionaries: [], dictionary: '', use_spelling_service: false },
  }));
}

// Every non-loopback socket connect or send in a Chrome NetLog file, TCP and UDP alike, as "EVENT address". Chrome
// stops mid-write, so events are read line by line, not parsed whole.
export function offLoopback(netLogText) {
  const head = netLogText.slice(0, netLogText.indexOf('"events"')).trim().replace(/,$/, '');
  const { logEventTypes } = JSON.parse(`${head}}`).constants;
  const eventName = Object.fromEntries(Object.entries(logEventTypes).map(([k, v]) => [v, k]));
  const events = [];
  for (const line of netLogText.split('\n')) {
    const m = line.match(/"time":"\d+","type":(\d+)\}/);
    if (m) events.push({ type: eventName[m[1]], address: line.match(/"(?:address|remote_address)":"([^"]+)"/)?.[1] });
  }
  const out = new Set();
  for (const e of events) {
    // Only socket connects and sends; other events carry addresses too (NETWORK_MAC_OS_CONFIG_CHANGED: the Mac's own).
    if (!e.address || !/CONNECT|SEND/.test(e.type ?? '') || /^(127\.\d+\.\d+\.\d+|\[::1\]|::1)(:\d+)?$/.test(e.address)) continue;
    out.add(`${e.type} ${e.address}`);
  }
  return [...out];
}

// Throw when this Chrome may not run: the one version gate every launch goes through.
export function assertChromeSupported(chrome) {
  const refusal = chromeRefusal(chrome, chromeVersion(chrome));
  if (refusal) throw new Error(refusal);
}

// Spawn a child. A headless Chrome launch (the walker's and the tests' fixtures alike) passes the version gate
// first, so no code path starts an unsupported Chrome.
export function start(cmd, args, options) {
  if (args?.includes('--headless=new')) {
    try { assertChromeSupported(cmd); } catch (err) { return Promise.reject(err); }
  }
  const child = spawn(cmd, args, options);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => { child.on('error', () => {}); resolve(child); });
  });
}

// Stop by exact PID: SIGTERM, then SIGKILL after 2 s. With `group`, the child leads its own process group (spawned
// detached) and the whole group goes: Chrome's renderer and GPU helpers otherwise outlive it and keep writing.
export async function stop(child, { group = false } = {}) {
  if (!child?.pid) return;
  const target = group ? -child.pid : child.pid;
  if (child.exitCode == null && child.signalCode == null) {
    const gone = new Promise((r) => child.once('exit', r));
    try { process.kill(target); } catch { /* already gone */ }
    if (!await Promise.race([gone.then(() => true), sleep(2000).then(() => false)])) {
      try { process.kill(target, 'SIGKILL'); } catch { /* already gone */ }
      await Promise.race([gone, sleep(1000)]);
    }
  }
  if (group) { try { process.kill(target, 'SIGKILL'); } catch { /* group already empty */ } }
}

async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// The page's requests never reach Chrome's network stack: the walker fetches room URLs itself and hands Chrome the
// answer, and fails everything else. Any socket Chrome opens makes its host resolver probe for an IPv6 route first
// (a UDP connect() to [2001:4860:4860::8888]:443, HOST_RESOLVER_MANAGER_IPV6_REACHABILITY_CHECK), even for
// 127.0.0.1, so the only clean way is for Chrome to open none. An event stream gets an empty stream that asks for
// no reconnect during the walk; the page's live updates are not part of the keyboard walk.
export async function serveRequest(tab, base, { requestId, request }) {
  try {
    if (!request.url.startsWith(`${base}/`)) return await tab.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    if (/text\/event-stream/.test(request.headers.Accept ?? request.headers.accept ?? '')) {
      return await tab.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/event-stream' }], body: Buffer.from('retry: 3600000\n\n').toString('base64') });
    }
    if (request.hasPostData && request.postData === undefined) throw new Error('request body not available');
    const res = await fetch(request.url, { method: request.method, headers: request.headers, body: request.postData, redirect: 'manual' });
    const body = Buffer.from(await res.arrayBuffer());
    // fetch() already undid the content encoding, so the length and encoding headers no longer apply.
    const responseHeaders = [...res.headers].filter(([name]) => !/^(content-encoding|content-length|transfer-encoding)$/i.test(name)).map(([name, value]) => ({ name, value }));
    await tab.send('Fetch.fulfillRequest', { requestId, responseCode: res.status, responseHeaders, body: body.toString('base64') });
  } catch {
    await tab.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
  }
}

// The DevTools port Chrome wrote to its profile, its first tab, and a socket to that tab.
export async function connect(profile) {
  const devtools = await waitFor(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15000, 'Chrome');
  const target = await waitFor(() => fetch(`http://127.0.0.1:${devtools}/json/list`).then((r) => r.json()).then((t) => t.find((x) => x.type === 'page')), 15000, 'a tab');
  const tab = new Tab(target.webSocketDebuggerUrl);
  await tab.open();
  return { devtools, target, tab };
}

export async function run(opts, log = console.log) {
  const t0 = Date.now();
  const chrome = findChrome();
  if (!chrome) throw new Error('no Chrome found (set CHROME_PATH or CHROME)');
  assertChromeSupported(chrome);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'k-'));
  const data = path.join(tmp, 'data');
  const profile = path.join(tmp, 'chrome');
  fs.mkdirSync(data);
  fs.mkdirSync(profile);
  seedProfile(profile);
  if (opts.shots) fs.mkdirSync(opts.out, { recursive: true });
  let room, browser, cenv, strayTabs = 0;
  const runs = [];
  // Ctrl-C or a kill stops the room and Chrome by exact PID before this process goes, as ui-smoke.mjs does.
  const onSignal = (sig) => {
    for (const [c, target] of [[room, room?.pid], [browser, -browser?.pid]]) { try { if (c?.pid) process.kill(target, 'SIGKILL'); } catch { /* gone */ } }
    dropChromeEnv(cenv, tmp);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    seed(data);
    const [port, closed] = [await freePort(), await freePort()];
    const nowhere = `http://127.0.0.1:${closed}`;
    const env = { PATH: process.env.PATH, HOME: tmp, TMPDIR: os.tmpdir(), PORT: String(port), DATA_DIR: data, ROOM_BOARD_URL: nowhere, ROOM_DECK_URL: nowhere, BOARD_BASE_URL: nowhere, DECK_BASE_URL: nowhere };
    room = await start(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: 'ignore' });
    browser = await start(chrome, chromeArgs(profile, opts.netLog), { stdio: 'ignore', env: (cenv = chromeEnv(tmp)), detached: true })
      .catch((err) => { throw new Error(`Chrome did not start (${chrome}): ${err.code ?? err.message}. Set CHROME_PATH.`); });
    log(`room pid ${room.pid} on 127.0.0.1:${port}, chrome pid ${browser.pid}, Board/Deck at closed ${nowhere}`);
    const base = `http://127.0.0.1:${port}`;
    await waitFor(() => fetch(`${base}/`).then((r) => r.ok), 15000, 'Agent Room');
    const { devtools, target, tab } = await connect(profile);
    // macOS hands `open <url>` from other programs to a running Chrome, this headless one included. Such a tab takes
    // the foreground, hides ours and stops its frames; close it and bring ours back.
    const answer = tab.ws.onmessage;
    tab.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      const info = msg.method === 'Target.targetCreated' ? msg.params.targetInfo : null;
      if (info?.type === 'page' && info.targetId !== target.id) {
        strayTabs++;
        tab.send('Target.closeTarget', { targetId: info.targetId }).then(() => tab.send('Page.bringToFront')).catch(() => {});
      }
      if (msg.method === 'Fetch.requestPaused') serveRequest(tab, base, msg.params);
      if (!msg.method) answer(event);
    };
    await tab.send('Target.setDiscoverTargets', { discover: true });
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await Promise.all(['Page.enable', 'Runtime.enable', 'Accessibility.enable'].map((m) => tab.send(m)));
    const features = [{ name: 'prefers-reduced-motion', value: 'reduce' }];
    if (opts.forcedColors) features.push({ name: 'forced-colors', value: 'active' });
    await tab.send('Emulation.setEmulatedMedia', { features });
    await tab.send('Emulation.setTimezoneOverride', { timezoneId: 'America/Los_Angeles' });
    for (const vp of opts.viewports) {
      await tab.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile });
      for (const hour of opts.hours) {
        const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(hour) });
        const s0 = Date.now();
        try {
          runs.push(await walkOnce(tab, base, vp, hour, opts));
        } catch (err) {
          // Name any other page Chrome opened: a foreground tab hides ours and stops its frames.
          const others = await fetch(`http://127.0.0.1:${devtools}/json/list`).then((r) => r.json())
            .then((t) => t.filter((x) => x.type === 'page' && x.id !== target.id).map((x) => x.url), () => []);
          const detail = err.message + (others.length ? ` (other tabs: ${others.join(', ')})` : '');
          runs.push({ viewport: `${vp.width}x${vp.height}`, hour: clock(hour), forcedColors: opts.forcedColors, steps: [], findings: [{ step: opts.at ?? 'walk', where: 'document', check: 'walk', detail }], shots: [] });
        }
        log(`${vp.width}x${vp.height} ${clock(hour)}: ${runs.at(-1).findings.length} finding(s) in ${((Date.now() - s0) / 1000).toFixed(1)} s`);
        await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
      }
    }
    tab.ws.close();
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await Promise.all([stop(room), stop(browser, { group: true })]);
    dropChromeEnv(cenv, tmp);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  return { generatedAt: new Date().toISOString(), label: opts.label, ms: Date.now() - t0, strayTabs, runs };
}

// Every step a walk must finish; a step whose control was unreachable or that threw is left out of `steps`.
export const REQUIRED_STEPS = ['entrance', 'home', 'steer', 'inbox', 'thread', 'leave'];

// What keeps a report from being a full walk, one line per run and gap: missing steps and walk errors.
export function incompleteWalks(report) {
  const out = [];
  if (!report.runs.length) out.push('no runs');
  for (const r of report.runs) {
    const done = new Set(r.steps.map((s) => s.step));
    const missing = REQUIRED_STEPS.filter((s) => !done.has(s));
    const why = r.findings.filter((f) => ['walk', 'unreachable'].includes(f.check)).map((f) => `${f.step}: ${f.detail}`);
    if (missing.length || r.findings.some((f) => f.check === 'walk')) out.push(`${r.viewport} ${r.hour}: missing ${missing.join(', ') || 'none'}${why.length ? ` (${why.join('; ')})` : ''}`);
  }
  return out;
}

// --- report ---

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function markdown(report) {
  const lines = [`# Keyboard walk (${report.label})`, '', `Generated ${report.generatedAt} by \`node scripts/keyboard-walk.mjs\`. Seeded smoke:ui fixture, 127.0.0.1, reduced motion.${report.strayTabs ? ` Closed ${report.strayTabs} tab(s) other programs opened in this Chrome.` : ''}`, ''];
  lines.push('| Viewport | Hour | Forced colors | Home stops | Thread stops | No/weak focus indicator | Hidden focusable | Under 24px | No name | Traps | Other |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|');
  const count = (r, check) => r.findings.filter((f) => f.check === check).length;
  for (const r of report.runs) {
    const stops = (step) => r.steps.find((s) => s.step === step)?.stops.length ?? '-';
    const known = ['focus-indicator', 'hidden-focusable', 'target-size', 'no-name', 'trap'];
    const other = r.findings.filter((f) => !known.includes(f.check)).length;
    lines.push(`| ${r.viewport} | ${r.hour} | ${r.forcedColors ? 'yes' : 'no'} | ${stops('home')} | ${stops('thread')} | ${count(r, 'focus-indicator')} | ${count(r, 'hidden-focusable')} | ${count(r, 'target-size')} | ${count(r, 'no-name')} | ${count(r, 'trap')} | ${other} |`);
  }
  // Distinct findings, with the runs they showed up in.
  const distinct = new Map();
  for (const r of report.runs) {
    for (const f of r.findings) {
      const key = `${f.check}|${f.step}|${f.where}`;
      const entry = distinct.get(key) ?? { ...f, runs: [] };
      if (!entry.runs.includes(`${r.viewport} ${r.hour}`)) entry.runs.push(`${r.viewport} ${r.hour}`);
      distinct.set(key, entry);
    }
  }
  lines.push('', '## Findings', '');
  if (!distinct.size) lines.push('None.');
  else {
    lines.push('| Check | Step | Element | Name | Detail (first run) | Runs |', '|---|---|---|---|---|---|');
    for (const f of [...distinct.values()].sort((a, b) => a.check.localeCompare(b.check) || a.step.localeCompare(b.step))) {
      lines.push(`| ${f.check} | ${f.step} | \`${cell(f.where)}\` | ${cell(f.name)} | ${cell(f.detail)} | ${f.runs.length === report.runs.length ? 'all' : cell(f.runs.join(', '))} |`);
    }
  }
  const first = report.runs.find((r) => r.steps.length);
  if (first) {
    lines.push('', `## Focus order at ${first.viewport} ${first.hour}`, '');
    for (const step of first.steps) {
      lines.push(`### ${step.step}`, '');
      if (step.landedOn) lines.push(`Focus after arriving: \`${step.landedOn}\`.`, '');
      if (step.skipLink) lines.push(`Skip link: "${step.skipLink.text}" -> \`${step.skipLink.href}\` (${step.skipWorks ? 'moves focus into main' : 'does not move focus into main'}).`, '');
      if (step.landmarks) lines.push(`Landmarks: ${step.landmarks.map((l) => `${l.role}${l.label ? ` "${l.label}"` : ''} (\`${l.where}\`)`).join(', ')}.`, '');
      if (step.headings) lines.push(`Headings: ${step.headings.map((h) => `h${h.level} ${h.text}`).join(' / ')}.`, '');
      if ('escapeCloses' in step) lines.push(`Escape closes the dialog: ${step.escapeCloses}; focus returns to the opener: ${step.focusReturns}.`, '');
      if ('focusAfterDiscard' in step) lines.push(`Focus after Queue note: \`${step.focusAfterSubmit}\`. Focus after Discard: \`${step.focusAfterDiscard}\`.`, '');
      if ('focusAfter' in step) lines.push(`Focus after Enter on the Home link: \`${step.focusAfter}\`.`, '');
      if (step.trap) lines.push(`Trap: ${step.trap}`, '');
      if (step.stops?.length) {
        lines.push('| # | Element | Role | Name | Size | Indicator |', '|---|---|---|---|---|---|');
        step.stops.forEach((s, i) => lines.push(`| ${i + 1} | \`${cell(s.where)}\` | ${cell(s.role)} | ${cell(s.name).slice(0, 50)} | ${Math.round(s.rect.w)}x${Math.round(s.rect.h)} | ${s.indicator.verdict} (${s.indicator.best}:1)${s.hidden.length ? ` hidden: ${s.hidden.join(', ')}` : ''} |`));
        lines.push('');
      }
    }
  }
  return lines.join('\n').replace(/\n+$/, '') + '\n';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { console.error(`keyboard-walk: ${err.message}`); process.exit(2); }
  if (!findChrome()) {
    console.log('keyboard-walk: skipped: no Chrome (set CHROME_PATH or CHROME)');
    process.exit(0);
  }
  run(opts).then((report) => {
    fs.mkdirSync(opts.out, { recursive: true });
    const file = path.join(opts.out, `${opts.label}-keyboard-walk`);
    fs.writeFileSync(`${file}.json`, JSON.stringify(report, (k, v) => (['scroll', 'vw', 'vh'].includes(k) ? undefined : v)) + '\n');
    fs.writeFileSync(`${file}.md`, markdown(report));
    const total = report.runs.reduce((n, r) => n + r.findings.length, 0);
    console.log(`${file}.md: ${total} finding(s) over ${report.runs.length} run(s) in ${(report.ms / 1000).toFixed(1)} s`);
    // A walk that broke or skipped a step is not a clean report.
    const missing = incompleteWalks(report);
    if (missing.length) { console.error(`keyboard-walk: incomplete walk:\n  ${missing.join('\n  ')}`); process.exitCode = 1; }
  }, (err) => {
    console.error(`keyboard-walk: ${err.message}`);
    process.exitCode = 1;
  });
}
