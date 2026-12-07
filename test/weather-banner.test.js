import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST, createServer } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { FLOOD, skyFromPulls, weatherFrom } from '../src/weather/sky.js';
import {
  FIGHT_STOPPED, SHELF_LANDED, noticeForSeat, placeFadeBanner, seatStopped,
} from '../src/ui/fade-banner.js';
import { paintWeather } from '../src/ui/weather.js';
import { installDom } from './helpers.js';

test('pulls set the sky: fail is cloud, merge is sun, stall is fog', () => {
  assert.deepEqual(skyFromPulls([{ outcome: 'fail', at: '2026-12-02T15:00:00Z' }]), { sky: 'cloud', word: 'Cloud' });
  assert.deepEqual(skyFromPulls([{ outcome: 'merge', at: '2026-12-02T15:00:00Z' }]), { sky: 'sun', word: 'Sun' });
  assert.deepEqual(skyFromPulls([{ outcome: 'stall', at: '2026-12-02T15:00:00Z' }]), { sky: 'fog', word: 'Fog' });
  const later = weatherFrom({
    status: { updated_at: '2026-12-02T18:00:00Z', now: { stuck: [{ title: 'waiting on review' }] } },
    events: [{ kind: 'github.pr', time: '2026-12-02T16:00:00Z', data: { merged: true } }],
  });
  assert.equal(later.sky, 'fog');
  const cleared = weatherFrom({
    status: { updated_at: '2026-12-02T16:00:00Z', now: { stuck: [{ title: 'waiting on review' }] } },
    events: [
      { kind: 'ci.fail', time: '2026-12-02T15:00:00Z', data: {} },
      { kind: 'github.pr', time: '2026-12-02T17:00:00Z', data: { merged: true } },
    ],
  });
  assert.equal(cleared.sky, 'sun');
  assert.equal(cleared.flood, null);
});

test('a bad run of corrections is the flood line, and a later correction drops it', () => {
  const corrections = [
    { id: 'c1', strikes: 'mem-1' },
    { id: 'c2', strikes: 'mem-2' },
    { id: 'c3', strikes: 'c1' },
  ];
  assert.equal(weatherFrom({ corrections }).flood, FLOOD);
  assert.equal(weatherFrom({ corrections: corrections.slice(0, 2) }).flood, null);
  const dropped = [...corrections, { id: 'c4', strikes: 'mem-3' }];
  assert.equal(weatherFrom({ corrections: dropped }).flood, null);
});

test('the three banners fade with no click and stay outside the thing they name', (t) => {
  assert.equal(SHELF_LANDED, 'Shelf landed.');
  assert.equal(FIGHT_STOPPED, 'Fight stopped.');
  assert.equal(seatStopped('ChatGPT Dot'), 'ChatGPT Dot stopped.');
  assert.equal(noticeForSeat({ role: 'agent', meta: { toy: 'deal' } }, 'TOP DAWG'), FIGHT_STOPPED);
  assert.equal(noticeForSeat({ role: 'agent', meta: { toy: 'proof' } }, 'ChatGPT Dot'), 'ChatGPT Dot stopped.');
  assert.equal(noticeForSeat({ role: 'agent', streaming: true, meta: { toy: 'proof' } }, 'ChatGPT Dot'), '');

  const dom = installDom(t);
  const row = dom.add('ul', 'shelf-rows');
  const name = dom.add('strong');
  name.textContent = 'Agent Room';
  row.append(name);
  let removed = 0;
  const banner = placeFadeBanner(row, SHELF_LANDED, {
    kind: 'shelf',
    setTimer: (fn) => { removed = fn; return 1; },
  });
  assert.equal(banner.textContent, 'Shelf landed.');
  assert.equal(banner.querySelector('button'), null);
  assert.equal(row.textContent, 'Agent Room');
  assert.equal(row.parentNode.childNodes[0], banner);
  assert.equal(row.parentNode.childNodes[1], row);
  removed();
  assert.equal(row.parentNode.childNodes.includes(banner), false);
  assert.equal(row.textContent, 'Agent Room');
});

test('GET /api/weather reads pulls and corrections', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weather-'));
  const boardClient = {
    async getJson(pathname) {
      if (pathname === '/api/status') {
        return { updated_at: '2026-12-02T18:00:00Z', now: { stuck: [] } };
      }
      if (pathname === '/api/handoff') return { seq: 3 };
      if (pathname.startsWith('/api/ledger')) {
        return {
          events: [{ kind: 'github.pr', time: '2026-12-02T17:00:00Z', data: { conclusion: 'failure', merged: false } }],
        };
      }
      throw new Error(pathname);
    },
  };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir }), boardClient });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  try {
    const first = await (await fetch(`${base}/api/weather`)).json();
    assert.deepEqual(first, { sky: 'cloud', word: 'Cloud', flood: null });
    const post = (strikes) => fetch(`${base}/api/slate/corrections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ text: `Correction of ${strikes}`, strikes }),
    });
    const one = await (await post('mem-1')).json();
    assert.equal((await post('mem-3')).status, 201);
    assert.equal((await post(one.line.id)).status, 201);
    const flooded = await (await fetch(`${base}/api/weather`)).json();
    assert.equal(flooded.sky, 'cloud');
    assert.equal(flooded.flood, FLOOD);
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /id="house-weather"/);
    assert.match(html, /id="house-flood"/);
    const js = await (await fetch(`${base}/ui/fade-banner.js`)).text();
    assert.match(js, /Shelf landed/);
    assert.doesNotMatch(js, /addEventListener\('click'/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('paintWeather shows the sky and keeps the flood line', (t) => {
  const dom = installDom(t);
  const house = dom.add('section', 'house');
  dom.add('p', 'house-weather', house);
  dom.add('p', 'house-flood', house);
  paintWeather(house, { sky: 'sun', word: 'Sun', flood: FLOOD });
  const sky = house.querySelector('#house-weather');
  const flood = house.querySelector('#house-flood');
  assert.equal(sky.hidden, false);
  assert.equal(sky.textContent, 'Sun');
  assert.equal(sky.getAttribute('data-sky'), 'sun');
  assert.equal(flood.hidden, false);
  assert.equal(flood.textContent, FLOOD);
  assert.equal(flood.className.includes('fade-banner'), false);
  paintWeather(house, { sky: null, word: null, flood: null });
  assert.equal(sky.hidden, true);
  assert.equal(flood.hidden, true);
});
