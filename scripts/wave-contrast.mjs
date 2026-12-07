// Text contrast on painted pixels, across the wave room, at the four house hours with weather on.
// node scripts/wave-contrast.mjs [--out dir] [--views entrance,home,thread,acp] [--hours 9,14,17.5,22]
//   [--sky rain|cloud|fog|sun] [--width 1280 --height 900] [--min 4.5] [--strict]
// Starts the room on 127.0.0.1 with a temp DATA_DIR and one headless Chrome (CHROME, default google-chrome),
// and stops both by exact PID. No outside network: the room's metaphor sky comes from /api/room-weather,
// and from the weather inside /api/room-scene; this script pins both to --sky through DevTools (the Board
// is not asked); live local weather stays off.
// In place views with the rooms lane present, a capture waits until html[data-room-sky] shows that sky, and
// the report says which weather layers are visible (atmosphere, window glass, beams, sky chip).
//
// Each line of visible text (text nodes, input values and placeholders) is measured where it is painted.
// The page is captured three times: as is, with every glyph made transparent, and as is again. A pixel
// belongs to a glyph when the first two captures differ there and the first and third agree (so motion is
// not counted). Each glyph pixel is compared with the same pixel without the glyph, so a gradient or an
// image behind the text is handled pixel by pixel. A line's ratio is the weakest of its segments, each
// segment scored at its 95th percentile (anti-aliased edges sit below that). A line with almost no glyph
// pixels is scored from its declared color over the bare background when it is not covered, so text in
// nearly its background's color fails instead of vanishing. Covered lines and fully transparent text are
// counted as not painted. Known limit: color: transparent also erases currentColor icons, so an icon that
// overlaps a text line's box can count as glyph pixels. Before the first view, a self-check line (#202020
// on #252525) must come out under 1.5:1. Writes contrast.json, contrast.md and the captures to --out.
// --strict exits 1 when a line is under --min, a view fails to load, a place view lacks the pinned sky,
// or the self-check is not caught.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, Tab } from './shots.mjs';
import { HOST } from '../src/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIEWS = {
  // With the stage lane the entrance is ready once the stage world is painted and the boot guard lifted.
  entrance: { route: '/#/', place: true, ready: (stage) => stage
    ? "document.documentElement.classList.contains('ws-on') && !!document.querySelector('#tableau .ws-world') && !document.documentElement.classList.contains('wave-boot')"
    : "document.documentElement.classList.contains('tableau-open') && !document.documentElement.classList.contains('wave-boot')" },
  home: { route: '/?entry=room#/', place: true, ready: () => "!!document.querySelector('#view-home:not([hidden])')" },
  thread: { route: '/#/threads/contrast', place: false, ready: () => "!!document.querySelector('#log .msg')" },
  acp: { route: '/#/acp', place: false, ready: () => "!!document.querySelector('#view-acp:not([hidden])')" },
};
const SKIES = ['rain', 'cloud', 'fog', 'sun'];

export function parseArgs(argv) {
  const opts = { out: 'contrast', views: Object.keys(VIEWS), hours: [9, 14, 17.5, 22], sky: 'rain', width: 1280, height: 900, min: 4.5, strict: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`); return argv[++i]; };
    if (flag === '--out') opts.out = next();
    else if (flag === '--views') {
      opts.views = next().split(',').map((s) => s.trim()).filter(Boolean);
      for (const view of opts.views) if (!VIEWS[view]) throw new Error(`unknown view ${view}`);
    } else if (flag === '--hours') {
      opts.hours = next().split(',').map(Number);
      if (!opts.hours.length || opts.hours.some((h) => !(h >= 0 && h < 24))) throw new Error('--hours takes Pacific hours 0 to 23.99');
    } else if (flag === '--sky') {
      opts.sky = next();
      if (!SKIES.includes(opts.sky)) throw new Error(`unknown sky ${opts.sky}`);
    } else if (flag === '--width' || flag === '--height') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 200 || n > 4000) throw new Error(`bad ${flag}`);
      opts[flag.slice(2)] = n;
    } else if (flag === '--min') {
      opts.min = Number(next());
      if (!(opts.min > 1)) throw new Error('--min takes a ratio above 1');
    } else if (flag === '--strict') opts.strict = true;
    else throw new Error(`unknown flag ${flag}`);
  }
  return opts;
}

// Seed: one thread for the thread view, and pulls for the legacy house weather on main.
function seed(dir, sky) {
  const at = '2026-12-04T17:00:00.000Z';
  const messages = [
    { id: 'c1', role: 'user', at, text: 'Read me the plan for the porch light.' },
    { id: 'c2', role: 'agent', agent: 'claude', at, text: 'Two steps: a timer on the porch, then a sensor by the door.' },
  ];
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ id: 'contrast', agent: 'claude', project: { kind: 'new', name: 'Contrast' }, createdAt: at, messages }]));
  const outcome = { rain: 'rain', cloud: 'fail', fog: 'stall', sun: 'merge' }[sky];
  fs.writeFileSync(path.join(dir, 'pulls.json'), JSON.stringify({ pulls: [{ outcome, at }] }));
}

// Pin the page clock to a Pacific hour (December, UTC-8) and the tableau seed before any app script runs.
function preload(hour) {
  const target = Date.UTC(2026, 11, 4, Math.floor(hour) + 8, Math.round((hour % 1) * 60));
  return `(() => {
    const Real = Date; const shift = ${target} - Real.now();
    class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
    globalThis.Date = Pinned;
    let s = 0.5; Math.random = () => (s = (s * 9301 + 49297) % 233280 / 233280);
  })();`;
}

// Runs in the page: every visible line of text with its box.
const COLLECT = `(() => {
  const runs = [];
  const parse = (value) => { const m = value.match(/[\\d.]+/g)?.map(Number) ?? [0, 0, 0, 0]; return [m[0], m[1], m[2], m[3] ?? 1]; };
  const opacityOf = (el) => { let o = 1; for (let up = el; up; up = up.parentElement) o *= Number(getComputedStyle(up).opacity); return o; };
  const add = (text, label, rect, style, el, color) => {
    const left = Math.max(0, Math.floor(rect.left)), top = Math.max(0, Math.floor(rect.top));
    const right = Math.min(innerWidth, Math.ceil(rect.right)), bottom = Math.min(innerHeight, Math.ceil(rect.bottom));
    if (right - left < 3 || bottom - top < 6) return;
    const size = parseFloat(style.fontSize);
    const weight = Number(style.fontWeight) || 400;
    const [r, g, b, a] = parse(color ?? style.color);
    const y = (top + bottom) / 2;
    const covered = ![left + 2, (left + right) / 2, right - 2].some((x) => { const hit = document.elementFromPoint(x, y); return hit && (el.contains(hit) || hit.contains(el)); });
    runs.push({ text: text.slice(0, 48), label, box: [left, top, right, bottom], size, weight, large: size >= 24 || (size >= 18.66 && weight >= 700),
      declared: [r, g, b, a * opacityOf(el)], covered });
  };
  const name = (el) => el.id ? '#' + el.id : el.tagName.toLowerCase() + (el.classList.length ? '.' + [...el.classList].slice(0, 2).join('.') : '');
  const visible = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent.replace(/\\s+/g, ' ').trim();
    const el = node.parentElement;
    if (!text || !el || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TITLE', 'TEXTAREA', 'OPTION'].includes(el.tagName) || !visible(el)) continue;
    const own = el.getBoundingClientRect();
    if (own.width < 2 || own.height < 2) continue; // screen-reader-only text
    const range = document.createRange();
    range.selectNodeContents(node);
    const style = getComputedStyle(el);
    for (const rect of range.getClientRects()) add(text, name(el), rect, style, el);
  }
  for (const el of document.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=color]):not([type=range]), textarea')) {
    if (!visible(el)) continue;
    const text = el.value || el.placeholder;
    if (!text) continue;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const pad = (key) => parseFloat(style[key]) || 0;
    const box = { left: rect.left + pad('borderLeftWidth') + pad('paddingLeft'), right: rect.right - pad('borderRightWidth') - pad('paddingRight'),
      top: rect.top + pad('borderTopWidth') + pad('paddingTop'), bottom: rect.bottom - pad('borderBottomWidth') - pad('paddingBottom') };
    add(text, name(el) + (el.value ? '' : '::placeholder'), box, style, el, el.value ? undefined : getComputedStyle(el, '::placeholder').color);
  }
  return runs;
})()`;

// Applied for all three captures: no transition may soften the switch between them.
const STILL = '*, *::before, *::after, ::placeholder { transition: none !important; }';
// Applied for the second capture only: every glyph transparent, everything else as painted.
const BARE = `*, *::before, *::after, *::marker, ::placeholder { color: transparent !important; -webkit-text-fill-color: transparent !important;
  text-shadow: none !important; text-decoration-color: transparent !important; caret-color: transparent !important; }
  svg text, svg tspan { fill: transparent !important; stroke: transparent !important; }`;
const styleOn = (id, css) => `(() => { const s = document.createElement('style'); s.id = ${JSON.stringify(id)}; s.textContent = ${JSON.stringify(css)}; document.documentElement.append(s); return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))); })()`;
const styleOff = (id) => `(() => { document.getElementById(${JSON.stringify(id)})?.remove(); return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))); })()`;

// Runs in the page: decode the three captures and score every line.
const MEASURE = `(async (pngs, runs) => {
  const decode = async (png) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + png;
    await img.decode();
    const canvas = new OffscreenCanvas(img.width, img.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, img.width, img.height);
  };
  const [shown, bare, again] = await Promise.all(pngs.map(decode));
  const width = shown.width;
  const px = (img, x, y) => { const i = (y * width + x) * 4; return [img.data[i], img.data[i + 1], img.data[i + 2]]; };
  const far = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
  const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const hex = (c) => '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
  return runs.map((run) => {
    const [l, t, r, b] = run.box;
    const glyphs = [];
    for (let y = t; y < b; y += 1) for (let x = l; x < r; x += 1) {
      const fg = px(shown, x, y);
      const bg = px(bare, x, y);
      if (far(fg, bg) > 8 && far(fg, px(again, x, y)) <= 4) glyphs.push({ x, fg, bg, k: ratio(fg, bg) });
    }
    if (glyphs.length < 6) {
      // Almost nothing painted: covered, fully transparent, or ink in nearly the background's color.
      const [dr, dg, db, da] = run.declared;
      if (run.covered || da === 0) return { ...run, ratio: null, glyphs: glyphs.length };
      const under = [];
      for (let y = t; y < b; y += 2) for (let x = l; x < r; x += 2) under.push(px(bare, x, y));
      under.sort((p, q) => lum(p) - lum(q));
      const bg = under[Math.floor(under.length / 2)];
      const fg = [dr * da + bg[0] * (1 - da), dg * da + bg[1] * (1 - da), db * da + bg[2] * (1 - da)].map(Math.round);
      const k = ratio(fg, bg);
      return { ...run, ratio: Math.floor(k * 100) / 100, exact: k, glyphs: glyphs.length, basis: 'declared', fg: hex(fg), bg: hex(bg) };
    }
    // Segments about 40 px wide, each with enough glyph pixels to score.
    const parts = Math.max(1, Math.min(8, Math.round((r - l) / 40)));
    let worst = null;
    for (let i = 0; i < parts; i += 1) {
      const from = l + ((r - l) * i) / parts, to = l + ((r - l) * (i + 1)) / parts;
      const part = glyphs.filter((g) => g.x >= from && g.x < to).sort((p, q) => p.k - q.k);
      if (part.length < 6) continue;
      const pick = part[Math.min(part.length - 1, Math.floor(part.length * 0.95))];
      if (!worst || pick.k < worst.k) worst = pick;
    }
    if (!worst) return { ...run, ratio: null, glyphs: glyphs.length };
    return { ...run, ratio: Math.floor(worst.k * 100) / 100, exact: worst.k, glyphs: glyphs.length, fg: hex(worst.fg), bg: hex(worst.bg) };
  });
})`;

function wait(ms) { return new Promise((resolve) => { setTimeout(resolve, ms); }); }

async function until(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return;
    await wait(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function stop(child) {
  if (!child || child.pid == null || child.exitCode != null || child.signalCode != null) return;
  const ended = new Promise((resolve) => child.once('exit', resolve));
  try { process.kill(child.pid); } catch { /* already gone */ }
  if (!await Promise.race([ended.then(() => true), wait(2000).then(() => false)])) {
    try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

const fmtHour = (h) => `${String(Math.floor(h)).padStart(2, '0')}:${String(Math.round((h % 1) * 60)).padStart(2, '0')}`;

export async function run(opts, chrome = process.env.CHROME || 'google-chrome') {
  let data, profile, room, browser;
  try {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'wave-contrast-'));
    // Chrome needs a short TMPDIR: a long one makes it exit before DevTools (socket path too long).
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-chrome-'));
    seed(data, opts.sky);
    fs.mkdirSync(opts.out, { recursive: true });
    const port = await freePort();
    room = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), DATA_DIR: data }, stdio: 'ignore' });
    console.error(`room pid ${room.pid} on ${HOST}:${port}`);
    const origin = `http://${HOST}:${port}`;
    await until(() => fetch(`${origin}/api/wave/manifest`).then((r) => r.ok), 20000, 'the room');
    const lanes = (await (await fetch(`${origin}/api/wave/manifest`)).json()).mounts.map((lane) => lane.dir);
    const stage = lanes.includes('stage');
    const rooms = lanes.includes('rooms');
    const reading = Buffer.from(JSON.stringify({ sky: opts.sky, word: opts.sky[0].toUpperCase() + opts.sky.slice(1), flood: null, board: 'up' })).toString('base64');
    browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--use-mock-keychain', '--password-store=basic',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    console.error(`chrome pid ${browser.pid}`);
    const portFile = path.join(profile, 'DevToolsActivePort');
    await until(async () => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').includes('\n'), 20000, 'Chrome DevTools');
    const devtools = fs.readFileSync(portFile, 'utf8').split('\n')[0];
    const results = [];
    let selfCheck = null;
    // Three captures (as shown, glyphs bare, as shown again), then score every line in the page.
    async function measure(tab, runs, keep = false) {
      await tab.eval(styleOn('wave-contrast-still', STILL));
      const shoot = async () => (await tab.send('Page.captureScreenshot', { format: 'png' })).data;
      const shown = await shoot();
      await tab.eval(styleOn('wave-contrast-bare', BARE));
      const bare = await shoot();
      await tab.eval(styleOff('wave-contrast-bare'));
      const again = await shoot();
      await tab.eval(styleOff('wave-contrast-still'));
      const { result, exceptionDetails } = await tab.send('Runtime.evaluate', {
        expression: `${MEASURE}(${JSON.stringify([shown, bare, again])}, ${JSON.stringify(runs)})`, awaitPromise: true, returnByValue: true,
      });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return keep ? { shown, lines: result.value } : result.value;
    }
    for (const hour of opts.hours) {
      for (const view of opts.views) {
        const name = `${view}-${fmtHour(hour).replace(':', '')}`;
        const row = { hour: fmtHour(hour), view, sky: opts.sky, shot: `${name}.png`, painted: null, effects: null, measured: 0, notPainted: 0, min: null, low: [], error: null };
        const target = await (await fetch(`http://${HOST}:${devtools}/json/new?about:blank`, { method: 'PUT' })).json();
        const tab = new Tab(target.webSocketDebuggerUrl, 30000);
        await tab.open();
        try {
          // The sky has two producers: /api/room-weather, and the weather inside the scene snapshot.
          tab.ws.addEventListener('message', ({ data: raw }) => {
            const message = JSON.parse(raw);
            if (message.method !== 'Fetch.requestPaused') return;
            const { requestId, request, responseStatusCode, responseHeaders } = message.params;
            if (!request.url.includes('/api/room-scene')) {
              void tab.send('Fetch.fulfillRequest', { requestId, responseCode: 200,
                responseHeaders: [{ name: 'content-type', value: 'application/json; charset=utf-8' }], body: reading }).catch(() => {});
              return;
            }
            void (async () => {
              try {
                const { body, base64Encoded } = await tab.send('Fetch.getResponseBody', { requestId });
                const snapshot = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body);
                if (snapshot && typeof snapshot === 'object') snapshot.weather = { ...JSON.parse(Buffer.from(reading, 'base64').toString('utf8')), openPulls: 0, reasons: [] };
                await tab.send('Fetch.fulfillRequest', { requestId, responseCode: responseStatusCode ?? 200, responseHeaders, body: Buffer.from(JSON.stringify(snapshot)).toString('base64') });
              } catch {
                await tab.send('Fetch.continueRequest', { requestId }).catch(() => {});
              }
            })();
          });
          await tab.send('Fetch.enable', { patterns: [
            { urlPattern: '*/api/room-weather*', requestStage: 'Request' },
            { urlPattern: '*/api/room-scene*', requestStage: 'Response' },
          ] });
          await tab.send('Page.enable');
          await tab.send('Emulation.setDeviceMetricsOverride', { width: opts.width, height: opts.height, deviceScaleFactor: 1, mobile: false });
          await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(hour) });
          await tab.send('Page.navigate', { url: origin + VIEWS[view].route });
          await until(() => tab.eval(VIEWS[view].ready(stage)), 20000, `${view} at ${fmtHour(hour)}`);
          await wait(2500); // lanes and fonts settle
          if (VIEWS[view].place && rooms) {
            await until(() => tab.eval(`document.documentElement.dataset.roomSky === ${JSON.stringify(opts.sky)}`), 10000, `the ${opts.sky} sky`).catch(() => {});
          }
          await until(() => tab.eval("![...document.querySelectorAll('[aria-busy=\\'true\\']')].some((el) => el.checkVisibility())"), 6000, 'loading sections').catch(() => {});
          row.painted = (await tab.eval('document.documentElement.dataset.roomSky ?? null')) ?? 'none';
          if (!selfCheck) {
            // The self-check: a line in nearly its background's color must come out under 1.5:1.
            await tab.eval(`(() => { const p = document.createElement('div'); p.id = 'wave-contrast-probe'; p.textContent = 'Self-check line';
              p.style.cssText = 'position:fixed !important;display:block !important;visibility:visible !important;opacity:1 !important;left:8px;bottom:8px;z-index:2147483647;padding:6px 10px;background:#252525;color:#202020;font:16px system-ui'; document.body.append(p); })()`);
            const probe = (await tab.eval(COLLECT)).filter((line) => line.label === '#wave-contrast-probe');
            const [line] = await measure(tab, probe);
            await tab.eval("document.getElementById('wave-contrast-probe')?.remove()");
            // Its own bound, so a low --min cannot fail the check itself.
            selfCheck = { ratio: line?.ratio ?? null, caught: line?.exact != null && line.exact < 1.5 };
            console.error(`self-check: ${selfCheck.ratio} (${selfCheck.caught ? 'caught' : 'NOT caught'})`);
          }
          if (VIEWS[view].place) {
            row.effects = await tab.eval(`['room-atmos', 'room-glass', 'room-beam', 'room-sky'].filter((name) => [...document.getElementsByClassName(name)].some((el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true })))`);
          }
          const runs = await tab.eval(COLLECT);
          const { shown, lines } = await measure(tab, runs, true);
          fs.writeFileSync(path.join(opts.out, row.shot), Buffer.from(shown, 'base64'));
          const result = { value: lines };
          const measured = result.value.filter((line) => line.ratio != null);
          row.measured = measured.length;
          row.notPainted = result.value.length - measured.length;
          row.min = measured.length ? Math.min(...measured.map((line) => line.ratio)) : null;
          row.low = measured.filter((line) => line.exact < opts.min).sort((a, b) => a.exact - b.exact);
          console.error(`${row.hour} ${view}: ${row.measured} lines, ${row.low.length} under ${opts.min}, sky ${row.painted}`);
        } catch (error) {
          row.error = error.message;
          console.error(`${row.hour} ${view}: ${error.message}`);
        } finally {
          results.push(row);
          tab.ws.close();
          await fetch(`http://${HOST}:${devtools}/json/close/${target.id}`).catch(() => {});
        }
      }
    }
    const gaps = results.filter((row) => row.error || !row.measured || (rooms && VIEWS[row.view].place && row.painted !== opts.sky));
    if (!selfCheck?.caught) gaps.push({ hour: 'self-check', view: `came out at ${selfCheck?.ratio ?? 'Unknown'}` });
    fs.writeFileSync(path.join(opts.out, 'contrast.json'), JSON.stringify({ sky: opts.sky, lanes, selfCheck, results }, null, 2));
    const lines = [`Painted-pixel text contrast, ${opts.width}x${opts.height}, sky ${opts.sky} pinned, minimum ${opts.min}:1.`,
      `Self-check line (#202020 on #252525): ${selfCheck?.ratio ?? 'Unknown'}, ${selfCheck?.caught ? 'caught' : 'not caught'}.`, '',
      '| Hour | View | Sky attribute | Weather layers visible | Lines | Lowest | Under | Not painted | Worst lines |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
    for (const row of results) {
      const worst = row.error ? `Error: ${row.error}` : row.low.slice(0, 3).map((r) => `${r.label} "${r.text.slice(0, 24)}" ${r.ratio} (${r.fg} on ${r.bg})`).join('; ') || 'none';
      const sky = VIEWS[row.view].place ? row.painted ?? 'Unknown' : `${row.painted ?? 'Unknown'} (work)`;
      const layers = VIEWS[row.view].place ? (row.effects?.length ? row.effects.join(', ') : 'none') : 'n/a (work)';
      lines.push(`| ${row.hour} | ${row.view} | ${sky} | ${layers} | ${row.measured} | ${row.min ?? 'Unknown'} | ${row.low.length} | ${row.notPainted} | ${worst.replace(/\|/g, '/')} |`);
    }
    if (gaps.length) lines.push('', `Coverage gaps: ${gaps.map((row) => `${row.hour} ${row.view}`).join(', ')}.`);
    fs.writeFileSync(path.join(opts.out, 'contrast.md'), `${lines.join('\n')}\n`);
    console.log(lines.join('\n'));
    return { results, gaps };
  } finally {
    await stop(browser);
    await stop(room);
    for (const dir of [data, profile]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const { results, gaps } = await run(opts);
  if (opts.strict && (gaps.length || results.some((row) => row.low.length))) process.exitCode = 1;
}
