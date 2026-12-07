// Seat sheet screenshots and browser checks, through the real Wave boot path.
// node scripts/seat-shots.mjs [--out docs/screenshots/w1-seat] [--hours 14,22]
//
// Starts the room on 127.0.0.1 with a temp DATA_DIR and headless Chrome (with --use-mock-keychain
// and --password-store=basic, so no keychain prompt), and stops both by exact PID. The page loads
// /ui/wave/boot.js as the room does; the seat lane mounts from it. Until the stage lane lands, a
// stand-in figure button emits 'agent:focus' the way a figure will, and a fixture snapshot stands
// in for the scene lane's 'scene:update'. The steer note goes to the real steer queue.
//
// Checks (the run fails if any fails): no sideways scroll, the sheet inside the viewport, Enter on
// the figure focuses the sheet heading, Tab reaches the first action, Esc returns focus to the
// figure, a live update that removes the focused action moves focus to the heading, and text
// contrast >= 4.5:1 measured on painted pixels. Review checklist (Dec 5): control edges and the
// focus ring >= 3:1 on painted pixels and the ring never clipped (1, 2); loading settles into
// Unknown within ~3 s (8); Open thread really opens the thread and the console stays clean (9);
// Esc from the composer closes the sheet and keeps the draft (10).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { HOST } from '../src/server.js';
import { Tab, freePort } from './shots.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRAFTS = [
  'Check the proof chip joins on task id before you push.',
  'Post the 1600 shots in the PR body.',
  'Ask TOP DAWG before touching the stage lane.',
  'Rerun the browser checks after the merge.',
  'Keep the PR a draft until CI is green.',
  'Note the font answer in the checklist pass.',
];
let shotRound = 0;
const VIEWPORTS = [[1280, 900], [1600, 1000], [390, 844]];
// Fixture snapshots outrank the real scene store's own updates (its seq counts from 1).
const SEQ = 1_000_000;
const CHROME_FLAGS = ['--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--use-mock-keychain', '--password-store=basic', '--remote-debugging-port=0'];

function args(argv) {
  const opts = { out: path.join(ROOT, 'docs/screenshots/w1-seat'), hours: [14, 22] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') opts.out = path.resolve(argv[++i]);
    else if (argv[i] === '--hours') opts.hours = argv[++i].split(',').map(Number);
    else throw new Error(`unknown flag ${argv[i]}`);
  }
  if (!opts.hours.every((h) => h >= 0 && h < 24)) throw new Error('bad --hours');
  return opts;
}

function chromePath() {
  if (process.env.CHROME) return process.env.CHROME;
  const cache = path.join(os.homedir(), '.cache/ms-playwright');
  try {
    for (const dir of fs.readdirSync(cache).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse()) {
      for (const sub of fs.readdirSync(path.join(cache, dir))) {
        const bin = path.join(cache, dir, sub, 'headless_shell');
        if (fs.existsSync(bin)) return bin;
      }
    }
  } catch { /* fall through */ }
  if (process.platform === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return 'google-chrome';
}

async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function stop(child) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  const gone = new Promise((r) => child.once('exit', r));
  try { process.kill(child.pid); } catch { return; }
  const timer = new Promise((r) => setTimeout(() => r('late'), 3000));
  if (await Promise.race([gone, timer]) === 'late') { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } }
}

// Pin the page clock to a Pacific hour on 2026-12-05 (UTC-8) before any app script runs.
function preload(hour) {
  const target = Date.UTC(2026, 11, 5, Math.floor(hour) + 8, Math.round((hour % 1) * 60));
  return `(() => {
    const Real = Date; const shift = ${target} - Real.now();
    class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
    globalThis.Date = Pinned;
    let s = 0.5; Math.random = () => (s = (s * 9301 + 49297) % 233280 / 233280);
  })();`;
}

// The snapshot fixture: real seat ids from config/agents.yaml, shaped by docs/room-scene.md.
function fixture(hour) {
  const at = (minutesAgo) => new Date(Date.UTC(2026, 11, 5, hour + 8) - minutesAgo * 60_000).toISOString();
  const generatedAt = at(0);
  const steer = (id) => ({ id: 'steer', target: { region: 'steer', action: 'open-steer' }, seatId: id });
  return {
    seq: 7,
    generatedAt,
    seats: [
      {
        id: 'architect', name: 'Architect', color: '#6e8eae', activity: 'working',
        group: { key: 'pr:trepp-labs/agent-room#248', kind: 'pr', label: 'trepp-labs/agent-room#248' },
        discussing: null,
        evidence: [
          { source: 'board', text: 'Building the seat sheet: steer composer and keyboard map', at: at(2), href: null },
          { source: 'chat', text: 'Posted the plan in #builds for review', at: at(9), href: '#/threads/shots' },
          { source: 'seat', text: 'Waiting on CI for 3f2c1aa', at: at(14), href: null },
        ],
        freshness: { board: 120_000, seat: 840_000 },
        actions: [
          steer('architect'),
          { id: 'open-thread', target: { region: 'threads', href: '#/threads/shots' }, threadId: 'shots' },
          { id: 'inbox-ask', target: { region: 'inbox', href: '#/inbox' }, itemId: 'ask-12' },
          { id: 'proof', target: { region: 'awareness', action: 'show-proof' }, taskId: 'task-248' },
        ],
        lastRun: null,
      },
      {
        id: 'claude', name: 'Claude Hub', color: '#d08a4c', activity: 'unknown', group: null, discussing: null,
        evidence: [], freshness: {}, actions: [steer('claude')], lastRun: null,
      },
    ],
    groups: [],
    discussions: [],
    nextMoves: [{ id: 'quiet', title: 'Nothing waiting', why: 'No open asks', target: { region: 'room', action: 'none' }, source: 'room' }],
    sources: { board: { state: 'ok', ageMs: 120_000 } },
  };
}

// ---- painted contrast: decode the PNG the browser painted and compare text to its background -------
function decodePng(buf) {
  let at = 8;
  let width = 0;
  let height = 0;
  let type = 0;
  const idat = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at);
    const kind = buf.toString('ascii', at + 4, at + 8);
    const data = buf.subarray(at + 8, at + 8 + len);
    if (kind === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); type = data[9]; }
    if (kind === 'IDAT') idat.push(data);
    at += 12 + len;
  }
  const bpp = type === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? line[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      if (filter === 1) line[x] = (line[x] + a) & 255;
      else if (filter === 2) line[x] = (line[x] + b) & 255;
      else if (filter === 3) line[x] = (line[x] + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
        line[x] = (line[x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
    }
    for (let x = 0; x < width; x++) {
      out[(y * width + x) * 4] = line[x * bpp];
      out[(y * width + x) * 4 + 1] = line[x * bpp + 1];
      out[(y * width + x) * 4 + 2] = line[x * bpp + 2];
      out[(y * width + x) * 4 + 3] = 255;
    }
    prev = line;
  }
  return { width, height, data: out };
}

const lum = (r, g, b) => {
  const f = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

// Background = the most common colour in the text box; text = the painted pixel farthest from it.
function paintedContrast(png) {
  const counts = new Map();
  for (let i = 0; i < png.data.length; i += 4) {
    const key = (png.data[i] << 16) | (png.data[i + 1] << 8) | png.data[i + 2];
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const bg = [...counts].sort((a, b) => b[1] - a[1])[0][0];
  const bgL = lum(bg >> 16, (bg >> 8) & 255, bg & 255);
  let best = 1;
  for (const key of counts.keys()) best = Math.max(best, ratio(bgL, lum(key >> 16, (key >> 8) & 255, key & 255)));
  return { ratio: Math.round(best * 100) / 100, bg: `#${bg.toString(16).padStart(6, '0')}` };
}

const TEXT = [
  '.seat-sheet-title', '.seat-sheet-word', '.seat-sheet-about', '.seat-sheet-fact dt', '.seat-sheet-fact dd',
  '.seat-sheet-act-label', '.seat-sheet-key', '.seat-sheet-act-where', '.seat-sheet-ev-source', '.seat-sheet-ev-age',
  '.seat-sheet-ev-text', '.seat-sheet-ev-link', '.seat-sheet-ev-empty', '.seat-sheet-evidence-title', '.seat-sheet-foot-hint', '.seat-sheet-nav-status',
  '.seat-sheet-close', '.seat-sheet-note-label', '.seat-sheet-note-hint', '.seat-sheet-note-banner', '.seat-sheet-note-count',
  '.seat-sheet-note-result', '.seat-sheet-note-status', '.seat-sheet-note-said', '.seat-sheet-notes-empty', '.seat-sheet-note-send',
  '.seat-sheet-note-cancel', '.seat-sheet-face',
];

// Text boxes to measure, read just before the one screenshot they are cropped from.
async function textBoxes(tab) {
  return tab.eval(`(() => {
    const out = [];
    for (const sel of ${JSON.stringify(TEXT)}) {
      for (const el of document.querySelectorAll('#seat-sheet ' + sel)) {
        if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') continue;
        if (!el.textContent.trim()) continue;
        const r = el.getBoundingClientRect();
        const box = document.getElementById('seat-sheet').getBoundingClientRect();
        const top = Math.max(r.top, box.top, 0);
        const bottom = Math.min(r.bottom, box.bottom, innerHeight);
        // Only what is painted: inside the sheet's scroll box and the viewport.
        if (r.width < 2 || bottom - top < Math.min(8, r.height)) continue;
        out.push({ sel, text: el.textContent.trim().slice(0, 40), x: r.left, y: top, w: r.width, h: bottom - top });
      }
    }
    return out;
  })()`);
}

// Contrast of each box, cropped from the same full screenshot, so a timer that changes the sheet
// mid-measure cannot mix two states (the device scale is 1, so CSS px are image px).
function contrastIn(png, boxes) {
  return boxes.map((box) => {
    const x0 = Math.max(0, Math.floor(box.x));
    const y0 = Math.max(0, Math.floor(box.y));
    const w = Math.max(1, Math.min(png.width - x0, Math.round(box.w)));
    const h = Math.max(1, Math.min(png.height - y0, Math.round(box.h)));
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const from = ((y0 + y) * png.width + x0) * 4;
      data.set(png.data.subarray(from, from + w * 4), y * w * 4);
    }
    return { sel: box.sel, text: box.text, ...paintedContrast({ width: w, height: h, data }) };
  });
}

// One painted pixel against another on the same row: a control edge or focus ring against the sheet.
async function edgeContrast(tab, { x, y, inside, outside }) {
  const left = Math.max(0, Math.floor(Math.min(inside, outside)));
  const width = Math.ceil(Math.max(inside, outside)) - left + 1;
  const shot = await tab.send('Page.captureScreenshot', { format: 'png', clip: { x: left, y: Math.floor(y), width, height: 1, scale: 1 } });
  const png = decodePng(Buffer.from(shot.data, 'base64'));
  const at = (px) => { const i = (Math.floor(px) - left) * 4; return [png.data[i], png.data[i + 1], png.data[i + 2]]; };
  const hex = (c) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  const a = at(inside);
  const b = at(outside);
  return { x, ratio: Math.round(ratio(lum(...a), lum(...b)) * 100) / 100, edge: hex(a), ground: hex(b) };
}

// Console errors, uncaught exceptions and failed loads, from any source, while the page runs.
function watchConsole(tab, journal = () => {}) {
  const errors = [];
  tab.ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.method === 'Runtime.exceptionThrown') errors.push({ kind: 'exception', text: msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text });
    else if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(msg.params.type)) errors.push({ kind: 'console', text: msg.params.args?.map((a) => a.value ?? a.description).join(' ') });
    // Boot reports a lane that failed to load with console.warn (core/mount.js): that is a fault too.
    else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'warning' && /^Wave UI could not load/.test(msg.params.args?.[0]?.value ?? '')) {
      const entry = { kind: 'lane-load', text: msg.params.args.map((a) => a.value ?? a.description).join(' ') };
      errors.push(entry);
      journal(entry); // on disk at once: no later stall and retry can lose it
    }
    else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') errors.push({ kind: 'log', text: msg.params.entry.text, url: msg.params.entry.url ?? '' });
  });
  return errors;
}

async function key(tab, keyName, { code = keyName, text, modifiers = 0, windowsVirtualKeyCode } = {}) {
  const base = { key: keyName, code, modifiers, windowsVirtualKeyCode };
  await tab.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, text });
  await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
const ENTER = { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' };
const ESC = { code: 'Escape', windowsVirtualKeyCode: 27 };
const TAB = { code: 'Tab', windowsVirtualKeyCode: 9 };

// The stand-in figure: the entrance tableau's seat for that agent, made focusable for this run only,
// emitting 'agent:focus' on click or Enter as the stage lane's figures will. With no tableau seat
// on screen, a plain button stands in.
const FIGURE = (seat, label) => `(() => {
  const emit = (fig) => window.__agentRoomWave.bus.emit('agent:focus', { seat: '${seat}', rect: fig.getBoundingClientRect(), el: fig });
  let fig = document.querySelector('[data-seat-fixture="${seat}"]');
  if (fig) return true;
  fig = document.querySelector('#tableau .tableau-seat[data-seat="${seat}"]');
  const r = fig?.getBoundingClientRect();
  const middle = r && r.left + r.width / 2;
  if (!fig || r.width === 0 || middle < 0 || middle > innerWidth) {
    fig = document.createElement('button');
    fig.type = 'button';
    fig.textContent = '${label}';
    fig.setAttribute('style', 'position:fixed;left:24px;bottom:96px;z-index:65;padding:10px 12px;border-radius:999px;border:1px solid #7a8190;background:#23262d;color:#f4f1ea;font:600 13px system-ui');
    (document.querySelector('html.tableau-open #tableau') ?? document.body).append(fig);
  } else {
    fig.tabIndex = 0;
    fig.setAttribute('role', 'button');
    fig.setAttribute('aria-label', '${label}');
    fig.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); emit(fig); } });
  }
  fig.dataset.seatFixture = '${seat}';
  fig.addEventListener('click', () => emit(fig));
  return true;
})()`;

async function main() {
  const opts = args(process.argv.slice(2));
  fs.mkdirSync(opts.out, { recursive: true });
  fs.rmSync(path.join(opts.out, 'failed.jsonl'), { force: true }); // this run's failures only
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-shots-'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-chrome-'));
  fs.writeFileSync(path.join(data, 'chats.json'), JSON.stringify([{ id: 'shots', agent: 'claude', project: { kind: 'new', name: 'Shots' }, createdAt: '2026-12-05T17:00:00.000Z', messages: [] }]));
  let room;
  let browser;
  const roomOverflow = [];
  const measure = { checks: [], shots: [], roomOverflow };
  const fail = [];
  // A failed check is also on disk the moment it fails, so a run that dies later (a DevTools stall)
  // still shows it, and the browser test never retries it away.
  const check = (name, ok, detail) => {
    measure.checks.push({ name, ok, detail });
    if (ok) return;
    fail.push(`${name}: ${JSON.stringify(detail)}`);
    fs.appendFileSync(path.join(opts.out, 'failed.jsonl'), `${JSON.stringify({ name, detail })}\n`);
  };
  try {
    const port = await freePort();
    room = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), DATA_DIR: data }, stdio: 'ignore' });
    const chrome = chromePath();
    const headless = /headless_shell$/.test(chrome) ? [] : ['--headless=new'];
    browser = spawn(chrome, [...headless, ...CHROME_FLAGS, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    console.log(`room pid ${room.pid} on ${HOST}:${port}; chrome pid ${browser.pid}`);
    const base = `http://${HOST}:${port}`;
    await waitFor(() => fetch(base + '/').then((r) => r.ok), 15000, 'the room');
    const devtools = await waitFor(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15000, 'Chrome');
    await pause(500); // the first tab settles before DevTools attaches
    const target = await waitFor(() => fetch(`http://${HOST}:${devtools}/json/list`).then((r) => r.json()).then((t) => t.find((x) => x.type === 'page')), 15000, 'a tab');
    const tab = new Tab(target.webSocketDebuggerUrl, 60_000);
    await tab.open();
    await tab.send('Page.enable');
    await tab.send('Runtime.enable');
    await tab.send('Log.enable');
    const consoleErrors = watchConsole(tab, (entry) => fs.appendFileSync(path.join(opts.out, 'failed.jsonl'), `${JSON.stringify({ name: 'a wave lane did not load', detail: entry })}\n`));
    // While the loading state is shot, the real scene store's read is held unanswered.
    const held = new Set();
    tab.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Fetch.requestPaused' && /\/api\/room-scene/.test(msg.params.request.url)) held.add(msg.params.requestId);
    });

    // When the scene store itself reports a failed read (its own 8 s timeout), on the page clock and
    // from the document's first line, so no setup wait can miss it.
    await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      window.__sceneErrorAt = null;
      const dispatch = EventTarget.prototype.dispatchEvent;
      EventTarget.prototype.dispatchEvent = function (event) {
        if (event?.type === 'scene:update' && event.detail?.error && !event.detail?.snapshot && window.__sceneErrorAt === null) window.__sceneErrorAt = performance.now();
        return dispatch.call(this, event);
      };
    })()` });
    for (const hour of opts.hours) {
      const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(hour) });
      for (const [width, height] of VIEWPORTS) {
        const tag = `${String(hour).padStart(2, '0')}h-${width}x${height}`;
        await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 720 });
        // The sheet's layout, to wait until reads have landed and nothing moves.
        const shape = () => tab.eval("(() => { const s = document.getElementById('seat-sheet'); if (!s || s.hidden) return 'closed'; const r = s.getBoundingClientRect(); return [s.dataset.state, r.top, r.height, s.scrollHeight, s.textContent.length - (s.querySelector('.seat-sheet-live')?.textContent.length ?? 0)].join(','); })()");
        const settle = async () => {
          let last = await shape();
          for (let i = 0; i < 20; i++) {
            await pause(300);
            const now = await shape();
            if (now === last) return now;
            last = now;
          }
          return last;
        };
        // quick: no settle wait (the loading state lasts ~3 s by design); soft: an unstable capture
        // is returned as false for a retry instead of failing the run.
        // accept: a last say, after the capture and before anything is written or recorded.
        const shoot = async (state, { quick = false, soft = false, accept = null } = {}) => {
          await pause(quick ? 300 : 200); // past the 140 ms entrance either way
          const stable = quick ? await shape() : await settle();
          const boxes = await textBoxes(tab);
          const shot = await tab.send('Page.captureScreenshot', { format: 'png' });
          const after = await shape();
          if (soft && after !== stable) return false;
          const file = `${state}-${tag}.png`;
          const bytes = Buffer.from(shot.data, 'base64');
          const layout = await tab.eval(`(() => {
            const s = document.getElementById('seat-sheet');
            const r = s && !s.hidden ? s.getBoundingClientRect() : null;
            const scrollWidth = document.documentElement.scrollWidth;
            // What the room overflows by on its own (the stage's light at 1600 does, on main): the
            // sheet taken out for one synchronous measure, never painted that way.
            let room = scrollWidth;
            if (r) { s.style.display = 'none'; room = document.documentElement.scrollWidth; s.style.removeProperty('display'); }
            return { scrollWidth, room, innerWidth, layout: s?.dataset.layout ?? null,
              sheet: r && { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) } };
          })()`);
          // Last say after the layout is sampled, so an accepted image never pairs with a later state.
          if (accept && !(await accept())) return false;
          fs.writeFileSync(path.join(opts.out, file), bytes);
          // Checklist: no sideways scroll from the sheet. Room overflow without the sheet is recorded, not the sheet's.
          check(`${file} the sheet adds no sideways scroll`, layout.scrollWidth <= Math.max(layout.innerWidth, layout.room), layout);
          if (layout.room > layout.innerWidth) roomOverflow.push({ file, room: layout.room, innerWidth: layout.innerWidth });
          if (layout.sheet) check(`${file} sheet inside viewport`, layout.sheet.left >= 0 && layout.sheet.top >= 0 && layout.sheet.right <= width && layout.sheet.bottom <= height, layout.sheet);
          const contrast = layout.sheet ? contrastIn(decodePng(bytes), boxes) : [];
          check(`${file} layout unchanged while measured`, after === stable, { stable, after });
          for (const row of contrast) check(`${file} contrast ${row.sel}`, row.ratio >= 4.5, row);
          measure.shots.push({ file, stable, ...layout, contrast });
          console.log(path.join(opts.out, file));
          return after === stable;
        };
        // Checklist 1, 2: every control in the sheet, focused in turn, shows a ring that lies whole
        // inside the sheet's scrollport and paints >= 3:1 against what is beside it.
        const ringCheck = async (label, least) => {
          // Rings are for keyboard users: one real Tab press puts Chrome in keyboard modality first
          // (after a mouse click, script focus rightly shows no :focus-visible ring).
          await tab.eval("document.getElementById('seat-sheet-title').focus(); true");
          await key(tab, 'Tab', TAB);
          const count = await tab.eval(`(() => {
            const sheet = document.getElementById('seat-sheet');
            window.__seatStops = [...sheet.querySelectorAll('button, a[href], textarea')]
              .filter((el) => !el.disabled && el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
            window.__seatFirst = document.activeElement;
            return window.__seatStops.length;
          })()`);
          check(`${label}: focus rings checked on every control`, count >= least, count);
          for (let i = 0; i < count; i++) {
            const stop = await tab.eval(`(() => {
              const sheet = document.getElementById('seat-sheet');
              const el = window.__seatStops[${i}];
              el.focus();
              const r = el.getBoundingClientRect();
              const box = sheet.getBoundingClientRect();
              const port = { left: box.left + sheet.clientLeft, top: box.top + sheet.clientTop };
              port.right = port.left + sheet.clientWidth;
              port.bottom = port.top + sheet.clientHeight;
              const style = getComputedStyle(el);
              const reach = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
              return { name: el.dataset.action || el.id || el.className, focused: document.activeElement === el && el.matches(':focus-visible'),
                style: style.outlineStyle, reach, x: r.left, y: r.top + r.height / 2,
                inside: r.left - reach >= port.left && r.right + reach <= port.right && r.top - reach >= port.top && r.bottom + reach <= port.bottom };
            })()`);
            // The ring is 2 px wide at a 2 px offset: x-3 is ring, x-5 the ground right beside it.
            const painted = await edgeContrast(tab, { x: stop.x, y: stop.y, inside: stop.x - 3, outside: stop.x - 5 });
            check(`${label}: ring on ${stop.name} shows, whole inside the scrollport, >= 3:1 painted`,
              stop.focused && stop.style !== 'none' && stop.reach >= 3 && stop.inside && painted.ratio >= 3, { ...stop, painted });
          }
          await tab.eval("(() => { const sheet = document.getElementById('seat-sheet'); sheet.scrollTop = 0; window.__seatFirst?.focus(); delete window.__seatStops; return true; })()");
        };

        // A fresh room with every scene read held: the sheet has no snapshot until the fixture arrives.
        const room = async () => {
          await tab.send('Page.navigate', { url: 'about:blank' });
          // Scene reads still paused from the page just left are failed outright: left paused they
          // pile up in Chrome's network service across rooms (net::ERR_INSUFFICIENT_RESOURCES).
          for (const requestId of held) await tab.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => null);
          held.clear();
          await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/room-scene*', requestStage: 'Request' }] });
          await tab.send('Page.navigate', { url: `${base}/#/` });
          await waitFor(() => tab.eval("!!(window.__agentRoomWave && document.getElementById('seat-sheet'))"), 45000, 'the seat lane from boot.js').catch(async (error) => {
            // What the page had, so a lane that never mounts is told apart from a slow start.
            const seen = await tab.eval("JSON.stringify({ url: location.href, ready: document.readyState, wave: Boolean(window.__agentRoomWave), sheet: Boolean(document.getElementById('seat-sheet')) })").catch(() => 'no answer');
            // A lane that boot reported as not loading is a fault, journalled now so no retry hides it.
            const unloaded = consoleErrors.filter((e) => e.kind === 'lane-load');
            if (unloaded.length) check(`${tag} the wave lanes load`, false, { seen, unloaded });
            throw new Error(`${error.message}; page ${seen}; console ${JSON.stringify(consoleErrors.slice(-5))}`);
          });
          // The entrance tableau, if open, steps aside so the room shows behind the sheet.
          await waitFor(() => tab.eval("!!document.querySelector('#tableau .tableau-seat[data-seat]')"), 8000, 'the seated figures').catch(() => null);
          await tab.eval(FIGURE('architect', 'Architect'));
          await tab.eval(FIGURE('claude', 'Claude Hub'));
          // State changes, timed in the page itself (not across DevTools round trips under load).
          await tab.eval(`(() => {
            const sheet = document.getElementById('seat-sheet');
            window.__seatStates = [];
            new MutationObserver(() => window.__seatStates.push([sheet.hidden ? 'closed' : sheet.dataset.state, performance.now()]))
              .observe(sheet, { attributes: true, attributeFilter: ['data-state', 'hidden'] });
            return true;
          })()`);
        };
        const errorsAt = consoleErrors.length;
        await room();
        if (hour === opts.hours[0]) await shoot('before');

        // Loading: the figure is entered before any snapshot exists. Enter on the figure, by keyboard.
        // Under heavy load the setup can outlast the scene store's own 8 s read timeout; the store then
        // publishes its error and the sheet rightly opens on Unknown, with nothing to shoot as loading.
        // A retry (from a fresh room, opened at once) is allowed only for that, a scene error published
        // before the sheet opened, or for a capture that did not hold loading throughout. Opening on
        // anything else fails at once.
        let shown = false;
        let why = null;
        for (let attempt = 0; attempt < 3 && !shown; attempt++) {
          if (attempt) await room();
          await tab.eval("document.querySelector('[data-seat-fixture=\"architect\"]').focus(); true");
          await key(tab, 'Enter', ENTER);
          await waitFor(() => tab.eval("document.getElementById('seat-sheet')?.hidden === false"), 10000, 'the sheet');
          check(`${tag} Enter focuses the sheet heading${attempt ? ` (fresh room, try ${attempt + 1})` : ''}`, await tab.eval("document.activeElement?.id === 'seat-sheet-title'"), null);
          // Classified by the first state the page itself saw on opening, not by a later read.
          const opened = await tab.eval(`(() => {
            const first = window.__seatStates.find(([state]) => state !== 'closed');
            return { state: first?.[0] ?? null, openAt: first?.[1] ?? null, errorAt: window.__sceneErrorAt };
          })()`);
          if (opened.state === 'loading') {
            // The image is loading only if nothing but loading happened from opening to the shot's end;
            // otherwise it is neither written nor recorded.
            let kept = true;
            const accept = async () => (kept = await tab.eval(`window.__seatStates.filter(([, at]) => at >= ${opened.openAt}).every(([state]) => state === 'loading')`));
            shown = await shoot('loading', { quick: true, soft: true, accept });
            why = shown ? null : { attempt, cause: kept ? 'the capture changed mid-shot' : 'loading ended before the shot finished' };
            continue;
          }
          why = { attempt, ...opened };
          const storeFailedFirst = opened.errorAt !== null && opened.openAt !== null && opened.errorAt <= opened.openAt;
          if (!storeFailedFirst) break; // opened on something other than loading with no excuse: a real failure
        }
        check(`${tag} the loading state is shown and shot before any reading`, shown, why);
        // Checklist 8: nothing says loading for long; with the room read held, Unknown within ~3 s of opening.
        const settled = await waitFor(() => tab.eval("document.getElementById('seat-sheet').dataset.state === 'unknown' && /did not answer/.test(document.querySelector('#seat-sheet .seat-sheet-about')?.textContent ?? '')"), 8000, 'loading to settle').catch(() => false);
        const took = await tab.eval(`(() => {
          const states = window.__seatStates;
          const closed = states.map(([state]) => state).lastIndexOf('closed');
          const start = states.findIndex(([state], i) => i > closed && state === 'loading');
          const end = states.findIndex(([state], i) => i > start && state === 'unknown');
          return start < 0 || end < 0 ? null : Math.round(states[end][1] - states[start][1]);
        })()`);
        check(`${tag} loading settles into Unknown within 4.5 s of opening (page clock)`, Boolean(settled) && took !== null && took <= 4500, { took });

        // Real data arrives as the scene lane publishes it.
        await tab.eval(`window.__agentRoomWave.bus.emit('scene:update', { snapshot: ${JSON.stringify(fixture(hour))}, seq: ${SEQ + 1} }); true`);
        await tab.send('Fetch.disable'); // held scene reads go on; their lower seq never replaces the fixture
        held.clear();
        await waitFor(() => tab.eval("document.querySelector('#seat-sheet .seat-sheet-note-banner')?.textContent && document.getElementById('seat-sheet').dataset.state === 'ready'"), 10000, 'real data');
        await shoot('real');
        // The face is the figures lane's portrait (on main since #254), painted with its features,
        // not an empty plate (a hidden sprite clips the whole bust away).
        const face = await tab.eval("(() => { const f = document.querySelector('#seat-sheet .seat-sheet-face'); const r = f.getBoundingClientRect(); return { kind: f.dataset.kind, x: r.left + r.width * 0.2, y: r.top + r.height * 0.2, w: r.width * 0.6, h: r.height * 0.6 }; })()");
        const faceShot = await tab.send('Page.captureScreenshot', { format: 'png', clip: { x: face.x, y: face.y, width: face.w, height: face.h, scale: 1 } });
        const facePaint = paintedContrast(decodePng(Buffer.from(faceShot.data, 'base64')));
        check(`${tag} the portrait shows the figure, not an empty plate`, face.kind === 'figure' && facePaint.ratio >= 3, { kind: face.kind, ...facePaint });
        await tab.eval("document.getElementById('seat-sheet-title').focus(); true");
        await key(tab, 'Tab', TAB);
        check(`${tag} Tab goes from heading to the first action`, await tab.eval("document.activeElement?.dataset.action === 'steer'"), await tab.eval('document.activeElement?.className'));
        // Checklist 2: every stop has a ring that is painted whole inside the sheet, >= 3:1.
        await ringCheck(`${tag} closed composer`, 6);
        await shoot('focus');
        const ring = await tab.eval("(() => { const r = document.activeElement.getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2 }; })()");
        const ringRow = await edgeContrast(tab, { x: ring.x, y: ring.y, inside: ring.x - 3, outside: ring.x - 8 });
        check(`${tag} focus ring >= 3:1 against the sheet (painted)`, ringRow.ratio >= 3, ringRow);
        const edge = await tab.eval("(() => { const b = [...document.querySelectorAll('#seat-sheet .seat-sheet-act')].find((x) => x.dataset.action === 'open-thread' || x.closest('[data-action]')?.dataset.action === 'open-thread'); if (!b) return { missing: [...document.querySelectorAll('#seat-sheet [data-action]')].map((x) => x.tagName + ':' + x.dataset.action), hidden: document.getElementById('seat-sheet').hidden }; const r = b.getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2 }; })()");
        if (!edge || edge.missing) throw new Error(`no Open thread button: ${JSON.stringify(edge)}`);
        const edgeRow = await edgeContrast(tab, { x: edge.x, y: edge.y, inside: edge.x + 0.5, outside: edge.x - 5 });
        check(`${tag} action button edge >= 3:1 against the sheet (painted)`, edgeRow.ratio >= 3, edgeRow);
        measure.shots.at(-1).edges = { ring: ringRow, button: edgeRow };
        // A live update that removes the focused action moves focus to the heading.
        await tab.eval("document.querySelector('#seat-sheet [data-action=\"proof\"] button, #seat-sheet button[data-action=\"proof\"]').focus(); true");
        const fewer = fixture(hour);
        fewer.seats[0].actions = fewer.seats[0].actions.filter((a) => a.id !== 'proof');
        await tab.eval(`window.__agentRoomWave.bus.emit('scene:update', { snapshot: ${JSON.stringify(fewer)}, seq: ${SEQ + 2} }); true`);
        check(`${tag} removed action hands focus to the heading`, await tab.eval("document.activeElement?.id === 'seat-sheet-title'"), null);
        await key(tab, 'Escape', ESC);
        check(`${tag} Esc closes and returns focus to the figure`, await tab.eval("document.getElementById('seat-sheet').hidden && document.activeElement?.dataset.seatFixture === 'architect'"), null);
        await tab.eval(`window.__agentRoomWave.bus.emit('scene:update', { snapshot: ${JSON.stringify(fixture(hour))}, seq: ${SEQ + 3} }); true`);

        // Unknown: a seat the room has no evidence for.
        await tab.eval("document.querySelector('[data-seat-fixture=\"claude\"]').click(); true");
        await waitFor(() => tab.eval("document.getElementById('seat-sheet-title').textContent === 'Claude Hub'"), 10000, 'the Claude Hub sheet');
        await shoot('unknown');
        await key(tab, 'Escape', ESC);

        // Steer queued: key 1, type, Ctrl+Enter; the note goes to the real steer queue. Each size
        // sends its own words, so the queue shown later lists different notes, not one note thrice.
        const draftNote = DRAFTS[shotRound++ % DRAFTS.length];
        await tab.eval("document.querySelector('[data-seat-fixture=\"architect\"]').click(); true");
        await key(tab, '1', { code: 'Digit1', text: '1', windowsVirtualKeyCode: 49 });
        await waitFor(() => tab.eval("document.activeElement?.id === 'seat-sheet-note-text'"), 10000, 'the composer');
        await tab.eval(`(() => { const t = document.getElementById('seat-sheet-note-text'); t.focus(); t.value = ${JSON.stringify(draftNote)}; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
        // Checklist 10 (critic P1): one Esc from the composer closes the sheet; the draft is kept.
        await key(tab, 'Escape', ESC);
        check(`${tag} Esc in the composer closes the sheet`, await tab.eval("document.getElementById('seat-sheet').hidden === true"), null);
        await tab.eval("document.querySelector('[data-seat-fixture=\"architect\"]').click(); true");
        await waitFor(() => tab.eval("document.getElementById('seat-sheet')?.hidden === false"), 20000, 'the sheet again');
        if (await tab.eval("document.getElementById('seat-sheet-note').hidden")) await key(tab, '1', { code: 'Digit1', text: '1', windowsVirtualKeyCode: 49 });
        check(`${tag} the draft is still there after Esc`, await waitFor(() => tab.eval(`document.getElementById('seat-sheet-note-text').value === ${JSON.stringify(draftNote)}`), 5000, 'the draft').catch(() => false), null);
        await tab.eval("document.getElementById('seat-sheet-note-text').focus(); true");
        await key(tab, 'Enter', { ...ENTER, modifiers: 2 });
        const sent = await waitFor(() => tab.eval("document.getElementById('seat-sheet-note-text').value === '' && document.getElementById('seat-sheet-note').hidden && /Waiting for Architect/.test(document.querySelector('#seat-sheet .seat-sheet-note-status')?.textContent ?? '')"), 15000, 'a queued note').catch(() => false);
        check(`${tag} Ctrl+Enter queues the note and clears the draft`, sent, null);
        await key(tab, '1', { code: 'Digit1', text: '1', windowsVirtualKeyCode: 49 });
        await shoot('steer-queued');

        // Steer failed: the queue refuses the note (a 400 carrying the queue's own error words).
        // Steer unsure: the connection resets after the request left; the draft stays.
        const outcomes = [
          ['steer-failed', 'Hold the merge until the screenshots are in.', (id) => tab.send('Fetch.fulfillRequest', {
            requestId: id, responseCode: 400, responseHeaders: [{ name: 'content-type', value: 'application/json; charset=utf-8' }],
            body: Buffer.from(JSON.stringify({ error: 'A steer note is one line.' })).toString('base64'),
          }), /^Not sent · A steer note is one line\.$/],
          ['steer-unsure', 'Rebase on main before the review.', (id) => tab.send('Fetch.failRequest', { requestId: id, errorReason: 'ConnectionReset' }), /^Not sure it arrived/],
        ];
        const injected = new Set();
        for (const [state, words, answer, expect] of outcomes) {
          const from = consoleErrors.length;
          await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/steer/architect', requestStage: 'Request' }] });
          const prior = tab.ws.onmessage;
          const intercepted = new Promise((resolve) => {
            tab.ws.onmessage = (event) => {
              const msg = JSON.parse(event.data);
              if (msg.method === 'Fetch.requestPaused') {
                tab.ws.onmessage = prior;
                answer(msg.params.requestId).then(resolve, resolve);
                return;
              }
              prior(event);
            };
          });
          await tab.eval(`(() => { const t = document.getElementById('seat-sheet-note-text'); t.focus(); t.value = ${JSON.stringify(words)}; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
          const send = await tab.eval("(() => { const r = document.querySelector('#seat-sheet .seat-sheet-note-send').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()");
          for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x: send.x, y: send.y, button: 'left', clickCount: 1 });
          const paused = await Promise.race([intercepted.then(() => true), pause(20_000).then(() => false)]);
          tab.ws.onmessage = prior;
          check(`${tag} ${state}: the send was intercepted`, paused, null);
          await tab.send('Fetch.disable');
          const shown = paused && await waitFor(() => tab.eval(`${expect}.test(document.querySelector('#seat-sheet .seat-sheet-note-result')?.textContent ?? '') && document.getElementById('seat-sheet-note-text').value === ${JSON.stringify(words)}`), 20000, state).catch(() => false);
          check(`${tag} ${state}: outcome shown and draft kept`, Boolean(shown), await tab.eval("document.querySelector('#seat-sheet .seat-sheet-note-result')?.textContent"));
          const inView = await tab.eval(`(() => {
            const sheet = document.getElementById('seat-sheet');
            const r = sheet.querySelector('.seat-sheet-note-result').getBoundingClientRect();
            const b = sheet.getBoundingClientRect();
            return { ok: r.height > 0 && r.top >= b.top && r.bottom <= b.top + sheet.clientHeight && r.bottom <= innerHeight, result: [Math.round(r.top), Math.round(r.bottom)], port: [Math.round(b.top), Math.round(b.top + sheet.clientHeight)] };
          })()`);
          check(`${tag} ${state}: the outcome line is in view, not below the sheet's fold`, inView.ok, inView);
          await shoot(state);
          // Exempt only the one failure this flow injected: a log entry for exactly this request.
          const own = consoleErrors.slice(from).find((e) => e.kind === 'log' && /\/api\/steer\/architect$/.test(e.url));
          if (own) injected.add(own);
          if (state === 'steer-failed') {
            await ringCheck(`${tag} open composer`, 9);
            // Critic round 5 (checklist 4): with the composer open the sheet is at its tallest; when
            // anchored over a figure row with room above it, its foot stays above the figure's head.
            const clear = await tab.eval(`(() => {
              const s = document.getElementById('seat-sheet');
              const f = document.querySelector('[data-seat-fixture="architect"]').getBoundingClientRect();
              const r = s.getBoundingClientRect();
              const above = f.top - 12 - 16;
              const applies = s.dataset.layout === 'anchored' && above >= 280;
              return { layout: s.dataset.layout, applies, sheetBottom: Math.round(r.bottom), figureTop: Math.round(f.top), ok: !applies || r.bottom <= f.top - 11 };
            })()`);
            check(`${tag} the open composer keeps the sheet clear of the figure row`, clear.ok, clear);
          }
        }
        // Critic round 8 (checklist 12, 20): in a browser without AbortSignal.any, a background queue
        // read still ends with its opening, on close and on a switch to another seat. The queue reads
        // are held unanswered so they are still pending when the opening ends.
        const patched = await tab.eval(`(() => {
          window.__keptAny = AbortSignal.any;
          AbortSignal.any = undefined;
          window.__keptFetch = window.fetch;
          window.__steerReads = [];
          window.fetch = (url, init) => {
            if (String(url).split('?')[0].endsWith('/api/steer')) window.__steerReads.push(init?.signal);
            return window.__keptFetch(url, init);
          };
          return true;
        })()`);
        if (patched !== true) throw new Error('the AbortSignal.any fallback setup did not run');
        await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/steer', requestStage: 'Request' }] });
        const backgroundRead = async (seq) => {
          const before = await tab.eval('window.__steerReads.length');
          await tab.eval(`window.__agentRoomWave.bus.emit('scene:update', { snapshot: ${JSON.stringify(fixture(hour))}, seq: ${SEQ} + ${seq} }); true`);
          await waitFor(() => tab.eval(`window.__steerReads.length > ${before}`), 10000, 'a background queue read');
          return before;
        };
        // Ended by the opening, not by the read's own 3 s deadline (which aborts with Error('timeout')).
        const ended = (index) => waitFor(() => tab.eval(`(() => {
          const signal = window.__steerReads[${index}];
          return signal.aborted ? (signal.reason?.message === 'timeout' ? 'its own deadline' : 'the opening') : null;
        })()`), 5000, 'the read to end').catch(() => 'still pending');
        // The read must still be pending when the opening ends: checked and acted on in one page task,
        // so a slow DevTools round trip cannot let the deadline win first. If it did, a fresh read.
        const endWhilePending = async (seq, act) => {
          for (let attempt = 0; attempt < 3; attempt++) {
            const index = await backgroundRead(seq + attempt);
            const pending = await tab.eval(`(() => { if (window.__steerReads[${index}].aborted) return false; ${act}; return true; })()`);
            if (pending) return ended(index);
          }
          return 'never pending at the action';
        };
        const esc = "document.getElementById('seat-sheet-title').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))";
        const closedEnds = await endWhilePending(10, esc); // the composer is open: a scene update re-reads the queue
        check(`${tag} without AbortSignal.any a background queue read ends on close`, closedEnds === 'the opening', { closedEnds });
        await tab.eval("document.querySelector('[data-seat-fixture=\"architect\"]').click(); true");
        await waitFor(() => tab.eval("document.getElementById('seat-sheet')?.hidden === false"), 20000, 'the sheet again');
        if (await tab.eval("document.getElementById('seat-sheet-note').hidden")) await key(tab, '1', { code: 'Digit1', text: '1', windowsVirtualKeyCode: 49 });
        await waitFor(() => tab.eval("document.getElementById('seat-sheet-note').hidden === false"), 10000, 'the composer');
        const switchEnds = await endWhilePending(20, "document.querySelector('[data-seat-fixture=\"claude\"]').click()");
        check(`${tag} without AbortSignal.any a background queue read ends on a seat switch`, switchEnds === 'the opening', { switchEnds });
        await tab.eval('(() => { AbortSignal.any = window.__keptAny; window.fetch = window.__keptFetch; return true; })()');
        await tab.send('Fetch.disable');
        await key(tab, 'Escape', ESC);
        // Checklist 11: the sheet only asks. A room where nothing takes the request: route requests
        // reach no listener (so a crossing lane on main cannot take them either). After 1 s the hash,
        // the sheet and the entrance are all as they were, and it says so where the user is looking.
        await tab.eval("document.querySelector('[data-seat-fixture=\"architect\"]').click(); true");
        await waitFor(() => tab.eval("document.getElementById('seat-sheet')?.hidden === false"), 10000, 'the sheet');
        const before = await tab.eval("JSON.stringify({ hash: location.hash, entrance: document.documentElement.classList.contains('tableau-open') })");
        // A probe proves the keeping works: it must see no request while kept, and requests again after.
        check(`${tag} route requests can be kept from every listener`, await tab.eval(`(() => {
          const bus = window.__agentRoomWave.bus;
          window.__routeAsks = 0;
          if (!window.__routeProbe) window.__routeProbe = bus.on('room:navigate', (detail) => { if (detail?.via) window.__routeAsks += 1; });
          window.__keptEmit = bus.emit;
          bus.emit = function (type, detail) { if (type === 'room:navigate' && detail?.via) return; return window.__keptEmit.call(this, type, detail); };
          return true;
        })()`) === true);
        // Scrolled to the far end of the sheet, so the line has to come into view to be seen.
        await tab.eval("(() => { const sheet = document.getElementById('seat-sheet'); sheet.scrollTop = sheet.scrollHeight; document.getElementById('seat-sheet-title').focus({ preventScroll: true }); return true; })()");
        await key(tab, '2', { code: 'Digit2', text: '2', windowsVirtualKeyCode: 50 });
        await pause(1000);
        const unhandled = await tab.eval(`(() => {
          const sheet = document.getElementById('seat-sheet');
          const status = sheet.querySelector('.seat-sheet-nav-status');
          const r = status.getBoundingClientRect();
          const box = sheet.getBoundingClientRect();
          return { hash: location.hash, entrance: document.documentElement.classList.contains('tableau-open'),
            sheet: !sheet.hidden, status: status && !status.hidden ? status.textContent : null,
            inView: r.height > 0 && r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5,
            focus: document.activeElement?.id || null };
        })()`);
        const was = JSON.parse(before);
        check(`${tag} an unhandled route leaves the hash, the sheet and the entrance as they were`,
          unhandled.hash === was.hash && unhandled.entrance === was.entrance && unhandled.sheet && unhandled.status === 'Can’t open that from here yet.', { was, ...unhandled });
        check(`${tag} the "can't open" line is in view inside the sheet, and focus stays`, unhandled.inView && unhandled.focus === 'seat-sheet-title', unhandled);
        await shoot('route-unhandled');
        // From an evidence link at the far end of a sheet too short to show both (a short viewport):
        // the link that asked keeps focus and stays in view (the live region still says the line).
        const fromLink = await tab.eval(`(() => {
          const sheet = document.getElementById('seat-sheet');
          const links = [...sheet.querySelectorAll('.seat-sheet-ev-link[href^="#"]')];
          const link = links.at(-1);
          if (!link) return { link: false };
          const kept = sheet.style.maxHeight;
          sheet.style.maxHeight = '200px';
          sheet.scrollTop = sheet.scrollHeight;
          link.focus({ preventScroll: true });
          link.click();
          const box = sheet.getBoundingClientRect();
          const status = sheet.querySelector('.seat-sheet-nav-status').getBoundingClientRect();
          const r = link.getBoundingClientRect();
          const inside = (q) => q.height > 0 && q.top >= box.top - 0.5 && q.bottom <= box.bottom + 0.5;
          const out = { link: true, focusKept: document.activeElement === link, linkInView: inside(r), statusInView: inside(status),
            bothFit: r.bottom - status.top <= sheet.clientHeight, hash: location.hash };
          sheet.style.maxHeight = kept;
          return out;
        })()`);
        check(`${tag} a "can't open" from an evidence link keeps the link focused and in view`,
          fromLink.link && !fromLink.bothFit /* really too short for both */ && fromLink.focusKept && fromLink.linkInView && fromLink.hash === JSON.parse(before).hash, fromLink);
        const asksWhileKept = await tab.eval('window.__routeAsks');
        await tab.eval('(() => { window.__agentRoomWave.bus.emit = window.__keptEmit; return true; })()');
        check(`${tag} no listener saw a route request while they were kept`, asksWhileKept === 0, { asksWhileKept });
        // Checklist 9: with a crossing taking the request (a stand-in that commits the hash, as #255
        // does), Open thread shows the real chat, not behind the entrance.
        await tab.eval(`(() => {
          window.__agentRoomWave.bus.on('room:navigate', (detail) => {
            if (!detail?.via) return;
            detail.handled = true;
            location.hash = detail.to;
          });
          return true;
        })()`);
        await tab.eval("document.getElementById('seat-sheet-title').focus(); true");
        await key(tab, '2', { code: 'Digit2', text: '2', windowsVirtualKeyCode: 50 });
        const asksAfter = await tab.eval('window.__routeAsks');
        check(`${tag} route requests reach listeners again after keeping`, asksAfter >= 1, { asksAfter });
        // Visible means painted where the user looks: not hidden, not behind the entrance tableau.
        const threadOpen = await waitFor(() => tab.eval(`(() => {
          const view = document.getElementById('view-thread');
          if (location.hash !== '#/threads/shots' || !view || view.hidden) return false;
          if (document.documentElement.classList.contains('tableau-open') || getComputedStyle(view).visibility !== 'visible') return false;
          const r = view.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 200));
          return r.width > 0 && r.height > 0 && view.contains(hit);
        })()`), 20000, 'the thread').catch(() => false);
        check(`${tag} Open thread opens the thread when the crossing takes the request`, Boolean(threadOpen), await tab.eval(`(() => {
          const view = document.getElementById('view-thread');
          const r = view?.getBoundingClientRect();
          const hit = r && document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 200));
          return { hash: location.hash, hidden: view?.hidden, entrance: document.documentElement.classList.contains('tableau-open'),
            visibility: view && getComputedStyle(view).visibility, rect: r && [r.left, r.top, r.width, r.height].map(Math.round),
            hit: hit && (hit.id || hit.className || hit.tagName), hitPath: hit && [...function* up(n) { while (n) { yield n.id || n.tagName; n = n.parentElement; } }(hit)].slice(0, 6).join('<') };
        })()`));
        // Critic round 5 (checklist 9): Answer its ask from the entrance opens the inbox where the user
        // looks, not a modal the entrance keeps invisible. A fresh room, so the entrance is open again.
        await room();
        await tab.eval(`window.__agentRoomWave.bus.emit('scene:update', { snapshot: ${JSON.stringify(fixture(hour))}, seq: ${SEQ + 3} }); true`);
        await tab.send('Fetch.disable');
        held.clear();
        const fromEntrance = await tab.eval("document.documentElement.classList.contains('tableau-open')");
        await tab.eval("document.querySelector('[data-seat-fixture=\"architect\"]').click(); true");
        await waitFor(() => tab.eval("document.getElementById('seat-sheet')?.hidden === false && !!document.querySelector('#seat-sheet [data-action=\"inbox-ask\"]')"), 20000, 'the sheet with its ask');
        await tab.eval("document.getElementById('seat-sheet-title').focus(); true");
        await key(tab, '3', { code: 'Digit3', text: '3', windowsVirtualKeyCode: 51 });
        const inboxSeen = () => tab.eval(`(() => {
          const d = document.getElementById('lane9-inbox');
          const r = d?.getBoundingClientRect();
          const hit = r && document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 60));
          return { open: Boolean(d?.open), entrance: document.documentElement.classList.contains('tableau-open'),
            visibility: d && getComputedStyle(d).visibility, hit: Boolean(hit && d.contains(hit)), fromEntrance: ${fromEntrance} };
        })()`);
        const inboxOk = fromEntrance && await waitFor(async () => { const v = await inboxSeen(); return v.open && !v.entrance && v.visibility === 'visible' && v.hit; }, 20000, 'the inbox').catch(() => false);
        check(`${tag} Answer its ask opens the inbox, visible and in front`, Boolean(inboxOk), await inboxSeen());
        await key(tab, 'Escape', ESC);

        // Expected failures from the deliberate steer refusals (a 400 and a reset) are not errors of the sheet.
        const errors = consoleErrors.slice(errorsAt).filter((e) => !injected.has(e));
        check(`${tag} no console errors`, errors.length === 0, errors);
      }
      await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    }
    tab.ws.close();
  } finally {
    await Promise.all([stop(room), stop(browser)]);
    fs.rmSync(data, { recursive: true, force: true });
    fs.rmSync(profile, { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(opts.out, 'measure.json'), `${JSON.stringify(measure, null, 2)}\n`);
  if (fail.length) {
    console.error(`${fail.length} check(s) failed:\n${fail.join('\n')}`);
    process.exitCode = 1;
  } else console.log(`${measure.checks.length} checks passed`);
}

main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
