import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function read(name) {
  return fs.readFileSync(path.join(root, name), 'utf8');
}

function rule(css, selector) {
  const found = css.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`));
  assert.ok(found, selector);
  return found[1];
}

test('a flood holds the window low, and the hours keep their light', async () => {
  const flood = read('src/ui/window-flood.css');
  const held = rule(flood, 'body:has\\(#house-flood:not\\(\\[hidden\\]\\)\\) \\.tableau-window');
  assert.match(held, /animation:\s*none/);
  assert.match(held, /opacity:\s*\.28/);
  assert.equal(/background|data-tableau-phase|data-house|@keyframes|\btransform\b/.test(flood), false);
  assert.equal(/\.tableau-chair|\.tableau-seat|\.doorway/.test(flood), false);

  const lamp = rule(read('src/ui/app.css'), 'body:has\\(#house-flood:not\\(\\[hidden\\]\\)\\) :is\\(\\.house-light, \\.house-lamp\\)::before');
  assert.match(lamp, /animation:\s*none/);
  assert.match(lamp, /opacity:\s*\.28/);

  const scene = read('src/ui/tableau.css');
  assert.match(scene, /\.tableau-window \{[^}]*rgba\(48, 52, 60, \.55\)/);
  assert.match(scene, /data-tableau-phase="morning"\] \.tableau-window \{[^}]*rgba\(198, 210, 214, \.72\)/);
  assert.match(scene, /data-tableau-phase="afternoon"\] \.tableau-window \{[^}]*rgba\(214, 196, 156, \.55\)/);
  assert.match(scene, /data-tableau-phase="last-light"\] \.tableau-window \{[^}]*rgba\(196, 120, 72, \.45\)/);

  const html = read('src/ui/index.html');
  assert.ok(html.indexOf('href="/ui/tableau.css"') < html.indexOf('href="/ui/window-flood.css"'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'window-flood-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /href="\/ui\/window-flood\.css"/);
    const sheet = await fetch(`${base}/ui/window-flood.css`);
    assert.equal(sheet.status, 200);
    assert.match(sheet.headers.get('content-type'), /css/);
    const served = await sheet.text();
    assert.match(served, /#house-flood:not\(\[hidden\]\)/);
    assert.match(served, /opacity:\s*\.28/);
    assert.equal(/data-tableau-phase|data-house/.test(served), false);
  } finally {
    server.close();
  }
});
