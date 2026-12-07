// Quiet-state audit: what the room's secondary views say while a read is slow, empty or failed.
// node scripts/quiet-states.mjs --out docs/screenshots/c3-e1/after [--views shelf,archive,artifacts,paper,brief]
//   [--modes slow,empty,500,offline,malformed,huge] [--sizes desktop,phone] [--hours 9,14,17.5,22] [--shots 22]
// Seeded room on 127.0.0.1, headless Chrome over the DevTools socket (CHROME, default google-chrome).
// Chrome's Fetch domain holds or rewrites the view's one GET; nothing else is touched. The room and Chrome
// are stopped by exact PID. Writes <out>/report.json and one PNG per view, mode and size at the --shots hour.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Tab, freePort } from './shots.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SIZES = { desktop: [1280, 900], phone: [390, 844], landscape: [568, 320], wide: [1600, 1000] };
export const HOURS = [9, 14, 17.5, 22];
export const MODES = ['slow', 'empty', '500', 'offline', 'malformed', 'huge'];
// Opt-in: a null answer, a paper whose part is null, and "race": the first read is held and then
// fails after a newer read has already painted (it must be dropped, not painted over the newer one).
export const EXTRA_MODES = ['null', 'badsections', 'race', 'pass'];
const FAILED = new Set(['500', 'offline', 'malformed', 'badsections']);
const RACE_MS = 4000;
const HELD_FIRST = new Set(['empty', '500', 'offline', 'malformed', 'null', 'badsections']);
const HOLD_MS = 3000;
// What a failed answer must never put on screen.
export const LEAKS = [/\bat \S+:\d+/, /\/Users\//, /ENOENT/, /Unexpected (token|end)|JSON\.parse|is not valid JSON/i, /TypeError|SyntaxError|Cannot read properties|Failed to fetch/];

const at = '2026-12-04T17:00:00.000Z';
const report = {
  since: '2026-12-04T09:00:00.000Z',
  sections: [{ label: 'Done', lines: ['Finished the shelf.'] }, { label: 'Open', lines: ['One card waits on the Deck.'] }],
  readAloud: 'While you were away. Done. Finished the shelf.',
};

// Each view: where it lives, the one GET it reads, how to bring it on screen, and its stand-in answers.
export const VIEWS = {
  shelf: {
    route: '/?entry=room#/',
    pattern: '*/api/shelf',
    region: '#shelf',
    empty: { products: [], archived: [] },
    huge: () => ({ products: Array.from({ length: 40000 }, (_, i) => ({ id: `p${i}`, name: `Page ${i}`, pitch: 'x'.repeat(200), localUrl: 'http://127.0.0.1:4310/' })), archived: [] }),
  },
  archive: {
    route: '/?entry=room#/',
    pattern: '*/api/chats?archived=1',
    region: '#archived-chats',
    // The list shows once he opens the Archived toggle; open it when there is one.
    // On a phone the sidebar is a popover behind "Chats & agents".
    // Done only once the toggle exists and the list is open (it opens at once, while the read is held).
    show: `(() => { const side = document.getElementById('phone-sidebar'); if (side?.popover && !side.matches(':popover-open')) side.showPopover();
      const t = document.querySelector('#archived-chats .f3-toggle'); if (!t) return false;
      if (t.getAttribute('aria-expanded') === 'false') t.click();
      const list = document.getElementById('archived-list'); return Boolean(list && !list.hidden); })()`,
    reopen: true,
    // race: archive a chat while the first read is held; the room's refresh must win over the stale read.
    again: `fetch('/api/chats/live/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(() => true)`,
    empty: [],
    huge: () => Array.from({ length: 30000 }, (_, i) => ({ id: `c${i}`, agent: 'claude', count: 2, project: { kind: 'new', name: `Chat ${i} ${'y'.repeat(200)}` } })),
  },
  artifacts: {
    route: '/?entry=room#/',
    pattern: '*/api/agents/claude',
    region: '#artifact-room',
    show: `(() => { const seat = document.querySelector('#agent-list [data-door="artifact"][data-agent="claude"]'); if (!seat) return false;
      seat.click(); const room = document.getElementById('artifact-room'); return Boolean(room && !room.hidden); })()`,
    // race: close the room and open the same seat again, so the first visit's read is the stale one.
    again: `(() => { document.getElementById('artifact-room-close')?.click(); document.querySelector('#agent-list [data-door="artifact"][data-agent="claude"]')?.click(); return true; })()`,
    empty: { id: 'claude' },
    huge: () => ({ id: 'claude', name: 'Claude', role: 'r'.repeat(5_000_000), tell: 't'.repeat(5_000_000) }),
  },
  paper: {
    route: '/?entry=room#/',
    pattern: '*/api/house/while-away',
    region: '.away-paper',
    loaded: report,
    empty: null,
    huge: () => ({ ...report, sections: Array.from({ length: 400 }, (_, i) => ({ label: `Part ${i}`, lines: Array.from({ length: 100 }, (_, j) => `Line ${j} ${'z'.repeat(200)}`) })) }),
  },
  // Audit only: <morning-brief> is src/ui/morning-brief.js, outside lane C3-E1.
  brief: {
    route: '/?entry=room#/',
    pattern: '*/api/morning-brief*',
    region: 'morning-brief',
    empty: {},
    huge: () => ({ pad: 'b'.repeat(10_000_000) }),
  },
};

const json = (value) => Buffer.from(JSON.stringify(value));
function answer(view, mode) {
  if (mode === 'empty') return { code: 200, body: json(view.empty) };
  if (mode === 'huge') return { code: 200, body: json(view.huge()) };
  if (mode === '500') return { code: 500, body: json({ error: "ENOENT: no such file or directory, open '/Users/room/data/x.json'\n    at Object.openSync (node:fs:573:18)" }) };
  if (mode === 'malformed') return { code: 200, body: Buffer.from('{"products": [{"id": ') };
  if (mode === 'null') return { code: 200, body: json(null) };
  if (mode === 'badsections') return { code: 200, body: json({ since: '2026-12-04T09:00:00.000Z', sections: [null] }) };
  return null;
}

// archived: how many archived chats the real server holds (the first is "Last week").
function seed(dir, archived = 1) {
  const old = Array.from({ length: archived }, (_, i) => ({
    id: i ? `old${i}` : 'old', agent: 'codex', project: { kind: 'new', name: i ? `Archived ${i}` : 'Last week' },
    createdAt: at, archivedAt: at, messages: [{ id: 'm1', role: 'user', at, text: 'Done here.' }],
  }));
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([
    { id: 'live', agent: 'claude', project: { kind: 'new', name: 'Quiet states' }, createdAt: at, messages: [] },
    ...old,
  ]));
  fs.writeFileSync(path.join(dir, 'shelf.json'), JSON.stringify([
    { id: 'room', name: 'Agent Room', pitch: 'A front door for Warren, on this Mac.', localUrl: 'http://127.0.0.1:4310/', color: '#e2b34d', createdAt: at },
    { id: 'deck', name: 'The Deck', pitch: 'Cards that wait on Warren.', createdAt: at },
  ]));
}

function preload(hour) {
  const target = Date.UTC(2026, 11, 4, Math.floor(hour) + 8, Math.round((hour % 1) * 60));
  return `(() => { const Real = Date; const shift = ${target} - Real.now();
    class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
    globalThis.Date = Pinned; let s = 0.5; Math.random = () => (s = (s * 9301 + 49297) % 233280 / 233280); })();`;
}

// Minimal PNG reader for Chrome's 8-bit RGB/RGBA, non-interlaced screenshots.
export function decodePng(buf) {
  let pos = 8; let width = 0; let height = 0; let type = 6; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos); const kind = buf.toString('latin1', pos + 4, pos + 8); const data = buf.subarray(pos + 8, pos + 8 + len);
    if (kind === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); type = data[9]; if (data[8] !== 8 || data[12]) throw new Error('unsupported png'); }
    if (kind === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const bpp = type === 6 ? 4 : 3; const stride = width * bpp; const raw = zlib.inflateSync(Buffer.concat(idat));
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]; const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0; const b = y ? out[(y - 1) * stride + x] : 0; const c = x >= bpp && y ? out[(y - 1) * stride + x - bpp] : 0;
      const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
      out[y * stride + x] = (line[x] + pred) & 255;
    }
  }
  return { width, height, bpp, pixels: out };
}

const lum = ([r, g, b]) => [r, g, b].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; })
  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
export const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

// Painted background = the most common pixel in the text's own box; foreground = its computed color.
async function paintedContrast(tab, texts) {
  let worst = null;
  for (const t of texts) {
    if (t.w < 2 || t.h < 2) continue;
    const shot = await tab.send('Page.captureScreenshot', { format: 'png', clip: { x: t.x, y: t.y, width: t.w, height: t.h, scale: 1 }, captureBeyondViewport: true });
    const png = decodePng(Buffer.from(shot.data, 'base64'));
    const counts = new Map();
    for (let i = 0; i < png.pixels.length; i += png.bpp) { const k = png.pixels.readUIntBE(i, 3); counts.set(k, (counts.get(k) || 0) + 1); }
    const bgKey = [...counts].sort((m, n) => n[1] - m[1])[0][0];
    const bg = [bgKey >> 16, (bgKey >> 8) & 255, bgKey & 255];
    const fg = t.color.slice(0, 3).map((v, i) => Math.round(v * t.color[3] + bg[i] * (1 - t.color[3])));
    const ratio = Math.round(contrast(fg, bg) * 100) / 100;
    if (!worst || ratio < worst.ratio) worst = { ratio, text: t.text.slice(0, 60), fg, bg };
  }
  return worst;
}

// Everything the user can read or press in the view, measured in the page.
const MEASURE = (region) => `(() => {
  const root = document.querySelector(${JSON.stringify(region)});
  if (root && !root.hidden) root.scrollIntoView({ block: 'nearest' });
  const box = root && !root.hidden ? root.getBoundingClientRect() : null;
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const rgba = (c) => { const m = c.match(/[\\d.]+/g).map(Number); return [m[0], m[1], m[2], m[3] ?? 1]; };
  const texts = []; const seen = [];
  if (root && box && box.height) {
    const walk = document.createTreeWalker(root.shadowRoot || root, NodeFilter.SHOW_TEXT);
    while (walk.nextNode() && seen.length < 400) {
      const node = walk.currentNode; const el = node.parentElement;
      if (!node.textContent.trim() || !el || el.closest('style') || !visible(el)) continue;
      seen.push(node.textContent.trim().slice(0, 200));
      const range = document.createRange(); range.selectNodeContents(node); const r = range.getBoundingClientRect();
      if (texts.length >= 12 || r.width < 2 || r.bottom < 0 || r.top > innerHeight) continue;
      texts.push({ text: node.textContent.trim(), color: rgba(getComputedStyle(el).color), x: r.x + scrollX, y: r.y + scrollY, w: Math.min(r.width, 600), h: Math.min(r.height, 200) });
    }
  }
  const scope = root ? (root.shadowRoot || root) : null;
  const status = scope ? [...scope.querySelectorAll('[role="status"],[role="alert"],[aria-live]')].filter(visible).map((el) => el.textContent.trim()).filter(Boolean) : [];
  const retry = scope ? [...scope.querySelectorAll('button')].find((b) => /retry|try again/i.test(b.textContent) && visible(b)) : null;
  const rr = retry?.getBoundingClientRect();
  return {
    present: Boolean(box && box.height),
    height: box ? Math.round(box.height) : 0,
    text: seen.join(' ').replace(/\\s+/g, ' ').slice(0, 400),
    nodes: scope ? scope.querySelectorAll('*').length : 0,
    status,
    busy: root?.getAttribute('aria-busy') ?? null,
    retry: rr ? { w: Math.round(rr.width), h: Math.round(rr.height) } : null,
    shimmer: root ? [...(root.shadowRoot || root).querySelectorAll('*')].some((el) => getComputedStyle(el).animationName !== 'none') : false,
    sideways: document.documentElement.scrollWidth > innerWidth,
    texts,
  };
})()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await check().catch(() => null); if (v) return v; await sleep(100); }
  throw new Error(`timed out waiting for ${what}`);
}

async function stop(child) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  const gone = new Promise((r) => child.once('exit', r));
  try { process.kill(child.pid); } catch { /* already gone */ }
  if (await Promise.race([gone.then(() => true), sleep(2000).then(() => false)])) return;
  try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
}

async function shoot(tab, region, file) {
  const clip = await tab.eval(`(() => { const el = document.querySelector(${JSON.stringify(region)}); if (!el || el.hidden) return null;
    el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); if (!r.width || !r.height) return null;
    const x = Math.max(0, r.x - 16), y = Math.max(0, r.y - 16);
    return { x: x + scrollX, y: y + scrollY, width: Math.min(innerWidth - x, r.width + 32), height: Math.min(innerHeight - y, r.height + 32, 900), scale: 1 }; })()`);
  const shot = await tab.send('Page.captureScreenshot', clip ? { format: 'png', clip } : { format: 'png' });
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
}

// One scenario: load the view with its GET answered per mode, read the screen, then press Retry once
// with the GET answering normally and see where focus lands.
async function scenario(tab, ctx, name, mode, { hour, size, shotDir, probe }) {
  const view = VIEWS[name];
  ctx.mode = mode; ctx.view = view; ctx.count = 0; ctx.held = []; ctx.released = false;
  await tab.send('Page.navigate', { url: 'about:blank' });
  await tab.send('Page.navigate', { url: ctx.base + view.route });
  await waitFor(() => tab.eval(`document.readyState === 'complete' && !!document.querySelector('#agent-list [data-door]')`), 15000, 'room');
  await sleep(1200); // the app binds its doors after the roster paints
  if (view.show) await waitFor(() => tab.eval(view.show), 8000, `${name} trigger`).catch(() => null);
  const result = { view: name, mode, hour, size };
  if (mode === 'race') {
    if (view.again) await tab.eval(view.again);
    await sleep(RACE_MS + 1000); // the held first read has now failed, after the newer one painted
  }
  // Empty and failed answers are held too, so the move from loading to that state is measured.
  if (HELD_FIRST.has(mode)) {
    await sleep(1300);
    const held = await tab.eval(MEASURE(view.region));
    result.held = { ...held, texts: undefined };
    ctx.released = true;
    for (const release of ctx.held.splice(0)) release();
    await sleep(HOLD_MS + 800);
    const landed = await tab.eval(MEASURE(view.region));
    result.shift = landed.height - held.height;
  }
  await sleep(mode === 'slow' ? 1000 : mode === 'huge' ? 4000 : 1500);
  if (view.reopen && mode !== 'slow') await tab.eval(view.show).catch(() => null);
  await sleep(300);
  const first = await tab.eval(MEASURE(view.region));
  if (shotDir) await shoot(tab, view.region, path.join(shotDir, `${name}-${mode}-${size}.png`));
  result.screen = { ...first, texts: undefined };
  result.leak = LEAKS.some((re) => re.test(first.text));
  // Contrast reads pixels; on a held read only the status line is measured before the answer lands.
  result.contrast = await paintedContrast(tab, mode === 'slow' ? first.texts.slice(0, 4) : first.texts).catch((error) => ({ error: error.message }));
  // A held read is let go only after the held screen is measured, and never before HOLD_MS.
  ctx.released = true;
  for (const release of ctx.held.splice(0)) release();
  if (mode === 'slow') {
    await sleep(HOLD_MS + 800);
    if (view.reopen) await tab.eval(view.show).catch(() => null);
    await sleep(300);
    const after = await tab.eval(MEASURE(view.region));
    result.loaded = { ...after, texts: undefined };
    result.shift = after.height - first.height;
    if (shotDir) await shoot(tab, view.region, path.join(shotDir, `${name}-loaded-${size}.png`));
  }
  if (FAILED.has(mode) || first.retry) {
    ctx.mode = 'pass';
    const pressed = await tab.eval(`(() => { const root = document.querySelector(${JSON.stringify(view.region)}); const scope = root?.shadowRoot || root;
      const b = scope && [...scope.querySelectorAll('button')].find((x) => /retry|try again/i.test(x.textContent)); if (!b) return false; b.focus(); b.click(); return true; })()`);
    if (pressed) {
      await sleep(1500);
      if (view.reopen) await tab.eval(view.show).catch(() => null);
      result.retried = await tab.eval(`(() => { const root = document.querySelector(${JSON.stringify(view.region)}); const a = document.activeElement;
        return { focusInView: Boolean(root && (root.contains(a) || root === a)), focus: a ? a.tagName + (a.id ? '#' + a.id : '') + ' ' + (a.textContent || '').trim().slice(0, 30) : null,
          text: root ? (root.shadowRoot || root).textContent.replace(/\\s+/g, ' ').trim().slice(0, 160) : '' }; })()`);
    } else result.retried = null;
  }
  if (probe) result.probe = await tab.eval(probe);
  return result;
}

// probe: an expression evaluated in the page at the end of every scenario (result.probe).
// archived: archived chats seeded into the real server; mode "pass" leaves every read alone.
export async function run({ out, views = Object.keys(VIEWS), modes = MODES, sizes = ['desktop', 'phone'], hours = HOURS, shots = 22, reducedMotion = false, probe, archived = 1 } = {}, chrome = process.env.CHROME || 'google-chrome') {
  let data; let profile; let room; let browser;
  try {
    data = fs.mkdtempSync(path.join(os.tmpdir(), 'room-quiet-'));
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'room-quiet-chrome-'));
    seed(data, archived);
    if (out) fs.mkdirSync(out, { recursive: true });
    const port = await freePort();
    room = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), DATA_DIR: data }, stdio: 'ignore' });
    browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--use-mock-keychain', '--password-store=basic', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    const base = `http://127.0.0.1:${port}`;
    await waitFor(() => fetch(base + '/').then((r) => r.ok), 15000, 'Agent Room');
    const devtools = await waitFor(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15000, 'Chrome');
    const target = await waitFor(() => fetch(`http://127.0.0.1:${devtools}/json/list`).then((r) => r.json()).then((t) => t.find((x) => x.type === 'page')), 15000, 'a tab');
    const tab = new Tab(target.webSocketDebuggerUrl, 30000);
    await tab.open();
    const ctx = { base, mode: 'pass', view: null, count: 0, held: [], released: true };
    const inner = tab.ws.onmessage;
    tab.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method !== 'Fetch.requestPaused') return inner(event);
      const { requestId, request } = msg.params;
      const view = ctx.view;
      const matches = view && request.method === 'GET' && new RegExp(`^${view.pattern.replace(/[.?]/g, '\\$&').replace(/\*/g, '.*')}$`).test(request.url);
      const pass = () => tab.send('Fetch.continueRequest', { requestId }).catch(() => {});
      if (!matches) return pass();
      const mode = ctx.mode;
      ctx.count += 1;
      if (mode === 'race' && ctx.count === 1) return void setTimeout(() => fulfill(requestId, answer(view, '500')), RACE_MS);
      const given = answer(view, mode) ?? (view.loaded !== undefined ? { code: 200, body: json(view.loaded) } : null);
      const reply = mode === 'offline'
        ? () => tab.send('Fetch.failRequest', { requestId, errorReason: 'InternetDisconnected' }).catch(() => {})
        : () => (given ? fulfill(requestId, given) : pass());
      if (mode === 'slow') {
        const at = Date.now();
        const later = () => setTimeout(reply, Math.max(0, HOLD_MS - (Date.now() - at)));
        return void (ctx.released ? later() : ctx.held.push(later));
      }
      if (HELD_FIRST.has(mode) && !ctx.released) return void ctx.held.push(reply);
      reply();
    };
    const fulfill = (requestId, given) => {
      tab.send('Fetch.fulfillRequest', { requestId, responseCode: given.code, responseHeaders: [{ name: 'content-type', value: 'application/json' }], body: given.body.toString('base64') }).catch(() => {});
    };
    await tab.send('Page.enable');
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*', requestStage: 'Request' }] });
    if (reducedMotion) await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const results = [];
    for (const size of sizes) {
      const [width, height] = SIZES[size];
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: size !== 'desktop' });
      for (const hour of hours) {
        const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(hour) });
        for (const name of views) {
          for (const mode of modes) {
            const shotDir = out && hour === shots ? out : null;
            results.push(await scenario(tab, ctx, name, mode, { hour, size, shotDir, probe }).catch((error) => ({ view: name, mode, hour, size, error: error.message })));
          }
        }
        await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      }
    }
    tab.ws.close();
    if (out) fs.writeFileSync(path.join(out, 'report.json'), `${JSON.stringify(results, null, 1)}\n`);
    return results;
  } finally {
    await Promise.all([stop(room), stop(browser)]);
    for (const dir of [data, profile]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function parseArgs(argv) {
  const opts = {};
  const list = (v) => String(v).split(',').map((s) => s.trim()).filter(Boolean);
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]; const next = () => argv[++i];
    if (flag === '--out') opts.out = next();
    else if (flag === '--views') opts.views = list(next());
    else if (flag === '--modes') opts.modes = list(next());
    else if (flag === '--sizes') opts.sizes = list(next());
    else if (flag === '--hours') opts.hours = list(next()).map(Number);
    else if (flag === '--shots') opts.shots = Number(next());
    else if (flag === '--reduced-motion') opts.reducedMotion = true;
    else throw new Error(`unknown flag ${flag}`);
  }
  for (const v of opts.views ?? []) if (!VIEWS[v]) throw new Error(`unknown view ${v}`);
  for (const m of opts.modes ?? []) if (![...MODES, ...EXTRA_MODES].includes(m)) throw new Error(`unknown mode ${m}`);
  for (const s of opts.sizes ?? []) if (!SIZES[s]) throw new Error(`unknown size ${s}`);
  return opts;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  run(opts).then((results) => {
    for (const r of results) {
      const s = r.screen ?? {};
      console.log([r.view, r.mode, r.size, r.hour, r.error ?? `"${s.text?.slice(0, 90)}"`, `status=${JSON.stringify(s.status)}`, `retry=${JSON.stringify(s.retry)}`,
        `contrast=${r.contrast?.ratio ?? r.contrast?.error}`, `nodes=${s.nodes}`, `h=${s.height}`, `leak=${r.leak}`, r.shift !== undefined ? `shift=${r.shift}` : '', r.retried ? `focus=${r.retried.focus}` : ''].join(' | '));
    }
  }, (error) => { console.error(error.message); process.exitCode = 1; });
}
