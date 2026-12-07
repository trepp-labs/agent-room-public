import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);

test('the Chunk 1 stylesheets exist and are linked once at the end of the head cascade', () => {
  const slots = ['/ui/fit.css', '/ui/mobile.css'];
  const html = readFileSync(new URL('src/ui/index.html', root), 'utf8');
  const links = /<link\b(?=[^>]*\srel\s*=\s*["']stylesheet["'])[^>]*\shref\s*=\s*["']([^"']+)["']/gi;
  const stylesheets = [...html.matchAll(links)].map((match) => match[1]);
  const headStylesheets = [...html.split('</head>', 1)[0].matchAll(links)].map((match) => match[1]);

  for (const slot of slots) {
    assert.ok(statSync(new URL(`src${slot}`, root)).isFile());
    assert.equal(stylesheets.filter((href) => href === slot).length, 1, slot);
  }
  assert.deepEqual(headStylesheets.slice(-2), slots);
});

test('the UI smoke script is registered and exits successfully', () => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  assert.equal(pkg.scripts['smoke:ui'], 'node scripts/ui-smoke.mjs');
  execFileSync(process.execPath, [fileURLToPath(new URL('scripts/ui-smoke.mjs', root))]);
});
