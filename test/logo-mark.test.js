import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer, HOST } from '../src/server.js';

test('both logo URLs serve the flat mark as SVG', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'logo-mark-'));
  const server = createServer({ dataDir });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;

  for (const url of ['/ui/logo-mark.svg', '/favicon.svg']) {
    const response = await fetch(base + url);
    assert.equal(response.status, 200, url);
    assert.match(response.headers.get('content-type'), /^image\/svg\+xml(?:\s*;.*)?$/i, url);
    const svg = await response.text();
    assert.match(svg, /viewBox="0 0 512 512"/, url);
    assert.match(svg, /fill="#e4364a"/, url);
  }
});

test('the room and sign-in pages each use one favicon link', async () => {
  for (const page of ['index.html', 'sign-in.html']) {
    const html = await readFile(new URL(`../src/ui/${page}`, import.meta.url), 'utf8');
    const links = (html.match(/<link\b[^>]*>/gi) ?? [])
      .filter((link) => /\srel\s*=\s*(?:"icon"|'icon'|icon(?=[\s/>]))/i.test(link));
    assert.equal(links.length, 1, page);
    assert.match(links[0], /\shref="\/favicon\.svg"/, page);
  }
});

test('the README references the flat mark', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /src\/ui\/logo-mark\.svg/);
});
