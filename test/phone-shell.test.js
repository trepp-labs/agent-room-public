import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';

const css = readFileSync(new URL('../src/ui/mobile.css', import.meta.url), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '');

test('all phone shell rules are inside the 720px media query', () => {
  let depth = 0;
  let previousEnd = 0;
  for (const { 0: brace, index } of css.matchAll(/[{}]/g)) {
    if (brace === '{') {
      if (depth === 0) assert.match(css.slice(previousEnd, index).trim(), /^@media\s*\(max-width:\s*720px\)$/);
      depth += 1;
    } else {
      depth -= 1;
      if (depth === 0) previousEnd = index + 1;
    }
  }
  assert.equal(depth, 0);
  assert.equal(css.slice(previousEnd).trim(), '');
});

test('the phone grid is one column and the closed drawer takes no space', () => {
  assert.match(css, /body:has\(> \.room-header\)\s*\{\s*grid-template-columns:\s*minmax\(0, 1fr\);/);
  assert.match(css, /#phone-sidebar\[popover\]:not\(:popover-open\)\s*\{\s*display:\s*none;/);
});

test('phone rules do not require a fixed width over 360px', () => {
  const widths = /(?:^|[;{])\s*(?:min-)?(?:width|inline-size|flex-basis)\s*:\s*([\d.]+)(px|rem|em)\b/gm;
  for (const [, amount, unit] of css.matchAll(widths)) {
    assert.ok(Number(amount) * (unit === 'px' ? 1 : 16) <= 360, `${amount}${unit} exceeds 360px`);
  }
});

const chrome = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);

async function waitFor(read) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  assert.fail('timed out waiting for the phone shell');
}

test('Chrome fits Home at phone widths and lets a directly opened thread scroll', {
  skip: chrome ? false : 'set CHROME to run the layout check',
  timeout: 30_000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-shell-'));
  const dataDir = join(dir, 'data');
  const at = '2026-12-04T17:00:00.000Z';
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{
    id: 'phone-thread', agent: 'claude', project: { kind: 'new', name: 'Phone layout' }, createdAt: at,
    messages: [{ id: 'phone-message', role: 'user', text: 'A fixture for the phone composer.', at }],
  }]));
  const registry = loadRegistry({ dataDir, env: {} });
  const boardClient = { async getJson() { throw new Error('Board unavailable in layout test'); } };
  const server = createServer({ dataDir, registry, boardClient });
  const profile = join(dir, 'chrome');
  const portFile = join(profile, 'DevToolsActivePort');
  const browser = spawn(chrome, [
    '--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => {
    browser.once('exit', resolve);
    browser.once('error', resolve);
  });
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    await waitFor(() => existsSync(portFile));
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    const base = `http://${HOST}:${server.address().port}`;
    for (const width of [320, 360, 390, 720]) {
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: true });
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: `${base}/#/` });
      await waitFor(() => tab.eval("document.querySelector('#tableau')?.dataset.bound === 'true'"));
      await tab.eval("document.getElementById('tableau-enter').click()");
      await waitFor(() => tab.eval("document.getElementById('tableau')?.hidden && document.querySelector('.phone-sidebar-toggle') !== null"));
      const layout = await tab.eval(`({
        width: innerWidth,
        document: document.documentElement.scrollWidth,
        main: document.querySelector('#main').clientWidth,
        sidebar: document.querySelector('.side').clientWidth,
        scrollY,
      })`);
      assert.deepEqual(layout, { width, document: width, main: width, sidebar: 0, scrollY: 0 });
    }

    await t.test('a directly opened 568×320 thread scrolls to its composer', async () => {
      await tab.send('Emulation.setDeviceMetricsOverride', { width: 568, height: 320, deviceScaleFactor: 1, mobile: true });
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: `${base}/#/threads/phone-thread` });
      await waitFor(() => tab.eval("document.querySelector('#view-thread:not([hidden]) #log .msg') !== null"));
      const layout = await tab.eval(`(() => {
        const composer = document.querySelector('#composer');
        composer.scrollIntoView({ block: 'end', behavior: 'instant' });
        const { top, bottom } = composer.getBoundingClientRect();
        const input = composer.querySelector('textarea');
        const box = input.getBoundingClientRect();
        return {
          held: document.documentElement.classList.contains('is-held'),
          scrolled: scrollY > 0,
          // The document scroll position can round off a fraction of a CSS pixel.
          composerVisible: top >= -1 && bottom <= innerHeight + 1,
          inputReachable: document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === input,
        };
      })()`);
      assert.deepEqual(layout, { held: false, scrolled: true, composerVisible: true, inputReachable: true });
    });
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await browserStopped;
    rmSync(dir, { recursive: true, force: true });
  }
});
