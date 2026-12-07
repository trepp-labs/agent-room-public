// nav with Crossing, in real Chrome. Crossing (#255) is the one navigation owner; nav only asks.
// Until Crossing is merged, its files come from origin/lane/w1-crossing as a test fixture served through
// DevTools request interception: nothing is written to src/ui/wave/crossing. Skips unless CHROME is set.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';

const chrome = process.env.CHROME;
const CROSSING_REF = 'origin/lane/w1-crossing';
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mp3': 'audio/mpeg' };

// null: Crossing is in the tree and serves itself. A Map: the fixture's files. undefined: not available.
function crossingFixture() {
  if (existsSync(new URL('../src/ui/wave/crossing/index.js', import.meta.url))) return null;
  try {
    const dir = `${CROSSING_REF}:src/ui/wave/crossing`;
    const names = execFileSync('git', ['ls-tree', '--name-only', dir], { encoding: 'utf8' }).split('\n').filter(Boolean);
    return new Map(names.map((name) => [name, execFileSync('git', ['show', `${dir}/${name}`], { maxBuffer: 4 << 20 })]));
  } catch {
    return undefined;
  }
}
const fixture = chrome ? crossingFixture() : undefined;
const skip = !chrome ? 'set CHROME to run the browser check'
  : fixture === undefined ? `Crossing is neither in the tree nor at ${CROSSING_REF}` : false;

// Generous waits: a busy shared host can take tens of seconds to load a page.
async function waitFor(check, what, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check().catch(() => null);
    if (value) return value;
    await delay(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('Chrome with Crossing: Room asks, Back restores focus when the page is ready, Option+H spares the composer, rapid Backquote -> artifact -> Back', {
  skip,
  timeout: 600_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wave-nav-crossing-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir);
  const at = '2026-12-04T17:00:00.000Z';
  const messages = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'agent' : 'user', agent: 'claude', at, text: `Line ${i + 1}.` }));
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([
    { id: 'nav', agent: 'claude', project: { kind: 'new', name: 'Nav' }, createdAt: at, messages },
    { id: 'other', agent: 'claude', project: { kind: 'new', name: 'Other' }, createdAt: at, messages },
  ]));
  const registry = loadRegistry({ dataDir, env: {} });
  const boardClient = { async getJson() { throw new Error('Board unavailable in nav test'); } };
  const server = createServer({ dataDir, registry, boardClient });
  const profile = join(dir, 'chrome');
  const browser = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const base = `http://${HOST}:${server.address().port}`;
    const portFile = join(profile, 'DevToolsActivePort');
    await waitFor(async () => existsSync(portFile), 'Chrome');
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl, 60_000);
    await tab.open();

    // Serve Crossing (or, with crossing = false, keep it out) and collect page errors.
    let crossing = true;
    const errors = [];
    tab.ws.addEventListener('message', async ({ data }) => {
      const { method, params } = JSON.parse(data);
      if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') errors.push(params.args.map((a) => a.value ?? a.description).join(' '));
      if (method !== 'Fetch.requestPaused') return;
      const { requestId, request } = params;
      const path = new URL(request.url).pathname;
      const fulfill = (body, type) => tab.send('Fetch.fulfillRequest', {
        requestId, responseCode: 200, body: Buffer.from(body).toString('base64'),
        responseHeaders: [{ name: 'content-type', value: type }, { name: 'cache-control', value: 'no-store' }],
      }).catch(() => {});
      if (path === '/ui/wave/boot.js') {
        let boot = await fetch(`${base}/ui/wave/boot.js`).then((r) => r.text());
        const line = (d) => `  { dir: "${d}", css: "/ui/wave/${d}/index.css", load: () => import("/ui/wave/${d}/index.js") },\n`;
        if (crossing && fixture && !boot.includes('"crossing"')) boot = boot.replace('export default [\n', `export default [\n${line('crossing')}`);
        if (!crossing) boot = boot.split('\n').filter((l) => !l.includes('"crossing"')).join('\n');
        await fulfill(boot, TYPES['.js']);
        return;
      }
      const file = path.startsWith('/ui/wave/crossing/') && fixture?.get(path.slice('/ui/wave/crossing/'.length));
      if (file) await fulfill(file, TYPES[extname(path)] ?? 'application/octet-stream');
      else await tab.send('Fetch.continueRequest', { requestId }).catch(() => {});
    });
    await tab.send('Runtime.enable');
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/ui/wave/boot.js*' }, { urlPattern: '*/ui/wave/crossing/*' }] });
    await tab.send('Network.enable');
    const latency = (ms) => tab.send('Network.emulateNetworkConditions', { offline: false, latency: ms, downloadThroughput: -1, uploadThroughput: -1 });

    const key = async (code, extra = {}) => {
      const keys = {
        Escape: { key: 'Escape', windowsVirtualKeyCode: 27 },
        KeyH: { key: extra.modifiers ? '˙' : 'h', windowsVirtualKeyCode: 72 },
        Backquote: { key: '`', text: '`', windowsVirtualKeyCode: 192 },
      };
      const k = { code, ...keys[code], ...extra };
      await tab.send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...k });
      await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k, text: undefined });
    };
    const open = () => tab.eval("document.documentElement.classList.contains('tableau-open')");
    const asks = () => tab.eval('window.__asks.slice()');
    // Every room:navigate request (with via), and every hash write a page script makes.
    const spy = () => tab.eval(`(() => {
      window.__asks = [];
      window.__agentRoomWave.bus.on('room:navigate', (d) => { if (d?.via) window.__asks.push(d.via + ':' + (d.handled ? 'handled' : 'open')); });
      return true;
    })()`);
    const load = async (url, ready) => {
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: `${base}${url}` });
      await waitFor(() => tab.eval(`!!window.__agentRoomWave && !!document.getElementById('wave-home') && (${ready})`), url);
      await spy();
    };
    const savedControl = `(() => {
      const el = [...document.querySelectorAll('#thread-head .voice-actions > :is(a, button):not(.wave-home-local)')].find((n) => n.getClientRects().length);
      el.focus();
      return el.textContent.trim();
    })()`;
    // Room, then wait for Crossing's entrance and its hash move (written inside its view transition).
    const toEntrance = async (what) => {
      await tab.eval("document.getElementById('wave-home').click()");
      await waitFor(async () => (await open()) && (await tab.eval("location.hash === '#/'")), what);
    };
    const threadReady = "!!document.querySelector('#log .msg') && !document.getElementById('view-thread').hidden";

    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    // 1. No Crossing: Room, Esc and Option+H only ask. Nothing moves, nothing closes, the control stays usable.
    crossing = false;
    await load('/?entry=room#/threads/nav', `${threadReady} && !document.querySelector('.crossing-pill')`);
    await delay(400);
    const before = await tab.eval('[history.length, location.hash]');
    await tab.eval("document.getElementById('wave-home').click()");
    await tab.eval("document.getElementById('main').focus()");
    await key('Escape');
    await key('KeyH', { modifiers: 1 });
    await delay(300);
    assert.deepEqual(await asks(), ['button:open', 'escape:open', 'option-h:open'], 'each press asked once, and nobody answered');
    assert.deepEqual(await tab.eval('[history.length, location.hash]'), before, 'no hash move, no history entry');
    assert.equal(await open(), false, 'no entrance');
    assert.equal(await tab.eval("!document.getElementById('view-thread').hidden"), true, 'the thread is still shown');
    await tab.eval("document.getElementById('wave-home').focus()");
    assert.equal(await tab.eval("document.activeElement.id"), 'wave-home', 'the control is still usable');
    // The thread head's own link (app.js) asks too, and unanswered it keeps its own #/: the thread's way home
    // still works without Crossing (regression: nav swallowed it, test/stay-layout.test.js timed out).
    await tab.eval(`window.__asks.length = 0; document.querySelector('#thread-head a.wave-home-local[href="#/"]').click()`);
    await waitFor(() => tab.eval(`location.hash === '#/' && document.getElementById('view-thread').hidden`), 'home by the thread head link');
    assert.deepEqual(await asks(), ['button:open']);

    // 2. Crossing loaded: Room asks, and Crossing performs the move and opens the entrance.
    crossing = true;
    await load('/?entry=room#/threads/nav', `${threadReady} && !!document.querySelector('.crossing-pill')`);
    await delay(500);
    const saved = await tab.eval(savedControl);
    assert.ok(saved, 'a thread-head control to save');
    const start = await tab.eval('history.length');
    await tab.eval("document.getElementById('wave-home').click()");
    await waitFor(open, 'the entrance');
    assert.deepEqual(await asks(), ['button:handled']);
    await waitFor(() => tab.eval("location.hash === '#/'"), 'Crossing\'s hash move (inside its view transition)');
    assert.equal(await tab.eval('history.length'), start + 1, 'one entry for the move, Crossing\'s');
    assert.equal(await tab.eval('document.activeElement.id'), 'tableau-enter');

    // 3. Back on a slow network: the thread renders late and app.js focuses its composer; the saved control wins.
    await latency(400);
    await tab.eval('history.back()');
    await waitFor(async () => !(await open()) && (await tab.eval('location.hash')) === '#/threads/nav', 'Back to the thread');
    await waitFor(() => tab.eval(`document.activeElement?.closest?.('#thread-head') && document.activeElement.textContent.trim() === ${JSON.stringify(saved)}`), 'focus back on the saved control');
    await delay(800);
    assert.equal(await tab.eval('document.activeElement.textContent.trim()'), saved, 'the composer focus did not take it back');
    await latency(0);

    // 4. Regression (review v2 #2): a saved Send is disabled while the thread loads; restore waits for it to enable.
    await waitFor(() => tab.eval("!document.getElementById('send').disabled"), 'Send enabled');
    await tab.eval("document.getElementById('send').focus()");
    await toEntrance('the entrance from Send');
    await latency(400);
    await tab.eval('history.back()');
    await waitFor(async () => !(await open()) && (await tab.eval('location.hash')) === '#/threads/nav', 'Back to the thread from Send');
    await waitFor(() => tab.eval("document.activeElement?.id === 'send'"), 'focus back on Send once it enables');
    await latency(0);

    // 5. Regression (review v2 #2): restore is tied to readiness, not a 3 s clock. A thread that takes over 3 s
    // still gets its saved control back.
    await tab.eval(savedControl);
    await toEntrance('the entrance again');
    await delay(16_000); // past app.js's 15 s view cache, so the thread really loads late
    await latency(4000);
    const backAt = Date.now();
    await tab.eval('history.back()');
    await waitFor(() => tab.eval(`document.activeElement?.closest?.('#thread-head') && document.activeElement.textContent.trim() === ${JSON.stringify(saved)}`), 'focus back after a slow load');
    assert.ok(Date.now() - backAt > 3000, `the thread took ${Date.now() - backAt} ms, past the old 3 s give-up`);
    await latency(0);

    // 6. Regression (review v2 #2): a press of the pointer while the page loads cancels the restore.
    await tab.eval(savedControl);
    await toEntrance('the entrance before a pointer press');
    await delay(16_000);
    await latency(1500);
    await tab.eval('history.back()');
    await waitFor(() => tab.eval("location.hash === '#/threads/nav'"), 'Back started');
    await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 20, button: 'left', clickCount: 1 });
    await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 640, y: 20, button: 'left', clickCount: 1 });
    await waitFor(() => tab.eval(threadReady), 'the thread after the press');
    await delay(1500);
    assert.notEqual(await tab.eval("document.activeElement?.closest?.('#thread-head') ? document.activeElement.textContent.trim() : ''"), saved,
      'the user pressed the pointer: nav left focus alone');
    await latency(0);

    // 7. Regression (review v2 #2): another move while the page loads cancels the restore.
    await tab.eval(savedControl);
    await toEntrance('the entrance before a second move');
    await delay(16_000);
    await latency(1500);
    await tab.eval('history.back()');
    await waitFor(() => tab.eval("location.hash === '#/threads/nav'"), 'Back started again');
    await tab.eval("window.__agentRoomWave.bus.emit('room:navigate', { to: '#/threads/other', from: location.hash, via: 'test' })");
    await waitFor(() => tab.eval("document.querySelector('#thread-head .meta')?.textContent.startsWith('Other')"), 'the second move landed');
    await delay(1500);
    assert.equal(await tab.eval("Boolean(document.activeElement?.closest?.('#thread-head')) && document.activeElement.textContent.trim() === " + JSON.stringify(saved)), false,
      'the newer move owns focus');
    await latency(0);

    // 8. Regression (review v2 #2): Option+H in the composer types; it asks for nothing.
    await waitFor(() => tab.eval(threadReady), 'thread B');
    await tab.eval("document.querySelector('#view-thread textarea').focus()");
    await tab.eval('window.__asks.length = 0');
    const hashBefore = await tab.eval('location.hash');
    await key('KeyH', { modifiers: 1, text: '˙' });
    await delay(300);
    assert.deepEqual(await asks(), [], 'no request from a field that takes typing');
    assert.equal(await tab.eval('location.hash'), hashBefore);
    assert.equal(await tab.eval("document.activeElement === document.querySelector('#view-thread textarea')"), true, 'focus stays in the composer');
    await tab.eval("document.querySelector('#view-thread textarea').blur()");
    await tab.eval("document.getElementById('main').focus()");
    await key('KeyH', { modifiers: 1 });
    await waitFor(open, 'Option+H outside a field asks, and Crossing opens the entrance');
    assert.deepEqual(await asks(), ['option-h:handled']);
    await key('Escape');
    await waitFor(async () => !(await open()), 'Crossing closes its entrance on Esc');

    // 9. Review v2 #1: rapid Backquote -> artifact -> Back with both lanes. Crossing alone moves; nav adds no
    // hash write, no entrance and no second request, and the Room control still works afterwards.
    await load('/?entry=room#/', "!document.documentElement.classList.contains('tableau-open') && !!document.querySelector('.crossing-pill') && !!document.querySelector('a.office[data-door=\"artifact\"]')");
    await delay(500);
    await tab.eval("document.getElementById('main').focus()");
    // Every navigation this document makes, by type: Crossing's one push and the one Back, nothing else.
    await tab.eval(`window.__moves = [];
      navigation.addEventListener('navigate', (e) => window.__moves.push(e.navigationType + ' ' + new URL(e.destination.url).hash));
      true`);
    await key('Backquote');
    await tab.eval("document.querySelector('a.office[data-door=\"artifact\"]').click()");
    await tab.eval('history.back()');
    await delay(1500);
    assert.deepEqual(await asks(), ['key:handled'], 'one request, Crossing\'s own key; nav asked for nothing');
    assert.equal(await open(), false, 'nav opened no entrance');
    assert.deepEqual(await tab.eval('window.__moves'), ['push #/acp', 'traverse #/'], 'Crossing\'s one move and the Back; nav wrote nothing');
    assert.equal(await tab.eval('location.hash'), '#/', 'Back returned to the room');
    assert.equal(await tab.eval("document.documentElement.dataset.roomMode"), 'place');
    // The artifact room is a dialog, and Back did not close it: Option+H and Esc yield to it.
    assert.equal(await tab.eval("!!document.getElementById('artifact-room') && !document.getElementById('artifact-room').hidden"), true, 'the artifact room opened');
    await tab.eval("document.getElementById('artifact-room-close').focus()");
    await key('KeyH', { modifiers: 1 });
    await delay(300);
    assert.deepEqual(await asks(), ['key:handled'], 'Option+H yields to the artifact dialog');
    await key('Escape');
    await waitFor(() => tab.eval("document.getElementById('artifact-room').hidden"), 'Esc closed the artifact room');
    await delay(300);
    assert.deepEqual(await asks(), ['key:handled'], 'that Esc closed only the artifact room');
    assert.equal(await open(), false);
    await tab.eval("document.getElementById('wave-home').click()");
    await waitFor(open, 'Room still opens the entrance after the rapid sequence');
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await browserStopped;
    rmSync(dir, { recursive: true, force: true });
  }
});
