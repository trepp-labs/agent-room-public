// Screenshots and measurements for the wave help corner, with headless Chrome over DevTools. No new dependency.
// node scripts/help-shots.mjs --out docs/screenshots/w1-help [--probe] [--only name,name] [--before]
// --before captures the closed scenes as before-<scene>.png without waiting for Help (run it on a base without the lane).
// Starts the room on 127.0.0.1 with a temp DATA_DIR on a free port, pins the Pacific clock, and stops the room
// and Chrome by exact PID. Chrome always gets --use-mock-keychain and --password-store=basic (no keychain prompt).
// Writes <scene>-<width>[-<hour>].png plus measurements.json (placement, overlap with #composer/#send,
// sideways scroll, and text contrast measured on painted pixels).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Tab, freePort } from './shots.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CHROME_FLAGS = ['--use-mock-keychain', '--password-store=basic'];
const SIZES = (process.env.HELP_SHOTS_SIZES ?? "1280x900,390x844").split(",").map((s) => { const [width, height] = s.split("x").map(Number); return { width, height }; });
const HOURS = { '0900': 9, '1400': 14, '1730': 17.5, '2200': 22 };

// Each scene: a route, a readiness check, and a setup script that runs in the page before the capture.
export const SCENES = {
  'place-closed': { route: '/?entry=room#/', hours: true },
  'place-help': { route: '/?entry=room#/', open: 'help', hours: true },
  'place-map': { route: '/?entry=room#/', open: 'map' },
  'place-tour-1': { route: '/?entry=room#/', open: 'tour', step: 0, hours: true },
  'place-tour-2': { route: '/?entry=room#/', open: 'tour', step: 1 },
  'place-tour-3': { route: '/?entry=room#/', open: 'tour', step: 2 },
  'work-closed': { route: '/#/threads/shots', hours: true },
  'work-help': { route: '/#/threads/shots', open: 'help', hours: true },
};

export function parseArgs(argv) {
  const opts = { out: 'docs/screenshots/w1-help', probe: false, only: null, before: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`); return argv[++i]; };
    if (flag === '--out') opts.out = next();
    else if (flag === '--probe') opts.probe = true;
    else if (flag === '--before') opts.before = true;
    else if (flag === '--only') {
      opts.only = next().split(',').map((s) => s.trim()).filter(Boolean);
      for (const name of opts.only) if (!SCENES[name]) throw new Error(`unknown scene ${name}`);
    } else throw new Error(`unknown flag ${flag}`);
  }
  return opts;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function seed(dir) {
  const at = '2026-12-04T17:00:00.000Z';
  const messages = [
    { id: 's1', role: 'user', at, text: 'Can you open up the conversation view?' },
    { id: 's2', role: 'agent', agent: 'claude', at, text: 'Yes. More room between messages, a readable measure, and a quiet header.' },
  ];
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ id: 'shots', agent: 'claude', project: { kind: 'new', name: 'Shots' }, createdAt: at, messages }]));
}

// Pin the page clock to a Pacific hour (December, UTC-8) and the random seed, before any app script runs.
function preload(hour) {
  const target = Date.UTC(2026, 11, 4, Math.floor(hour) + 8, Math.round((hour % 1) * 60));
  return `(() => {
    const Real = Date; const shift = ${target} - Real.now();
    class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
    globalThis.Date = Pinned;
    let s = 0.5; Math.random = () => (s = (s * 9301 + 49297) % 233280 / 233280);
  })();`;
}

// Minimal PNG reader (8-bit RGB or RGBA, non-interlaced), enough for Chrome's screenshots.
export function decodePng(buf) {
  let pos = 8;
  let width = 0, height = 0, type = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const kind = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (kind === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4); type = data[9];
      if (data[8] !== 8 || data[12] !== 0 || (type !== 2 && type !== 6)) throw new Error('unsupported PNG');
    } else if (kind === 'IDAT') idat.push(data);
    else if (kind === 'IEND') break;
    pos += 12 + len;
  }
  const bpp = type === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0;
      const b = y ? out[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y ? out[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[y * stride + x] = v & 255;
    }
  }
  return { width, height, pixel: (x, y) => { const i = y * stride + x * bpp; return [out[i], out[i + 1], out[i + 2]]; } };
}

const channel = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
const luminance = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// Text inside the help UI, measured per text node: each line box of the text itself, so a neighbouring chip's
// border (a <kbd> in the same line) is never sampled as the background.
const TEXT_PROBE = `(() => {
  // The corner button counts only where it is painted on top (on phones the open dialog's sheet covers it).
  const onTop = (el) => { const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && el.contains(hit); };
  const roots = [...document.querySelectorAll('.wave-help-btn, dialog.wave-help-panel[open], dialog.wave-tour[open]')]
    .filter((el) => !el.matches('.wave-help-btn') || onTop(el));
  const out = [];
  for (const root of roots) {
    for (const el of [root, ...root.querySelectorAll('*')]) {
      // Painted text counts whether or not it is exposed to assistive technology (the map diagram is aria-hidden).
      const nodes = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
      if (!nodes.length) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || +cs.opacity === 0) continue;
      // Clip to the visible inside of the scrolling panel (inside its border, below its sticky header),
      // so rows scrolled out of view and the panel's own edge are not sampled.
      const panel = el.closest('.wave-help-panel');
      let clipTop = 0;
      let clipBottom = innerHeight;
      if (panel) {
        const p = panel.getBoundingClientRect();
        clipTop = p.top + panel.clientTop;
        clipBottom = clipTop + panel.clientHeight;
        if (!el.closest('.wave-help-head')) clipTop = Math.max(clipTop, panel.querySelector('.wave-help-head').getBoundingClientRect().bottom);
      }
      const m = cs.color.match(/[\\d.]+/g).map(Number);
      for (const node of nodes) {
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const raw of range.getClientRects()) {
          const top = Math.max(raw.top, clipTop, 0);
          const bottom = Math.min(raw.bottom, clipBottom, innerHeight);
          if (raw.width < 2 || bottom - top < 6) continue;
          out.push({ text: node.textContent.trim().slice(0, 40), color: m.slice(0, 3), alpha: m[3] ?? 1,
            size: parseFloat(cs.fontSize), weight: +cs.fontWeight,
            box: { x: raw.left, y: top, w: raw.width, h: bottom - top } });
        }
      }
    }
  }
  return out;
})()`;

const LAYOUT_PROBE = `(() => {
  const rect = (sel) => { const el = document.querySelector(sel); if (!el || el.closest('[hidden]')) return null;
    const r = el.getBoundingClientRect(); return r.width && r.height ? { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } : null; };
  const hit = (a, b) => !!a && !!b && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const button = rect('.wave-help-btn');
  const composer = rect('#composer'); const send = rect('#send');
  // Words of the page (outside Help) whose painted glyph boxes the button sits on.
  const coversText = [];
  const btn = document.querySelector('.wave-help-btn');
  if (button && btn && getComputedStyle(btn).visibility !== 'hidden') {
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.textContent.trim()
      && !n.parentElement.closest('.wave-help-btn, .wave-help-panel, .wave-tour, [hidden], script, style') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) });
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const cs = getComputedStyle(n.parentElement);
      if (cs.visibility === 'hidden' || +cs.opacity === 0 || cs.color === 'rgba(0, 0, 0, 0)') continue;
      const range = document.createRange(); range.selectNodeContents(n);
      for (const r of range.getClientRects()) {
        const box = { x: r.left, y: r.top, w: r.width, h: r.height };
        if (box.w > 1 && box.h > 1 && hit(button, box) && document.elementFromPoint(button.x + button.w / 2, button.y + button.h / 2)?.closest('.wave-help-btn')) {
          coversText.push(n.textContent.trim().slice(0, 30)); break;
        }
      }
    }
  }
  return { mode: document.documentElement.dataset.roomMode, placement: document.querySelector('.wave-help-btn')?.dataset.placement ?? null,
    button, composer, send, header: rect('.room-header'), coversText,
    overlapsComposer: hit(button, composer), overlapsSend: hit(button, send),
    sideways: document.documentElement.scrollWidth > innerWidth, scrollWidth: document.documentElement.scrollWidth, innerWidth,
    // When the page is wider than the window: what sticks out, and whether it is Help's.
    wideBy: document.documentElement.scrollWidth > innerWidth ? [...document.querySelectorAll('body *')]
      .filter((el) => el.getBoundingClientRect().right > innerWidth + 1 && !el.parentElement.closest('[hidden]'))
      .filter((el, i, all) => !all.some((o) => o !== el && o.contains(el)))
      .slice(0, 5).map((el) => ({ el: el.tagName + (el.id ? '#' + el.id : '') + '.' + String(el.className?.baseVal ?? el.className).split(' ')[0],
        right: Math.round(el.getBoundingClientRect().right), help: !!el.closest('.wave-help-btn, .wave-help-panel, .wave-tour, .wave-help-ring') })) : [] };
})()`;

async function paintedContrast(tab) {
  const items = await tab.eval(TEXT_PROBE);
  if (!items.length) return [];
  // Hide the text, capture, and sample the painted background under each element.
  await tab.eval(`(() => { const s = document.createElement('style'); s.id = 'help-shots-hide';
    s.textContent = '.wave-help-btn *, .wave-help-btn, .wave-help-panel *, .wave-tour * { color: transparent !important; text-shadow: none !important; }';
    document.head.append(s); })()`);
  await sleep(80);
  const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
  await tab.eval(`document.getElementById('help-shots-hide')?.remove()`);
  const png = decodePng(Buffer.from(shot.data, 'base64'));
  return items.map((item) => {
    const { x, y, w, h } = item.box;
    const pts = [[0.5, 0.5], [0.15, 0.5], [0.85, 0.5], [0.5, 0.2], [0.5, 0.8]]
      .map(([fx, fy]) => png.pixel(Math.min(png.width - 1, Math.max(0, Math.round(x + w * fx))), Math.min(png.height - 1, Math.max(0, Math.round(y + h * fy)))));
    // The text color composited over the painted background, against the worst sampled background.
    const ratios = pts.map((bg) => contrast(item.color.map((c, i) => c * item.alpha + bg[i] * (1 - item.alpha)), bg));
    return { text: item.text, size: item.size, weight: item.weight, color: item.color, ratio: Math.round(Math.min(...ratios) * 100) / 100 };
  });
}

// Merge each scene into the measurements file as it lands, so a partial run keeps what it measured.
function save(opts, key, value) {
  const file = path.join(opts.out, opts.before ? 'measurements-before.json' : 'measurements.json');
  let all = {};
  try { all = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first scene */ }
  all[key] = value;
  const sorted = Object.fromEntries(Object.entries(all).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(file, `${JSON.stringify(sorted, null, 2)}\n`);
}

async function prepare(tab, scene, opts = {}) {
  if (opts.before) {
    await waitFor(() => tab.eval(`document.readyState === 'complete'`), 15000, 'room');
    await sleep(1500);
    return;
  }
  await waitFor(() => tab.eval(`!!document.querySelector('.wave-help-btn')`), 15000, 'help button');
  // A thread route paints Home first and the thread once its data arrives: wait for the route's own view.
  if (scene.route.includes('#/threads/')) {
    await waitFor(() => tab.eval(`document.querySelector('#view-thread')?.hidden === false && document.documentElement.dataset.roomMode === 'work'`), 15000, 'thread view');
  }
  // Then let the button settle: the same placement on two reads 300 ms apart.
  let last = '';
  await waitFor(async () => {
    const now = await tab.eval(`(() => { const b = document.querySelector('.wave-help-btn'); return [b.dataset.placement, b.style.left, b.style.top].join(); })()`);
    const settled = now === last;
    last = now;
    if (!settled) await sleep(300);
    return settled;
  }, 15000, 'a settled help button');
  if (scene.open === 'help' || scene.open === 'map') {
    await tab.eval(`document.querySelector('.wave-help-btn').click()`);
    await waitFor(() => tab.eval(`!!document.querySelector('dialog.wave-help-panel[open] .wave-help-move-title, dialog.wave-help-panel[open] .wave-help-quiet')`), 8000, 'help panel');
    if (scene.open === 'map') await tab.eval(`document.querySelector('.wave-help-map')?.scrollIntoView({ block: 'start' })`);
  } else if (scene.open === 'tour') {
    await tab.eval(`window.__agentRoomWave.bus.emit('tour:start')`);
    await waitFor(() => tab.eval(`!!document.querySelector('dialog.wave-tour[open]')`), 5000, 'tour');
    for (let i = 0; i < scene.step; i++) await tab.eval(`document.querySelector('.wave-tour [data-tour="next"]').click()`);
    const want = `Step ${scene.step + 1} of 3`;
    await waitFor(() => tab.eval(`document.querySelector('dialog.wave-tour[open] .wave-tour-step')?.textContent === ${JSON.stringify(want)}`), 5000, want);
  }
  await sleep(500);
}

export async function run(opts, chrome = process.env.CHROME || 'google-chrome') {
  let data, profile, room, browser;
  const measurements = {};
  try {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'help-shots-'));
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'help-chrome-'));
    seed(data);
    fs.mkdirSync(opts.out, { recursive: true });
    const port = await freePort();
    room = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), DATA_DIR: data }, stdio: 'ignore' });
    browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', ...CHROME_FLAGS,
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    console.error(`room pid ${room.pid}, chrome pid ${browser.pid}`);
    const base = `http://127.0.0.1:${port}`;
    await waitFor(() => fetch(base + '/').then((r) => r.ok), 15000, 'Agent Room');
    const devtools = await waitFor(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15000, 'Chrome');
    const target = await waitFor(() => fetch(`http://127.0.0.1:${devtools}/json/list`).then((r) => r.json()).then((t) => t.find((x) => x.type === 'page')), 15000, 'a tab');
    const tab = new Tab(target.webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.enable');
    await tab.send('Runtime.enable');
    tab.ws.addEventListener('message', ({ data: raw }) => {
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.consoleAPICalled' && ['warning', 'error'].includes(msg.params.type)) {
        console.error(`page ${msg.params.type}:`, msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300));
      }
      if (msg.method === 'Runtime.exceptionThrown') console.error('page exception:', msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    });
    const names = opts.only ?? Object.keys(SCENES).filter((name) => !opts.before || !SCENES[name].open);
    for (const { width, height } of SIZES) {
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
      // Let the metrics switch settle on a blank page, so it cannot interrupt the room's module imports.
      await tab.send('Page.navigate', { url: 'about:blank' });
      await sleep(500);
      for (const name of names) {
        const scene = SCENES[name];
        const hours = scene.hours && !opts.probe ? Object.keys(HOURS) : ['1400'];
        for (const hour of hours) {
          const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(HOURS[hour]) });
          // Same-origin JSON page first, so each scene starts with clean room storage (tour not yet offered).
          await tab.send('Page.navigate', { url: `${base}/api/wave/manifest` });
          await waitFor(() => tab.eval(`document.readyState === 'complete'`), 5000, 'manifest');
          await tab.eval(`(() => { try { localStorage.clear(); sessionStorage.clear(); } catch {} return true; })()`);
          await tab.send('Page.navigate', { url: base + scene.route });
          try {
            // A device-metrics switch can interrupt the first load; reload once before giving up.
            await prepare(tab, scene, opts).catch(async () => {
              await tab.send('Page.navigate', { url: base + scene.route });
              await prepare(tab, scene, opts);
            });
            const key = `${opts.before ? 'before-' : ''}${name}-${width}${scene.hours ? `-${hour}` : ''}`;
            const layout = await tab.eval(LAYOUT_PROBE);
            const text = await paintedContrast(tab);
            // An expected surface with no painted text means the capture missed it: fail instead of passing.
            if (!opts.before && !text.length) throw new Error(`${key}: no help text was painted`);
            if (!opts.before && scene.open && !text.some((t) => t.size >= 15)) {
              const miss = await tab.send('Page.captureScreenshot', { format: 'png' });
              fs.writeFileSync(path.join(opts.out, `FAILED-${key}.png`), Buffer.from(miss.data, 'base64'));
              throw new Error(`${key}: the ${scene.open} surface was not captured (see FAILED-${key}.png)`);
            }
            measurements[key] = { layout, minContrast: text.length ? Math.min(...text.map((t) => t.ratio)) : null, text };
            // Every hour is measured; images are kept at 14:00, plus every hour for the closed place view
            // (the only one where house light paints around the button).
            if (!opts.probe && (!scene.hours || hour === '1400' || name === 'place-closed')) {
              const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
              fs.writeFileSync(path.join(opts.out, `${key}.png`), Buffer.from(shot.data, 'base64'));
            }
            for (const t of text) if (t.ratio < 4.5) console.log(`  low contrast ${t.ratio}: "${t.text}" color ${t.color}`);
            if (!opts.probe) save(opts, key, measurements[key]);
            console.log(`${key}: placement=${layout.placement} mode=${layout.mode} overlapsSend=${layout.overlapsSend} overlapsComposer=${layout.overlapsComposer} sideways=${layout.sideways} coversText=${JSON.stringify(layout.coversText ?? [])} minContrast=${measurements[key].minContrast}`);
          } finally {
            await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
          }
        }
      }
    }
    tab.ws.close();
    return measurements;
  } finally {
    for (const child of [room, browser]) {
      if (child?.pid && child.exitCode == null) { try { process.kill(child.pid); } catch { /* already gone */ } }
    }
    await sleep(300);
    for (const dir of [data, profile]) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep cleaning */ } }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(parseArgs(process.argv.slice(2))).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
