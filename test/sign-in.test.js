import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';

test('sign-in names Warren and does nothing else', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-in-'));
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir }) });
  try {
    await new Promise((resolve) => server.listen(0, HOST, resolve));
    const base = `http://${HOST}:${server.address().port}`;
    const page = await fetch(`${base}/sign-in`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /^text\/html/);
    assert.equal(page.headers.get('set-cookie'), null);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    const html = await page.text();
    assert.match(html, /<h1 id="who">Warren<\/h1>/);
    assert.match(html, /<p class="kicker">Sign in<\/p>/);
    assert.equal(/<form[\s>]/i.test(html), false);
    assert.equal(/<script[\s>]/i.test(html), false);
    assert.equal(/password/i.test(html), false);
    assert.equal(/<button[\s>]/i.test(html), false);

    const posted = await fetch(`${base}/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(posted.status, 404);
    assert.equal(posted.headers.get('set-cookie'), null);
    assert.match(await posted.text(), /not found/);

    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    const house = await home.text();
    assert.match(house, /id="house"/);
    assert.equal(house.includes('id="who"'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
