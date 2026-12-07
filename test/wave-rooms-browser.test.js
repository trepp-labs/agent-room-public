// Real-browser regressions for the rooms review (Dec 5): reachable settings that survive a reload, a place applied as
// a pair, no place requests in work mode, and weather that updates in place from scene:update. Needs CHROME.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { createServer, HOST } from '../src/server.js';

const chrome = process.env.CHROME;
const WEATHER = /^\/api\/(room|local)-weather/;

test('room & weather controls, pairs, work-mode quiet and live scene weather in a real browser', { skip: !chrome }, async (t) => {
  const saved = { lat: process.env.ROOM_WEATHER_LAT, lon: process.env.ROOM_WEATHER_LON, fetch: globalThis.fetch };
  delete process.env.ROOM_WEATHER_LAT;
  delete process.env.ROOM_WEATHER_LON;
  // The room's own outbound weather call is answered here, never by the network.
  const outbound = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.open-meteo.com/')) {
      outbound.push(String(url));
      return Response.json({ current: { weather_code: 61 } });
    }
    return saved.fetch(url, init);
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-rooms-browser-'));
  const profile = path.join(dataDir, 'chrome');
  t.after(() => {
    globalThis.fetch = saved.fetch;
    if (saved.lat !== undefined) process.env.ROOM_WEATHER_LAT = saved.lat;
    if (saved.lon !== undefined) process.env.ROOM_WEATHER_LON = saved.lon;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const server = createServer({ dataDir, boardClient: { async getJson() { throw new Error('Board offline'); } } });
  const browser = spawn(chrome, [
    '--headless', '--no-sandbox', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  const waitFor = async (check, what) => {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      if (await check()) return;
      await delay(100);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const base = `http://${HOST}:${server.address().port}`;
    const portFile = path.join(profile, 'DevToolsActivePort');
    await waitFor(() => fs.existsSync(portFile), 'Chrome');
    const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    const requests = [];
    const errors = [];
    const answer = tab.ws.onmessage;
    tab.ws.onmessage = (event) => {
      answer(event);
      const message = JSON.parse(event.data);
      if (message.method === 'Network.requestWillBeSent') {
        const url = new URL(message.params.request.url);
        if (WEATHER.test(url.pathname)) requests.push(`${url.pathname}${url.search}`);
      }
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') errors.push('console.error');
    };
    await tab.send('Network.enable');
    await tab.send('Runtime.enable');
    const html = (key) => tab.eval(`document.documentElement.dataset.${key} ?? null`);
    const pill = "document.querySelector('.room-pill-button')";

    // 1. The room pick is reachable from the header, writes core settings, and survives a reload.
    await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
    await waitFor(() => tab.eval(`!!${pill}`), 'the room pill');
    await tab.eval(`${pill}.click()`);
    assert.equal(await tab.eval("document.activeElement?.tagName"), 'SELECT', 'opening the panel focuses the room picker');
    await tab.eval(`(() => { const s = document.querySelector('.room-pill-panel select'); s.value = 'night'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    assert.equal(await html('roomTime'), 'night');
    assert.equal(await tab.eval("document.querySelector('.room-pill-room').textContent"), 'Night · dark');
    assert.equal(await tab.eval("JSON.parse(localStorage.getItem('agentRoom.settings.v1')).roomTime"), 'night');
    await tab.send('Page.navigate', { url: 'about:blank' });
    // A fresh load of home (the app drops ?entry=room from the URL, so a plain reload would open the entrance).
    await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
    await waitFor(() => tab.eval(`!!${pill}`), 'the room pill after reload');
    assert.equal(await html('roomTime'), 'night', 'the pick survives a reload');
    assert.equal(await tab.eval("document.querySelector('.room-pill-room').textContent"), 'Night · dark');
    assert.equal(await tab.eval("getComputedStyle(document.getElementById('house-light')).display"), 'none', 'one header label');

    // 4. Latitude and longitude are applied together: one read with the new pair, never a mixed one.
    await tab.eval(`${pill}.click()`);
    await tab.eval("document.querySelector('.room-pill-panel input[type=checkbox]').click()");
    await waitFor(() => requests.some((r) => r.startsWith('/api/local-weather')), 'the live read');
    requests.length = 0;
    await tab.eval(`(() => {
      const [lat, lon] = document.querySelectorAll('.room-pill-panel input[type=text]');
      lat.value = '37.774929'; lon.value = '-122.419416';
      document.querySelector('.room-pill-panel .room-apply').click();
    })()`);
    await waitFor(() => requests.length > 0, 'the pair read');
    await delay(300);
    assert.deepEqual(requests, ['/api/local-weather?lat=37.774929&lon=-122.419416']);
    assert.equal(await tab.eval("document.querySelector('.room-pill-panel .room-note').textContent"), 'Saved. Sent rounded to about 1 km.');
    await waitFor(async () => (await html('outside')) === 'rain', 'the porch reading');
    assert.equal(await html('weather') === 'rain', false, 'the outside sky never paints the window');
    await tab.eval("document.querySelector('.room-pill-panel input[type=text]').value = '91'");
    await tab.eval("document.querySelector('.room-pill-panel .room-apply').click()");
    assert.equal(await tab.eval("document.querySelector('.room-pill-panel .room-note').textContent"), 'Latitude runs from -90 to 90.');
    await tab.eval("document.querySelector('.room-pill-panel').dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true }))");
    assert.equal(await tab.eval("document.querySelector('.room-pill-panel').hidden"), true, 'Esc closes the panel');
    assert.equal(await tab.eval(`document.activeElement === ${pill}`), true, 'focus returns to the pill');

    // 3. Work mode asks for no place data, and the room reads again on return to place.
    await tab.eval("location.hash = '#/acp'");
    await waitFor(async () => (await html('roomMode')) === 'work', 'work mode');
    requests.length = 0;
    await tab.eval(`(() => {
      const { bus } = window.__agentRoomWave;
      bus.emit('scene:update', { snapshot: null, seq: 90 });
      bus.emit('room:navigate', { from: '#/acp', to: '#/acp' });
      bus.emit('settings:change', { key: 'liveWeather', value: true, previous: true });
    })()`);
    await delay(800);
    assert.deepEqual(requests, [], 'no /api/room-weather or /api/local-weather in work mode');
    await tab.eval("location.hash = '#/'");
    await waitFor(async () => (await html('roomMode')) === 'place', 'place mode');
    // Main's scene store produces the metaphor sky, so the room's own read on return is the owed live one.
    await waitFor(() => requests.some((r) => r.startsWith('/api/local-weather')), 'a read on return to place');
    assert.deepEqual(requests.filter((r) => r === '/api/room-weather'), [], 'with a scene store the room never reads weather itself');

    // 2. A scene update repaints the window weather and the advisory in place, with no reload or read of our own.
    await waitFor(() => tab.eval("!!document.querySelector('.tableau-window .room-glass')"), 'the window glass');
    requests.length = 0;
    await tab.eval(`window.__agentRoomWave.bus.emit('scene:update', { seq: 1, snapshot: { weather: { sky: 'rain', word: 'Rain', flood: null, openPulls: 2, reasons: [] } } })`);
    assert.deepEqual([await html('roomSky'), await html('weather')], ['rain', 'rain']);
    await tab.eval(`window.__agentRoomWave.bus.emit('scene:update', { seq: 2, snapshot: { weather: { sky: 'sun', word: 'Sun', flood: 'Flash flood. The day is drowning in pulls that will not move.', openPulls: 12, reasons: [] } } })`);
    assert.deepEqual([await html('roomSky'), await html('weather'), await html('roomAlert')], ['sun', 'clear', 'flood']);
    assert.equal(await tab.eval("document.querySelector('#tableau .room-advisory-plate').hidden"), false);
    await tab.eval("window.__agentRoomWave.bus.emit('room:navigate', { from: '#/', to: '#/' })");
    await delay(300);
    assert.deepEqual(requests.filter((r) => r === '/api/room-weather'), [], 'scene updates repaint without a read of our own');
    assert.equal(outbound.length, 1, 'one outbound weather call for the one applied place');
    assert.deepEqual(errors, [], 'no console errors');
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await stopped;
  }
});
