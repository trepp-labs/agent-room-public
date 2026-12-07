// Lane C1-L3: a thread held from home on a phone is the whole screen, the log
// scrolls, and the composer with Send stays inside the window.
// Part 1 reads the CSS. Part 2 opens a thread from home in headless Chrome when
// CHROME (or /usr/bin/google-chrome, /usr/bin/chromium) is present; it skips otherwise.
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

const read = (file) => readFileSync(new URL(`../src/ui/${file}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const stay = read('stay.css');
const mobile = read('mobile.css');
const app = read('app.css');

// Rules (selector + body) inside every top-level block that opens with `head`.
function rulesUnder(sheet, head) {
  const rules = [];
  let at = sheet.indexOf(head);
  while (at >= 0) {
    const open = sheet.indexOf('{', at);
    let depth = 0;
    let end = open;
    for (; end < sheet.length; end++) {
      if (sheet[end] === '{') depth++;
      else if (sheet[end] === '}' && --depth === 0) break;
    }
    for (const m of sheet.slice(open + 1, end).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      rules.push({ selector: m[1].trim().replace(/\s+/g, ' '), body: m[2] });
    }
    at = sheet.indexOf(head, end);
  }
  return rules;
}

const HELD = 'html.is-held #view-agent:not([hidden]), html.is-held #view-thread:not([hidden])';

test('stay.css has no phone (720px and below) held rules left', () => {
  assert.doesNotMatch(stay, /@media\s*\(\s*max-width:\s*720px\s*\)/);
  assert.doesNotMatch(stay, /height:\s*46%/);
});

test('mobile.css makes the held page the whole phone screen, dvh with a vh fallback', () => {
  const held = rulesUnder(mobile, '@media (max-width: 720px)').filter((r) => r.selector === HELD);
  assert.equal(held.length, 1, 'one full-screen held rule');
  const { body } = held[0];
  assert.match(body, /position:\s*fixed/);
  assert.match(body, /inset:\s*0/);
  assert.match(body, /width:\s*auto/);
  assert.match(body, /height:\s*100vh;[\s\S]*height:\s*100dvh/, '100vh first, then 100dvh overrides it');
  assert.match(body, /padding-bottom:\s*env\(safe-area-inset-bottom/);
  // overflow stays auto (stay.css), so a short landscape phone can still reach the composer.
  assert.doesNotMatch(body, /overflow:\s*hidden/);
});

test('the page behind a held phone thread does not scroll', () => {
  const lock = rulesUnder(mobile, '@media (max-width: 720px)')
    .find((r) => r.selector === 'html.is-held body:has(#view-agent:not([hidden])), html.is-held body:has(#view-thread:not([hidden]))');
  assert.ok(lock, 'body lock rule');
  assert.match(lock.body, /overflow:\s*hidden/);
});

test('the composer is pinned: the view is a flex column and the log takes the spare height', () => {
  assert.match(app, /\.view\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/);
  assert.match(app, /\.log\s*\{\s*flex:\s*1;\s*\}/);
  assert.match(app, /\.sample, \.log, \.profile\s*\{[^}]*overflow:\s*auto/);
  assert.doesNotMatch(mobile, /#composer[^{]*\{[^}]*position:\s*(absolute|fixed)/, 'the composer stays in the flow');
});

const chrome = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);

async function waitFor(check, what) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = await check().catch(() => null);
    if (value) return value;
    await delay(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const MEASURE = `(() => {
  const onTop = (el) => { const b = el.getBoundingClientRect(); const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return el === hit || el.contains(hit); };
  const view = document.getElementById('view-thread').getBoundingClientRect();
  const composer = document.getElementById('composer').getBoundingClientRect();
  const log = document.getElementById('log');
  return {
    held: document.documentElement.classList.contains('is-held'),
    fullScreen: Math.round(view.top) === 0 && Math.round(view.left) === 0 && Math.round(view.right) === innerWidth && Math.round(view.bottom) === innerHeight,
    composerInside: composer.top >= 0 && composer.bottom <= innerHeight,
    sendOnTop: onTop(document.getElementById('send')),
    backOnTop: onTop(document.querySelector('#thread-head a[href="#/"]')),
    logScrolls: log.scrollHeight > log.clientHeight,
    noSideways: document.documentElement.scrollWidth <= innerWidth,
  };
})()`;

test('Chrome: a thread opened from home fills the phone and keeps Send in reach', {
  skip: chrome ? false : 'set CHROME to run the layout check',
  timeout: 60_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-thread-'));
  const dataDir = join(dir, 'data');
  const at = '2026-12-04T17:00:00.000Z';
  mkdirSync(dataDir);
  const messages = Array.from({ length: 14 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', at, text: `Line ${i + 1} of a long thread.` }));
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify([{ id: 'fit', agent: 'claude', project: { kind: 'new', name: 'Fit' }, createdAt: at, messages }]));
  const registry = loadRegistry({ dataDir, env: {} });
  const boardClient = { async getJson() { throw new Error('Board unavailable in layout test'); } };
  const server = createServer({ dataDir, registry, boardClient });
  const profile = join(dir, 'chrome');
  const browser = spawn(chrome, [
    '--headless', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const portFile = join(profile, 'DevToolsActivePort');
    await waitFor(async () => existsSync(portFile), 'Chrome');
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    const base = `http://${HOST}:${server.address().port}`;
    for (const [width, height] of [[390, 844], [360, 740]]) {
      const size = `${width}x${height}`;
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: `${base}/#/` });
      await waitFor(() => tab.eval("document.documentElement.classList.contains('tableau-open')"), 'the tableau');
      await waitFor(() => tab.eval("document.getElementById('tableau-enter')?.click(), !document.documentElement.classList.contains('tableau-open')"), 'Enter');
      await tab.eval("location.hash = '#/threads/fit'");
      await waitFor(() => tab.eval("document.documentElement.classList.contains('is-held') && !!document.querySelector('#log .msg')"), `held thread at ${size}`);
      await delay(1200); // the doorway animation
      assert.deepEqual(await tab.eval(MEASURE), {
        held: true, fullScreen: true, composerInside: true, sendOnTop: true, backOnTop: true, logScrolls: true, noSideways: true,
      }, size);
    }
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await browserStopped;
    rmSync(dir, { recursive: true, force: true });
  }
});
