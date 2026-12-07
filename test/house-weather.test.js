import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST, createServer } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { readHouseWeather, houseWeatherFrom } from '../src/house/weather.js';
import { FLOOD } from '../src/weather/sky.js';
import { paintHouseWeather } from '../src/ui/house-weather.js';
import { installDom } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function line(id, kind, extra = {}) {
  return {
    id,
    kind,
    text: `${kind} ${id}`,
    by: 'local-editor',
    at: '2026-12-02T12:00:00.000Z',
    ...extra,
  };
}

function writeSlate(dir, corrections) {
  const memories = ['mem-1', 'mem-2', 'mem-3'].map((id) => line(id, 'memory'));
  fs.writeFileSync(path.join(dir, 'slate.json'), `${JSON.stringify({ lines: [...memories, ...corrections] })}\n`);
}

function writePulls(dir, pulls) {
  fs.writeFileSync(path.join(dir, 'pulls.json'), `${JSON.stringify({ pulls })}\n`);
}

test('a missing pull file is sun, and the reading stops before corrections', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-weather-'));
  writeSlate(dir, [
    line('c1', 'correction', { strikes: 'mem-1', at: '2026-12-02T16:00:00.000Z' }),
    line('c2', 'correction', { strikes: 'mem-2', at: '2026-12-02T17:00:00.000Z' }),
    line('c3', 'correction', { strikes: 'c1', at: '2026-12-02T18:00:00.000Z' }),
  ]);
  assert.deepEqual(readHouseWeather(dir), { sky: 'sun', word: 'Sun', flood: null });
  assert.deepEqual(readHouseWeather(''), { sky: 'sun', word: 'Sun', flood: null });
});

test('pulls set the sky, and a later merge clears to sun', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-weather-pulls-'));
  writePulls(dir, [{ outcome: 'fail', at: '2026-12-02T15:00:00Z', check: 'failure' }]);
  assert.deepEqual(readHouseWeather(dir), { sky: 'cloud', word: 'Cloud', flood: null });

  writePulls(dir, [{ outcome: 'fail', at: '2026-12-02T15:00:00Z', check: 'timed_out' }]);
  assert.equal(readHouseWeather(dir).sky, 'rain');
  writePulls(dir, [{ outcome: 'rain', at: '2026-12-02T15:00:00Z', failed: true }]);
  assert.equal(readHouseWeather(dir).word, 'Rain');

  writePulls(dir, [{ outcome: 'stall', at: '2026-12-02T15:00:00Z' }]);
  assert.deepEqual(readHouseWeather(dir), { sky: 'fog', word: 'Fog', flood: null });

  writePulls(dir, [
    { outcome: 'fail', at: '2026-12-02T15:00:00Z', check: 'failure' },
    { outcome: 'merge', at: '2026-12-02T18:00:00Z' },
  ]);
  assert.deepEqual(readHouseWeather(dir), { sky: 'sun', word: 'Sun', flood: null });
});

test('a saved board snapshot is pull state, and an empty object is not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-weather-board-'));
  fs.writeFileSync(path.join(dir, 'pulls.json'), `${JSON.stringify({
    status: { updated_at: '2026-12-02T18:00:00Z', now: { stuck: [{ title: 'waiting on review' }] } },
    events: [{ kind: 'ci.fail', time: '2026-12-02T16:00:00Z', data: { conclusion: 'error' } }],
  })}\n`);
  assert.equal(readHouseWeather(dir).sky, 'fog');
  fs.writeFileSync(path.join(dir, 'pulls.json'), '{}\n');
  assert.deepEqual(readHouseWeather(dir), { sky: 'sun', word: 'Sun', flood: null });
});

test('corrections are overcast, a clearing, or a gray cast, and a bad run is the flood line', () => {
  const pulls = [{ outcome: 'merge', at: '2026-12-02T12:00:00Z' }];
  const one = [line('c1', 'correction', { strikes: 'mem-1', at: '2026-12-02T16:00:00.000Z' })];
  assert.equal(houseWeatherFrom({ pulls, corrections: one }).sky, 'clearing');

  const open = [line('c1', 'correction', { strikes: 'mem-1', at: '2026-12-02T16:00:00.000Z', landed: false })];
  assert.deepEqual(houseWeatherFrom({ pulls, corrections: open }), {
    sky: 'overcast', word: 'Overcast', flood: null,
  });

  const repeated = [
    line('c1', 'correction', { strikes: 'mem-1', at: '2026-12-02T16:00:00.000Z' }),
    line('c2', 'correction', { strikes: 'mem-2', at: '2026-12-02T17:00:00.000Z' }),
  ];
  assert.equal(houseWeatherFrom({ pulls, corrections: repeated }).sky, 'gray');
  assert.equal(houseWeatherFrom({ pulls, corrections: repeated }).flood, null);

  const flooded = [
    ...repeated,
    line('c3', 'correction', { strikes: 'c1', at: '2026-12-02T18:00:00.000Z' }),
  ];
  const bad = houseWeatherFrom({ pulls, corrections: flooded });
  assert.equal(bad.sky, 'gray');
  assert.equal(bad.flood, FLOOD);
  assert.equal(FLOOD, 'Flash flood. The day is drowning in pulls that will not move.');

  const dropped = [
    ...flooded,
    line('c4', 'correction', { strikes: 'mem-3', at: '2026-12-02T19:00:00.000Z' }),
  ];
  const cleared = houseWeatherFrom({ pulls, corrections: dropped });
  assert.equal(cleared.flood, null);
  assert.equal(cleared.sky, 'gray');

  const earlier = houseWeatherFrom({
    pulls: [{ outcome: 'fail', at: '2026-12-02T20:00:00Z', check: 'failure' }],
    corrections: one,
  });
  assert.equal(earlier.sky, 'cloud');
});

test('opening the house reads the disk sky and does not fetch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'house-weather-open-'));
  writePulls(dir, [{ outcome: 'fail', at: '2026-12-02T15:00:00Z', check: 'failure' }]);
  writeSlate(dir, [
    line('c1', 'correction', { strikes: 'mem-1', at: '2026-12-02T16:00:00.000Z' }),
  ]);
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  try {
    const first = await (await fetch(`${base}/api/house`)).json();
    assert.equal(first.weather.sky, 'clearing');
    const opened = await (await fetch(`${base}/api/house/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })).json();
    assert.equal(opened.weather.word, 'Clearing');
    assert.equal(opened.weather.flood, null);
    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, /data-sky="sun"/);
    assert.match(page, /id="house-weather"[^>]*>Sun</);
    assert.match(page, /id="house-flood"/);
    assert.match(page, /href="\/ui\/house-weather.css"/);
    const css = await (await fetch(`${base}/ui/house-weather.css`)).text();
    assert.match(css, /data-sky="rain"/);
    assert.match(css, /data-sky="overcast"/);
    assert.match(css, /data-sky="clearing"/);
    assert.match(css, /data-sky="gray"/);
    const js = await (await fetch(`${base}/ui/house-weather.js`)).text();
    assert.match(js, /export function mountHouseWeather/);
    assert.doesNotMatch(js, /setTimeout|setInterval|fetch\s*\(|launchd/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const source = fs.readFileSync(path.join(root, 'src/house/weather.js'), 'utf8');
  assert.doesNotMatch(source, /setTimeout|setInterval|fetch\s*\(|launchd/);
  const app = fs.readFileSync(path.join(root, 'src/ui/app.js'), 'utf8');
  assert.equal(app.includes('startWeather'), false);
  const hours = fs.readFileSync(path.join(root, 'src/house/hours.js'), 'utf8');
  assert.doesNotMatch(hours, /setInterval|setTimeout|launchd|fetch\s*\(/);
});

test('the flood line stays the flood line and is not a banner', (t) => {
  const dom = installDom(t);
  const house = dom.add('section', 'house');
  const sky = dom.add('p', 'house-weather', house);
  const flood = dom.add('p', 'house-flood', house);
  flood.className = 'house-flood fade-banner';
  paintHouseWeather(document, { sky: 'gray', word: 'Gray', flood: FLOOD });
  assert.equal(house.getAttribute('data-sky'), 'gray');
  assert.equal(sky.hidden, false);
  assert.equal(sky.textContent, 'Gray');
  assert.equal(flood.hidden, false);
  assert.equal(flood.textContent, FLOOD);
  assert.equal(flood.className.includes('fade-banner'), false);
  assert.equal(flood.className.includes('house-flood'), true);
  paintHouseWeather(document, undefined);
  assert.equal(sky.textContent, 'Sun');
  assert.equal(flood.hidden, true);
  assert.equal(flood.textContent, '');
});
