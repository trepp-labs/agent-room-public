#!/usr/bin/env node
// Builds the app icon set from the hand-authored SVGs in assets/icons/<option>/icon.svg.
//
//   node scripts/build-icons.mjs          full rebuild (Node 22+ and Chrome): render, pack .icns, copy the default,
//                                         redraw the contact sheet
//   node scripts/build-icons.mjs --sips   macOS only, no Chrome: macOS-grid PNGs and .icns only, large art at every
//                                         size; web tiles and the contact sheet stay stale and --check says so
//   node scripts/build-icons.mjs --check  artifact consistency, no browser: every PNG size present, every .icns
//                                         re-packs byte for byte, the PNGs were rendered from the current SVG, and
//                                         the default and served copies match the recommended option
//
// Rendering uses the system's headless Chrome over the DevTools protocol (no new dependency). Chrome is found via
// $CHROME, the usual install paths, or the Playwright cache, and is started on 127.0.0.1 with a throwaway profile,
// --use-mock-keychain and --password-store=basic (no macOS keychain prompt), and stopped by its exact PID.
// The .icns container is written here in pure Node, so Linux CI can verify it without iconutil.

import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ICONS = path.join(ROOT, 'assets', 'icons');
const WAVE = path.join(ROOT, 'src', 'ui', 'wave', 'icon');
const SHEET = path.join(ROOT, 'docs', 'screenshots', 'w1-icon', 'contact-sheet.png');

export const OPTIONS = ['doorway', 'table', 'mark'];
export const DEFAULT_OPTION = 'doorway';
export const SIZES = [16, 32, 64, 128, 256, 512, 1024];
export const RETINA = [16, 32, 128, 256, 512];
// Small-size hinting lives in each SVG's own <style>: media queries on the SVG's viewport hide class="fine"
// (thin rims, soft glows, the drop shadow) at 64 px and below, and swap class="large" geometry for the bolder
// class="small" geometry at 32 px and below. The small group also carries display="none", so a renderer without
// CSS (sips) still draws the large art. Rendering through <img> makes the queries see the icon's own pixel size.

// Every PNG an option ships, as [file name, pixel size].
export function pngFiles() {
  return [
    ...SIZES.map((size) => [`icon-${size}.png`, size]),
    ...RETINA.map((size) => [`icon-${size}@2x.png`, size * 2]),
  ];
}

// The .icns chunks, smallest first, as [OSType, pixel size, format]. ic04/ic05 (16 and 32 pt @1x) carry
// 'ARGB' + PackBits-style RLE planes, as iconutil writes them: PNG in the older icp4/icp5 slots has given
// corrupt Finder thumbnails. Every other slot carries PNG (supported since OS X 10.7).
export const ICNS_TYPES = [
  ['ic04', 16, 'argb'], ['ic05', 32, 'argb'], ['ic11', 32, 'png'], ['ic12', 64, 'png'], ['ic07', 128, 'png'],
  ['ic13', 256, 'png'], ['ic08', 256, 'png'], ['ic14', 512, 'png'], ['ic09', 512, 'png'], ['ic10', 1024, 'png'],
];

// Favicon set served by the wave mount at /ui/wave/icon/<file>.
export const WAVE_FILES = [
  ['favicon-16.png', 16, 'tile'], ['favicon-32.png', 32, 'tile'], ['favicon-64.png', 64, 'tile'],
  ['apple-touch-icon.png', 180, 'bleed'],
];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function pngSize(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE) || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function chunk(type, data) {
  if (!/^[\x20-\x7e]{4}$/.test(type)) throw new Error(`bad icns type ${JSON.stringify(type)}`);
  const head = Buffer.alloc(8);
  head.write(type, 0, 'latin1');
  head.writeUInt32BE(8 + data.length, 4);
  return Buffer.concat([head, data]);
}

// entries: [[OSType, Buffer]]. Writes a table of contents first, as iconutil does.
export function packIcns(entries) {
  const toc = Buffer.alloc(entries.length * 8);
  entries.forEach(([type, data], i) => {
    toc.write(type, i * 8, 'latin1');
    toc.writeUInt32BE(8 + data.length, i * 8 + 4);
  });
  const body = Buffer.concat([chunk('TOC ', toc), ...entries.map(([type, data]) => chunk(type, data))]);
  return Buffer.concat([chunk('icns', Buffer.alloc(0)).subarray(0, 4), u32(8 + body.length), body]);
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

// Returns [{ type, data }] or throws on any structural problem.
export function parseIcns(buf) {
  if (buf.length < 8 || buf.toString('latin1', 0, 4) !== 'icns') throw new Error('not an icns file');
  if (buf.readUInt32BE(4) !== buf.length) throw new Error(`icns length ${buf.readUInt32BE(4)} != file size ${buf.length}`);
  const out = [];
  for (let at = 8; at < buf.length;) {
    if (at + 8 > buf.length) throw new Error(`truncated chunk header at ${at}`);
    const type = buf.toString('latin1', at, at + 4);
    const len = buf.readUInt32BE(at + 4);
    if (len < 8 || at + len > buf.length) throw new Error(`chunk ${type} at ${at} has bad length ${len}`);
    out.push({ type, data: buf.subarray(at + 8, at + len) });
    at += len;
  }
  return out;
}

export function icnsFromPngDir(dir) {
  return packIcns(ICNS_TYPES.map(([type, size, format]) => {
    const png = fs.readFileSync(path.join(dir, `icon-${size}.png`));
    return [type, format === 'argb' ? encodeArgb(decodePng(png)) : png];
  }));
}

// Minimal PNG decoder for what Chrome writes: 8-bit, non-interlaced, RGB or RGBA. Returns straight RGBA.
export function decodePng(buf) {
  const dims = pngSize(buf);
  if (!dims) throw new Error('not a PNG');
  const { width, height } = dims;
  const depth = buf[24];
  const colorType = buf[25];
  if (depth !== 8 || ![2, 6].includes(colorType) || buf[28] !== 0) throw new Error(`unsupported PNG (depth ${depth}, type ${colorType})`);
  const idat = [];
  for (let at = 8; at + 8 <= buf.length;) {
    const len = buf.readUInt32BE(at);
    if (buf.toString('latin1', at + 4, at + 8) === 'IDAT') idat.push(buf.subarray(at + 8, at + 8 + len));
    at += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  if (raw.length < (stride + 1) * height) throw new Error('PNG image data is short');
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error(`bad PNG filter ${filter}`);
      px[y * stride + x] = v & 0xff;
    }
  }
  if (bpp === 4) return { width, height, rgba: px };
  const rgba = Buffer.alloc(width * height * 4, 0xff);
  for (let i = 0; i < width * height; i++) px.copy(rgba, i * 4, i * 3, i * 3 + 3);
  return { width, height, rgba };
}

// icns RLE for one channel: 0x00-0x7f = (n + 1) literal bytes follow; 0x80-0xff = next byte repeated (n - 125) times.
function rle(plane) {
  const out = [];
  let i = 0;
  while (i < plane.length) {
    let run = 1;
    while (i + run < plane.length && run < 130 && plane[i + run] === plane[i]) run++;
    if (run >= 3) {
      out.push(0x80 + run - 3, plane[i]);
      i += run;
      continue;
    }
    const start = i;
    while (i < plane.length && i - start < 128) {
      if (i + 2 < plane.length && plane[i] === plane[i + 1] && plane[i] === plane[i + 2]) break;
      i++;
    }
    out.push(i - start - 1, ...plane.subarray(start, i));
  }
  return Buffer.from(out);
}

// 'ARGB' then the alpha, red, green and blue planes, each RLE-coded on its own.
export function encodeArgb({ width, height, rgba }) {
  const n = width * height;
  const planes = [3, 0, 1, 2].map((ch) => {
    const plane = Buffer.alloc(n);
    for (let i = 0; i < n; i++) plane[i] = rgba[i * 4 + ch];
    return rle(plane);
  });
  return Buffer.concat([Buffer.from('ARGB', 'latin1'), ...planes]);
}

// Inverse of encodeArgb, for verification. Returns straight RGBA.
export function decodeArgb(data, width, height) {
  if (data.toString('latin1', 0, 4) !== 'ARGB') throw new Error('missing ARGB header');
  const n = width * height;
  const rgba = Buffer.alloc(n * 4);
  let at = 4;
  for (const ch of [3, 0, 1, 2]) {
    let i = 0;
    while (i < n) {
      if (at >= data.length) throw new Error('ARGB data truncated');
      const op = data[at++];
      const count = op < 0x80 ? op + 1 : op - 125;
      if (i + count > n) throw new Error('ARGB run overflows the plane');
      if (op < 0x80) {
        if (at + count > data.length) throw new Error('ARGB data truncated');
        for (let k = 0; k < count; k++) rgba[(i++) * 4 + ch] = data[at++];
      } else {
        const v = data[at++];
        for (let k = 0; k < count; k++) rgba[(i++) * 4 + ch] = v;
      }
    }
  }
  if (at !== data.length) throw new Error(`ARGB has ${data.length - at} trailing bytes`);
  return rgba;
}

// ---------- rendering ----------

function findChrome() {
  const home = os.homedir();
  const candidates = [
    process.env.CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']) {
    for (const dir of (process.env.PATH || '').split(path.delimiter)) if (dir) candidates.push(path.join(dir, name));
  }
  for (const cache of [path.join(home, '.cache', 'ms-playwright'), path.join(home, 'Library', 'Caches', 'ms-playwright')]) {
    let dirs = [];
    try { dirs = fs.readdirSync(cache).filter((d) => d.startsWith('chromium')).sort().reverse(); } catch { /* none */ }
    for (const d of dirs) {
      candidates.push(
        path.join(cache, d, 'chrome-linux', 'chrome'),
        path.join(cache, d, 'chrome-linux', 'headless_shell'),
        path.join(cache, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join(cache, d, 'chrome-mac', 'headless_shell'),
      );
    }
  }
  return candidates.find((c) => {
    try { return c && fs.statSync(c).isFile(); } catch { return false; }
  }) ?? null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch { /* retry */ }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

class Cdp {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); }
  open() {
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`)); else p.resolve(msg.result);
    });
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('DevTools socket failed')), { once: true });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`${method} timed out`));
      }, 20000).unref();
    });
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise((r) => child.once('exit', r));
  try { process.kill(child.pid, 'SIGTERM'); } catch { return; }
  if (await Promise.race([ended.then(() => true), sleep(3000).then(() => false)])) return;
  try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
  await Promise.race([ended, sleep(1000)]);
}

async function withChrome(fn) {
  if (typeof WebSocket !== 'function') throw new Error(`Rendering needs Node 22 or later (global WebSocket); this is Node ${process.versions.node}.`);
  const chrome = findChrome();
  if (!chrome) throw new Error('No Chrome found: set $CHROME to a Chrome or Chromium binary (or use --sips on a Mac).');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'icon-chrome-'));
  const args = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--use-mock-keychain', '--password-store=basic', '--force-color-profile=srgb',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  ];
  if (process.platform === 'linux') args.push('--no-sandbox');
  const browser = spawn(chrome, [...args, 'about:blank'], { stdio: 'ignore' });
  console.error(`chrome pid ${browser.pid}: ${chrome}`);
  try {
    const port = await waitFor(() => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15000, 'Chrome');
    const page = await waitFor(() => fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json())
      .then((list) => list.find((t) => t.type === 'page')), 15000, 'a tab');
    const cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    try { return await fn(cdp); } finally { cdp.ws.close(); }
  } finally {
    await stopChild(browser);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function shoot(cdp, html, width, height) {
  const { id: frameId } = await cdp.send('Page.getFrameTree').then((t) => t.frameTree.frame);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: Math.max(width, 64), height: Math.max(height, 64), deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.setDocumentContent', { frameId, html });
  // Two frames so layout, decode and paint settle before the capture.
  await cdp.send('Runtime.evaluate', {
    expression: 'Promise.all([...document.images].map((i) => i.decode())).then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))',
    awaitPromise: true,
  });
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 1 } });
  return Buffer.from(shot.data, 'base64');
}

// mode: 'grid' = Apple 1024 grid (squircle inset, drop shadow, transparent margin), for macOS.
//       'tile' = cropped to the squircle, no shadow, transparent corners, for browser tabs.
//       'bleed' = full square, no mask, no shadow, for apple-touch-icon (iOS masks it itself).
export function svgFor(svg, mode = 'grid') {
  const out = svg.replace(/<\?xml[^>]*>\s*/, '');
  if (mode === 'grid') return out;
  const extra = mode === 'bleed' ? '.shadow,.edge{display:none}[clip-path]{clip-path:none}' : '.shadow,.edge{display:none}';
  return out.replace('viewBox="0 0 1024 1024"', 'viewBox="100 100 824 824"').replace('</style>', `  ${extra}\n  </style>`);
}

export function pageFor(svg, size, mode = 'grid') {
  const src = `data:image/svg+xml;base64,${Buffer.from(svgFor(svg, mode)).toString('base64')}`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:transparent}img{display:block}</style></head><body><img src="${src}" width="${size}" height="${size}" alt=""></body></html>`;
}

function sipsRender(svgFile, out, size) {
  execFileSync('sips', ['-s', 'format', 'png', '-z', String(size), String(size), svgFile, '--out', out], { stdio: 'ignore' });
  return fs.readFileSync(out);
}

function write(file, buf) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
}

// The SHA-256 of the SVG each option's PNGs were last rendered from with Chrome, so --check catches an edited SVG
// that was never rebuilt.
export const SOURCE_STAMP = 'rendered-from.sha256';
export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function build() {
  const svgs = Object.fromEntries(OPTIONS.map((o) => [o, fs.readFileSync(path.join(ICONS, o, 'icon.svg'), 'utf8')]));
  await withChrome(async (cdp) => {
    for (const option of OPTIONS) {
      const dir = path.join(ICONS, option, 'png');
      const cache = new Map();
      for (const [file, size] of pngFiles()) {
        if (!cache.has(size)) cache.set(size, await shoot(cdp, pageFor(svgs[option], size), size, size));
        write(path.join(dir, file), cache.get(size));
      }
      for (const [file, size, mode] of WAVE_FILES) {
        write(path.join(ICONS, option, 'web', file), await shoot(cdp, pageFor(svgs[option], size, mode), size, size));
      }
      write(path.join(ICONS, option, SOURCE_STAMP), `${sha256(svgs[option])}\n`);
      console.log(`rendered ${option}`);
    }
    write(SHEET, await shoot(cdp, contactSheet(), SHEET_WIDTH, sheetHeight()));
    console.log(`wrote ${path.relative(ROOT, SHEET)}`);
  });
  pack();
}

// sips ignores the SVG's media queries, so it draws the large art at every size. It makes no web tiles and no
// contact sheet and writes no source stamp, so --check keeps failing until a Chrome rebuild. Not run in CI.
function buildWithSips() {
  if (process.platform !== 'darwin') throw new Error('--sips needs macOS.');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'icon-sips-'));
  try {
    for (const option of OPTIONS) {
      for (const [file, size] of pngFiles()) {
        write(path.join(ICONS, option, 'png', file), sipsRender(path.join(ICONS, option, 'icon.svg'), path.join(tmp, 'x.png'), size));
      }
      fs.rmSync(path.join(ICONS, option, SOURCE_STAMP), { force: true });
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  pack();
  console.error('Rendered with sips: macOS PNGs and .icns only. Web tiles and the contact sheet are stale; --check will fail until a Chrome rebuild.');
}

function pack() {
  for (const option of OPTIONS) {
    write(path.join(ICONS, option, 'icon.icns'), icnsFromPngDir(path.join(ICONS, option, 'png')));
  }
  copyDefault();
  console.log(`default: ${DEFAULT_OPTION}`);
}

// assets/icons/default holds plain copies (not symlinks) of the recommended option, and the favicon set is copied
// into the wave mount, which refuses symlinks.
function copyDefault() {
  const from = path.join(ICONS, DEFAULT_OPTION);
  const to = path.join(ICONS, 'default');
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });
  write(path.join(to, 'OPTION'), `${DEFAULT_OPTION}\n`);
  for (const [file] of WAVE_FILES) write(path.join(WAVE, file), fs.readFileSync(path.join(from, 'web', file)));
}

const SHEET_WIDTH = 1680;
const SHEET_SMALL = [16, 32, 64, 128, 256];
function sheetHeight() { return 96 + OPTIONS.length * 2 * 300 + 600 + 560; }

// One dark and one light band per option at true pixel size (16-256), the 16 and 32 renders magnified with
// hard pixels, then the three 512 renders at true size, then the three 1024 renders scaled to 440 px.
function contactSheet() {
  const b64 = (file) => `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
  const png = (option, size) => b64(path.join(ICONS, option, 'png', `icon-${size}.png`));
  const tile = (option) => b64(path.join(ICONS, option, 'web', 'favicon-32.png'));
  const name = (option) => `${option}${option === DEFAULT_OPTION ? ' (default)' : ''}`;
  const fig = (src, w, caption, style = '') => `<figure><img src="${src}" width="${w}" height="${w}" style="${style}" alt=""><figcaption>${caption}</figcaption></figure>`;
  const bands = OPTIONS.flatMap((option) => ['dark', 'light'].map((tone) => `<section class="${tone}">
    <h2>${name(option)} on ${tone}</h2><div class="row">
    ${smallRow(option, fig, png)}
    ${fig(png(option, 16), 128, '16 at 8x', 'image-rendering:pixelated')}
    ${fig(png(option, 32), 128, '32 at 4x', 'image-rendering:pixelated')}
    ${fig(tile(option), 32, 'tab tile 32')}
    ${fig(tile(option), 16, 'tab tile at 16')}
    </div></section>`)).join('');
  const full = OPTIONS.map((option) => fig(png(option, 512), 512, `${name(option)}, 512`)).join('');
  const hero = OPTIONS.map((option) => fig(png(option, 1024), 440, `${name(option)}, 1024 shown at 440`)).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;background:#0b0c0f;color:#f4f1ea;font:14px/1.3 system-ui,-apple-system,"Segoe UI",sans-serif}
    header{height:96px;display:flex;align-items:center;padding:0 32px;box-sizing:border-box}
    h1{font-size:22px;margin:0;font-weight:600}
    section{height:300px;box-sizing:border-box;padding:14px 32px}
    section.dark{background:#101216}
    section.light{background:#eceae4;color:#1a1c20}
    section.full{height:600px;background:#101216;display:flex;gap:24px;align-items:center;justify-content:center}
    section.hero{height:560px;background:#16181c;display:flex;gap:16px;align-items:center;justify-content:center}
    h2{font-size:14px;font-weight:600;margin:0 0 8px}
    .row{display:flex;align-items:flex-end;gap:22px;height:250px}
    figure{margin:0;display:flex;flex-direction:column;align-items:center;gap:6px}
    figcaption{font-size:12px}
  </style></head><body><header><h1>Agent Room app icon: three options, 16 to 512 px at true size, 1024 px scaled</h1></header>${bands}<section class="full">${full}</section><section class="hero">${hero}</section></body></html>`;
}

function smallRow(option, fig, png) {
  return SHEET_SMALL.map((size) => fig(png(option, size), size, String(size))).join('');
}

function readOrNull(file) {
  try { return fs.readFileSync(file); } catch { return null; }
}

export function check() {
  const problems = [];
  const same = (a, b, label) => {
    const [x, y] = [readOrNull(a), readOrNull(b)];
    if (!x || !y || !x.equals(y)) problems.push(label);
  };
  for (const option of [...OPTIONS, 'default']) {
    const dir = path.join(ICONS, option);
    for (const [file, size] of pngFiles()) {
      const buf = readOrNull(path.join(dir, 'png', file));
      const dims = buf && pngSize(buf);
      if (!dims || dims.width !== size || dims.height !== size) problems.push(`${option}/png/${file}: expected ${size}x${size}`);
    }
    for (const [file, size] of WAVE_FILES) {
      const buf = readOrNull(path.join(dir, 'web', file));
      const dims = buf && pngSize(buf);
      if (!dims || dims.width !== size || dims.height !== size) problems.push(`${option}/web/${file}: expected ${size}x${size}`);
    }
    const icns = readOrNull(path.join(dir, 'icon.icns'));
    if (!icns) problems.push(`${option}/icon.icns missing`);
    else {
      try {
        if (!icnsFromPngDir(path.join(dir, 'png')).equals(icns)) problems.push(`${option}/icon.icns is stale: rebuild`);
      } catch (error) { problems.push(`${option}: ${error.message}`); }
    }
    const svg = readOrNull(path.join(dir, 'icon.svg'));
    const stamp = readOrNull(path.join(dir, SOURCE_STAMP))?.toString().trim();
    if (!svg || stamp !== sha256(svg)) problems.push(`${option}: PNGs were not rendered from the current icon.svg with Chrome: rebuild`);
  }
  if (readOrNull(path.join(ICONS, 'default', 'OPTION'))?.toString().trim() !== DEFAULT_OPTION) problems.push(`default/OPTION should name ${DEFAULT_OPTION}`);
  const from = path.join(ICONS, DEFAULT_OPTION);
  const rels = ['icon.svg', 'icon.icns', SOURCE_STAMP, ...pngFiles().map(([f]) => path.join('png', f)), ...WAVE_FILES.map(([f]) => path.join('web', f))];
  for (const rel of rels) same(path.join(from, rel), path.join(ICONS, 'default', rel), `default/${rel} differs from ${DEFAULT_OPTION}`);
  for (const [file] of WAVE_FILES) same(path.join(from, 'web', file), path.join(WAVE, file), `src/ui/wave/icon/${file} differs from ${DEFAULT_OPTION}`);
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const problems = check();
    for (const p of problems) console.error(p);
    console.log(problems.length ? `${problems.length} problem(s)` : 'icons ok');
    process.exitCode = problems.length ? 1 : 0;
  } else if (process.argv.includes('--sips')) {
    try { buildWithSips(); } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  } else {
    build().catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
