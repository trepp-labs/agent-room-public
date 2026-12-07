// The living entrance in real Chrome (set CHROME to a Chrome binary; skipped without one):
// - nameplates, leader lines and door props never sit on a figure or on each other (a leader never
//   runs across a body, its own above the feet included), at the three
//   spots review v2 caught (1280x900 22:00 working, 1280x600 14:00 discussing, 1600x1000 14:00 working);
// - at a short height (1366x657) the dock fade stays behind the plates: every name and evidence
//   line paints at 4.5:1 or better (review v3: 2.12:1 and 2.45:1 under the fade);
// - on a phone, Tab onto the last dock chip keeps its whole focus ring inside the chip strip
//   (review v4: the strip clipped the 3 px outline);
// - a navigate request nobody handles keeps the entrance open and its controls usable;
// - with Crossing loaded (from origin/lane/w1-crossing, served to the page only, nothing committed),
//   the same click changes the route and the entrance closes.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MEASURE, SETTLED, feedScript, paintedContrast, preload, readPng } from '../scripts/stage-shots.mjs';
import { Tab } from '../scripts/shots.mjs';
import { createServer, HOST } from '../src/server.js';

const chrome = process.env.CHROME;
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CROSSING_REF = 'origin/lane/w1-crossing';

// Crossing's files from its lane branch, or null when that ref is not fetched here.
function crossingFiles() {
  try {
    const names = execFileSync('git', ['ls-tree', '--name-only', `${CROSSING_REF}:src/ui/wave/crossing`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').filter(Boolean);
    return new Map(names.map((name) => [name, execFileSync('git', ['show', `${CROSSING_REF}:src/ui/wave/crossing/${name}`], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] })]));
  } catch {
    return null;
  }
}

const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mp3': 'audio/mpeg' };

async function launch(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'wse-'));
  const profile = await mkdtemp(path.join(tmpdir(), 'wsec-'));
  t.after(() => rm(dataDir, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 }));
  const server = createServer({ dataDir, boardClient: { async getJson() { throw new Error('Board unavailable in stage tests.'); } } });
  server.listen(0, HOST);
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://${HOST}:${server.address().port}`;
  const browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--hide-scrollbars', '--use-mock-keychain', '--password-store=basic',
    '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  await once(browser, 'spawn');
  const stopped = once(browser, 'exit');
  // Chrome's helper processes can still be writing the profile just after the browser exits.
  t.after(async () => { browser.kill(); await stopped; await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {}); });
  let devtools;
  for (let i = 0; i < 300 && !devtools; i++) {
    devtools = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0];
    if (!devtools) await delay(50);
  }
  assert.ok(devtools, 'Chrome started its DevTools listener');
  const targets = await fetch(`http://127.0.0.1:${devtools}/json/list`).then((res) => res.json());
  const tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl, 60000);
  await tab.open();
  t.after(() => tab.ws.close());
  // Page events (Fetch.requestPaused) go to `tab.on`.
  const handlers = [];
  const prior = tab.ws.onmessage;
  tab.ws.onmessage = (message) => {
    const msg = JSON.parse(message.data);
    if (msg.method) for (const fn of handlers) fn(msg);
    prior(message);
  };
  tab.on = (fn) => handlers.push(fn);
  await tab.send('Page.enable');
  return { base, tab };
}

const until = async (tab, check, ms = 20000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await tab.eval(check)) return true;
    await delay(100);
  }
  return false;
};

async function openEntrance(tab, base, { width, height, hour }) {
  await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: preload(hour) });
  await tab.send('Page.navigate', { url: 'about:blank' });
  await tab.send('Page.navigate', { url: `${base}/#/` });
  const ready = await until(tab, "document.documentElement.classList.contains('tableau-open') && document.querySelectorAll('.ws-seat').length >= 7");
  await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  assert.ok(ready, 'the entrance opened with seven plates');
}

test('labels, leader lines and door props never sit on a figure or each other (review v2 spots)', { skip: !chrome, timeout: 240000 }, async (t) => {
  const { base, tab } = await launch(t);
  for (const [width, height, hour, state] of [[1280, 900, 22, 'working'], [1280, 600, 14, 'discussing'], [1600, 1000, 14, 'working'], [1600, 1000, 14, 'groups']]) {
    await openEntrance(tab, base, { width, height, hour });
    await tab.eval(feedScript(state));
    // Walks end within 900 ms; wait until no figure is walking, then measure Chrome's own boxes.
    // Measure only after every walk and plate transition has really ended (a busy machine runs them late).
    await delay(400);
    assert.ok(await until(tab, SETTLED), 'walks settled');
    await delay(200);
    const measure = await tab.eval(MEASURE);
    const name = `${width}x${height} ${hour}:00 ${state}`;
    assert.deepEqual(measure.overlaps, [], name);
    assert.deepEqual(measure.across, [], `${name}: no leader line runs across a body`);
    assert.ok(measure.overlaps !== undefined && measure.names === 7, `${name}: seven plates measured`);
  }
});

test('at a short height the dock fade stays behind the plates (review v3 spot)', { skip: !chrome, timeout: 120000 }, async (t) => {
  const { base, tab } = await launch(t);
  await openEntrance(tab, base, { width: 1366, height: 657, hour: 22 });
  await tab.eval(feedScript('groups'));
  await delay(400);
  assert.ok(await until(tab, SETTLED), 'walks settled');
  await delay(200);
  const measure = await tab.eval(MEASURE);
  const png = readPng(Buffer.from((await tab.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  assert.ok(measure.evBoxes.length >= 6, 'evidence lines measured');
  for (const [kind, boxes] of [['name', measure.nameBoxes], ['evidence', measure.evBoxes]]) {
    for (const box of boxes) {
      const ratio = paintedContrast(png, box);
      if (ratio == null) continue;
      assert.ok(ratio >= 4.5, `${kind} at ${Math.round(box.x)},${Math.round(box.y)}: ${ratio}:1`);
    }
  }
});

test('phone: the focused last dock chip keeps its whole focus ring inside the strip (review v4)', { skip: !chrome, timeout: 120000 }, async (t) => {
  const { base, tab } = await launch(t);
  await openEntrance(tab, base, { width: 390, height: 844, hour: 14 });
  await tab.eval("(() => { document.querySelector('.ws-area[data-area=\"hearth\"]').focus(); return true; })()");
  for (const type of ['keyDown', 'keyUp']) await tab.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  await delay(400);
  const ring = JSON.parse(await tab.eval(`JSON.stringify((() => {
    const a = document.activeElement;
    const cs = getComputedStyle(a);
    const reach = Math.max(0, parseFloat(cs.outlineWidth) + parseFloat(cs.outlineOffset));
    const b = a.getBoundingClientRect();
    const s = document.querySelector('.ws-areas').getBoundingClientRect();
    return { area: a.dataset.area, visible: a.matches(':focus-visible'), style: cs.outlineStyle,
      ring: [b.left - reach, b.top - reach, b.right + reach, b.bottom + reach], strip: [s.left, s.top, s.right, s.bottom] };
  })())`));
  assert.equal(ring.area, 'dot', 'Tab moved from Hearth paper to the last chip');
  assert.ok(ring.visible && ring.style !== 'none', 'the chip shows its focus ring');
  const [l, tp, r, b] = ring.ring;
  const [sl, st, sr, sb] = ring.strip;
  assert.ok(l >= sl - 0.5 && tp >= st - 0.5 && r <= sr + 0.5 && b <= sb + 0.5, `ring ${ring.ring} inside strip ${ring.strip}`);
});

test('a navigate request nobody handles keeps the entrance open and the control usable', { skip: !chrome, timeout: 120000 }, async (t) => {
  const { base, tab } = await launch(t);
  await openEntrance(tab, base, { width: 1280, height: 900, hour: 14 });
  await tab.eval(`(() => { window.__asked = []; window.__agentRoomWave.bus.on('room:navigate', (d) => { if (d?.via) window.__asked.push([d.via, d.to, Boolean(d.handled)]); }); return true; })()`);
  for (let round = 0; round < 2; round += 1) {
    await tab.eval("document.querySelector('.ws-door[data-area=\"settings\"]').click()");
    await tab.eval("document.querySelector('.ws-area[data-area=\"inbox\"]').click()");
    await delay(900); // longer than the old entrance's 700 ms exit
  }
  const state = JSON.parse(await tab.eval(`JSON.stringify({
    open: document.documentElement.classList.contains('tableau-open'),
    hidden: document.getElementById('tableau').hidden,
    leaving: document.getElementById('tableau').classList.contains('is-leaving'),
    hash: location.hash, asked: window.__asked,
    usable: [...document.querySelectorAll('.ws-door, .ws-area')].every((b) => !b.disabled && getComputedStyle(b).pointerEvents !== 'none'),
    live: document.querySelector('.ws-live').textContent })`));
  assert.equal(state.open, true, 'still open');
  assert.equal(state.hidden, false);
  assert.equal(state.leaving, false);
  assert.equal(state.hash, '#/', 'the stage never moves the page itself');
  assert.deepEqual(state.asked, [['door', '#/?area=settings', false], ['shortcut', '#/inbox', false], ['door', '#/?area=settings', false], ['shortcut', '#/inbox', false]]);
  assert.equal(state.usable, true);
  assert.equal(state.live, 'Inbox did not open.');
});

test('with Crossing loaded, the same click changes the route and the entrance closes', { skip: !chrome, timeout: 120000 }, async (t) => {
  const files = crossingFiles();
  if (!files) { t.skip(`${CROSSING_REF} is not fetched here`); return; }
  const { base, tab } = await launch(t);
  // Serve Crossing to the page only: boot.js gains its mount, and /ui/wave/crossing/* comes from the lane branch.
  tab.on(async (msg) => {
    if (msg.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = msg.params;
    const url = new URL(request.url);
    let body;
    let type;
    if (url.pathname === '/ui/wave/boot.js') {
      const boot = await fetch(`${base}/ui/wave/boot.js`).then((res) => res.text());
      body = Buffer.from(boot.replace(/\n\];\s*$/, '\n  { dir: "crossing", css: "/ui/wave/crossing/index.css", load: () => import("/ui/wave/crossing/index.js") },\n];\n'));
      type = TYPES['.js'];
    } else {
      const name = url.pathname.slice('/ui/wave/crossing/'.length);
      body = files.get(name);
      type = TYPES[path.extname(name)] ?? 'application/octet-stream';
    }
    if (!body) { await tab.send('Fetch.continueRequest', { requestId }); return; }
    await tab.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'content-type', value: type }, { name: 'cache-control', value: 'no-store' }], body: body.toString('base64') });
  });
  await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/ui/wave/boot.js' }, { urlPattern: '*/ui/wave/crossing/*' }] });
  for (const [selector, route] of [['.ws-door[data-area="settings"]', '#/?area=settings'], ['.ws-area[data-area="inbox"]', '#/inbox']]) {
    await openEntrance(tab, base, { width: 1280, height: 900, hour: 14 });
    assert.ok(await until(tab, "Boolean(document.querySelector('.crossing-pill'))"), 'Crossing mounted');
    await tab.eval(`(() => { window.__asked = []; window.__agentRoomWave.bus.on('room:navigate', (d) => { if (d?.via) window.__asked.push(Boolean(d.handled)); }); return true; })()`);
    await tab.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
    assert.ok(await until(tab, `location.hash === ${JSON.stringify(route)}`, 5000), `${selector}: route changed to ${route}`);
    assert.ok(await until(tab, "!document.documentElement.classList.contains('tableau-open') && document.getElementById('tableau').hidden", 5000), `${selector}: entrance closed`);
    assert.deepEqual(await tab.eval('window.__asked'), [true], `${selector}: Crossing handled the one request`);
  }
});
