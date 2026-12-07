import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';

const chrome = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);

async function waitFor(read, what) {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}

// The pill list scrolls sideways, and overflow-x: auto clips on every side. A focused pill's
// ring (outline width + offset beyond its box) must fit inside the list's clip box, or most of
// it is cut off above and below the pill.
test('Chrome: a focused layout pill keeps its whole ring inside the scrolling pill list', {
  skip: chrome ? false : 'set CHROME to run the layout pill ring check',
  timeout: 60_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layout-pill-ring-'));
  const registry = loadRegistry({ dataDir: dir, env: {} });
  const boardClient = { async getJson() { throw new Error('Board unavailable in layout pill test'); } };
  const server = createServer({ dataDir: dir, registry, boardClient });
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
    await waitFor(() => existsSync(portFile), 'Chrome');
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
    await tab.open();
    await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    const base = `http://${HOST}:${server.address().port}`;
    for (const [width, height] of [[1280, 900], [390, 844]]) {
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: `${base}/#/` });
      await waitFor(() => tab.eval("document.querySelector('#tableau')?.dataset.bound === 'true'"), 'the entrance');
      await tab.eval("document.getElementById('tableau-enter').click()");
      await waitFor(() => tab.eval("document.getElementById('tableau')?.hidden && document.querySelectorAll('.layout-nav:not([hidden]) .layout-pill').length >= 2"), 'the layout pills');
      // The entrance hands focus to the room as it leaves; let that land before focusing pills.
      let lastFocus = '';
      await waitFor(async () => {
        const now = await tab.eval("(document.activeElement?.id || document.activeElement?.className || '') + '|' + document.querySelectorAll('.layout-pill').length");
        const still = now === lastFocus;
        lastFocus = now;
        await delay(200);
        return still;
      }, 'focus to settle');
      const cut = await tab.eval(`(async () => {
        const list = document.querySelector('.layout-pills');
        const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        // Focus may scroll the list smoothly; read once it has stopped.
        const settle = async () => { let last; do { last = list.scrollLeft; await frame(); await frame(); } while (list.scrollLeft !== last); };
        list.scrollLeft = 0;
        await settle();
        const out = [];
        for (const pill of list.querySelectorAll('.layout-pill')) {
          pill.focus({ focusVisible: true });
          await settle();
          const clip = list.getBoundingClientRect();
          const style = getComputedStyle(pill);
          const reach = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
          const box = pill.getBoundingClientRect();
          const ring = { top: box.top - reach, bottom: box.bottom + reach, left: box.left - reach, right: box.right + reach };
          if (!pill.matches(':focus-visible') || style.outlineStyle === 'none' || !(reach > 0)) out.push(pill.textContent + ': no ring');
          if (ring.top < clip.top - 0.5 || ring.bottom > clip.bottom + 0.5) out.push(pill.textContent + ': cut above or below');
          // Sideways only the pills in view count; the rest scroll in.
          if (ring.left >= clip.left - reach && ring.right <= clip.right + reach &&
            (ring.left < clip.left - 0.5 || ring.right > clip.right + 0.5) && box.left >= clip.left && box.right <= clip.right) {
            out.push(pill.textContent + ': cut at the side ' + JSON.stringify([clip.left, clip.right, box.left, box.right, list.scrollLeft, list.scrollWidth - list.clientWidth]));
          }
        }
        list.scrollLeft = 0;
        document.activeElement.blur();
        return out;
      })()`);
      assert.deepEqual(cut, [], `${width}px`);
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
