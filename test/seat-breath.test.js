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

test('seat bodies breathe a few pixels, and the mark and trim stay still', async () => {
  const breath = read('src/ui/seat-breath.css');
  const tableau = read('src/ui/tableau.css');

  assert.match(tableau, /^@import "seat-breath.css";\n/);
  assert.equal(tableau.includes('seat-body-breath'), false);
  assert.match(breath, /\.tableau-chair \.torso \{[\s\S]*animation: seat-body-breath 6s ease-in-out infinite;/);
  assert.match(breath, /@keyframes seat-body-breath \{[\s\S]*translateY\(0\)[\s\S]*translateY\(-3px\)/);
  assert.match(breath, /prefers-reduced-motion: reduce[\s\S]*\.tableau-chair \.torso \{[\s\S]*animation: none;/);
  assert.equal(breath.includes('opacity'), false);
  assert.equal(breath.includes('cushion'), false);
  assert.equal(breath.includes('::before'), false);
  assert.equal(breath.includes('::after'), false);
  assert.equal(breath.includes('.post'), false);
  assert.equal(breath.includes('.back'), false);
  assert.equal(breath.includes('.armrest'), false);

  const pixels = [...breath.matchAll(/(-?\d+(?:\.\d+)?)px/g)].map((match) => Math.abs(Number(match[1])));
  assert.equal(pixels.length > 0, true);
  assert.equal(pixels.every((px) => px <= 3), true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-breath-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const css = await fetch(`${base}/ui/seat-breath.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /css/);
    assert.match(await css.text(), /seat-body-breath 6s/);
    const scene = await fetch(`${base}/ui/tableau.css`);
    assert.match(await scene.text(), /@import "seat-breath.css"/);
  } finally {
    server.close();
  }
});
