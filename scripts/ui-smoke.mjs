#!/usr/bin/env node
// Headless click-through smoke check for the room. No new dependency: Chrome over the DevTools socket, as in shots.mjs.
// npm run smoke:ui -- [--report out.json] [--only entrance|home|thread|inbox|shelf|profile] [--warn]
// Starts a scratch room on 127.0.0.1 with a temp DATA_DIR and the Board/Deck pointed at a closed port, seeds a small
// fixture, walks entrance -> Enter -> home -> sidebar thread -> inbox -> shelf -> seat profile at two sizes and four
// pinned Pacific hours, and probes extra Home widths and short thread deep links in the morning.
// Chrome: CHROME_PATH, else CHROME, else google-chrome.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Tab, freePort } from './shots.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STEPS = ['entrance', 'home', 'thread', 'inbox', 'shelf', 'profile'];
export const VIEWPORTS = [{ width: 1280, height: 900, mobile: false }, { width: 390, height: 844, mobile: true }];
export const HOURS = [9, 14, 17.5, 22];
export const MIN_CONTRAST = 4.5;

const EXTRA_VIEWPORTS = [
  { width: 320, height: 844, mobile: true, steps: ['entrance', 'home'] },
  { width: 720, height: 844, mobile: true, steps: ['entrance', 'home'] },
  { width: 568, height: 320, mobile: true, steps: ['thread'], deepLink: true },
  { width: 320, height: 568, mobile: true, steps: ['thread'], deepLink: true },
];

// Requests that fail on purpose when the Board and Deck are unreachable. Each needs a reason.
export const ALLOWED_FAILURES = [
  { path: /^\/api\/agents\/[a-z][a-z0-9-]*\/replay$/, status: [503], why: 'seat profile replay strip reads Board run events; with no Board it answers 503 and shows its empty line' },
];

// Map failures back to the Dec 4 click-through bugs. An explicit scenario takes priority over viewport-based hints.
export function bugFor(failure) {
  const phone = parseInt(failure.viewport, 10) <= 720;
  if (failure.check === 'direct-thread' || failure.check === 'home-width') return 'bug 2: phone shell, C1-L2';
  if (failure.check === 'held-send') return 'bug 3: phone thread, C1-L3';
  if (failure.check === 'walk' && failure.step === 'profile') return 'bug 4: seat profile, C1-L5';
  if (failure.check === 'shelf-strip') return 'bug 8: Shelf strip';
  if (failure.check === 'sideways-scroll') return phone ? 'bug 2: phone shell, C1-L2' : 'bug 1: held panel fit, C1-L1';
  if (failure.check === 'composer') return phone ? 'bug 3: phone thread, C1-L3' : 'bug 1: held panel fit, C1-L1';
  if (failure.check === 'contrast') return 'bug 10: text contrast';
  return null;
}

export function parseArgs(argv) {
  const opts = { report: null, only: null, warn: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`); return argv[++i]; };
    if (flag === '--report') opts.report = next();
    else if (flag === '--only') {
      opts.only = next();
      if (!STEPS.includes(opts.only)) throw new Error(`unknown step ${opts.only} (steps: ${STEPS.join(', ')})`);
    } else if (flag === '--warn') opts.warn = true;
    else throw new Error(`unknown flag ${flag}`);
  }
  return opts;
}

// --- colour and contrast (WCAG 2.x) ---

// Computed colours come back as rgb()/rgba(), or color(srgb r g b / a) when authored in a wide-gamut form.
export function parseColor(text) {
  const s = String(text ?? '').trim();
  if (s === 'transparent') return [0, 0, 0, 0];
  let m = s.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
  if (m) return [+m[1], +m[2], +m[3], alpha(m[4])];
  m = s.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/);
  if (m) return [m[1] * 255, m[2] * 255, m[3] * 255, alpha(m[4])];
  return null;
}
const alpha = (a) => (a == null ? 1 : a.endsWith('%') ? parseFloat(a) / 100 : +a);

// Paint `top` over an opaque `bottom`.
export const over = (top, bottom) => [0, 1, 2].map((i) => top[i] * top[3] + bottom[i] * (1 - top[3])).concat(1);

export function luminance([r, g, b]) {
  const lin = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(fg, bg) {
  const [a, b] = [luminance(fg), luminance(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

// sample: { color, opacity, layers: [[backgroundColor, hasBackgroundImage], ...] } from the text's element outward.
// Returns { ratio } or { skipped: reason }. Unpainted canvas is white.
// shortcut: assumes the DOM ancestors are what paints behind the text; absolutely placed overlays can differ.
export function sampleContrast(sample) {
  const fg = parseColor(sample.color);
  if (!fg) return { skipped: `colour ${sample.color}` };
  const stack = [];
  let opaque = false;
  for (const [bgText, image] of sample.layers) {
    if (image) return { skipped: 'transparent over image' };
    const bg = parseColor(bgText);
    if (!bg) return { skipped: `colour ${bgText}` };
    if (bg[3] > 0) stack.push(bg);
    if (bg[3] >= 1) { opaque = true; break; }
  }
  let bg = opaque ? stack.pop() : [255, 255, 255, 1];
  while (stack.length) bg = over(stack.pop(), bg);
  const text = [fg[0], fg[1], fg[2], fg[3] * (sample.opacity ?? 1)];
  return { ratio: contrastRatio(over(text, bg), bg) };
}

// --- layout checks ---

export const sidewaysScroll = ({ scrollWidth, innerWidth }) => scrollWidth > innerWidth;

export function composerOutside(rect, { width, height }) {
  if (!rect) return false;
  return rect.top < 0 || rect.left < 0 || rect.bottom > height + 0.5 || rect.right > width + 0.5;
}

// --- requests ---

export function allowedFailure({ url, status }) {
  let pathname;
  try { const u = new URL(url); pathname = u.pathname + u.search; } catch { return null; }
  return ALLOWED_FAILURES.find((rule) => rule.path.test(pathname) && rule.status.includes(status)) ?? null;
}

// --- reporting ---

export function formatFailure(f) {
  const bug = bugFor(f);
  return `FAIL [${f.viewport} ${clock(f.hour)}] ${f.step} · ${f.check}: ${f.detail}${bug ? ` (${bug})` : ''}`;
}

export const clock = (hour) => `${String(Math.floor(hour)).padStart(2, '0')}:${String(Math.round((hour % 1) * 60)).padStart(2, '0')}`;

export function summaryTable(rows) {
  const head = ['viewport', 'clock', 'step', 'result', 'text ok', 'skipped', 'ms'];
  const body = rows.map((r) => [r.viewport, clock(r.hour), r.step, r.failures ? `${r.failures} fail` : 'ok', String(r.checked), String(r.skipped), String(r.ms)]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((row) => row[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(head), line(widths.map((w) => '-'.repeat(w))), ...body.map(line)].join('\n');
}

// --- fixture ---

export function seed(dir) {
  const at = (m) => new Date(Date.UTC(2026, 11, 4, 17, m)).toISOString();
  const chat = (id, agent, name, text) => ({
    id, agent, project: { kind: 'new', name }, createdAt: at(0),
    messages: [
      { id: `${id}-1`, role: 'user', at: at(1), text },
      { id: `${id}-2`, role: 'agent', agent, at: at(2), text: 'Here is the short answer, then the detail.' },
    ],
  });
  const write = (file, value) => fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
  write('chats.json', [chat('smoke-a', 'claude', 'Smoke A', 'Does the room fit the phone?'), chat('smoke-b', 'grok', 'Smoke B', 'Morning sweep, please.')]);
  const row = (id, threadId, text) => ({ id, unread: true, at: at(3), threadId, from: 'warren', text, reason: 'assigned', key: null });
  write('inbox.json', { claude: [row('in-1', 'smoke-a', 'Check the held panel at 1280.')], grok: [row('in-2', 'smoke-b', 'Post the sweep.')] });
  write('coordinator.json', {
    cards: {
      'card-1': {
        id: 'card-1', kind: 'choice', prompt: 'Which layout ships first?', options: ['Phone', 'Desktop'], addressedTo: 'warren',
        from: 'claude', gateFlags: [], status: 'open', answer: null, answeredBy: null, grantsGate: false, createdAt: at(4), answeredAt: null,
      },
    },
  });
  // These chips fill the strip at 390px so an unconstrained strip cannot pass on short fixture names.
  write('shelf.json', ['Agent Room developer dashboard', 'Slate corrections and memory', 'Board mirror for room activity'].map((name, i) => ({
    id: `shelf-${i + 1}`, name, pitch: `${name} on this Mac`, localUrl: `http://127.0.0.1:4310/${i ? `p${i}` : ''}`, parked: false,
  })));
}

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

// One pass over the visible page: scroll width, the composer box, and one sample per distinct colour pairing.
const MEASURE = `(() => {
  const W = innerWidth, H = innerHeight;
  const seen = new Set(); const samples = [];
  const name = (el) => { const parts = []; for (let a = el; a && parts.length < 3 && a !== document.body; a = a.parentElement) { parts.unshift(a.id ? '#' + a.id : a.localName + (a.classList[0] ? '.' + a.classList[0] : '')); if (a.id) break; } return parts.join(' > '); };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = walker.nextNode());) {
    const text = n.nodeValue.trim(); if (!text) continue;
    const el = n.parentElement;
    if (!el || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const box = el.getBoundingClientRect(); if (box.width < 2 || box.height < 2) continue;
    const range = document.createRange(); range.selectNodeContents(n); const r = range.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.right <= 0 || r.top >= H || r.left >= W) continue;
    // Backgrounds from the text outward until one is opaque; opacity multiplies all the way up.
    const layers = []; let opacity = 1; let opaque = false;
    for (let a = el; a; a = a.parentElement) {
      const s = getComputedStyle(a); opacity *= +s.opacity;
      if (opaque) continue;
      layers.push([s.backgroundColor, s.backgroundImage !== 'none']);
      opaque = /^rgb\\(/.test(s.backgroundColor) || /^color\\(srgb [^/]*\\)$/.test(s.backgroundColor);
    }
    const color = getComputedStyle(el).color;
    const key = color + '|' + opacity.toFixed(2) + '|' + JSON.stringify(layers);
    if (seen.has(key)) continue; seen.add(key);
    samples.push({ text: text.slice(0, 40), where: name(el), color, opacity, layers });
  }
  const c = document.getElementById('composer');
  // Behind an open modal the composer is inert, so it is not checked there.
  const box = c && !document.querySelector('dialog:modal') && c.checkVisibility({ visibilityProperty: true }) && c.getBoundingClientRect();
  return {
    scrollWidth: document.documentElement.scrollWidth, innerWidth: W,
    composer: box && box.width > 0 ? { top: box.top, left: box.left, bottom: box.bottom, right: box.right } : null,
    samples,
  };
})()`;

const visible = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.checkVisibility(); })()`;
const click = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; })()`;

const control = (sel) => `(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el?.checkVisibility()) return null;
  const { left, top, right, bottom, width, height } = el.getBoundingClientRect();
  const hit = document.elementFromPoint(left + width / 2, top + height / 2);
  return { left, top, right, bottom, reachable: width > 0 && height > 0 && !el.disabled && el.contains(hit) };
})()`;

async function until(tab, expression, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await tab.eval(expression).catch(() => false)) return;
    await sleep(40);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openSidebar(tab) {
  if (await tab.eval(visible('.phone-sidebar-toggle'))) await tab.eval(click('.phone-sidebar-toggle'));
}

const threadReady = `${visible('#view-thread')} && !!document.querySelector('#log .msg')`;

// Each step moves the page from the previous step's state, as a person would click.
const WALK = {
  async entrance(tab, base) {
    await tab.send('Page.navigate', { url: 'about:blank' });
    await tab.send('Page.navigate', { url: `${base}/` });
    await until(tab, `document.documentElement.classList.contains('tableau-open') && ${visible('#tableau-enter')}`, 8000, 'the entrance');
  },
  async home(tab) {
    await tab.eval(click('#tableau-enter'));
    await until(tab, `!document.documentElement.classList.contains('tableau-open') && ${visible('#view-home')}`, 8000, 'home');
  },
  async thread(tab) {
    await openSidebar(tab);
    const link = '#threads button[data-key="thread:smoke-a"]';
    await until(tab, visible(link), 8000, 'the visible sidebar thread');
    await tab.eval(click(link));
    await until(tab, threadReady, 8000, 'the thread');
  },
  async inbox(tab) {
    await tab.eval(click('#lane9-open'));
    await until(tab, `!!document.querySelector('#lane9-inbox[open]')`, 8000, 'the inbox dialog');
  },
  async shelf(tab) {
    await tab.eval(`document.getElementById('lane9-inbox')?.close()`);
    await tab.eval(click('a.brand'));
    await until(tab, `${visible('#view-home')} && document.querySelectorAll('#shelf-rows > li').length >= 3`, 8000, 'three shelf rows');
    await tab.eval(`document.getElementById('shelf').scrollIntoView({ block: 'start', behavior: 'instant' })`);
  },
  async profile(tab) {
    await tab.eval(`scrollTo(0, 0)`);
    await openSidebar(tab);
    const seat = '#agent-list button[data-agent="claude"]';
    const profile = '#artifact-room .artifact-room-profile[href="#/agents/claude"]';
    await until(tab, visible(seat), 8000, 'the Claude seat');
    await tab.eval(click(seat));
    await tab.eval(click('#phone-sidebar:popover-open .phone-sidebar-close'));
    await until(tab, `${control(profile)}?.reachable`, 2000, 'a reachable Open profile link');
    await tab.eval(click(profile));
    await until(tab, visible('#view-agent'), 8000, 'the seat profile');
  },
};

async function openThreadLink(tab, base) {
  await tab.send('Page.navigate', { url: 'about:blank' });
  await tab.send('Page.navigate', { url: `${base}/#/threads/smoke-a` });
  await until(tab, `location.hash === '#/threads/smoke-a' && ${threadReady}`, 8000, 'the directly loaded thread');
}

async function checkLayout(tab, step, vp, m, fail) {
  const exactWidth = m.scrollWidth === m.innerWidth && m.innerWidth === vp.width;
  if (step === 'home' && vp.mobile) {
    if (!exactWidth) fail('home-width', `scrollWidth ${m.scrollWidth}, innerWidth ${m.innerWidth}, expected ${vp.width}px`);
  } else if (step === 'shelf' && vp.width === 390) {
    const strip = await tab.eval(`(() => {
      const list = document.querySelector('#shelf-rows[data-collapsed]');
      if (!list) return null;
      const { left, right } = list.getBoundingClientRect();
      return { left, right, scrollWidth: list.scrollWidth, clientWidth: list.clientWidth };
    })()`);
    if (!exactWidth || !strip || strip.left < 0 || strip.right > m.innerWidth || strip.scrollWidth <= strip.clientWidth) {
      fail('shelf-strip', `expected overflow inside the collapsed strip only (document ${m.scrollWidth}/${m.innerWidth}px, strip ${JSON.stringify(strip)})`);
    }
  } else if (sidewaysScroll(m)) {
    fail('sideways-scroll', `scrollWidth ${m.scrollWidth} > innerWidth ${m.innerWidth}`);
  }

  if (vp.deepLink) {
    const input = await tab.eval(control('#composer textarea'));
    if (!m.composer || composerOutside(m.composer, vp)) {
      fail('direct-thread', `expected the composer inside the viewport after scrolling (box: ${m.composer ? fmtBox(m.composer) : 'missing'})`);
    }
    if (!input?.reachable) fail('direct-thread', 'textarea is missing, disabled, offscreen or covered after scrolling');
    return;
  }

  if (composerOutside(m.composer, vp)) {
    fail('composer', `composer box ${fmtBox(m.composer)} outside ${vp.width}x${vp.height}`);
  }
  if (step === 'thread' && vp.width === 390) {
    const held = await tab.eval(`document.documentElement.dataset.held === 'circle'`);
    const send = await tab.eval(control('#composer #send'));
    if (!held || !send?.reachable || composerOutside(send, vp)) {
      fail('held-send', `expected a held thread with Send inside the viewport and reachable (held: ${held}, button: ${JSON.stringify(send)})`);
    }
  }
}

// --- the run ---

function findChrome(env = process.env) {
  return env.CHROME_PATH || env.CHROME || 'google-chrome';
}

function start(cmd, args, options) {
  const child = spawn(cmd, args, options);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => { child.on('error', () => {}); resolve(child); });
  });
}

// Stop by exact PID only. SIGTERM, then SIGKILL after 2 s.
async function stop(child) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  const gone = new Promise((r) => child.once('exit', r));
  try { process.kill(child.pid); } catch { return; }
  if (await Promise.race([gone.then(() => true), sleep(2000).then(() => false)])) return;
  try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
  await Promise.race([gone, sleep(1000)]);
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

export async function run(opts, log = console.log) {
  const t0 = Date.now();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-smoke-'));
  const data = path.join(tmp, 'data');
  const profile = path.join(tmp, 'chrome');
  fs.mkdirSync(data);
  fs.mkdirSync(profile);
  let room, browser;
  const children = [];
  const onSignal = (sig) => { for (const c of children) { try { process.kill(c.pid, 'SIGKILL'); } catch { /* gone */ } } process.exit(sig === 'SIGINT' ? 130 : 143); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const failures = [];
  const skipped = [];
  const rows = [];
  try {
    seed(data);
    const [port, closed] = [await freePort(), await freePort()];
    const nowhere = `http://127.0.0.1:${closed}`;
    // Only what the room needs: no hub, Slack or Codex keys reach the scratch room.
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), PORT: String(port), DATA_DIR: data, ROOM_BOARD_URL: nowhere, ROOM_DECK_URL: nowhere, BOARD_BASE_URL: nowhere, DECK_BASE_URL: nowhere };
    room = await start(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: 'ignore' });
    children.push(room);
    const chrome = findChrome();
    browser = await start(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' })
      .catch((err) => { throw new Error(`Chrome did not start (${chrome}): ${err.code ?? err.message}. Set CHROME_PATH.`); });
    children.push(browser);
    log(`room pid ${room.pid} on 127.0.0.1:${port}, chrome pid ${browser.pid}, Board/Deck at closed ${nowhere}`);
    const base = `http://127.0.0.1:${port}`;
    await waitFor(() => fetch(`${base}/`).then((r) => r.ok), 15000, 'Agent Room');
    const devtools = await waitFor(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15000, 'Chrome');
    const target = await waitFor(() => fetch(`http://127.0.0.1:${devtools}/json/list`).then((r) => r.json()).then((t) => t.find((x) => x.type === 'page')), 15000, 'a tab');
    const tab = new Tab(target.webSocketDebuggerUrl);
    await tab.open();

    // Events: console errors and failed requests, charged to whichever step is running.
    let here = null;
    const requests = new Map();
    const fail = (check, detail) => { if (here) { failures.push({ ...here, check, detail }); here.count++; } };
    const answer = tab.ws.onmessage;
    tab.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (!msg.method) return answer(event);
      const p = msg.params;
      if (msg.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
        fail('console-error', p.args.map((a) => a.value ?? a.description ?? a.type).join(' ').slice(0, 200));
      } else if (msg.method === 'Runtime.exceptionThrown') {
        fail('console-error', (p.exceptionDetails.exception?.description ?? p.exceptionDetails.text).split('\n')[0].slice(0, 200));
      } else if (msg.method === 'Network.requestWillBeSent') {
        requests.set(p.requestId, { url: p.request.url, method: p.request.method });
      } else if (msg.method === 'Network.responseReceived' && p.response.status >= 400) {
        const req = { ...requests.get(p.requestId), url: p.response.url, status: p.response.status };
        const rule = allowedFailure(req);
        if (rule) here?.allowed.add(`${req.status} ${new URL(req.url).pathname}`);
        else fail('request', `${req.method ?? 'GET'} ${new URL(req.url).pathname} -> ${req.status}`);
      } else if (msg.method === 'Network.loadingFailed' && !p.canceled && p.type !== 'EventSource') {
        const req = requests.get(p.requestId);
        if (req && new URL(req.url).protocol.startsWith('http')) fail('request', `${req.method} ${new URL(req.url).pathname} -> ${p.errorText}`);
      }
    };
    await Promise.all(['Page.enable', 'Runtime.enable', 'Network.enable'].map((m) => tab.send(m)));
    await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await tab.send('Emulation.setTimezoneOverride', { timezoneId: 'America/Los_Angeles' });

    for (const vp of [...VIEWPORTS, ...EXTRA_VIEWPORTS]) {
      const steps = vp.steps ?? STEPS;
      if (opts.only && !steps.includes(opts.only)) continue;
      const last = opts.only ? steps.indexOf(opts.only) : steps.length - 1;
      const viewport = `${vp.width}x${vp.height}`;
      await tab.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile });
      for (const hour of vp.steps ? [HOURS[0]] : HOURS) {
        const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(hour) });
        for (const step of steps.slice(0, last + 1)) {
          const checking = !opts.only || step === opts.only;
          const s0 = Date.now();
          here = checking ? { viewport, hour, step, count: 0, allowed: new Set() } : null;
          const row = { viewport, hour, step, failures: 0, checked: 0, skipped: 0, ms: 0 };
          try {
            if (vp.deepLink) await openThreadLink(tab, base);
            else await WALK[step](tab, base);
            await sleep(200);
            if (here) {
              if (vp.deepLink) {
                await tab.eval("document.getElementById('composer')?.scrollIntoView({ block: 'nearest', behavior: 'instant' })");
              }
              const m = await tab.eval(MEASURE);
              await checkLayout(tab, step, vp, m, fail);
              for (const sample of m.samples) {
                const result = sampleContrast(sample);
                if (result.skipped) { row.skipped++; skipped.push({ viewport, hour, step, where: sample.where, text: sample.text, why: result.skipped }); continue; }
                row.checked++;
                if (result.ratio < MIN_CONTRAST) fail('contrast', `${result.ratio.toFixed(2)}:1 "${sample.text}" at ${sample.where} (${sample.color})`);
              }
            }
          } catch (err) {
            if (here) fail(vp.deepLink ? 'direct-thread' : 'walk', err.message);
            else throw new Error(`${viewport} ${clock(hour)} ${step}: ${err.message}`);
          }
          if (here) {
            row.failures = here.count;
            row.allowed = [...here.allowed];
            row.ms = Date.now() - s0;
            rows.push(row);
          }
          here = null;
        }
        await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      }
    }
    tab.ws.close();
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await Promise.all([stop(room), stop(browser)]);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* keep going */ }
  }
  return { ok: failures.length === 0, ms: Date.now() - t0, rows, failures, skipped, allowlist: ALLOWED_FAILURES.map((r) => ({ path: String(r.path), status: r.status, why: r.why })) };
}

const fmtBox = (b) => `[${Math.round(b.left)},${Math.round(b.top)} → ${Math.round(b.right)},${Math.round(b.bottom)}]`;

if (process.argv[1] === fileURLToPath(import.meta.url) && process.env.NODE_TEST_CONTEXT) {
  // npm test never launches Chrome (CI has none guaranteed); test/chunk1-slots.test.js only checks this exits 0.
  console.log('ui-smoke: skipped under node --test; run npm run smoke:ui');
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { console.error(`ui-smoke: ${err.message}`); process.exit(2); }
  run(opts).then((result) => {
    console.log(summaryTable(result.rows));
    const allowed = [...new Set(result.rows.flatMap((r) => r.allowed))];
    if (allowed.length) console.log(`allowed (Board-less): ${allowed.join(', ')}`);
    const skips = new Map();
    for (const s of result.skipped) skips.set(`${s.where} (${s.why})`, (skips.get(`${s.where} (${s.why})`) ?? 0) + 1);
    if (skips.size) {
      const top = [...skips].sort((a, b) => b[1] - a[1]);
      console.log(`contrast skipped ${result.skipped.length} samples at ${skips.size} places, e.g. ${top.slice(0, 4).map(([k, n]) => `${k} x${n}`).join('; ')}${opts.report ? ' (all in the report)' : ''}`);
    }
    const unique = [...new Set(result.failures.map(formatFailure))];
    for (const line of unique) console.log(line);
    console.log(`${result.failures.length} failure(s), ${unique.length} distinct, in ${(result.ms / 1000).toFixed(1)} s${opts.warn && !result.ok ? ' (--warn: exit 0)' : ''}`);
    if (opts.report) fs.writeFileSync(opts.report, JSON.stringify(result, null, 2));
    process.exitCode = result.ok || opts.warn ? 0 : 1;
  }, (err) => {
    console.error(`ui-smoke: ${err.message}`);
    process.exitCode = opts.warn ? 0 : 1;
  });
}
