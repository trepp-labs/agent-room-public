// Screenshots and measurements for the center column layout (wave lane "layout").
// node scripts/layout-shots.mjs --out docs/screenshots/w1-layout/after [--chrome /path/to/chrome] [--before]
// --tmp <dir> keeps Chrome's profile and socket under a short path (Linux caps socket paths at 107 bytes).
// --before shoots the column without the layout lane (move src/ui/wave/layout aside first).
// Starts the room on 127.0.0.1 with a temp DATA_DIR, drives headless Chrome over DevTools (no new
// dependency), pins the Pacific clock per house hour, and writes PNGs plus measure.json:
// sideways scroll, overlapping or doubled header text, and contrast on painted pixels.
// Chrome always runs with --use-mock-keychain --password-store=basic (no macOS keychain prompt).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { Tab, freePort } from './shots.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOURS = { '0900': 9, '1400': 14, '1730': 17.5, '2200': 22 };
const SIZES = [
  { name: '1280x900', width: 1280, height: 900, mobile: false, hours: Object.keys(HOURS) },
  { name: '1600x900', width: 1600, height: 900, mobile: false, hours: ['1400'] },
  { name: '390x844', width: 390, height: 844, mobile: true, hours: Object.keys(HOURS) },
];

function args(argv) {
  const opts = { out: 'docs/screenshots/w1-layout/after', chrome: process.env.CHROME || 'google-chrome', states: true, before: false, tmp: os.tmpdir() };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') opts.out = argv[++i];
    else if (argv[i] === '--chrome') opts.chrome = argv[++i];
    else if (argv[i] === '--no-states') opts.states = false;
    else if (argv[i] === '--tmp') opts.tmp = argv[++i];
    else if (argv[i] === '--before') { opts.before = true; opts.states = false; }
    else throw new Error(`unknown flag ${argv[i]}`);
  }
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function preload(hour) {
  const target = Date.UTC(2026, 11, 4, Math.floor(hour) + 8, Math.round((hour % 1) * 60));
  return `(() => {
    const Real = Date; const shift = ${target} - Real.now();
    class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
    globalThis.Date = Pinned;
    let s = 0.5; Math.random = () => (s = (s * 9301 + 49297) % 233280 / 233280);
  })();`;
}

// ---- PNG decode (8-bit RGB/RGBA, non-interlaced: what Chrome writes) -------------------------------

export function decodePng(buffer) {
  let at = 8;
  let width = 0; let height = 0; let channels = 4;
  const idat = [];
  while (at < buffer.length) {
    const length = buffer.readUInt32BE(at);
    const type = buffer.toString('ascii', at + 4, at + 8);
    const data = buffer.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      channels = data[9] === 6 ? 4 : 3;
    } else if (type === 'IDAT') idat.push(data);
    at += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(width * height * 4);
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
        const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[x] = (line[x] + add) & 255;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      out[o] = line[x * channels]; out[o + 1] = line[x * channels + 1]; out[o + 2] = line[x * channels + 2];
      out[o + 3] = channels === 4 ? line[x * channels + 3] : 255;
    }
    prev = line;
  }
  return { width, height, data: out };
}

const lum = ([r, g, b]) => {
  const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

const rgb = (text) => (String(text).match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);

// Contrast of one text box on painted pixels. Background = the median-luminance pixel of a 4 px ring
// just outside the box (bold text can outnumber the background inside its own box, and the room's
// light is a gradient). Two readings, and the lower one counts: the declared text color against that
// background, and the painted pixel inside the box that stands furthest from it.
export function paintedContrast(png, box, ring = 4) {
  const px = (x, y) => { const o = (y * png.width + x) * 4; return [png.data[o], png.data[o + 1], png.data[o + 2]]; };
  const inside = (x, y) => x >= box.left && x < box.right && y >= box.top && y < box.bottom;
  const x0 = Math.max(0, Math.floor(box.left) - ring); const x1 = Math.min(png.width, Math.ceil(box.right) + ring);
  const y0 = Math.max(0, Math.floor(box.top) - ring); const y1 = Math.min(png.height, Math.ceil(box.bottom) + ring);
  const around = [];
  const within = [];
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) (inside(x + 0.5, y + 0.5) ? within : around).push(px(x, y));
  }
  if (!within.length || !around.length) return null;
  around.sort((a, b) => lum(a) - lum(b));
  const bg = around[around.length >> 1];
  let best = 1;
  for (const p of within) best = Math.max(best, ratio(p, bg));
  const declared = box.color ? ratio(rgb(box.color), bg) : best;
  return Math.round(Math.min(best, declared) * 100) / 100;
}

// ---- Page probes ---------------------------------------------------------------------------------

const PROBE = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const boxes = [...document.querySelectorAll('.layout-pill, .layout-keys, .layout-toggle > span, .layout-meta, .layout-more')]
    .filter(vis).map((el) => { const r = el.getBoundingClientRect(); return { cls: el.className || el.parentElement.className, text: el.textContent.trim(), left: r.left, top: r.top, right: r.right, bottom: r.bottom }; });
  const overlaps = [];
  const heads = boxes.filter((b) => !b.cls.includes('layout-pill') && !b.cls.includes('layout-keys'));
  for (let i = 0; i < heads.length; i++) for (let j = i + 1; j < heads.length; j++) {
    const a = heads[i]; const b = heads[j];
    if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlaps.push([a.text, b.text]);
  }
  // Doubled titles: a header name painted twice within one section (ours plus the owner's).
  const doubled = [];
  for (const head of document.querySelectorAll('.layout-head:not([hidden])')) {
    const name = head.querySelector('.layout-toggle > span').textContent.trim().toLowerCase();
    const section = head.nextElementSibling;
    if (!section || !vis(head)) continue;
    const titles = [...section.querySelectorAll('h1, h2, h3, .kicker')].filter((el) => vis(el) && el.textContent.trim().toLowerCase() === name);
    if (titles.length) doubled.push(name);
  }
  // Every text box this lane paints, with its declared color; boxes outside the frame or the pill
  // strip's scrollport, or covered by something on top (the phone's away sheet), are listed as
  // unsampled so the report never hides them.
  const strip = document.querySelector('.layout-pills')?.getBoundingClientRect();
  const all = [...document.querySelectorAll('.layout-digit, .layout-pill > span:last-child, .layout-toggle > span, .layout-meta, .layout-more, .layout-keys')]
    .filter(vis).map((el) => { const r = el.getBoundingClientRect(); const inStrip = !el.closest('.layout-pills') || (r.left >= strip.left && r.right <= strip.right); const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2); const owner = el.closest('button') ?? el; const shown = !hit || owner.contains(hit) || hit.contains(el); return { shown, text: (el.classList.contains('layout-digit') ? 'digit ' : '') + el.textContent.trim(), color: getComputedStyle(el).color, left: r.left, top: r.top, right: r.right, bottom: r.bottom, inStrip }; });
  const inFrame = (b) => b.shown && b.inStrip && b.top >= 0 && b.bottom <= innerHeight && b.left >= 0 && b.right <= innerWidth;
  const textBoxes = all.filter(inFrame);
  const unsampled = all.filter((b) => !inFrame(b)).map((b) => b.text);
  return {
    sideways: document.documentElement.scrollWidth > innerWidth,
    widest: document.documentElement.scrollWidth > innerWidth
      ? [...document.querySelectorAll('body *')].filter((el) => el.getBoundingClientRect().right > innerWidth + 1).slice(0, 4).map((el) => el.tagName.toLowerCase() + '#' + el.id + '.' + String(el.className).split(' ')[0])
      : [],
    scrollWidth: document.documentElement.scrollWidth, innerWidth,
    sections: [...document.querySelectorAll('.layout-pill')].filter(vis).map((p) => p.textContent.trim()),
    overlaps, doubled, textBoxes, unsampled,
  };
})()`;

async function key(tab, k, { shift = false, code } = {}) {
  const modifiers = shift ? 8 : 0;
  const base = { key: k, code: code ?? `Key${k.toUpperCase()}`, modifiers, text: k, unmodifiedText: k.toLowerCase() };
  await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

// A frame whose probe still matches it: probe, shoot, probe again, and retry while anything moved
// (late data can wrap the header between the frame and the probe).
// Forget the remembered layout (W0's layoutSections and the lane's pre-W0 key) so a frame starts
// from the default. The page keeps its loaded state, so callers load again afterwards.
const FORGET_LAYOUT = `(() => {
  localStorage.removeItem('agent-room.layout.v1');
  try {
    const saved = JSON.parse(localStorage.getItem('agentRoom.settings.v1'));
    if (saved && typeof saved === 'object') { delete saved.layoutSections; localStorage.setItem('agentRoom.settings.v1', JSON.stringify(saved)); }
  } catch {}
  return true;
})()`;

async function stableShot(tab, out, name) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = JSON.stringify((await tab.eval(PROBE)).textBoxes);
    const png = await shoot(tab, out, name);
    const probe = await tab.eval(PROBE);
    if (JSON.stringify(probe.textBoxes) === before) return { png, probe, attempts: attempt + 1 };
    await sleep(700);
  }
  throw new Error(`${name}: the page kept moving; no stable frame`);
}

async function shoot(tab, out, name) {
  const { data } = await tab.send('Page.captureScreenshot', { format: 'png' });
  const buffer = Buffer.from(data, 'base64');
  fs.writeFileSync(path.join(out, `${name}.png`), buffer);
  return decodePng(buffer);
}

async function stop(child) {
  if (!child?.pid || child.exitCode != null) return;
  const ended = new Promise((r) => child.once('exit', r));
  try { process.kill(child.pid); } catch { return; }
  await Promise.race([ended, sleep(2000)]);
}

export async function run(opts) {
  let room; let browser; let data; let profile;
  const report = [];
  try {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'layout-shots-'));
    fs.mkdirSync(opts.tmp, { recursive: true });
    profile = fs.mkdtempSync(path.join(opts.tmp, 'lc-'));
    fs.mkdirSync(opts.out, { recursive: true });
    const port = await freePort();
    room = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), DATA_DIR: data }, stdio: 'ignore' });
    browser = spawn(opts.chrome, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
      '--use-mock-keychain', '--password-store=basic',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore', env: { ...process.env, TMPDIR: profile } });
    console.error(`room pid ${room.pid}, chrome pid ${browser.pid}`);
    const base = `http://127.0.0.1:${port}`;
    await waitFor(() => fetch(`${base}/`).then((r) => r.ok), 15000, 'Agent Room');
    const devtools = await waitFor(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 45000, 'Chrome');
    const page = await waitFor(() => fetch(`http://127.0.0.1:${devtools}/json/list`).then((r) => r.json()).then((t) => t.find((x) => x.type === 'page')), 15000, 'a tab');
    const tab = new Tab(page.webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.enable');
    for (const size of SIZES) {
      await tab.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: size.mobile });
      for (const hour of size.hours) {
        const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(HOURS[hour]) });
        await tab.send('Page.navigate', { url: 'about:blank' });
        await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
        const ready = opts.before ? "!!document.querySelector('#view-home morning-brief')" : "!!document.querySelector('.layout-nav:not([hidden]) .layout-pill')";
        await waitFor(() => tab.eval(ready), 15000, 'the center column');
        if (!opts.before) {
          await tab.eval(FORGET_LAYOUT);
          await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
          await waitFor(() => tab.eval(`${ready} && !document.querySelector('[data-layout-collapsed]')`), 15000, 'the default layout');
        }
        // Shoot settled data: wait for the Steer rows (the slowest section) before the frame and the probe.
        await waitFor(() => tab.eval("document.querySelectorAll('#steer-rows > li').length > 0"), 15000, 'Steer rows').catch(() => {});
        await sleep(1500);
        const name = `home-${hour}-${size.name}`;
        const { png, probe } = await stableShot(tab, opts.out, name);
        const contrast = probe.textBoxes.map((b) => ({ text: b.text.slice(0, 24), ratio: paintedContrast(png, b), color: b.color, box: [b.left, b.top, b.right, b.bottom].map(Math.round) }));
        let { unsampled } = probe;
        if (unsampled.length) {
          // Pills past the strip's edge (phones): scroll the strip to its end and sample a second frame.
          await tab.eval("(() => { const p = document.querySelector('.layout-pills'); p.scrollLeft = p.scrollWidth; return true; })()");
          await sleep(200);
          const { png: endPng, probe: end } = await stableShot(tab, opts.out, `${name}-pills-end`);
          const fresh = end.textBoxes.filter((b) => unsampled.includes(b.text));
          contrast.push(...fresh.map((b) => ({ text: b.text.slice(0, 24), ratio: paintedContrast(endPng, b), color: b.color, box: [b.left, b.top, b.right, b.bottom].map(Math.round), frame: 'pills-end' })));
          unsampled = unsampled.filter((text) => !fresh.some((b) => b.text === text));
          await tab.eval("(document.querySelector('.layout-pills').scrollLeft = 0, true)");
        }
        report.push({ shot: `${name}.png`, sideways: probe.sideways, widest: probe.widest, scrollWidth: probe.scrollWidth, innerWidth: probe.innerWidth, sections: probe.sections, overlaps: probe.overlaps, doubled: probe.doubled, minContrast: Math.min(...contrast.map((c) => c.ratio ?? 0)), unsampled, contrast });

        if (opts.states && hour === '1400') {
          await tab.eval('document.activeElement?.blur(); document.body.focus(); true');
          await key(tab, 'g'); await key(tab, '4', { code: 'Digit4' });
          const headNow = await tab.eval("Math.round(document.activeElement?.closest('.layout-head')?.getBoundingClientRect().top ?? -1)");
          const heights = () => tab.eval("[...document.getElementById('view-home').children].map((c) => Math.round(c.getBoundingClientRect().height)).join(',')");
          const before = await heights();
          await sleep(1800);
          const after = await heights();
          if (before !== after) console.error(`content above moved after the jump: ${before} -> ${after}`);
          await shoot(tab, opts.out, `jump-g4-${size.name}`);
          const currentPill = "document.querySelector('.layout-pill[aria-current]')?.lastElementChild.textContent ?? null";
          report.push({ shot: `jump-g4-${size.name}.png`, currentAfterJump: await tab.eval(currentPill), headAtJump: headNow, focused: await tab.eval("document.activeElement?.closest('.layout-head')?.dataset.layoutFor ?? null"), headTop: await tab.eval("Math.round(document.activeElement?.closest('.layout-head')?.getBoundingClientRect().top ?? -1)"), navBottom: await tab.eval("Math.round(document.querySelector('.layout-nav').getBoundingClientRect().bottom)") });
          // Exercise the hold on purpose: grow Glance (above House) by 240 px, which must not move
          // the target; then a wheel releases the hold and the same growth must move it.
          const headTop = "Math.round(document.querySelector('[data-layout-for=house]').getBoundingClientRect().top)";
          const grow = "(() => { const s = document.createElement('div'); s.className = 'shots-spacer'; s.style.height = '240px'; document.getElementById('house-glance').append(s); return true; })()";
          await key(tab, 'g'); await key(tab, '4', { code: 'Digit4' }); // a fresh jump starts a fresh hold
          const atHold = await tab.eval(headTop);
          await tab.eval(grow); await sleep(300);
          const held = await tab.eval(headTop);
          await tab.eval("(window.dispatchEvent(new WheelEvent('wheel')), true)");
          await tab.eval(grow); await sleep(300);
          const released = await tab.eval(headTop);
          await tab.eval("(document.querySelectorAll('.shots-spacer').forEach((s) => s.remove()), true)");
          await tab.eval("(document.querySelector('[data-layout-for=house]').scrollIntoView({ block: 'start', behavior: 'instant' }), true)");
          await sleep(200);
          report.push({ check: `hold-${size.name}`, atHold, afterGrowth: held, afterWheelAndGrowth: released, holds: held === atHold, releases: released - held >= 200 });
          // Clicking a pill near the end of the page marks that pill, not the last one.
          await tab.eval("([...document.querySelectorAll('.layout-pill')].find((p) => p.lastElementChild.textContent === 'Condition').click(), true)");
          await sleep(300);
          report.push({ check: `current-after-click-${size.name}`, clicked: 'Condition', current: await tab.eval(currentPill) });
          // #247's "go to Steer" replay: collapse Steer, then scroll to it and focus the seventh seat's field.
          await tab.eval("(document.getElementById('layout-toggle-steer').click(), true)");
          await sleep(100);
          const replay = await tab.eval(`(() => {
            const steer = document.getElementById('steer');
            const collapsedBefore = steer.hasAttribute('data-layout-collapsed');
            steer.scrollIntoView({ block: 'start' });
            const field = document.querySelector('#steer-rows > li:nth-child(7) input');
            field?.focus({ preventScroll: true });
            return { collapsedBefore, focused: Boolean(field) && document.activeElement === field };
          })()`);
          report.push({ check: `steer-desk-jump-${size.name}`, ...replay });
          await tab.eval("(document.activeElement?.blur(), true)");
          await key(tab, 'C', { shift: true });
          await sleep(300);
          await tab.eval("(document.scrollingElement.scrollTop = 0, document.getElementById('view-home').scrollTop = 0, true)");
          await sleep(300);
          const { png: png2, probe: probe2 } = await stableShot(tab, opts.out, `collapsed-all-${size.name}`);
          const settled = probe2.sideways ? (await sleep(600), await tab.eval('document.documentElement.scrollWidth')) : null;
          // Attribute any overflow: the same frame with the room's animated stage light switched off.
          const withoutLight = probe2.sideways ? await tab.eval("(() => { const st = document.createElement('style'); st.textContent = '.stage::after{display:none!important}'; document.head.append(st); const w = document.documentElement.scrollWidth; st.remove(); return w; })()") : null;
          report.push({ shot: `collapsed-all-${size.name}.png`, sideways: probe2.sideways, scrollWidthAfter600ms: settled, scrollWidthWithoutStageLight: withoutLight, scrollWidth: probe2.scrollWidth, widest: probe2.widest, overlaps: probe2.overlaps, collapsed: await tab.eval("document.querySelectorAll('[data-layout-collapsed]').length"), minContrast: Math.min(...probe2.textBoxes.map((b) => paintedContrast(png2, b) ?? 0)), unsampled: probe2.unsampled });
          await key(tab, 'C', { shift: true });
        }
        await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      }
    }
    if (opts.states) {
      // The away paper: seed a 24-hour gap so the room shows it, then check its disclosure and the keys.
      fs.writeFileSync(path.join(data, 'while-away.json'), JSON.stringify({ lastSeenAt: new Date(Date.now() - 864e5).toISOString(), dismissedGapStart: null }));
      for (const size of SIZES.filter((s) => s.name !== '1600x900')) {
        await tab.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: size.mobile });
        const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(14) });
        await tab.send('Page.navigate', { url: 'about:blank' });
        await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
        await waitFor(() => tab.eval("!!document.querySelector('.away-paper:not([hidden]) .layout-toggle-inline')"), 20000, 'the away paper');
        // Start from the default layout: clear what the last size remembered, then load again.
        await tab.eval(FORGET_LAYOUT);
        await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
        await waitFor(() => tab.eval("!!document.querySelector('.away-paper:not([hidden]) .layout-toggle-inline') && !document.querySelector('[data-layout-collapsed]')"), 20000, 'the away paper, open');
        await waitFor(() => tab.eval("document.querySelectorAll('#steer-rows > li').length > 0"), 15000, 'Steer rows').catch(() => {});
        await sleep(1200);
        const name = `away-open-${size.name}`;
        const { png, probe } = await stableShot(tab, opts.out, name);
        const collapsedCount = "document.querySelectorAll('[data-layout-collapsed]').length";
        await tab.eval('(document.activeElement?.blur(), true)');
        await key(tab, 'C', { shift: true });
        await sleep(200);
        const afterShiftC = await tab.eval(collapsedCount);
        if (afterShiftC) { await key(tab, 'C', { shift: true }); await sleep(200); } // wide screens: open all again
        await tab.eval("(document.getElementById('layout-toggle-away').click(), true)");
        await sleep(300);
        const folded = await stableShot(tab, opts.out, `away-folded-${size.name}`);
        const bodyFolded = await tab.eval("document.querySelector('.away-paper-sections').hasAttribute('data-layout-collapsed')");
        const actionsVisible = await tab.eval("['.away-paper-dismiss', '.away-paper-actions'].every((s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r && r.width > 1 && r.height > 1; })");
        // The fold is remembered through W0 settings, never the lane's own key.
        const savedInW0 = await tab.eval("JSON.parse(localStorage.getItem('agentRoom.settings.v1') ?? '{}')?.layoutSections?.collapsed?.away === true");
        const laneKeyWritten = await tab.eval("localStorage.getItem('agent-room.layout.v1') !== null");
        await tab.eval('(document.activeElement?.blur(), true)');
        await key(tab, 'C', { shift: true });
        await sleep(200);
        report.push({
          check: `away-${size.name}`, shot: `${name}.png`, position: await tab.eval("getComputedStyle(document.querySelector('.away-paper')).position"),
          pills: probe.sections, shiftCWhileOpen: afterShiftC, bodyFolded,
          actionsVisibleWhenFolded: actionsVisible, savedInW0, laneKeyWritten, shiftCAfterFold: await tab.eval(collapsedCount),
          sideways: folded.probe.sideways, overlaps: folded.probe.overlaps, doubled: folded.probe.doubled,
          minContrast: Math.min(...probe.textBoxes.map((b) => paintedContrast(png, b) ?? 0)),
        });
        await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      }
    }
    tab.ws.close();
    fs.writeFileSync(path.join(opts.out, 'measure.json'), `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    await Promise.all([stop(room), stop(browser)]);
    for (const dir of [data, profile]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(args(process.argv.slice(2))).then((report) => {
    for (const row of report) console.log(JSON.stringify({ ...row, contrast: undefined }));
  }, (error) => { console.error(error.message); process.exitCode = 1; });
}
