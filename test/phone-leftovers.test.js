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
const phoneBlocks = [...css.matchAll(/^@media \(max-width: 720px\)\s*\{([\s\S]*?)^\}/gm)];
const targets = {
  archive: '#phone-sidebar .f3-archive',
  acknowledged: '.mcp-flow-row.acked a.mcp-state',
  board: '#live-status-board-link',
  deck: '#live-status-deck-link',
};

test('tap targets are enlarged only in the phone media query', () => {
  const tapRules = phoneBlocks.find(([, rules]) => rules.includes('.f3-archive'))?.[1] ?? '';
  assert.match(tapRules, /\.f3-archive,\s*\.mcp-flow-row\.acked a\.mcp-state,\s*\.live-status-awareness nav a\s*\{[^}]*min-height:\s*24px;/);
});

test('the short thread layout is scoped to the final phone media block', () => {
  const [lastBlock, rules] = phoneBlocks.at(-1);
  assert.ok(css.trimEnd().endsWith(lastBlock));
  const shortRules = rules.match(/^  @media \(max-width: 720px\) and \(max-height: 480px\)\s*\{([\s\S]*?)^  \}/m)?.[1] ?? '';
  assert.match(shortRules, /html:not\(\.is-held\) body:has\(#view-thread:not\(\[hidden\]\)\)\s*\{[^}]*grid-template-rows:\s*auto auto auto;/);
  assert.match(shortRules, /html:not\(\.is-held\) \.thread-head\s*\{[^}]*flex-wrap:\s*wrap;/);
});

async function waitFor(read, description) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  assert.fail(`timed out waiting for ${description}`);
}

function overlaps(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

const chrome = process.env.CHROME;

test('Chrome keeps direct threads clear of the rail and sizes phone tap targets', {
  skip: chrome ? false : 'set CHROME to run the layout check',
  timeout: 30_000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'phone-leftovers-'));
  const dataDir = join(dir, 'data');
  const profile = join(dir, 'chrome');
  const at = '2026-12-04T17:00:00.000Z';
  const fixtureOrigin = `http://${HOST}:9`;
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'chats.json'), JSON.stringify(['earlier', 'phone-thread', 'later'].map((id, index) => ({
    id,
    agent: 'claude',
    project: { kind: 'folder', path: '/projects/AgentRoomLandscapeConversationDesignAndAccessibilityReview' },
    createdAt: new Date(Date.parse(at) + index * 60_000).toISOString(),
    messages: [{ id: 'phone-message', role: 'user', text: 'Check the thread layout.', at }],
  }))));
  writeFileSync(join(dataDir, 'inbox.json'), JSON.stringify({ claude: [{
    id: 'ack', at, from: 'warren', text: 'Check the thread layout.',
    unread: false, reason: 'assigned', threadId: 'phone-thread',
  }] }));
  const oldDeck = process.env.ROOM_DECK_URL;
  process.env.ROOM_DECK_URL = fixtureOrigin;
  t.after(() => {
    if (oldDeck === undefined) delete process.env.ROOM_DECK_URL;
    else process.env.ROOM_DECK_URL = oldDeck;
  });
  const boardClient = { origin: fixtureOrigin, async getJson() { throw new Error('Board offline in layout test'); } };
  const server = createServer({ dataDir, registry: loadRegistry({ dataDir, env: {} }), boardClient });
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
    const portFile = join(profile, 'DevToolsActivePort');
    await waitFor(() => existsSync(portFile), 'Chrome');
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const pages = await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json());
    tab = new Tab(pages.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Page.enable');
    await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const base = `http://${HOST}:${server.address().port}`;

    for (const [width, height] of [[568, 320], [640, 360], [667, 375], [720, 400]]) {
      const size = `${width}×${height}`;
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: `${base}/#/threads/phone-thread` });
      await waitFor(() => tab.eval("document.querySelectorAll('#thread-head [data-step]').length === 2"), `thread at ${size}`);
      const layout = await tab.eval(`(() => {
        scrollTo({ top: 0, behavior: 'instant' });
        const box = (selector) => document.querySelector(selector).getBoundingClientRect().toJSON();
        const meta = document.createRange();
        meta.selectNodeContents(document.querySelector('#thread-head .meta'));
        const result = {
          held: document.documentElement.classList.contains('is-held'),
          overflow: document.documentElement.scrollWidth - innerWidth,
          title: box('#thread-head h2'),
          meta: Array.from(meta.getClientRects(), (rect) => rect.toJSON()),
          previous: box('#thread-head [data-step=previous]'),
          next: box('#thread-head [data-step=next]'),
          header: box('#thread-head'),
          rail: box('body > .rail'),
        };
        document.querySelector('#composer').scrollIntoView({ block: 'end', behavior: 'instant' });
        const composer = box('#composer');
        const input = box('#composer textarea');
        result.composerVisible = composer.top >= -1 && composer.bottom <= innerHeight + 1;
        result.inputReachable = document.elementFromPoint(input.x + input.width / 2, input.y + input.height / 2)?.id === 'text';
        return result;
      })()`);
      assert.equal(layout.held, false, size);
      assert.ok(layout.overflow <= 0, `${size} scrolls sideways`);
      assert.ok(layout.rail.height > 0 && layout.rail.top >= layout.header.bottom, `${size} rail overlaps the header`);
      for (const button of [layout.previous, layout.next]) {
        assert.ok(button.width > 0 && button.height > 0, `${size} is missing a navigation button`);
        for (const text of [layout.title, ...layout.meta]) {
          assert.ok(!overlaps(text, button), `${size} thread text overlaps navigation`);
        }
      }
      assert.ok(layout.composerVisible && layout.inputReachable, `${size} composer is unreachable`);
    }

    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await tab.send('Page.navigate', { url: 'about:blank' });
    await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
    await waitFor(() => tab.eval(`Object.values(${JSON.stringify(targets)}).every((selector) =>
      document.querySelector(selector)?.hidden === false)`), 'phone tap targets');
    await tab.eval("document.querySelector('.phone-sidebar-toggle').click()");
    assert.equal(await tab.eval("document.querySelector('#phone-sidebar').matches(':popover-open')"), true);
    const boxes = await tab.eval(`Object.fromEntries(Object.entries(${JSON.stringify(targets)}).map(([name, selector]) => {
      const el = document.querySelector(selector);
      return [name, { height: el.getBoundingClientRect().height, href: el.getAttribute('href') }];
    }))`);
    for (const [name, { height }] of Object.entries(boxes)) {
      assert.ok(height >= 24, `${name} height was ${height}px`);
    }
    assert.deepEqual([boxes.acknowledged.href, boxes.board.href, boxes.deck.href], [
      '#/threads/phone-thread', `${fixtureOrigin}/now`, `${fixtureOrigin}/`,
    ]);
    assert.equal(await tab.eval('document.documentElement.scrollWidth <= innerWidth'), true);
  } finally {
    tab?.ws.close();
    server.close();
    server.closeAllConnections();
    browser.kill();
    await browserStopped;
    rmSync(dir, { recursive: true, force: true });
  }
});
