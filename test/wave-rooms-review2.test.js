// Rooms review 2 (Dec 5): the correction flood survives the scene store, and a direct work-route start reads no weather.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';
import { LOCAL_EDITOR, openSlate } from '../src/slate/store.js';
import { createBus } from '../src/ui/wave/core/bus.js';
import mount, { workRoute } from '../src/ui/wave/rooms/index.js';
import { FLOOD } from '../src/weather/sky.js';

const OFFLINE = { async getJson() { throw new Error('Board offline'); } };

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-rooms-review2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Two corrections, then one that strikes the first: Warren's flash flood.
function seedFlood(dataDir) {
  const slate = openSlate({ dataDir });
  const add = (input) => slate.add({ by: LOCAL_EDITOR, ...input });
  const [m1, m2] = [add({ kind: 'memory', text: 'first' }), add({ kind: 'memory', text: 'second' })];
  const c1 = add({ kind: 'correction', text: 'fix one', strikes: m1.id });
  add({ kind: 'correction', text: 'fix two', strikes: m2.id });
  add({ kind: 'correction', text: 'fix the fix', strikes: c1.id });
}

async function startRoom(t, dataDir) {
  const leaseTimers = { setInterval: () => ({ unref() {} }), clearInterval() {} };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }), boardClient: OFFLINE, leaseTimers });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const { port } = server.address();
  return (pathname) => new Promise((resolve, reject) => {
    http.get({ host: HOST, port, path: pathname, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    }).on('error', reject);
  });
}

test('through the real endpoints: the scene has no correction flood, the room flood part does', async (t) => {
  const dataDir = scratch(t);
  seedFlood(dataDir);
  const get = await startRoom(t, dataDir);
  const scene = await get('/api/room-scene');
  assert.equal(scene.status, 200);
  assert.equal(scene.json.weather.sky, 'gray', 'the scene sees the corrections');
  assert.equal(scene.json.weather.flood, null, "the scene's own flood rule is open pulls, so it stays dry here");
  const part = await get('/api/room-weather?part=flood');
  assert.equal(part.status, 200);
  assert.deepEqual(part.json, { flood: FLOOD });
  assert.equal(FLOOD, 'Flash flood. The day is drowning in pulls that will not move.');
  fs.writeFileSync(path.join(dataDir, 'slate.json'), '{ broken');
  assert.deepEqual((await get('/api/room-weather?part=flood')).json, { slate: 'unreadable' });
});

function fakePage({ hash = '#/' } = {}) {
  const listeners = new Map();
  const root = { dataset: { house: 'afternoon' } };
  const document = {
    documentElement: root, visibilityState: 'visible', querySelector: () => null,
    addEventListener: (type, fn) => listeners.set(type, fn),
  };
  return { page: { document, location: { hash } }, root };
}

function start(env, { replies, scene, liveWeather = false, mode = 'place' }) {
  const bus = createBus();
  const calls = [];
  const values = { roomTime: 'auto', liveWeather, weatherLat: null, weatherLon: null };
  const settings = { define: (key) => values[key], get: (key) => values[key], set: (key, value) => { values[key] = value; } };
  const state = { mode };
  mount({ bus, settings, scene, mode: { getMode: () => state.mode } }, {
    page: env.page, now: () => Date.now(),
    fetchJson: async (p) => { calls.push(p); return typeof replies === 'function' ? replies(p) : replies[p]; },
  });
  return { bus, calls, state };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('the advisory shows when either rule holds: the scene sky stays, the slate flood rides on top', async () => {
  const env = fakePage();
  let part = { flood: FLOOD };
  const scene = { latest: () => ({ weather: { sky: 'gray', word: 'Gray', flood: null, openPulls: 2, reasons: [] } }) };
  const { bus, calls } = start(env, { scene, replies: () => part });
  await settle();
  assert.deepEqual(calls, ['/api/room-weather?part=flood']);
  assert.equal(env.root.dataset.roomSky, 'gray', 'the sky is the scene store\'s');
  assert.equal(env.root.dataset.roomAlert, 'flood', "Warren's correction rule raises the advisory");
  part = { slate: 'unreadable' };
  bus.emit('room:navigate', { from: '#/', to: '#/' });
  await settle();
  assert.equal(env.root.dataset.roomAlert, 'flood', 'an unreadable slate keeps the water');
  bus.emit('scene:update', { seq: 2, snapshot: { weather: { sky: 'sun', word: 'Sun', flood: FLOOD, openPulls: 12, reasons: [] } } });
  assert.equal(env.root.dataset.roomAlert, 'flood', 'the scene rule alone also raises it');
});

test('the water drops only when neither rule holds', async () => {
  const env = fakePage();
  const scene = { latest: () => ({ weather: { sky: 'gray', word: 'Gray', flood: null, openPulls: 2, reasons: [] } }) };
  start(env, { scene, replies: () => ({ flood: null }) });
  await settle();
  assert.equal(env.root.dataset.roomAlert, undefined);
});

test('a direct start on a work route reads no weather until the room is a place', async () => {
  for (const hash of ['#/threads/abc', '#/inbox', '#/acp', '#/acp/run-1']) assert.equal(workRoute(hash), true, hash);
  for (const hash of ['#/', '', '#/inboxes', '#/threadsx', '#/agents/claude']) assert.equal(workRoute(hash), false, hash);
  const env = fakePage({ hash: '#/threads/abc' });
  // Core mode has not caught up yet (still 'place'): the route alone keeps the room quiet.
  const { bus, calls } = start(env, { liveWeather: true, replies: () => ({ source: 'live', weather: 'rain' }) });
  bus.emit('scene:update', { seq: 1, snapshot: null });
  await settle();
  assert.deepEqual(calls, []);
  env.page.location.hash = '#/';
  bus.emit('room:navigate', { from: '#/threads/abc', to: '#/' });
  await settle();
  assert.deepEqual(calls.sort(), ['/api/local-weather', '/api/room-weather']);
});

const chrome = process.env.CHROME;
test('in a real browser: the correction flood shows with the scene store, and a thread start reads no weather', { skip: !chrome }, async (t) => {
  const dataDir = scratch(t);
  seedFlood(dataDir);
  const at = '2026-12-05T17:00:00.000Z';
  fs.writeFileSync(path.join(dataDir, 'chats.json'), JSON.stringify([{
    id: 'review2', agent: 'claude', project: { kind: 'new', name: 'Review' }, createdAt: at,
    messages: [{ id: 'm1', role: 'user', at, text: 'hello' }],
  }]));
  const server = createServer({ dataDir, boardClient: OFFLINE });
  const profile = path.join(dataDir, 'chrome');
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
        if (/^\/api\/(room|local)-weather/.test(url.pathname)) requests.push(`${url.pathname}${url.search}`);
      }
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
    };
    await tab.send('Network.enable');
    await tab.send('Runtime.enable');
    const html = (key) => tab.eval(`document.documentElement.dataset.${key} ?? null`);

    // 1. Home with the real scene store: the scene's sky, Warren's flood advisory.
    await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
    await waitFor(async () => (await html('roomAlert')) === 'flood', 'the correction flood');
    assert.equal(await tab.eval('Boolean(window.__agentRoomWave.scene)'), true, 'the scene store is mounted');
    assert.equal(await tab.eval("document.querySelector('.room-advisory[data-place=home] .room-advisory-line')?.textContent"), FLOOD);
    assert.deepEqual(requests.filter((r) => r === '/api/room-weather'), [], 'never the full sky read beside the scene');

    // 2. A direct thread start with live weather on: no weather request while the route and mode settle.
    await tab.eval("localStorage.setItem('agentRoom.settings.v1', JSON.stringify({ ...JSON.parse(localStorage.getItem('agentRoom.settings.v1') || '{}'), liveWeather: true }))");
    await tab.send('Page.navigate', { url: 'about:blank' });
    requests.length = 0;
    await tab.send('Page.navigate', { url: `${base}/#/threads/review2` });
    await waitFor(async () => (await html('roomMode')) === 'work', 'work mode');
    await delay(2500);
    assert.deepEqual(requests, [], 'no /api/room-weather or /api/local-weather on a work start');
    await tab.eval("location.hash = '#/'");
    await waitFor(() => requests.some((r) => r.startsWith('/api/local-weather')), 'the owed live read on return to place');
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await stopped;
  }
});

// Rooms review 3 and 4 (Dec 5): the work-route guard is for startup only, and it lifts on an event, never a timer:
// the view resolved (core mode changed) or the route failed (the app's notice, with Home shown).
test('the work-route guard lifts only when the navigation completes: a profile is a place, a missing thread recovers', async () => {
  const boot = (hash) => {
    const env = fakePage({ hash });
    const notice = { hidden: true, textContent: '' };
    const view = { hidden: true };
    const watchers = [];
    env.page.document.querySelector = (selector) => ({ '#notice': notice, '#view-thread': view })[selector] ?? null;
    class Observer {
      constructor(fn) { this.fn = fn; this.on = false; }
      observe(node) { if (node === notice) { this.on = true; watchers.push(this); } }
      disconnect() { this.on = false; }
    }
    const bus = createBus();
    const calls = [];
    const values = { roomTime: 'auto', liveWeather: true, weatherLat: null, weatherLon: null };
    const settings = { define: (key) => values[key], get: (key) => values[key], set: (key, value) => { values[key] = value; } };
    const state = { mode: 'place' };
    mount({ bus, settings, mode: { getMode: () => state.mode } }, {
      page: env.page, now: () => Date.now(), Observer,
      fetchJson: async (p) => { calls.push(p); return { source: 'live', weather: 'rain' }; },
    });
    const say = (text) => {
      notice.textContent = text;
      notice.hidden = !text;
      for (const watcher of watchers) if (watcher.on) watcher.fn([]);
    };
    return { env, bus, calls, state, say, view };
  };

  // A seat's profile renders in Place: weather from the first paint.
  const profile = boot('#/agents/claude');
  await settle();
  assert.deepEqual(profile.calls.sort(), ['/api/local-weather', '/api/room-weather']);
  assert.equal(profile.env.root.dataset.roomPaused, undefined);

  // A thread still loading: no read however long it takes, and an unrelated notice does not lift the guard.
  const missing = boot('#/threads/gone');
  await settle();
  missing.say('');
  missing.say('Live updates stopped. Reload the page to see new messages.');
  await settle();
  assert.deepEqual(missing.calls, []);
  assert.equal(missing.env.root.dataset.roomPaused, 'true');
  // The route fails and the app falls back to Home on the same hash: the owed reads go out.
  missing.say('Could not open that page: no such chat.');
  await settle();
  assert.deepEqual(missing.calls.sort(), ['/api/local-weather', '/api/room-weather']);
  assert.equal(missing.env.root.dataset.roomPaused, undefined);

  // Focus into Steer and out again while the thread still loads: two mode changes, and still nothing is read.
  const thread = boot('#/threads/abc');
  for (const to of ['work', 'place']) {
    thread.state.mode = to;
    thread.bus.emit('mode:change', { from: to === 'work' ? 'place' : 'work', to, reason: 'view' });
  }
  await settle();
  assert.deepEqual(thread.calls, [], 'a focus change is not the thread resolving');
  assert.equal(thread.env.root.dataset.roomPaused, 'true');
  // The thread opens: its view shows, core mode turns to work, and nothing is read.
  thread.view.hidden = false;
  thread.state.mode = 'work';
  thread.bus.emit('mode:change', { from: 'place', to: 'work', reason: 'view' });
  await settle();
  assert.deepEqual(thread.calls, []);
  assert.equal(thread.env.root.dataset.roomPaused, 'true');
  // And back in place by core mode alone, even if the hash has not moved yet.
  thread.state.mode = 'place';
  thread.bus.emit('mode:change', { from: 'work', to: 'place', reason: 'view' });
  await settle();
  assert.deepEqual(thread.calls.sort(), ['/api/local-weather', '/api/room-weather']);
});

test('in a real browser: a profile start and a missing-thread start both read weather in Place', { skip: !chrome }, async (t) => {
  const dataDir = scratch(t);
  const server = createServer({ dataDir, boardClient: OFFLINE });
  const profileDir = path.join(dataDir, 'chrome');
  const browser = spawn(chrome, [
    '--headless', '--no-sandbox', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`, 'about:blank',
  ], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  const waitFor = async (check, what, tries = 150) => {
    for (let attempt = 0; attempt < tries; attempt += 1) {
      if (await check()) return;
      await delay(100);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const base = `http://${HOST}:${server.address().port}`;
    const portFile = path.join(profileDir, 'DevToolsActivePort');
    await waitFor(() => fs.existsSync(portFile), 'Chrome');
    const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    const requests = [];
    const errors = [];
    let loaded = () => {};
    const answer = tab.ws.onmessage;
    tab.ws.onmessage = (event) => {
      answer(event);
      const message = JSON.parse(event.data);
      if (message.method === 'Network.requestWillBeSent') {
        const url = new URL(message.params.request.url);
        if (/^\/api\/(room|local)-weather/.test(url.pathname)) requests.push(`${url.pathname}${url.search}`);
      }
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
      if (message.method === 'Page.loadEventFired') loaded();
    };
    await tab.send('Network.enable');
    await tab.send('Runtime.enable');
    await tab.send('Page.enable');
    // Evaluate only in a loaded page: an evaluate sent mid-navigation can go unanswered on a busy machine.
    const go = async (url) => {
      const done = new Promise((resolve) => { loaded = resolve; });
      await tab.send('Page.navigate', { url });
      await done;
    };
    const html = (key) => tab.eval(`document.documentElement.dataset.${key} ?? null`);
    const live = () => requests.some((r) => r.startsWith('/api/local-weather'));
    await go(`${base}/#/`);
    await waitFor(async () => (await html('rooms')) === 'on', 'the rooms mount');
    await tab.eval("localStorage.setItem('agentRoom.settings.v1', JSON.stringify({ ...JSON.parse(localStorage.getItem('agentRoom.settings.v1') || '{}'), liveWeather: true }))");

    // 1. A cold start on a seat's profile: the profile shows in Place and the room reads its weather.
    await go('about:blank');
    requests.length = 0;
    await go(`${base}/#/agents/claude`);
    await waitFor(async () => (await tab.eval("document.getElementById('view-agent')?.hidden === false")), 'the profile');
    await waitFor(live, 'the live read on the profile');
    assert.equal(await html('roomMode'), 'place');
    assert.equal(await html('roomPaused'), null, 'the profile is not paused');

    // 2. A bookmark to a thread that is gone: the app falls back to Home on the same hash, and the weather resumes.
    await go('about:blank');
    requests.length = 0;
    await go(`${base}/#/threads/gone-for-good`);
    await waitFor(async () => (await tab.eval("document.getElementById('notice')?.textContent ?? ''")).includes('Could not open'), 'the Home fallback');
    assert.equal(await tab.eval('location.hash'), '#/threads/gone-for-good');
    await waitFor(live, 'the owed live read after routing settles', 100);
    assert.ok(requests.some((r) => r.startsWith('/api/room-weather')), 'the sky read resumes too');
    assert.equal(await html('roomMode'), 'place');
    assert.equal(await html('roomPaused'), null, 'Home is not paused');
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await stopped;
  }
});

test('in a real browser: a thread start reads no weather until its view is known, however slow the thread', { skip: !chrome }, async (t) => {
  const dataDir = scratch(t);
  const at = '2026-12-05T17:00:00.000Z';
  fs.writeFileSync(path.join(dataDir, 'chats.json'), JSON.stringify(['held', 'bare'].map((id) => ({
    id, agent: 'claude', project: { kind: 'new', name: 'Review' }, createdAt: at,
    messages: [{ id: 'm1', role: 'user', at, text: 'hello' }],
  }))));
  const server = createServer({ dataDir, boardClient: OFFLINE });
  const profileDir = path.join(dataDir, 'chrome');
  const browser = spawn(chrome, [
    '--headless', '--no-sandbox', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`, 'about:blank',
  ], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  const waitFor = async (check, what, tries = 200) => {
    for (let attempt = 0; attempt < tries; attempt += 1) {
      if (await check()) return;
      await delay(100);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const base = `http://${HOST}:${server.address().port}`;
    const portFile = path.join(profileDir, 'DevToolsActivePort');
    await waitFor(() => fs.existsSync(portFile), 'Chrome');
    const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    const requests = [];
    const errors = [];
    const held = [];
    let loaded = () => {};
    const answer = tab.ws.onmessage;
    tab.ws.onmessage = (event) => {
      answer(event);
      const message = JSON.parse(event.data);
      if (message.method === 'Network.requestWillBeSent') {
        const url = new URL(message.params.request.url);
        if (/^\/api\/(room|local)-weather/.test(url.pathname)) requests.push(`${url.pathname}${url.search}`);
      }
      if (message.method === 'Fetch.requestPaused') held.push(message.params.requestId);
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
      if (message.method === 'Page.loadEventFired') loaded();
    };
    await tab.send('Network.enable');
    await tab.send('Runtime.enable');
    await tab.send('Page.enable');
    const go = async (url) => {
      const done = new Promise((resolve) => { loaded = resolve; });
      await tab.send('Page.navigate', { url });
      await done;
    };
    const html = (key) => tab.eval(`document.documentElement.dataset.${key} ?? null`);
    await go(`${base}/#/`);
    await waitFor(async () => (await html('rooms')) === 'on', 'the rooms mount');
    await tab.eval("localStorage.setItem('agentRoom.settings.v1', JSON.stringify({ ...JSON.parse(localStorage.getItem('agentRoom.settings.v1') || '{}'), liveWeather: true }))");

    // 1. The thread's own response is held open well past any startup timer: the room stays quiet the whole time.
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/chats/held*', requestStage: 'Request' }] });
    await go('about:blank');
    requests.length = 0;
    await go(`${base}/?entry=room#/threads/held`);
    await waitFor(async () => held.length > 0 && (await html('rooms')) === 'on', 'the held thread read and the rooms mount');
    await delay(6000);
    assert.equal(await html('roomMode'), 'place', 'the thread has not shown yet');
    assert.equal(await html('roomPaused'), 'true');
    assert.deepEqual(requests, [], 'no weather request while the thread is still loading');
    // Focus into Steer and out to the header while the thread is still held: mode moves, the room stays quiet.
    await waitFor(() => tab.eval("Boolean(document.querySelector('#steer input'))"), 'a Steer input');
    await tab.eval("document.querySelector('#steer input').focus()");
    await waitFor(async () => (await html('roomMode')) === 'work', 'work mode from Steer focus');
    await tab.eval("document.querySelector('#palette-trigger').focus()");
    await waitFor(async () => (await html('roomMode')) === 'place', 'place mode once focus leaves Steer');
    await delay(1500);
    assert.equal(await html('roomPaused'), 'true', 'still paused: the thread has not resolved');
    assert.deepEqual(requests, [], 'no weather request after a focus change while the thread is still loading');
    for (const requestId of held.splice(0)) await tab.send('Fetch.continueRequest', { requestId });
    await tab.send('Fetch.disable');
    await waitFor(async () => (await html('roomMode')) === 'work', 'work mode once the thread arrives');
    await delay(1500);
    assert.deepEqual(requests, [], 'and none once it is Work');

    // 2. A bare bookmark, with and without the entry flag: Work, and no weather request at any point.
    for (const entry of ['/', '/?entry=room']) {
      await go('about:blank');
      requests.length = 0;
      await go(`${base}${entry}#/threads/bare`);
      await waitFor(async () => (await html('roomMode')) === 'work' && (await html('rooms')) === 'on', `work mode from ${entry}`);
      await delay(5000);
      assert.equal(await html('roomMode'), 'work');
      assert.deepEqual(requests, [], `no weather request on a bare bookmark from ${entry}`);
    }

    // 3. Back to a place: the owed reads go out.
    await tab.eval("location.hash = '#/'");
    await waitFor(() => requests.some((r) => r.startsWith('/api/local-weather')), 'the owed live read on Home');
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await stopped;
  }
});
