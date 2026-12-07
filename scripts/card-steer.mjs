// Seeded headless Chrome for the steer note on the agent cards: screenshots of each state at
// 1280x900 and 390x844, plus painted-pixel contrast and layout checks. test/card-steer.test.js
// drives the same rig. 127.0.0.1 only; Chrome is stopped by its exact PID.
//
//   CHROME=/path/to/chrome node scripts/card-steer.mjs [--root <checkout>] [--label after] [--out docs/screenshots/c3-s10]
//     [--hours 9,22] [--measure 9,14,17.5,22]
//
// --root points at another checkout (say, main) to shoot its "before" cards with this same rig.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Tab } from './shots.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST = '127.0.0.1';
export const SIZES = [[1280, 900], [390, 844]];
export const STATES = ['closed', 'open', 'sending', 'queued', 'failed', 'unsure', 'unreachable-seat'];
export const SEAT = 'claude';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(read, ms = 15_000, what = 'the page') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await read().catch(() => null);
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// The next moment the house clock (Pacific, December: UTC-8) reads `hour`, so Board rows dated by
// the server's real clock are in the page's past, never its future.
export function nextHour(hour, now = Date.now()) {
  const day = new Date(now);
  let at = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), Math.floor(hour) + 8, Math.round((hour % 1) * 60));
  while (at < now) at += 86_400_000;
  while (at - 86_400_000 >= now) at -= 86_400_000;
  return at;
}
const pinClock = (at) => `(() => {
  const Real = Date; const shift = ${at} - Real.now();
  class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
  globalThis.Date = Pinned;
})();`;

function boardRows() {
  const at = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
  return {
    updated_at: at(0), live: true,
    agents: [
      { who: 'claude', what: 'Reviewing the steer note on the agent cards', state: 'working', since: at(-2) },
      { who: 'codex', what: 'Drafting the morning brief', state: 'working', since: at(-5) },
      { who: 'grok-bot', what: 'Running the delegation', state: 'waiting', since: at(-9) },
    ],
    now: { build: { rows: [] }, stale: [] },
  };
}

// One room server (in this process) and one headless Chrome. POSTs under /api/steer/ pass through
// DevTools Fetch, so a test can answer them: 'ok' (the real room), 'reject' (400), 'down' (500), 'hang'.
export async function startRig({ root = path.join(HERE, '..'), chrome = process.env.CHROME, notes = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'card-steer-'));
  // read: 'ok' passes GET /api/steer to the room, 'hold' keeps it in rig.reads for the test to answer.
  // post 'late': the room takes the POST, and its answer waits in rig.late until the test releases it.
  const rig = { board: 'rows', post: 'ok', read: 'ok', posts: [], held: [], reads: [], late: [], dir };
  if (notes.length) fs.writeFileSync(path.join(dir, 'steer.json'), JSON.stringify({ seq: notes.length, notes }));
  const boardClient = {
    async getJson(route) {
      if (route !== '/api/status' || rig.board === 'down') {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      }
      return boardRows();
    },
  };
  const { createServer } = await import(pathToFileURL(path.join(root, 'src/server.js')).href);
  rig.server = createServer({ dataDir: dir, boardClient });
  rig.server.listen(0, HOST);
  await once(rig.server, 'listening');
  rig.base = `http://${HOST}:${rig.server.address().port}`;
  const profile = path.join(dir, 'chrome');
  rig.browser = spawn(chrome, ['--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  rig.stopped = new Promise((resolve) => { rig.browser.once('exit', resolve); rig.browser.once('error', resolve); });
  rig.stop = async () => {
    rig.tab?.ws.close();
    rig.server.close();
    rig.server.closeAllConnections();
    // Stop Chrome by its exact PID, and only if it is still the child this rig started.
    if (rig.browser.pid && rig.browser.exitCode === null && rig.browser.signalCode === null) process.kill(rig.browser.pid);
    await rig.stopped;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // Chrome may still be flushing its profile
  };
  try {
    const port = await until(async () => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 15_000, 'Chrome');
    const targets = await until(() => fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json()), 15_000, 'a tab');
    rig.tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await rig.tab.open();
    rig.tab.ws.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method === 'Fetch.requestPaused') answer(rig, msg.params);
    });
    await rig.tab.send('Page.enable');
    await rig.tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/steer/*', requestStage: 'Request' }, { urlPattern: '*/api/steer', requestStage: 'Request' }, { urlPattern: '*/api/steer/*', requestStage: 'Response' }] });
    await rig.tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await rig.tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  } catch (error) {
    await rig.stop();
    throw error;
  }
  return rig;
}

function answer(rig, { requestId, request, responseStatusCode }) {
  const send = (method, params = {}) => rig.tab.send(method, { requestId, ...params }).catch(() => {});
  // The room has answered this POST: pass the answer on, or hold it ('late').
  if (responseStatusCode !== undefined) return rig.post === 'late' ? rig.late.push(requestId) : send('Fetch.continueResponse');
  if (request.method !== 'POST') return rig.read === 'hold' ? rig.reads.push(requestId) : send('Fetch.continueRequest');
  rig.posts.push({ url: request.url, body: request.postData });
  const json = (status, data) => send('Fetch.fulfillRequest', {
    responseCode: status,
    responseHeaders: [{ name: 'content-type', value: 'application/json; charset=utf-8' }],
    body: Buffer.from(JSON.stringify(data)).toString('base64'),
  });
  if (rig.post === 'reject') return json(400, { error: 'A steer note is limited to 280 characters.' });
  if (rig.post === 'down') return json(500, { error: 'steer store is unreadable' });
  if (rig.post === 'hang') return rig.held.push(requestId);
  return send('Fetch.continueRequest');
}

export async function openRoom(rig, [width, height], hour) {
  const { tab } = rig;
  await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
  const pin = hour == null ? null : await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: pinClock(nextHour(hour)) });
  await tab.send('Page.navigate', { url: 'about:blank' });
  await tab.send('Page.navigate', { url: `${rig.base}/?entry=room#/` });
  if (pin) await tab.send('Page.removeScriptToEvaluateOnNewDocument', pin);
  const want = rig.board === 'down' ? 'unreachable' : 'working';
  await until(() => tab.eval(`document.querySelector('#live-status-awareness > li[data-agent="${SEAT}"]')?.dataset.state === '${want}'`), 15_000, `a ${want} card`);
  await tab.eval(`document.querySelector('#live-status-awareness > li[data-agent="${SEAT}"]').scrollIntoView({ block: 'center' })`);
  // The queue's rules have arrived once the card is on screen (main, with no note button, has nothing to wait for).
  if (rig.read === 'ok') await until(() => tab.eval(`!(${card('.agent-card-note-open')}?.hasAttribute('aria-disabled'))`), 15_000, 'the steer queue')
    .catch(async (error) => { throw new Error(`${error.message}: the card says "${await tab.eval(`${card('.agent-card-notes-empty')}?.textContent`)}", hidden ${await tab.eval('document.hidden')}`); });
}

export const card = (part = '') => `document.querySelector('#live-status-awareness > li[data-agent="${SEAT}"] ${part}')`;

export async function type(rig, text) {
  await rig.tab.eval(`${card('.agent-card-note-text')}.focus()`);
  await rig.tab.send('Input.insertText', { text });
}

export async function key(rig, name, modifiers = 0) {
  const code = { Escape: 27, Enter: 13 }[name];
  for (const type of ['rawKeyDown', 'keyUp']) {
    await rig.tab.send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, modifiers });
  }
}

// Drives the card to one of STATES. Returns once that state is painted.
export async function reach(rig, state) {
  const { tab } = rig;
  if (state === 'closed') return;
  await tab.eval(`${card('.agent-card-note-open')}.click()`);
  await type(rig, 'Use the compact layout first, then the phone view.');
  if (state === 'open') return;
  if (state === 'unreachable-seat') {
    // Leave one note, then open the composer again: both say the note waits in the queue.
    rig.post = 'ok';
    await tab.eval(`${card('.agent-card-note-send')}.click()`);
    await until(() => tab.eval(`${card('.agent-card-note[data-state="queued"]')} !== null && ${card('.agent-card-composer')}.hidden`), 15_000, 'a queued note');
    await tab.eval(`${card('.agent-card-note-open')}.click()`);
    return;
  }
  rig.post = { sending: 'hang', queued: 'ok', failed: 'reject', unsure: 'down' }[state];
  await tab.eval(`${card('.agent-card-note-send')}.click()`);
  const done = {
    sending: `${card('.agent-card-note-send')}.textContent === 'Sending…'`,
    queued: `${card('.agent-card-note[data-state="queued"]')} !== null`,
    failed: `${card('.agent-card-note-result')}.dataset.kind === 'refused'`,
    unsure: `${card('.agent-card-note-result')}.dataset.kind === 'unsure'`,
  }[state];
  await until(() => tab.eval(done), 15_000, state);
}

// Painted contrast for every visible note-area text: the box is cropped from a screenshot, the
// most common colour is the ground and the pixel farthest from it the text.
const MEASURE = (png) => `(async () => {
  const img = new Image();
  img.src = 'data:image/png;base64,${png}';
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = img.width; canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const lum = ([r, g, b]) => [r, g, b].map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; })
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const out = {};
  const root = ${card()};
  const parts = ['.agent-card-note-open', '.agent-card-note-label', '.agent-card-note-count', '.agent-card-note-hint',
    '.agent-card-note-banner', '.agent-card-note-send', '.agent-card-note-cancel', '.agent-card-note-result', '.agent-card-note-desk',
    '.agent-card-note-status', '.agent-card-note-said', '.agent-card-notes-empty', '.agent-card-note-text'];
  for (const part of parts) {
    for (const node of root?.querySelectorAll(part) ?? []) {
      if (!node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || !(node.localName === 'textarea' ? node.value : node.textContent).trim()) continue;
      const box = node.getBoundingClientRect();
      const x = Math.max(0, Math.floor(box.left) + 2), y = Math.max(0, Math.floor(box.top) + 2);
      const w = Math.min(canvas.width - x, Math.floor(box.width) - 4), h = Math.min(canvas.height - y, Math.floor(box.height) - 4);
      if (w < 4 || h < 4) continue;
      const data = ctx.getImageData(x, y, w, h).data;
      const counts = new Map();
      for (let i = 0; i < data.length; i += 4) { const k = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]; counts.set(k, (counts.get(k) ?? 0) + 1); }
      const top = [...counts].sort((a, b) => b[1] - a[1])[0][0];
      const ground = [top >> 16, (top >> 8) & 255, top & 255];
      let far = ground, best = -1;
      for (let i = 0; i < data.length; i += 4) {
        const d = Math.abs(data[i] - ground[0]) + Math.abs(data[i + 1] - ground[1]) + Math.abs(data[i + 2] - ground[2]);
        if (d > best) { best = d; far = [data[i], data[i + 1], data[i + 2]]; }
      }
      const [a, b] = [lum(far), lum(ground)].sort((p, q) => q - p);
      const ratio = Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100;
      out[part] = Math.min(out[part] ?? Infinity, ratio);
    }
  }
  return out;
})()`;

export async function measure(rig) {
  // A page-wide reduced-motion rule (cockpit-a11y.css) can lag visibility by a frame in headless Chrome.
  await until(() => rig.tab.eval(`${card('.agent-card-composer')}.hidden || getComputedStyle(${card('.agent-card-note-send')}).visibility === 'visible'`), 5_000, 'the composer painted');
  await sleep(300);
  const { data } = await rig.tab.send('Page.captureScreenshot', { format: 'png' });
  const contrast = await rig.tab.eval(MEASURE(data));
  const layout = await rig.tab.eval(`(() => {
    const form = ${card('.agent-card-composer')};
    const box = form && !form.hidden ? form.getBoundingClientRect() : null;
    return {
      sideways: document.documentElement.scrollWidth > innerWidth,
      composerInside: box ? box.left >= 0 && box.right <= innerWidth + 0.5 : null,
    };
  })()`);
  return { png: data, contrast, ...layout };
}

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean)
    .map((pair) => pair.trim().split(/\s+/)).map(([k, ...v]) => [k, v.join(' ')]));
  if (!process.env.CHROME) {
    console.log('card-steer: set CHROME to a Chrome binary; nothing shot.');
    return;
  }
  const out = args.out ?? 'docs/screenshots/c3-s10';
  const label = args.label ?? 'after';
  const shoot = (args.hours ?? '9,22').split(',').map(Number);
  const hours = [...new Set([...shoot, ...(args.measure ?? '9,14,17.5,22').split(',').map(Number)])];
  fs.mkdirSync(out, { recursive: true });
  const picked = new Date(Date.now() - 40 * 60_000).toISOString();
  const notes = [{ id: 'steer-1', agent: SEAT, text: 'Check the 390px card before the 1280 one.', state: 'picked-up', queuedAt: picked, pickedUpAt: picked, stepId: 'step-12' }];
  const table = [];
  for (const state of label === 'before' ? ['closed', 'unreachable-seat'] : STATES) {
    const rig = await startRig({ root: args.root ? path.resolve(args.root) : undefined, notes });
    try {
      rig.board = state === 'unreachable-seat' ? 'down' : 'rows';
      for (const size of SIZES) {
        for (const hour of hours) {
          rig.post = 'ok';
          for (const id of rig.held.splice(0)) await rig.tab.send('Fetch.failRequest', { requestId: id, errorReason: 'Aborted' }).catch(() => {});
          await openRoom(rig, size, hour);
          if (label !== 'before') await reach(rig, state);
          await sleep(300);
          const seen = await measure(rig);
          const name = `${label}-${state}-${hour}h-${size.join('x')}`;
          if (shoot.includes(hour)) {
            fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from(seen.png, 'base64'));
            console.log(path.join(out, `${name}.png`));
          }
          table.push({ name, sideways: seen.sideways, composerInside: seen.composerInside, ...seen.contrast });
        }
      }
    } finally {
      await rig.stop();
    }
  }
  fs.writeFileSync(path.join(out, `${label}-measure.json`), `${JSON.stringify(table, null, 2)}\n`);
  console.log(path.join(out, `${label}-measure.json`));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

// Answers a held request: `data` as JSON (a string is sent as is) with `status`, or the room's own answer when data is omitted.
export function release(rig, requestId, status, data) {
  if (data === undefined) return rig.tab.send('Fetch.continueRequest', { requestId });
  return rig.tab.send('Fetch.fulfillRequest', {
    requestId,
    responseCode: status,
    responseHeaders: [{ name: 'content-type', value: 'application/json; charset=utf-8' }],
    body: Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)).toString('base64'),
  });
}

// Passes on a room answer held by post 'late' (taken from rig.late).
export const releaseLate = (rig, requestId) => rig.tab.send('Fetch.continueResponse', { requestId });
