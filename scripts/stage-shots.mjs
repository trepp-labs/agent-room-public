// Screenshots and live checks for the wave stage (the living study) with headless Chrome.
// No new dependency: Chrome over the DevTools socket (Tab from scripts/shots.mjs).
// node scripts/stage-shots.mjs [--out docs/screenshots/w1-stage] [--quick] [--no-shots] [--sizes 1280x680,390x844] [--before]
// SHOTS_PATIENCE=<n> multiplies every wait (a loaded machine). SHOTS_FONT=<family> sets --ar-font-ui.
// Starts the room on 127.0.0.1 with a temp DATA_DIR on a free port, feeds seeded scene
// snapshots through the wave bus, and stops the room and Chrome by their exact PIDs.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { SEND_TIMEOUT_MS, Tab, freePort } from './shots.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
export const VIEWPORTS = [[1280, 900], [1440, 900], [1600, 1000], [1280, 680], [1366, 657], [1280, 600], [390, 844], [360, 740]];
export const HOURS = { '0900': 9, '1400': 14, '1730': 17.5, '2200': 22 };
export const STATES = ['nodata', 'working', 'groups', 'discussing'];

// Seeded snapshots in the scene contract's shape (docs/room-scene.md). Built in the page so
// timestamps follow the pinned clock.
export const FIXTURES = `(() => {
  const now = Date.now();
  const ago = (m) => new Date(now - m * 60000).toISOString();
  const ev = (text, m) => [{ source: 'board', text, at: ago(m), href: null }];
  const seat = (id, activity, evidence = [], group = null) => ({ id, name: undefined, color: null, activity, group, discussing: null, evidence, freshness: {}, actions: [], lastRun: null });
  const base = (seats, discussions = [], groups = []) => ({ seq: 1, generatedAt: new Date(now).toISOString(), seats, groups, discussions,
    nextMoves: [{ id: 'quiet', title: 'Nothing waiting', why: 'No open asks', target: { region: 'entrance', action: 'none' }, source: 'room' }],
    sources: { board: { state: 'ok', ageMs: 0 } } });
  const pr = { key: 'pr:trepp-labs/agent-room#240', kind: 'pr', label: 'agent-room #240' };
  const task = { key: 'task:ship-check', kind: 'task', label: 'Ship check' };
  return {
    working: base([
      seat('claude', 'working', ev('Reading the morning brief', 6)),
      seat('architect', 'working', ev('Sketching the stage layout plan', 11)),
      seat('scout', 'idle'),
      seat('grok', 'working', ev('Reviewing PR #229', 4)),
      seat('gpt', 'working', ev('Drafting the steer note for Scout', 2)),
      seat('steward', 'waiting', ev('Waiting on Warren: merge-gate ask', 18)),
      seat('eggbot', 'unknown'),
    ]),
    groups: base([
      seat('claude', 'idle'),
      seat('architect', 'working', ev('Pairing on PR #240 layout', 3), pr),
      seat('scout', 'working', ev('Watching the Board for stalled pulls', 7)),
      seat('grok', 'working', ev('Reviewing PR #240', 1), pr),
      seat('gpt', 'working', ev('Testing PR #240 on a phone', 5), pr),
      seat('steward', 'working', ev('Ship check: proof for #231', 9), task),
      seat('eggbot', 'working', ev('Ship check: flow trace', 9), task),
    ], [], [{ ...pr, seats: ['architect', 'grok', 'gpt'] }, { ...task, seats: ['steward', 'eggbot'] }]),
    discussing: base([
      seat('claude', 'discussing', ev('Posted in the build thread', 1)),
      seat('architect', 'working', ev('Sketching the stage layout plan', 12)),
      seat('scout', 'discussing', ev('Posted in the build thread', 2)),
      seat('grok', 'working', ev('Reviewing PR #240', 3), pr),
      seat('gpt', 'working', ev('Testing PR #240 on a phone', 6), pr),
      seat('steward', 'blocked', ev('Blocked: proof missing for #231', 25)),
      seat('eggbot', 'discussing', ev('Posted in the build thread', 1)),
    ], [{ threadId: 'room-build', seats: ['scout', 'claude', 'eggbot'] }], [{ ...pr, seats: ['grok', 'gpt'] }]),
  };
})()`;

// Feed one seeded snapshot. From then on the page shows fixtures only: the scene lane's own 15 s
// poll (an empty room in the temp DATA_DIR) would otherwise replace the fixture before a slow capture.
export function feedScript(state) {
  return `(() => { const bus = window.__agentRoomWave.bus;
    if (!bus.__fixtureOnly) { const emit = bus.emit; bus.__fixtureOnly = true;
      bus.emit = (type, detail) => (type === 'scene:update' && !detail?.fixture ? undefined : emit.call(bus, type, detail)); }
    const f = ${FIXTURES}; bus.emit('scene:update', { snapshot: f[${JSON.stringify(state)}], seq: Date.now(), fixture: true }); return true; })()`;
}

// Pin the page clock to a Pacific hour (December, UTC-8) and count animation frames requested.
export function preload(hour) {
  const target = Date.UTC(2026, 11, 5, Math.floor(hour) + 8, Math.round((hour % 1) * 60));
  return `(() => {
    const Real = Date; const shift = ${target} - Real.now();
    class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
    globalThis.Date = Pinned;
    const raf = window.requestAnimationFrame.bind(window);
    window.__rafCalls = 0;
    window.__rawRaf = raf;
    window.requestAnimationFrame = (fn) => { window.__rafCalls += 1; return raf(fn); };
  })();`;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// A busy machine (many lanes at once) can need longer waits: SHOTS_PATIENCE=4 waits four times as long.
const PATIENCE = Math.max(1, Number(process.env.SHOTS_PATIENCE) || 1);

async function waitFor(check, ms, what) {
  const end = Date.now() + ms * PATIENCE;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function stop(child) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  const ended = new Promise((resolve) => { child.once('exit', resolve); });
  try { process.kill(child.pid); } catch { /* already gone */ }
  if (await Promise.race([ended.then(() => true), sleep(2500).then(() => false)])) return;
  try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
  await Promise.race([ended, sleep(1000)]);
}

// Minimal PNG reader (8-bit RGB/RGBA, non-interlaced) for painted-pixel contrast.
export function readPng(buffer) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 4;
  const data = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      channels = body[9] === 6 ? 4 : 3;
      if (body[8] !== 8 || body[12] !== 0) throw new Error('unsupported PNG');
    } else if (type === 'IDAT') data.push(body);
    offset += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? out[y * stride + x - channels] : 0;
      const up = y ? out[(y - 1) * stride + x] : 0;
      const corner = y && x >= channels ? out[(y - 1) * stride + x - channels] : 0;
      let value = row[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - corner);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      }
      out[y * stride + x] = value & 255;
    }
  }
  return { width, height, channels, pixels: out };
}

const channel = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
const luminance = (r, g, b) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);

// Text against its painted ground: brightest 3% of the box versus the median.
export function paintedContrast(png, box) {
  const values = [];
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(png.width, Math.ceil(box.x + box.width));
  const y1 = Math.min(png.height, Math.ceil(box.y + box.height));
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * png.width + x) * png.channels;
      values.push(luminance(png.pixels[i], png.pixels[i + 1], png.pixels[i + 2]));
    }
  }
  if (values.length < 20) return null;
  values.sort((a, b) => a - b);
  const ground = values[Math.floor(values.length / 2)];
  const ink = values[Math.floor(values.length * 0.97)];
  return Math.round(((Math.max(ink, ground) + 0.05) / (Math.min(ink, ground) + 0.05)) * 100) / 100;
}

// True once no figure is walking and no stage transition (a walk, a plate sliding) is still running.
export const SETTLED = `!document.querySelector('.ws-fig.is-walking') && document.getAnimations()
  .every((a) => !(a.transitionProperty && a.effect?.target?.closest?.('.ws')) || a.playState !== 'running')`;

export const MEASURE = `(() => {
  const vw = innerWidth; const vh = innerHeight;
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
  const names = [...document.querySelectorAll('.ws-seat .ws-name')].map((el) => ({ text: el.textContent, box: box(el),
    clipped: el.scrollWidth > el.clientWidth + 1 }));
  const seen = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const plateEls = [...document.querySelectorAll('.ws-seat')].filter(seen);
  const plates = plateEls.map((el) => ['plate:' + el.dataset.seat, box(el)]);
  // A door is its prop art and its label together: both paint over the room.
  const doors = [...document.querySelectorAll('.ws-door')].filter(seen).map((el) => ['door:' + el.dataset.area, box(el)]);
  const fixed = [['chrome:enter', document.getElementById('tableau-enter')], ['chrome:title', document.querySelector('.tableau-copy')],
    ['chrome:dock', document.querySelector('.ws-areas')]].filter(([, el]) => el && seen(el)).map(([k, el]) => [k, box(el)]);
  const hit = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  // Each figure's whole painted art in screen space: the still art's geometry box as Chrome draws
  // it, widened by half the widest limb stroke (geometry boxes leave strokes out).
  const figs = vw <= 720 ? [] : [...document.querySelectorAll('.ws-fig')].filter(seen).map((fig) => {
    // The art's own drawing: the first <use> when the figure is lit (light overlays are masked to it).
    const scaled = fig.querySelector(fig.classList.contains('is-walking') ? '.ws-walk svg > g' : '.ws-pose svg > g');
    const group = scaled.querySelector(':scope > use') ?? scaled;
    const r = group.getBoundingClientRect();
    const k = r.height / Math.max(1, group.getBBox().height); // screen px per local unit
    const pad = 9.5 * k;
    return ['figure:' + fig.dataset.seat, { x: r.x - pad, y: r.y - pad, width: r.width + 2 * pad, height: r.height + pad }];
  });
  // Leader lines in screen space, through the plates layer's own transform.
  const layer = document.querySelector('.ws-plates').getBoundingClientRect();
  const per = layer.width / 1600;
  const leaders = vw <= 720 ? [] : [...document.querySelectorAll('.ws-leaders line')].map((line) => {
    const at = (n) => Number(line.getAttribute(n));
    // Older heads drew leaders without data-seat: match the plate by its seat colour.
    const seat = line.dataset.seat ?? plateEls.find((el) => getComputedStyle(el).getPropertyValue('--seat').trim() === line.getAttribute('stroke'))?.dataset.seat;
    return { seat, a: [layer.x + at('x1') * per, layer.y + at('y1') * per], b: [layer.x + at('x2') * per, layer.y + at('y2') * per] };
  });
  // Liang-Barsky: does segment a-b pass through rectangle r (more than touching it)?
  const crosses = (a, b, r) => {
    let t0 = 0; let t1 = 1; const dx = b[0] - a[0]; const dy = b[1] - a[1];
    for (const [p, q] of [[-dx, a[0] - r.x], [dx, r.x + r.width - a[0]], [-dy, a[1] - r.y], [dy, r.y + r.height - a[1]]]) {
      if (p === 0) { if (q < 0) return false; continue; }
      const t = q / p;
      if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; }
    }
    return t1 - t0 > 1e-6;
  };
  // Labels (plates, doors) against each other, the chrome and every figure; leaders against every label.
  const all = [...plates, ...doors, ...fixed, ...figs];
  const kind = (name) => name.split(':')[0];
  const overlaps = [];
  for (let i = 0; i < all.length; i += 1) for (let j = i + 1; j < all.length; j += 1) {
    const kinds = [kind(all[i][0]), kind(all[j][0])];
    if (kinds.every((k) => k === 'chrome' || k === 'figure')) continue;
    if (hit(all[i][1], all[j][1])) overlaps.push(all[i][0] + '/' + all[j][0]);
  }
  for (const line of leaders) {
    for (const [name, r] of [...plates, ...doors, ...fixed]) {
      if (name === 'plate:' + line.seat) continue;
      if (crosses(line.a, line.b, r)) overlaps.push('leader:' + line.seat + '/' + name);
    }
  }
  // Leaders that run across a body (their own above the feet included): a failure.
  const across = [];
  for (const line of leaders) {
    for (const [name, r] of figs) {
      const own = name === 'figure:' + line.seat;
      const body = own ? { ...r, height: Math.max(0, r.height - 16 * per) } : r;
      if (crosses(line.a, line.b, body)) across.push('leader:' + line.seat + '/' + name);
    }
  }
  const phone = vw <= 720;
  const outside = names.filter((n) => n.box.x < 0 || n.box.x + n.box.width > vw || (!phone && (n.box.y < 0 || n.box.y + n.box.height > vh)));
  // Sideways overflow the viewer can see: anything in the entrance past the right edge, except
  // the room art (clipped by design). The app under the closed entrance has its own overflow at
  // 1600x900 (1607-1623 px without the stage); it is hidden and cannot scroll while this is open.
  const wide = [...document.querySelectorAll('#tableau *')]
    .filter((el) => el.getBoundingClientRect().right > vw + 1 && !el.closest('.ws-world, .ws-leaders, .ws-area-list') && !el.matches('.ws-doors, .ws-plates'))
    .slice(0, 6).map((el) => (el.id || String(el.className?.baseVal ?? el.className) || el.tagName) + ':' + Math.round(el.getBoundingClientRect().right));
  return {
    title: document.getElementById('tableau-title')?.textContent,
    detail: document.getElementById('ws-detail')?.textContent,
    scrollWidth: document.documentElement.scrollWidth,
    wide,
    hscroll: wide.length > 0,
    names: names.length, clipped: names.filter((n) => n.clipped).map((n) => n.text),
    outside: outside.map((n) => n.text), overlaps, across,
    svgText: document.querySelectorAll('.ws svg text').length,
    nameBoxes: names.map((n) => n.box),
    // Evidence lines under the names, where shown: the dock fade must never cover them.
    evBoxes: [...document.querySelectorAll('.ws-seat .ws-ev')].filter((el) => el.textContent.trim() && seen(el)).map(box),
    title_box: box(document.getElementById('tableau-title')),
  };
})()`;

export async function run({ out, quick, shots, sizes = null, before = false }) {
  let data;
  let profile;
  let room;
  let browser;
  const report = { shots: [], checks: {} };
  try {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-shots-'));
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-chrome-'));
    if (shots) fs.mkdirSync(out, { recursive: true });
    const port = await freePort();
    room = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), DATA_DIR: data }, stdio: 'ignore' });
    browser = spawn(CHROME, ['--headless=new', '--no-sandbox', '--hide-scrollbars', '--use-mock-keychain', '--password-store=basic',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    console.error(`room pid ${room.pid}, chrome pid ${browser.pid}`);
    const base = `http://127.0.0.1:${port}`;
    await waitFor(() => fetch(`${base}/`).then((r) => r.ok), 15000, 'Agent Room');
    const devtools = await waitFor(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15000, 'Chrome');
    const target = await waitFor(() => fetch(`http://127.0.0.1:${devtools}/json/list`).then((r) => r.json()).then((t) => t.find((x) => x.type === 'page')), 15000, 'a tab');
    const tab = new Tab(target.webSocketDebuggerUrl, SEND_TIMEOUT_MS * PATIENCE);
    await tab.open();
    // Console errors and uncaught exceptions; those whose stack runs through the stage fail the run.
    const errors = [];
    {
      const prior = tab.ws.onmessage;
      tab.ws.onmessage = (message) => {
        const msg = JSON.parse(message.data);
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params.exceptionDetails;
          errors.push({ text: d.exception?.description ?? d.text, urls: [d.url, ...(d.stackTrace?.callFrames ?? []).map((f) => f.url)] });
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
          errors.push({ text: msg.params.args.map((a) => a.value ?? a.description).join(' '), urls: (msg.params.stackTrace?.callFrames ?? []).map((f) => f.url) });
        }
        prior(message);
      };
    }
    await tab.send('Runtime.enable');
    await tab.send('Page.enable');
    await tab.send('Performance.enable');

    const open = async (width, height, hour, reduced = false) => {
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 720 });
      await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }] });
      // SHOTS_FONT stands in for the room's UI font where it is not installed (OpenMono Kinky is a
      // local() font): a wide monospace such as "DejaVu Sans Mono" checks that everything still fits.
      // Set as soon as <html> exists (it does not yet when this runs), before any style or script.
      const font = process.env.SHOTS_FONT ? `(() => { const set = () => document.documentElement?.style.setProperty('--ar-font-ui', ${JSON.stringify(JSON.stringify(process.env.SHOTS_FONT) + ', monospace')});
        if (!set()) new MutationObserver((m, o) => { if (document.documentElement) { set(); o.disconnect(); } }).observe(document, { childList: true }); })();` : '';
      const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `${preload(hour)};${font}` });
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: `${base}/#/` });
      await waitFor(() => tab.eval("document.documentElement.classList.contains('tableau-open') && document.querySelectorAll('.ws-seat').length >= 7"), 15000, 'the stage');
      await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      // Stand-in for the crossing lane (not on main yet): commit each requested route, as Crossing does.
      await tab.eval(`(() => { window.__agentRoomWave.bus.on('room:navigate', (d) => {
        if (d?.via && typeof d.to === 'string' && d.to.startsWith('#/') && !d.handled) { d.handled = true; location.hash = d.to; } });
        return true; })()`);
    };
    const feed = (state) => tab.eval(feedScript(state));

    const viewports = sizes ?? (quick ? [[1280, 900], [390, 844]] : VIEWPORTS);
    const hours = quick ? { 1400: 14, 2200: 22 } : HOURS;
    if (before) {
      // The old entrance: take the stage layer and its additions back out of the page.
      for (const [width, height] of sizes ?? [[1280, 900], [390, 844]]) {
        for (const [label, hour] of Object.entries(hours)) {
          await open(width, height, hour);
          await tab.eval(`(() => { document.querySelectorAll('.ws, .ws-detail, .ws-enter-label, .ws-enter-arrow').forEach((n) => n.remove());
            document.documentElement.classList.remove('ws-on'); document.getElementById('tableau-title').textContent = 'The room is sitting.'; })()`);
          await sleep(300);
          report.checks[`beforeScrollWidth-${width}x${height}-${label}`] = await tab.eval('new Promise((r) => setTimeout(() => r(document.documentElement.scrollWidth), 5000))');
          const shot = await tab.send('Page.captureScreenshot', { format: 'jpeg', quality: 78 });
          fs.writeFileSync(path.join(out, `before-${width}x${height}-${label}.jpg`), Buffer.from(shot.data, 'base64'));
          report.shots.push(`before-${width}x${height}-${label}.jpg`);
        }
      }
      tab.ws.close();
      return report;
    }
    const contrast = [];
    const problems = [];
    const across = [];
    for (const [width, height] of viewports) {
      for (const [label, hour] of Object.entries(hours)) {
        await open(width, height, hour);
        for (const state of STATES) {
          if (state !== 'nodata') await feed(state);
          await sleep((state === 'nodata' ? 400 : 1300) * PATIENCE);
          // A busy machine can run a walk's transition past its timer: measure only once it has ended.
          await waitFor(() => tab.eval(SETTLED), 5000, 'walks to end').catch(() => {});
          const measure = await tab.eval(MEASURE);
          const name = `${width}x${height}-${label}-${state}`;
          if (measure.hscroll || measure.clipped.length || measure.outside.length || measure.svgText) {
            problems.push({ name, hscroll: measure.hscroll, scrollWidth: measure.scrollWidth, wide: measure.wide, clipped: measure.clipped, outside: measure.outside, svgText: measure.svgText });
          }
          if (measure.overlaps.length) problems.push({ name, overlaps: measure.overlaps });
          // A leader across any body (its own above the feet included) fails like any overlap.
          if (measure.across?.length) { across.push({ name, across: measure.across }); problems.push({ name, leadersAcross: measure.across }); }
          // Painted contrast where it is tightest: 1280x900, the short 1366x657 (dock fade nearest the
          // plates) and the phone. Names, evidence lines and the title.
          if ((width === 1280 && height === 900) || (width === 1366 && height === 657) || width === 390) {
            const png = readPng(Buffer.from((await tab.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
            const ratios = measure.nameBoxes.map((b) => paintedContrast(png, b)).filter((v) => v != null);
            const titleRatio = paintedContrast(png, measure.title_box);
            const ev = measure.evBoxes.map((b) => paintedContrast(png, b)).filter((v) => v != null);
            contrast.push({ name, minName: Math.min(...ratios), minEvidence: ev.length ? Math.min(...ev) : null, title: titleRatio });
          }
          if (shots) {
            const shot = await tab.send('Page.captureScreenshot', { format: 'jpeg', quality: 78 });
            fs.writeFileSync(path.join(out, `${name}.jpg`), Buffer.from(shot.data, 'base64'));
            report.shots.push(`${name}.jpg`);
          }
        }
      }
    }
    report.checks.contrast = contrast;
    report.checks.problems = problems;
    report.checks.leadersAcrossFigures = across; // also listed in problems: a failure
    report.checks.stageErrors = errors.filter((e) => e.urls.some((u) => String(u).includes('/ui/wave/stage/'))).map((e) => e.text);
    report.checks.otherConsoleErrors = [...new Set(errors.filter((e) => !e.urls.some((u) => String(u).includes('/ui/wave/stage/'))).map((e) => String(e.text).slice(0, 160)))];

    // Reduced motion: the still version at two sizes.
    for (const [width, height] of [[1280, 900], [390, 844]]) {
      await open(width, height, 14, true);
      await feed('discussing');
      await sleep(300);
      const running = await tab.eval("document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.target?.closest?.('.ws')).map((a) => (a.effect?.target?.className?.baseVal ?? a.effect?.target?.className) + ':' + (a.animationName ?? a.transitionProperty)).join(' ') || 0");
      report.checks[`reducedRunningAnimations${width}`] = running;
      if (shots) {
        const shot = await tab.send('Page.captureScreenshot', { format: 'jpeg', quality: 78 });
        fs.writeFileSync(path.join(out, `${width}x${height}-1400-reduced-motion.jpg`), Buffer.from(shot.data, 'base64'));
      }
    }

    // Performance, rAF loops, keyboard and focus on the live page at 1280x900.
    await open(1280, 900, 17.5);
    // With no scene reading at all, the header settles within about 3 s.
    await sleep(3500);
    report.checks.settledWithoutData = await tab.eval("document.getElementById('tableau-title')?.textContent");
    await feed('working');
    await sleep(1500);
    const metric = async () => Object.fromEntries((await tab.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
    const perf = [];
    // Baseline: one second with no snapshot, so the per-snapshot numbers can be read against it.
    {
      const before = await metric();
      await sleep(1000);
      const after = await metric();
      perf.push({ state: 'idle-1s', layouts: after.LayoutCount - before.LayoutCount, styleRecalcs: after.RecalcStyleCount - before.RecalcStyleCount });
    }
    // The last 'groups' repeats the one before it: a snapshot that changes nothing.
    for (const state of ['groups', 'discussing', 'working', 'groups', 'groups']) {
      const before = await metric();
      await feed(state);
      const frames = await tab.eval(`new Promise((done) => { let n = 0; const t0 = performance.now(); let worst = 0; let last = t0;
        const tick = (t) => { n += 1; worst = Math.max(worst, t - last); last = t; if (t - t0 < 1000) window.__rawRaf(tick); else done({ fps: n, worstMs: Math.round(worst) }); };
        window.__rawRaf(tick); })`);
      const after = await metric();
      perf.push({ state, layouts: after.LayoutCount - before.LayoutCount, styleRecalcs: after.RecalcStyleCount - before.RecalcStyleCount, ...frames });
    }
    report.checks.perf = perf;
    // Attribution: trace one snapshot and count Layout events whose JS stack passes through the
    // stage (forced reads) versus everything else in the same window.
    {
      const events = [];
      const done = new Promise((resolve) => {
        const prior = tab.ws.onmessage;
        tab.ws.onmessage = (message) => {
          const msg = JSON.parse(message.data);
          if (msg.method === 'Tracing.dataCollected') events.push(...msg.params.value);
          if (msg.method === 'Tracing.tracingComplete') { tab.ws.onmessage = prior; resolve(); }
          prior(message);
        };
      });
      await tab.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline.stack', transferMode: 'ReportEvents' });
      await feed('discussing');
      await sleep(1200);
      await tab.send('Tracing.end');
      await done;
      const layouts = events.filter((e) => e.name === 'Layout' && e.ph !== 'E');
      const stage = layouts.filter((e) => (e.args?.beginData?.stackTrace ?? []).some((f) => String(f.url).includes('/ui/wave/stage/')));
      report.checks.layoutTrace = { total: layouts.length, forcedByStage: stage.length, other: layouts.length - stage.length };
    }
    const idleRaf = async () => {
      const start = await tab.eval('window.__rafCalls');
      await sleep(2000);
      return (await tab.eval('window.__rafCalls')) - start;
    };
    report.checks.rafCallsIdle2s = await idleRaf();
    await tab.eval("window.__agentRoomWave.mode.setMode('work', { reason: 'stage-shots' })");
    await sleep(200);
    report.checks.workModeRunningAnimations = await tab.eval("document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.target?.closest?.('.ws')).length");
    report.checks.rafCallsWork2s = await idleRaf();
    await tab.eval("window.__agentRoomWave.mode.setMode('place', { reason: 'stage-shots' })");
    // Roving focus and focus kept across a new snapshot.
    await tab.eval("document.querySelector('.ws-seat[tabindex=\"0\"]').focus()");
    const first = await tab.eval('document.activeElement.dataset.seat');
    await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    const second = await tab.eval('document.activeElement.dataset.seat');
    await feed('discussing');
    await sleep(100);
    const kept = await tab.eval('document.activeElement.dataset.seat');
    report.checks.keyboard = { first, second, roved: first !== second, keptAfterSnapshot: kept === second };
    // Activate a figure: agent:focus with the seat id.
    report.checks.agentFocus = await tab.eval(`new Promise((done) => { const off = window.__agentRoomWave.bus.on('agent:focus', (d) => { off(); done({ seat: d.seat, rect: Boolean(d.rect) }); });
      document.activeElement.click(); })`);
    // A modal over the entrance (the seat sheet) owns the keys: 2 does nothing while it is open.
    await tab.eval("(() => { const d = document.createElement('div'); d.id = 'stage-shots-modal'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.textContent = 'sheet'; document.getElementById('tableau').append(d); })()");
    await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '2', code: 'Digit2', text: '2', windowsVirtualKeyCode: 50 });
    await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: '2', code: 'Digit2', windowsVirtualKeyCode: 50 });
    await sleep(400);
    // Escape belongs to the dialog too: the entrance stays open.
    await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(900);
    report.checks.digitUnderDialog = await tab.eval("(() => { document.getElementById('stage-shots-modal').remove(); return { open: document.documentElement.classList.contains('tableau-open') }; })()");
    // Number key 1 leaves for the inbox.
    await tab.eval('document.activeElement.blur()');
    await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '1', code: 'Digit1', text: '1', windowsVirtualKeyCode: 49 });
    await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: '1', code: 'Digit1', windowsVirtualKeyCode: 49 });
    await sleep(1200);
    report.checks.digitOne = await tab.eval("({ hash: location.hash, open: document.documentElement.classList.contains('tableau-open') })");
    // Phone: frame rate while the room updates, then 3 (Threads) lands on a visible control
    // inside the opened sidebar popover.
    await open(360, 740, 14);
    await feed('working');
    await sleep(800);
    await feed('discussing');
    report.checks.phoneFrames = await tab.eval(`new Promise((done) => { let n = 0; const t0 = performance.now(); let worst = 0; let last = t0;
      const tick = (t) => { n += 1; worst = Math.max(worst, t - last); last = t; if (t - t0 < 1000) window.__rawRaf(tick); else done({ fps: n, worstMs: Math.round(worst) }); };
      window.__rawRaf(tick); })`);
    await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '3', code: 'Digit3', text: '3', windowsVirtualKeyCode: 51 });
    await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: '3', code: 'Digit3', windowsVirtualKeyCode: 51 });
    await sleep(1400);
    report.checks.phoneThreads = await tab.eval(`(() => { const a = document.activeElement;
      return { open: document.documentElement.classList.contains('tableau-open'), focus: a?.id || a?.className || a?.tagName,
        visible: Boolean(a && a !== document.body && a.checkVisibility()), inSidebar: Boolean(a?.closest('#phone-sidebar')) }; })()`);
    tab.ws.close();
    return report;
  } finally {
    await Promise.all([stop(room), stop(browser)]);
    for (const dir of [data, profile]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The bar the stage must meet; any miss fails the run.
export function verdict(checks) {
  const out = [];
  for (const p of checks.problems ?? []) out.push(`${p.name}: ${JSON.stringify(p)}`);
  for (const c of checks.contrast ?? []) {
    const least = Math.min(c.minName, c.title, c.minEvidence ?? Infinity);
    if (least < 4.5) out.push(`${c.name}: contrast ${least} (name ${c.minName}, evidence ${c.minEvidence}, title ${c.title})`);
  }
  for (const key of ['reducedRunningAnimations1280', 'reducedRunningAnimations390', 'rafCallsIdle2s', 'workModeRunningAnimations', 'rafCallsWork2s']) {
    if (checks[key]) out.push(`${key} = ${checks[key]}`);
  }
  if (checks.keyboard && !(checks.keyboard.roved && checks.keyboard.keptAfterSnapshot)) out.push(`keyboard ${JSON.stringify(checks.keyboard)}`);
  if (checks.digitOne && (checks.digitOne.hash !== '#/inbox' || checks.digitOne.open)) out.push(`digit 1 ${JSON.stringify(checks.digitOne)}`);
  if (checks.phoneThreads && !(checks.phoneThreads.visible && checks.phoneThreads.inSidebar && !checks.phoneThreads.open)) out.push(`phone threads ${JSON.stringify(checks.phoneThreads)}`);
  for (const text of checks.stageErrors ?? []) out.push(`stage console error: ${text}`);
  if (checks.digitUnderDialog && !checks.digitUnderDialog.open) out.push('digit 2 or Escape left the entrance while a dialog was open');
  if (checks.settledWithoutData === 'Loading room activity.') out.push('header still loading after 3.5 s with no reading');
  if (checks.phoneFrames && checks.phoneFrames.fps < 55) out.push(`phone fps ${JSON.stringify(checks.phoneFrames)}`);
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--out');
  const out = at >= 0 ? argv[at + 1] : 'docs/screenshots/w1-stage';
  const at2 = argv.indexOf('--sizes');
  const sizes = at2 >= 0 ? argv[at2 + 1].split(',').map((s) => s.split('x').map(Number)) : null;
  run({ out, quick: argv.includes('--quick'), shots: !argv.includes('--no-shots'), sizes, before: argv.includes('--before') }).then((report) => {
    console.log(JSON.stringify(report.checks, null, 1));
    console.log(`${report.shots.length} screenshots in ${out}`);
    const failures = verdict(report.checks);
    for (const line of failures) console.error(`FAIL ${line}`);
    if (failures.length) process.exitCode = 1;
  }, (error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
