// Real-browser regressions for external review v2 of the settings lane (PR #258):
//   1. two tabs editing different seats before either hears the other keep both edits (checklist 14);
//   2. (moved to wave-settings-review3.test.js: Test Voice through the room's origin);
//   3. Gunmetal pins steel at work at every hour, and renames reach the thread heading and the
//      new-chat seat picker (checklist 9).
// Run with CHROME set to a Chrome or headless-shell binary, as the other Chrome tests in this lane.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { createServer, HOST } from '../src/server.js';

const chrome = process.env.CHROME;
const skip = chrome ? false : 'set CHROME to run the settings browser checks';
const CORE_KEY = 'agentRoom.settings.v1';

async function waitFor(readValue, what) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = await readValue();
    if (value) return value;
    await delay(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}

// A DevTools tab that also hands protocol events (Fetch.requestPaused) to a handler.
class EventTab extends Tab {
  async open() {
    await super.open();
    const replies = this.ws.onmessage;
    this.handlers = new Map();
    this.ws.onmessage = (message) => {
      const msg = JSON.parse(message.data);
      if (msg.method) this.handlers.get(msg.method)?.(msg.params);
      else replies(message);
    };
  }
  on(method, fn) { this.handlers.set(method, fn); }
}

// A room server with one solo thread, and a headless Chrome on its own profile.
async function startRoom(t, name) {
  const dataDir = mkdtempSync(join(tmpdir(), `wave-settings-${name}-`));
  const at = '2026-12-05T14:00:00.000Z';
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{ id: 'shots', agent: 'claude', project: { kind: 'new', name: 'Shots' }, createdAt: at, messages: [
    { id: 's1', role: 'user', at, text: 'Settings check.' },
    { id: 's2', role: 'agent', agent: 'claude', at, text: 'Here.' },
  ] }]));
  const boardClient = { async getJson() { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } };
  const server = createServer({ dataDir, boardClient });
  await once(server.listen(0, HOST), 'listening');
  const profile = join(dataDir, 'chrome');
  const portFile = join(profile, 'DevToolsActivePort');
  const browser = spawn(chrome, ['--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  const tabs = [];
  t.after(async () => {
    for (const tab of tabs) tab.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await stopped;
    rmSync(dataDir, { recursive: true, force: true });
  });
  await waitFor(() => existsSync(portFile), 'Chrome');
  const [port] = readFileSync(portFile, 'utf8').split('\n');
  const origin = `http://${HOST}:${server.address().port}`;
  const errors = [];
  async function openTab(path = '/#/threads/shots', { before } = {}) {
    const target = tabs.length
      ? await fetch(`http://${HOST}:${port}/json/new?about:blank`, { method: 'PUT' }).then((response) => response.json())
      : (await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json())).find(({ type }) => type === 'page');
    // A target made a moment ago can miss its first command; connect again until it answers.
    let tab;
    for (let attempt = 1; ; attempt += 1) {
      tab = new EventTab(target.webSocketDebuggerUrl, 5000);
      await tab.open();
      try {
        await tab.send('Runtime.enable');
        tab.timeout = 30000;
        break;
      } catch (error) {
        tab.ws.close();
        if (attempt === 4) throw error;
        await delay(250);
      }
    }
    tabs.push(tab);
    tab.on('Runtime.exceptionThrown', (params) => errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text));
    await tab.send('Page.enable');
    await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    if (before) await before(tab);
    await tab.send('Page.navigate', { url: `${origin}${path}` });
    await waitFor(() => tab.eval("!!document.querySelector('#log .msg') && !!document.getElementById('wave-settings-open') && !!window.__agentRoomWave?.names"), 'the room');
    return tab;
  }
  return { openTab, origin, errors };
}

// Open Settings on one section and wait for its seat rows.
async function openSection(tab, section, rowId) {
  await tab.eval(`(() => {
    if (!document.querySelector('dialog.wave-settings')?.open) window.__agentRoomWave.bus.emit('settings:open');
    document.getElementById('ws-tab-${section}').click();
  })()`);
  await waitFor(() => tab.eval(`!!document.getElementById('${rowId}')`), `the ${section} rows`);
}
const type = (tab, id, value) => tab.eval(`(() => {
  const input = document.getElementById('${id}');
  input.focus(); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input'));
  input.blur();
})()`);
const saved = (tab) => tab.eval(`JSON.parse(localStorage.getItem('${CORE_KEY}'))`);

test('Chrome: two tabs that rename and revoice different seats before either hears the other keep both seats', { skip, timeout: 90_000 }, async (t) => {
  const { openTab, errors } = await startRoom(t, 'tabs');
  // Tab B holds back every storage event (a capture listener on the target runs first), so its
  // core copy stays as stale as a tab whose event has not arrived yet.
  const hold = (tab) => tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__held = [];
    window.addEventListener('storage', (event) => { if (window.__hold) { event.stopImmediatePropagation(); window.__held.push(event.key); } }, true);` });
  const a = await openTab();
  const b = await openTab(undefined, { before: hold });
  await b.eval('window.__hold = true');

  await openSection(a, 'names', 'ws-name-architect');
  await type(a, 'ws-name-architect', 'Arch A');
  await openSection(a, 'voice', 'ws-voice-architect');
  await type(a, 'ws-voice-architect', 'af_bella');
  await waitFor(() => b.eval(`window.__held.includes('${CORE_KEY}')`), 'tab A’s writes to reach tab B, held');

  await openSection(b, 'names', 'ws-name-scout');
  assert.equal(await b.eval("window.__agentRoomWave.names.get('architect')"), 'Architect', 'tab B has not heard of tab A’s rename');
  await type(b, 'ws-name-scout', 'Scout B');
  await openSection(b, 'voice', 'ws-voice-scout');
  await type(b, 'ws-voice-scout', 'bm_george');

  const store = await saved(b);
  assert.deepEqual(store.displayNames, { architect: 'Arch A', scout: 'Scout B' });
  assert.deepEqual(store.seatVoices, { architect: 'af_bella', scout: 'bm_george' });
  // Tab B shows tab A's rename as soon as it writes on top of it; tab A hears tab B's normally.
  assert.equal(await b.eval("document.querySelector('.agent-row[data-agent=\"architect\"] b')?.textContent"), 'Arch A');
  await waitFor(() => a.eval("window.__agentRoomWave.names.get('scout') === 'Scout B' && document.querySelector('.agent-row[data-agent=\"scout\"] b')?.textContent === 'Scout B'"), 'tab A to show tab B’s rename');
  // Resetting one seat in the stale tab leaves the other tab's seat alone too.
  await type(b, 'ws-voice-scout', '');
  assert.deepEqual((await saved(b)).seatVoices, { architect: 'af_bella' });
  assert.deepEqual(errors, []);
});

// The Test Voice check moved to test/wave-settings-review3.test.js: Test now goes through the
// room's own origin (review v3), so the direct-to-Kokoro version above no longer applies.

test('Chrome: Gunmetal pins steel at work in the afternoon; renames reach the thread heading and the new-chat seat picker', { skip, timeout: 90_000 }, async (t) => {
  const { openTab, errors } = await startRoom(t, 'integrations');
  const tab = await openTab();
  const ground = () => tab.eval(`(() => {
    const css = getComputedStyle(document.documentElement);
    return [document.documentElement.dataset.roomMode, document.documentElement.dataset.theme, css.getPropertyValue('--bg').trim(), css.getPropertyValue('--card').trim()];
  })()`);
  await tab.eval("document.documentElement.dataset.house = 'afternoon'");
  assert.deepEqual(await ground(), ['work', 'gunmetal', '#101216', '#23262d']);
  // The place keeps the hour's light; Gunmetal recolors work only, like the alternates.
  await tab.send('Page.navigate', { url: (await tab.eval('location.origin')) + '/#/' });
  await waitFor(() => tab.eval("document.documentElement.dataset.roomMode === 'place' && !!window.__agentRoomWave?.names"), 'the place');
  await tab.eval("document.documentElement.dataset.house = 'afternoon'");
  // The gunmetal ruling (#252) paints the place '#121418', no brown; main before #252 still has
  // '#3a2c1c'. Either way the place's ground is its own, the same without Gunmetal.
  const place = (await ground())[2];
  assert.ok(['#121418', '#3a2c1c'].includes(place), `the place ground ${place}`);
  assert.equal(await tab.eval(`(() => { const root = document.documentElement; const theme = root.dataset.theme; delete root.dataset.theme;
    const bg = getComputedStyle(root).getPropertyValue('--bg').trim(); root.dataset.theme = theme; return bg; })()`), place);
  await tab.eval("location.hash = '#/threads/shots'");
  await waitFor(() => tab.eval("document.querySelector('#thread-head h2')?.isConnected && document.documentElement.dataset.roomMode === 'work'"), 'the thread');

  const heading = () => tab.eval("document.querySelector('#thread-head h2').textContent");
  const pill = () => tab.eval("document.querySelector('#pills [data-key=\"pill:claude\"] span:last-child').textContent");
  const before = await heading();
  assert.equal(await pill(), before, 'the solo thread is headed by its seat name');
  await openSection(tab, 'names', 'ws-name-claude');
  await type(tab, 'ws-name-claude', 'QA Seat');
  await waitFor(async () => (await heading()) === 'QA Seat' && (await pill()) === 'QA Seat', 'the heading and the pill to follow the rename');
  // The room rebuilds the heading when the thread opens again; the rename holds.
  await tab.eval("window.__agentRoomWave.bus.emit('settings:open')");
  await tab.eval("document.querySelector('dialog.wave-settings').close(); location.hash = '#/'");
  await waitFor(() => tab.eval("document.documentElement.dataset.roomMode === 'place'"), 'home');
  await tab.eval("location.hash = '#/threads/shots'");
  await waitFor(async () => (await heading()) === 'QA Seat', 'the rebuilt heading');
  // Reset puts the roster name back everywhere.
  await tab.eval("window.__agentRoomWave.names.reset('claude')");
  await waitFor(async () => (await heading()) === before && (await pill()) === before, 'the reset');
  assert.deepEqual(errors, []);
});
