import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { housePhase, startHouseLight } from '../src/ui/house-light.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const LIGHT = {
  morning: 'bright',
  afternoon: 'warm',
  evening: 'dim',
  night: 'low',
};

function block(css, phase) {
  const found = css.match(new RegExp(`:root\\[data-house="${phase}"\\]\\s*\\{([^}]*)\\}`));
  assert.ok(found, phase);
  return found[1];
}

function level(css, phase) {
  const value = block(css, phase).match(/--window-level:\s*([0-9.]+)/);
  assert.ok(value, phase);
  return Number(value[1]);
}

// Same edges as house-light.js, painted before the module loads.
function houseFromHour(hour) {
  let house = 'night';
  if (hour >= 6 && hour < 12) house = 'morning';
  else if (hour >= 12 && hour < 17) house = 'afternoon';
  else if (hour >= 17 && hour < 21) house = 'evening';
  return house;
}

test('window light follows the house hour and the chairs stay put', async () => {
  const css = fs.readFileSync(path.join(root, 'src/ui/window-light.css'), 'utf8');
  assert.match(css, /:root\[data-house\] \.tableau-window\s*\{[^}]*var\(--window-level\)/);
  assert.match(css, /var\(--window-cast\)/);
  const seen = [];
  for (const [phase, light] of Object.entries(LIGHT)) {
    assert.match(block(css, phase), new RegExp(`--window-light:\\s*${light}`));
    seen.push(level(css, phase));
  }
  assert.deepEqual(seen, [...seen].sort((a, b) => b - a));
  assert.ok(seen[0] > seen[1] && seen[1] > seen[2] && seen[2] > seen[3]);
  assert.equal(css.includes('dark'), false);
  assert.equal(/\.tableau-chair|\.tableau-seat|@keyframes|\banimation\b|\btransform\b/.test(css), false);

  const html = fs.readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
  assert.ok(html.indexOf('href="/ui/tableau.css"') < html.indexOf('href="/ui/window-light.css"'));
  assert.match(html, /var house = 'night'/);
  assert.match(html, /hour >= 6 && hour < 12\) house = 'morning'/);
  assert.match(html, /hour >= 12 && hour < 17\) house = 'afternoon'/);
  assert.match(html, /hour >= 17 && hour < 21\) house = 'evening'/);
  assert.match(html, /root\.dataset\.house = house/);

  for (let hour = 0; hour < 24; hour += 1) {
    const now = new Date(Date.UTC(2026, 11, 15, hour + 8, 10));
    assert.equal(houseFromHour(hour), housePhase(now), String(hour));
    assert.equal(LIGHT[houseFromHour(hour)] != null, true);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'window-light-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /href="\/ui\/window-light.css"/);
    const sheet = await fetch(`${base}/ui/window-light.css`);
    assert.equal(sheet.status, 200);
    assert.match(sheet.headers.get('content-type'), /css/);
    const served = await sheet.text();
    assert.match(served, /--window-light:\s*low/);
    assert.equal(/\.tableau-chair|\.tableau-seat/.test(served), false);
  } finally {
    server.close();
  }
});

test('the window catches up when its tab returns across a house-hour boundary', () => {
  const doc = new EventTarget();
  const page = { dataset: {}, ownerDocument: doc };
  let now = Date.parse('2026-12-15T13:59:59Z');
  const stop = startHouseLight(page, null, () => now);
  try {
    assert.equal(page.dataset.house, 'night');
    now += 1000;
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(page.dataset.house, 'morning');
  } finally {
    stop();
  }
  now = Date.parse('2026-12-15T20:00:00Z');
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(page.dataset.house, 'morning');
});
