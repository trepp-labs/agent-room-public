import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import localWeather from '../src/api/extra/local-weather.js';
import { loadRegistry } from '../src/agents/registry.js';
import {
  coarseLocation, createLiveWeather, createRoomSky, liveKind, LIVE_TIMEOUT_MS, LIVE_TTL_MS, OPEN_METEO,
} from '../src/house/local-weather.js';
import { createServer, HOST } from '../src/server.js';
import { LOCAL_EDITOR, openSlate } from '../src/slate/store.js';
import { FLOOD } from '../src/weather/sky.js';
import { holdOpen } from './helpers.js';

const HERE = { ROOM_WEATHER_LAT: '37.774929', ROOM_WEATHER_LON: '-122.419416' };

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-local-weather-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function reply(code) {
  return { ok: true, status: 200, json: async () => ({ current: { time: '2026-12-05T10:00', weather_code: code } }) };
}

test('WMO codes map to the six window skies, and anything else is no reading', () => {
  const cases = [[0, 'clear'], [1, 'clear'], [2, 'cloud'], [3, 'cloud'], [45, 'fog'], [48, 'fog'], [51, 'rain'], [63, 'rain'],
    [67, 'rain'], [80, 'rain'], [82, 'rain'], [71, 'snow'], [77, 'snow'], [85, 'snow'], [86, 'snow'], [95, 'storm'], [99, 'storm']];
  for (const [code, kind] of cases) assert.equal(liveKind(code), kind, String(code));
  for (const code of [4, 44, 50, 68, 78, 90, 100, -1, 1.5, '0', null, undefined]) assert.equal(liveKind(code), null, String(code));
});

test('the location is two coarse numbers from the environment, or none', () => {
  assert.deepEqual(coarseLocation(HERE), { lat: 37.77, lon: -122.42 });
  assert.equal(coarseLocation({}), null);
  assert.equal(coarseLocation({ ROOM_WEATHER_LAT: '37.7' }), null);
  assert.equal(coarseLocation({ ROOM_WEATHER_LAT: 'north', ROOM_WEATHER_LON: '1' }), null);
  assert.equal(coarseLocation({ ROOM_WEATHER_LAT: '91', ROOM_WEATHER_LON: '0' }), null);
  assert.equal(coarseLocation({ ROOM_WEATHER_LAT: ' ', ROOM_WEATHER_LON: '0' }), null);
});

test('without a location the window is a fixed clear and nothing calls out', async () => {
  let calls = 0;
  const live = createLiveWeather({ env: {}, fetcher: async () => { calls += 1; return reply(0); } });
  assert.deepEqual(await live.read(), { source: 'fallback', weather: 'clear', reason: 'no location' });
  assert.equal(calls, 0);
});

test('a live read sends only coarse latitude, longitude and the weather code field, and is cached 15 minutes', async () => {
  let now = Date.parse('2026-12-05T18:00:00Z');
  const urls = [];
  const live = createLiveWeather({
    env: HERE, now: () => now,
    fetcher: async (url, init) => {
      urls.push(url);
      assert.equal(init.method, 'GET');
      assert.ok(init.signal instanceof AbortSignal);
      return reply(63);
    },
  });
  const [a, b] = await Promise.all([live.read(), live.read()]);
  assert.deepEqual(a, { source: 'live', weather: 'rain', at: '2026-12-05T18:00:00.000Z' });
  assert.deepEqual(b, a);
  assert.equal(urls.length, 1, 'two reads at once share one request');
  const url = new URL(urls[0]);
  assert.equal(`${url.origin}${url.pathname}`, OPEN_METEO);
  assert.deepEqual([...url.searchParams].sort(), [['current', 'weather_code'], ['latitude', '37.77'], ['longitude', '-122.42']]);
  now += LIVE_TTL_MS - 1;
  await live.read();
  assert.equal(urls.length, 1);
  now += 1;
  await live.read();
  assert.equal(urls.length, 2);
});

test('a read that takes longer than 2 s is abandoned for the fallback', async () => {
  const started = Date.now();
  const live = createLiveWeather({
    env: HERE,
    fetcher: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  // the read's deadline is AbortSignal.timeout, whose timer is unref'd: hold the loop open or node:test cancels the file here
  assert.deepEqual(await holdOpen(live.read()), { source: 'fallback', weather: 'clear', reason: 'unavailable' });
  const took = Date.now() - started;
  assert.ok(took >= LIVE_TIMEOUT_MS - 50 && took < LIVE_TIMEOUT_MS + 1500, `took ${took} ms`);
});

test('a failed read keeps the last real sky for an hour, marked stale, then falls back', async () => {
  let now = Date.parse('2026-12-05T18:00:00Z');
  let fail = false;
  let calls = 0;
  const live = createLiveWeather({
    env: HERE, now: () => now,
    fetcher: async () => {
      calls += 1;
      if (fail) throw new Error('offline');
      return reply(71);
    },
  });
  assert.equal((await live.read()).weather, 'snow');
  fail = true;
  now += LIVE_TTL_MS;
  assert.deepEqual(await live.read(), { source: 'live', weather: 'snow', at: '2026-12-05T18:00:00.000Z', stale: true });
  now += 10 * 60_000;
  await live.read();
  assert.equal(calls, 2, 'a failure is cached too, so a dead network is not asked again within 15 minutes');
  now += 60 * 60_000;
  assert.deepEqual(await live.read(), { source: 'fallback', weather: 'clear', reason: 'unavailable' });
  const bad = createLiveWeather({ env: HERE, fetcher: async () => ({ ok: false, status: 503, json: async () => ({}) }) });
  assert.equal((await bad.read()).source, 'fallback');
  const odd = createLiveWeather({ env: HERE, fetcher: async () => reply(4) });
  assert.equal((await odd.read()).source, 'fallback', 'an unknown code is not a sky');
});

function board(events, { stuck = [], down = false } = {}) {
  return {
    async getJson(pathname, { signal } = {}) {
      assert.ok(signal instanceof AbortSignal, 'every Board read has a deadline');
      if (down) throw new Error('board down');
      if (pathname === '/api/status') return { updated_at: '2026-12-05T17:00:00Z', now: { stuck } };
      if (pathname === '/api/handoff') return { seq: events.length };
      if (pathname.startsWith('/api/ledger')) return { events };
      throw new Error(`unexpected ${pathname}`);
    },
  };
}

test('the metaphor sky follows the latest pull: failing check cloud, broken check rain, merge sun, stall fog', async (t) => {
  const dataDir = scratch(t);
  const at = (hour) => `2026-12-05T${String(hour).padStart(2, '0')}:00:00Z`;
  const fail = { kind: 'ci.fail', time: at(15), data: { conclusion: 'failure' } };
  const broken = { kind: 'ci.fail', time: at(16), data: { conclusion: 'timed_out' } };
  const merge = { kind: 'github.pr', time: at(16), data: { merged: true } };
  const sky = async (events, opts) => (await createRoomSky({ boardClient: board(events, opts), dataDir }).read()).sky;
  assert.equal(await sky([fail]), 'cloud');
  assert.equal(await sky([fail, broken]), 'rain');
  assert.equal(await sky([fail, merge]), 'sun');
  assert.equal(await sky([], { stuck: [{ title: 'waiting on review' }] }), 'fog');
});

test('no pulls and no corrections is no weather: never a made-up sun', async (t) => {
  const dataDir = scratch(t);
  assert.deepEqual(await createRoomSky({ boardClient: board([]), dataDir }).read(),
    { sky: null, word: 'Unknown', flood: null, board: 'up' });
  assert.deepEqual(await createRoomSky({ boardClient: board([], { down: true }), dataDir }).read(),
    { sky: null, word: 'Unknown', flood: null, board: 'down' });
});

test('corrections: one landed is a clearing, repeated keep a gray cast, a bad third raises the flood until the water drops', async (t) => {
  const dataDir = scratch(t);
  const slate = openSlate({ dataDir });
  const add = (input) => slate.add({ by: LOCAL_EDITOR, ...input });
  const m1 = add({ kind: 'memory', text: 'first' });
  const m2 = add({ kind: 'memory', text: 'second' });
  const m3 = add({ kind: 'memory', text: 'third' });
  const read = () => createRoomSky({ boardClient: board([], { down: true }), dataDir }).read();
  const c1 = add({ kind: 'correction', text: 'fix one', strikes: m1.id });
  assert.equal((await read()).sky, 'clearing');
  add({ kind: 'correction', text: 'fix two', strikes: m2.id });
  assert.deepEqual(await read(), { sky: 'gray', word: 'Gray', flood: null, board: 'down' });
  add({ kind: 'correction', text: 'fix the fix', strikes: c1.id });
  const flood = await read();
  assert.equal(flood.flood, FLOOD, 'the flood is computed from corrections, even with the Board down');
  assert.equal(flood.flood, 'Flash flood. The day is drowning in pulls that will not move.');
  add({ kind: 'correction', text: 'plain fix', strikes: m3.id });
  assert.equal((await read()).flood, null, 'an ordinary correction after the bad one drops the water');
});

test('an unreadable slate keeps the flood; it is not a dry day', async (t) => {
  const dataDir = scratch(t);
  const slate = openSlate({ dataDir });
  const add = (input) => slate.add({ by: LOCAL_EDITOR, ...input });
  const [m1, m2] = [add({ kind: 'memory', text: 'a' }), add({ kind: 'memory', text: 'b' })];
  const c1 = add({ kind: 'correction', text: 'one', strikes: m1.id });
  add({ kind: 'correction', text: 'two', strikes: m2.id });
  add({ kind: 'correction', text: 'fix the fix', strikes: c1.id });
  let now = 0;
  const sky = createRoomSky({ boardClient: board([], { down: true }), dataDir, now: () => now });
  assert.equal((await sky.read()).flood, FLOOD);
  fs.writeFileSync(path.join(dataDir, 'slate.json'), '{ not json');
  now += 60_000;
  const blind = await sky.read();
  assert.equal(blind.flood, FLOOD);
  assert.equal(blind.slate, 'unreadable');
});

test('a correction still open on disk is a brief overcast', async (t) => {
  const dataDir = scratch(t);
  const slate = openSlate({ dataDir });
  const m1 = slate.add({ by: LOCAL_EDITOR, kind: 'memory', text: 'a' });
  const c1 = slate.add({ by: LOCAL_EDITOR, kind: 'correction', text: 'in progress', strikes: m1.id });
  const file = path.join(dataDir, 'slate.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  doc.lines = doc.lines.map((line) => (line.id === c1.id ? { ...line, landed: false } : line));
  fs.writeFileSync(file, JSON.stringify(doc));
  const reading = await createRoomSky({ boardClient: board([], { down: true }), dataDir }).read();
  assert.deepEqual([reading.sky, reading.word], ['overcast', 'Overcast']);
});

test('a place typed in Settings is read and cached on its own, beside the server setting', async () => {
  const urls = [];
  const live = createLiveWeather({ env: {}, fetcher: async (url) => { urls.push(new URL(url)); return reply(url.includes('latitude=40.71') ? 3 : 0); } });
  assert.equal((await live.read()).reason, 'no location');
  assert.equal((await live.read({ lat: 40.71, lon: -74.01 })).weather, 'cloud');
  assert.equal((await live.read({ lat: 37.77, lon: -122.42 })).weather, 'clear');
  await live.read({ lat: 40.71, lon: -74.01 });
  assert.equal(urls.length, 2, 'each place has its own 15-minute cache');
  assert.deepEqual([...urls[0].searchParams.keys()].sort(), ['current', 'latitude', 'longitude']);
});

test('no place is asked twice within 15 minutes, even when many places are asked', async () => {
  let now = 0;
  let calls = 0;
  const live = createLiveWeather({ env: {}, now: () => now, fetcher: async () => { calls += 1; return reply(0); } });
  const places = [1, 2, 3, 4, 5].map((n) => ({ lat: n, lon: n }));
  for (const place of places) await live.read(place);
  assert.equal(calls, 4, 'a fifth fresh place is not fetched while four are fresh');
  assert.equal((await live.read(places[4])).reason, 'too many places');
  for (const place of places.slice(0, 4)) await live.read(place);
  assert.equal(calls, 4, 'the first four stay cached');
  now += LIVE_TTL_MS;
  assert.equal((await live.read(places[4])).source, 'live', 'once their window is up, room is made');
  assert.equal(calls, 5);
});

test('the sky reading is cached for a minute and shared', async (t) => {
  let now = 0;
  let reads = 0;
  const client = { getJson: async (p) => { if (p === '/api/status') reads += 1; return null; } };
  const sky = createRoomSky({ boardClient: client, dataDir: scratch(t), now: () => now });
  await Promise.all([sky.read(), sky.read()]);
  await sky.read();
  assert.equal(reads, 1);
  now += 60_000;
  await sky.read();
  assert.equal(reads, 2);
});

async function startRoom(t) {
  const dataDir = scratch(t);
  const leaseTimers = { setInterval: () => ({ unref() {} }), clearInterval() {} };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }), leaseTimers });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const { port } = server.address();
  const call = (pathname, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, path: pathname, method, headers, agent: false }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end();
  });
  return { port, call };
}

test('the routes are loopback GETs: 405 otherwise, foreign Host, Origin or cross-site refused, and off by default', async (t) => {
  const saved = { lat: process.env.ROOM_WEATHER_LAT, lon: process.env.ROOM_WEATHER_LON, fetch: globalThis.fetch };
  delete process.env.ROOM_WEATHER_LAT;
  delete process.env.ROOM_WEATHER_LON;
  const outbound = [];
  globalThis.fetch = async (url) => {
    outbound.push(String(url));
    throw new Error('no network in tests');
  };
  t.after(() => {
    globalThis.fetch = saved.fetch;
    if (saved.lat !== undefined) process.env.ROOM_WEATHER_LAT = saved.lat;
    if (saved.lon !== undefined) process.env.ROOM_WEATHER_LON = saved.lon;
  });
  const { port, call } = await startRoom(t);
  for (const route of ['/api/local-weather', '/api/room-weather']) {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await call(route, { method });
      assert.equal(res.status, 405, `${method} ${route}`);
      assert.equal(res.headers.allow, 'GET');
    }
    for (const headers of [{ host: `evil.example:${port}` }, { origin: 'http://evil.example' }, { 'sec-fetch-site': 'cross-site' }]) {
      assert.equal((await call(route, { headers })).status, 403, `${route} ${JSON.stringify(headers)}`);
    }
  }
  const live = await call('/api/local-weather', { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(live.status, 200);
  assert.deepEqual(live.json, { source: 'fallback', weather: 'clear', reason: 'no location' });
  const sky = await call('/api/room-weather');
  assert.equal(sky.status, 200);
  assert.equal(sky.json.sky, null);
  assert.equal(sky.json.word, 'Unknown');
  assert.equal(outbound.filter((url) => url.startsWith(OPEN_METEO)).length, 0, 'no outbound weather call without a location');
  for (const query of ['?lat=91&lon=0', '?lat=37.7', '?lon=-122', '?lat=north&lon=1']) {
    assert.equal((await call(`/api/local-weather${query}`)).status, 400, query);
  }
  assert.equal(outbound.filter((url) => url.startsWith(OPEN_METEO)).length, 0, 'a bad place never calls out');
  const typed = await call('/api/local-weather?lat=37.774929&lon=-122.419416');
  assert.equal(typed.status, 200);
  assert.deepEqual(typed.json, { source: 'fallback', weather: 'clear', reason: 'unavailable' });
  const sent = outbound.filter((url) => url.startsWith(OPEN_METEO));
  assert.equal(sent.length, 1);
  assert.equal(new URL(sent[0]).search, '?latitude=37.77&longitude=-122.42&current=weather_code');
});

test('the route factory answers only its two paths', () => {
  const route = localWeather({ send() {}, env: {} });
  assert.equal(route.match({}, { pathname: '/api/local-weather' }), true);
  assert.equal(route.match({}, { pathname: '/api/room-weather' }), true);
  assert.equal(route.match({}, { pathname: '/api/weather' }), false);
});
