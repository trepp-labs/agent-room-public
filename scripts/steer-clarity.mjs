// Steer send clarity: what Warren sees after Queue note, in headless Chrome on 127.0.0.1 only.
//
//   CHROME=/path/to/chrome node scripts/steer-clarity.mjs --out docs/screenshots/c3-e2/after
//
// Audit mode runs the real room in this process, one fresh data dir per shot, and fakes the
// awkward answers (400, 404, 500, refused, a hung request) with DevTools Fetch interception.
// It shoots the steer row at 1280x900 and 390x844 (--sizes 1600x1000 adds the wide size), at the four house hours, and prints the
// painted contrast of the steer text. Without CHROME it says so and exits 0.
// The test (test/steer-send-clarity.test.js) uses startFake() and launchChrome() from here.
// Nothing here wakes a seat or calls a model; the only pickup is a fixture claim in the temp room.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PHASES, Tab, freePort } from './shots.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(ROOT, 'src/ui');
const HOST = '127.0.0.1';
export const VIEWPORTS = { '1280x900': [1280, 900], '390x844': [390, 844], '1600x1000': [1600, 1000] };
export const STATES = ['rest', 'sending', 'queued', 'delivered', 'withdrawn', 'refused', 'gone', 'server-error', 'saved-502', 'saved-400', 'down', 'unsure', 'double', 'saved-hung'];
const TEXT_SELECTORS = ['.steer-hint', '.steer-sent strong', '.steer-sent-detail', '.steer-status', '.steer-note-text', '.steer-err'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until(check, ms = 8000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function tempDir(prefix) {
  const base = process.env.TMPDIR || os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

// Chrome with its own profile. stop() kills that exact PID and removes the profile.
// DevTools listens on 127.0.0.1 only. --use-mock-keychain and --password-store=basic keep Chrome away
// from the macOS Keychain and the Linux secret service, so a run never prompts or reads real secrets.
export const CHROME_FLAGS = ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  '--use-mock-keychain', '--password-store=basic',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'];
export async function launchChrome(chrome = process.env.CHROME) {
  const profile = tempDir('steer-chrome-');
  const child = spawn(chrome, [...CHROME_FLAGS, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const stop = async () => {
    if (child.exitCode == null && child.signalCode == null) {
      const gone = new Promise((resolve) => child.once('exit', resolve));
      try { process.kill(child.pid); } catch { /* already gone */ }
      await Promise.race([gone, sleep(3000)]);
    }
    fs.rmSync(profile, { recursive: true, force: true });
  };
  try {
    const port = await until(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15000, 'Chrome');
    const target = await until(() => fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json()).then((t) => t.find((x) => x.type === 'page')), 15000, 'a tab');
    const tab = new Tab(target.webSocketDebuggerUrl);
    await tab.open();
    const listeners = new Set();
    const answer = tab.ws.onmessage;
    tab.ws.onmessage = (event) => {
      answer(event);
      const msg = JSON.parse(event.data);
      if (msg.method) for (const listen of listeners) listen(msg);
    };
    tab.on = (listen) => { listeners.add(listen); return () => listeners.delete(listen); };
    await tab.send('Page.enable');
    await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    return { tab, pid: child.pid, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function viewport(tab, [width, height]) {
  await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
}

// Pin the Pacific hour (December, UTC-8) and run the 10 s steer poll every 600 ms, before any app script.
export function preload(hour) {
  const target = Date.UTC(2026, 11, 4, Math.floor(hour) + 8, Math.round((hour % 1) * 60));
  return `(() => {
    const Real = Date; const shift = ${target} - Real.now();
    class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
    globalThis.Date = Pinned;
    let s = 0.5; Math.random = () => (s = (s * 9301 + 49297) % 233280 / 233280);
    const every = globalThis.setInterval;
    globalThis.setInterval = (fn, ms, ...rest) => every(fn, ms === 10000 ? 600 : ms, ...rest);
  })();`;
}

// ---- Fake steer server for the test: the real UI files and a /api/steer that misbehaves on request.

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/ui/app.css"><link rel="stylesheet" href="/ui/cockpit-tokens.css"><title>Steer</title></head>
<body><main id="main"></main>
<script type="module">
import { api } from '/ui/app-core.js';
import { startSteer } from '/ui/steer.js';
const said = [];
new MutationObserver(() => {
  const live = document.querySelector('.steer-live');
  if (live && live.textContent && said.at(-1)?.text !== live.textContent) said.push({ at: performance.now(), text: live.textContent });
}).observe(document.body, { subtree: true, childList: true, characterData: true });
globalThis.said = said;
const q = new URLSearchParams(location.search);
startSteer({ api, timeout: Number(q.get('timeout') || 1000), every: Number(q.get('every') || 400) });
</script></body></html>`;

const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

export async function startFake() {
  const seats = [
    { id: 'claude', name: 'Claude Hub', mode: 'ok' }, // working
    { id: 'gpt', name: 'ChatGPT Dot', mode: 'ok' }, // idle
    { id: 'grok', name: 'TOP DAWG', mode: 'ok' }, // asleep: the room still only queues
  ];
  const state = { seq: 0, notes: [], posts: [], gets: 0, mode: 'ok', getMode: 'ok', hung: [] };
  const view = () => ({
    banner: 'A steer note is not an approval. Gates stay on the Deck.',
    max: 280,
    // The room's own rule (src/steer/http.js): queued and failed notes, plus the last three finished ones per seat.
    seats: seats.map(({ id, name }) => {
      const actionable = (note) => note.state === 'queued' || note.state === 'failed';
      const own = state.notes.filter((note) => note.agent === id);
      const recent = new Set(own.filter((note) => !actionable(note)).slice(-3));
      return { id, name, notes: own.filter((note) => actionable(note) || recent.has(note)) };
    }),
  });
  const json = (res, code, data) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${HOST}`);
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(PAGE);
    }
    if (url.pathname.startsWith('/ui/')) {
      const file = path.join(UI, path.basename(url.pathname));
      if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
      return res.end(fs.readFileSync(file));
    }
    if (url.pathname === '/api/steer' && req.method === 'GET') {
      if (state.getMode === 'hang') { state.hung.push(res); return undefined; }
      state.gets += 1;
      return json(res, 200, view());
    }
    const match = url.pathname.match(/^\/api\/steer\/([\w-]+)$/);
    if (match && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const text = JSON.parse(raw || '{}').text?.trim() ?? '';
      state.posts.push({ seat: match[1], text, mode: state.mode });
      const save = () => {
        const note = { id: `steer-${++state.seq}`, agent: match[1], text, state: 'queued', queuedAt: new Date().toISOString() };
        state.notes.push(note);
        return note;
      };
      switch (state.mode) {
        case 'slow': await sleep(400); return json(res, 201, { note: save(), ...view() });
        case 'refused': return json(res, 400, { error: state.reason ?? `A steer note is limited to 280 characters.` });
        case 'gone': return json(res, 404, { error: 'No such seat.' });
        case 'server-error': return json(res, 500, { error: 'steer store is unreadable' });
        case 'down': return req.socket.destroy();
        case 'hang': state.hung.push(res); return undefined; // the room never saved it
        case 'hang-saved': save(); state.hung.push(res); return undefined; // saved, but the answer never came
        case 'saved-502': save(); res.writeHead(502, { 'content-type': 'text/html' }); return res.end('<h1>Bad gateway</h1>');
        // The real route saves, then reads the view; a read failure there answers 400 or 500 for a saved note.
        case 'saved-400': save(); return json(res, 400, { error: 'store is unreadable' });
        case 'late-ack': { // saved now and the reply built now, but it reaches the page only when the test lets go
          const reply = JSON.parse(JSON.stringify({ note: save(), ...view() }));
          await new Promise((resolve) => { state.release = resolve; });
          return json(res, 201, reply);
        }
        case 'held': // the room answers only when the test lets go, then saves and acknowledges
          await new Promise((resolve) => { state.release = resolve; });
          return json(res, 201, { note: save(), ...view() });
        case 'stalled-body': // saved and answered 201, but the body never finishes
          save();
          res.writeHead(201, { 'content-type': 'application/json' });
          res.write('{"note":');
          state.hung.push(res);
          return undefined;
        default: return json(res, 201, { note: save(), ...view() });
      }
    }
    return json(res, 404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  return {
    base: `http://${HOST}:${server.address().port}`,
    state,
    // Another client (a second tab, a script) saves a note for a seat.
    addFromElsewhere(agent, text) {
      const note = { id: `steer-${++state.seq}`, agent, text, state: 'queued', queuedAt: new Date().toISOString() };
      state.notes.push(note);
      return note;
    },
    withdrawFromElsewhere(id) {
      Object.assign(state.notes.find((row) => row.id === id), { state: 'withdrawn', withdrawnAt: new Date().toISOString() });
    },
    failPickup(id) {
      Object.assign(state.notes.find((row) => row.id === id), { state: 'failed', failureReason: 'The room could not save the pickup.' });
    },
    saved: (text) => state.notes.filter((row) => row.text === text).length,
    pickUp(id) {
      const note = state.notes.find((row) => row.id === id);
      Object.assign(note, { state: 'picked-up', pickedUpAt: new Date().toISOString(), stepId: 'task-1@claim:1' });
    },
    close: () => new Promise((resolve) => {
      for (const res of state.hung) res.destroy();
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

// ---- Painted contrast: shoot the element's box and let the page decode the pixels.

export async function paintedContrast(tab, selector) {
  const box = await tab.eval(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((node) => node.getClientRects().length && node.textContent.trim());
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.top < 0 || r.bottom > innerHeight) { el.scrollIntoView({ block: 'center' }); }
    const s = el.getBoundingClientRect();
    return { x: s.left + scrollX, y: s.top + scrollY, width: s.width, height: s.height };
  })()`);
  if (!box || box.width < 2 || box.height < 2) return null;
  const shot = await tab.send('Page.captureScreenshot', { format: 'png', clip: { ...box, scale: 1 } });
  return tab.eval(`(async () => {
    const img = new Image();
    img.src = 'data:image/png;base64,${shot.data}';
    await img.decode();
    const canvas = new OffscreenCanvas(img.width, img.height);
    const g = canvas.getContext('2d');
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, img.width, img.height).data;
    const lum = (r, gg, b) => [r, gg, b].map((v) => v / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    const counts = new Map();
    for (let i = 0; i < d.length; i += 4) { const k = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2]; counts.set(k, (counts.get(k) || 0) + 1); }
    const bgKey = [...counts].sort((a, b) => b[1] - a[1])[0][0];
    const rgb = (k) => [k >> 16, (k >> 8) & 255, k & 255];
    const bgL = lum(...rgb(bgKey));
    let best = 1, fgKey = bgKey;
    for (const k of counts.keys()) {
      const l = lum(...rgb(k));
      const ratio = (Math.max(l, bgL) + 0.05) / (Math.min(l, bgL) + 0.05);
      if (ratio > best) { best = ratio; fgKey = k; }
    }
    const hex = (k) => '#' + k.toString(16).padStart(6, '0');
    return { fg: hex(fgKey), bg: hex(bgKey), ratio: Math.round(best * 100) / 100 };
  })()`);
}

// ---- Audit against the real room.

// The room reads the Board and the Deck over the network. In the audit both point at this local fixture,
// which answers every GET with "not here", so nothing leaves 127.0.0.1.
async function boardFixture() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'audit fixture: no Board or Deck here' }));
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  return { base, hits, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }) };
}

const loopback = (url) => {
  try {
    const { protocol, hostname } = new URL(url);
    return ['data:', 'blob:', 'about:'].includes(protocol) || hostname === HOST;
  } catch {
    return false;
  }
};

async function realRoom() {
  const { createServer } = await import('../src/server.js');
  const dataDir = tempDir('steer-room-');
  const server = createServer({ dataDir });
  const port = await freePort();
  await new Promise((resolve) => server.listen(port, HOST, resolve));
  return {
    server,
    base: `http://${HOST}:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const SEAT = 'claude';
const input = `#steer-${SEAT}`;
const row = `#steer [data-seat="${SEAT}"]`;

async function typeLine(tab, text) {
  await tab.eval(`(() => { const box = document.querySelector('${input}'); box.scrollIntoView({ block: 'center' }); box.focus(); box.value = ${JSON.stringify(text)}; })()`);
}
export async function pressEnter(tab) {
  for (const type of ['keyDown', 'keyUp']) {
    await tab.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type === 'keyDown' ? '\r' : undefined });
  }
}
export async function clickButton(tab, count = 1, selector = `${row} form button`) {
  const at = await tab.eval(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  for (let i = 0; i < count; i++) {
    await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', clickCount: 1 });
    await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', clickCount: 1 });
  }
}

const FAULTS = {
  refused: { responseCode: 400, error: 'A steer note is limited to 280 characters.' },
  gone: { responseCode: 404, error: 'No such seat.' },
  'server-error': { responseCode: 500, error: 'steer store is unreadable' },
};

async function shootState(tab, state, out, name, blocked) {
  const room = await realRoom();
  let fault = null;
  let posts = 0;
  const fulfil = (requestId, responseCode, body, type = 'application/json') => tab.send('Fetch.fulfillRequest', {
    requestId, responseCode,
    responseHeaders: [{ name: 'content-type', value: type }],
    body: Buffer.from(body).toString('base64'),
  }).catch(() => {});
  const onPaused = async ({ method, params }) => {
    if (method !== 'Fetch.requestPaused') return;
    const { requestId, request } = params;
    // Loopback only: anything else is refused and reported.
    if (!loopback(request.url)) {
      blocked.push(request.url);
      return tab.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    }
    const steerPost = request.method === 'POST' && /\/api\/steer\/[\w-]+$/.test(new URL(request.url).pathname);
    if (!steerPost) return tab.send('Fetch.continueRequest', { requestId }).catch(() => {});
    posts += 1;
    if (fault === 'hang') return undefined;
    // 'saved-hung': the room really saves the note, but the page never gets an answer; polls still run.
    if (fault === 'saved-hung') {
      await fetch(request.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: request.postData });
      return undefined;
    }
    if (fault === 'down') return tab.send('Fetch.failRequest', { requestId, errorReason: 'ConnectionRefused' }).catch(() => {});
    if (fault === 'saved-502' || fault === 'saved-400') {
      // The room really saves the note; the page gets an error instead (a 502, or the 400 a failed post-save read gives).
      await fetch(request.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: request.postData });
      return fault === 'saved-400' ? fulfil(requestId, 400, JSON.stringify({ error: 'store is unreadable' })) : fulfil(requestId, 502, '<h1>Bad gateway</h1>', 'text/html');
    }
    if (FAULTS[fault]) return fulfil(requestId, FAULTS[fault].responseCode, JSON.stringify({ error: FAULTS[fault].error }));
    return tab.send('Fetch.continueRequest', { requestId }).catch(() => {});
  };
  const off = tab.on(onPaused);
  try {
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await tab.send('Page.navigate', { url: 'about:blank' });
    await tab.send('Page.navigate', { url: `${room.base}/#/` });
    await until(() => tab.eval(`!!document.querySelector('${input}')`), 15000, 'the steer row');
    // The entrance holds focus until Warren steps into the room.
    await tab.eval(`document.getElementById('tableau-enter')?.click()`);
    await until(() => tab.eval(`!document.documentElement.classList.contains('tableau-open')`), 5000, 'the room behind the entrance');
    await sleep(800);
    if (state === 'sending' || state === 'unsure') fault = 'hang';
    else if (state === 'down' || state === 'saved-502' || state === 'saved-400' || state === 'saved-hung' || FAULTS[state]) fault = state;
    if (state !== 'rest') {
      await typeLine(tab, state === 'double' ? 'Check the login page first' : 'Use the compact layout');
      if (state === 'double') await clickButton(tab, 2);
      else await pressEnter(tab);
    }
    if (state === 'sending') await sleep(500);
    else if (state === 'unsure' || state === 'saved-hung') await sleep(7000);
    else await sleep(900);
    if (state === 'delivered') {
      const { id } = room.server.coord.createTask({ title: 'Audit pickup', agent: SEAT, grade: 'A', effort: 'high' });
      const claimed = await fetch(`${room.base}/api/coordinator/tasks/${id}/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent: SEAT }) });
      if (!claimed.ok) throw new Error(`fixture claim answered ${claimed.status}`);
      await sleep(1500);
    }
    if (state === 'withdrawn') {
      // The desk has no Withdraw; a withdrawal comes from the room's API (another client), and the desk shows it.
      const { notes } = await (await fetch(`${room.base}/api/steer/${SEAT}`)).json();
      const withdrawn = await fetch(`${room.base}/api/steer/${SEAT}/${notes.at(-1).id}/withdraw`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      if (!withdrawn.ok) throw new Error(`fixture withdraw answered ${withdrawn.status}`);
      await sleep(1500);
    }
    const saved = (await (await fetch(`${room.base}/api/steer/${SEAT}`)).json()).notes.length;
    const measured = await tab.eval(`(() => {
      const box = document.querySelector('${input}');
      const sent = document.querySelector('${row} .steer-sent');
      return {
        sideways: document.documentElement.scrollWidth > innerWidth,
        focusInBox: document.activeElement === box || !!document.activeElement?.closest('${row}'),
        draft: box.value,
        line: sent ? sent.textContent : null,
        alert: document.getElementById('steer-err')?.textContent ?? '',
        notes: [...document.querySelectorAll('${row} .steer-status')].map((n) => n.textContent.trim()),
      };
    })()`);
    const contrast = {};
    for (const selector of TEXT_SELECTORS) {
      const value = await paintedContrast(tab, `#steer ${selector}`);
      if (value) contrast[selector] = value;
    }
    await tab.eval(`document.querySelector('${row}').scrollIntoView({ block: 'center' })`);
    const box = await tab.eval(`(() => { const r = document.querySelector('${row}').getBoundingClientRect(); return { x: 0, y: Math.max(0, r.top - 60 + scrollY), width: innerWidth, height: Math.min(r.height + 120, innerHeight) }; })()`);
    const shot = await tab.send('Page.captureScreenshot', { format: 'png', clip: { ...box, scale: 1 } });
    fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from(shot.data, 'base64'));
    return { state, posts, saved, ...measured, contrast };
  } finally {
    off();
    await tab.send('Fetch.disable').catch(() => {});
    await tab.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
    await room.close();
  }
}

export async function audit({ out, states = STATES, phases = Object.keys(PHASES), sizes = ['1280x900', '390x844'], chrome = process.env.CHROME }) {
  fs.mkdirSync(out, { recursive: true });
  const fixture = await boardFixture();
  process.env.ROOM_BOARD_URL = process.env.ROOM_DECK_URL = fixture.base;
  const browser = await launchChrome(chrome);
  const report = [];
  const blocked = [];
  try {
    for (const phase of phases) {
      const { identifier } = await browser.tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(PHASES[phase]) });
      for (const size of sizes) {
        await viewport(browser.tab, VIEWPORTS[size]);
        for (const state of states) {
          const name = `${state}-${phase}-${size}`;
          report.push({ name, ...await shootState(browser.tab, state, out, name, blocked) });
        }
      }
      await browser.tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    }
  } finally {
    await browser.stop();
    await fixture.close();
  }
  // Every browser request was checked; the room's own Board and Deck reads went to the fixture.
  if (blocked.length) throw new Error(`blocked ${blocked.length} non-loopback request(s): ${[...new Set(blocked)].join(', ')}`);
  return { report, loopback: { blocked: 0, boardDeckFixtureHits: fixture.hits.length } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const list = (flag) => opt(flag)?.split(',');
  if (!process.env.CHROME) {
    console.log('steer-clarity: set CHROME to a Chrome binary to shoot; skipped.');
  } else {
    audit({ out: path.resolve(opt('--out') ?? 'docs/screenshots/c3-e2'), states: list('--states'), phases: list('--phases'), sizes: list('--sizes') })
      .then((report) => console.log(JSON.stringify(report, null, 1)))
      .catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
  }
}
