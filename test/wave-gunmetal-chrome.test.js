// Gunmetal everywhere, in real Chrome (Warren, Dec 5: a gray then brown screen while the room loaded, and brown
// again after Inbox -> main). At all four house hours, walk main -> Inbox -> main, by the Inbox page and by the
// header's Inbox dialog, and check every painted background on the way, plus the very first frame. At each step
// a screenshot is sampled too: the painted pixels, the header lamp included (review v4 #1: the lamp read
// rgb(155,105,64) on main after Back at 20:00, which no computed-style check saw). Skips unless CHROME is set.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';

const chrome = process.env.CHROME;

// Brown: warm hue, some saturation, not light (the same rule as test/wave-theme.test.js).
function hsl([r, g, b]) {
  [r, g, b] = [r / 255, g / 255, b / 255];
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (!d) return [0, 0, l];
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return [h < 0 ? h + 360 : h, d / (1 - Math.abs(2 * l - 1)), l];
}
const isBrown = (rgb) => { const [h, s, l] = hsl(rgb); return h >= 15 && h <= 50 && s > 0.12 && l < 0.5; };
// rgb()/rgba() and the color(srgb ...) form Chrome uses for color-mix() results.
const parse = (css) => [...css.matchAll(/rgba?\(([^)]+)\)|color\(srgb ([^)]+)\)/g)].map(([, legacy, srgb]) => {
  const [r, g, b, a = 1] = (legacy ?? srgb).split(/[\s,/]+/).filter(Boolean).map(Number);
  return srgb ? [r * 255, g * 255, b * 255, a] : [r, g, b, a];
});
const over = ([r, g, b, a], ground) => [r, g, b].map((v, i) => Math.round(v * a + ground[i] * (1 - a)));
// The theme's --bg at each house hour (src/ui/wave/theme/index.css): the first frame must already be one of these.
const GUNMETAL_BG = new Set(['16,18,22', '19,21,26', '18,20,24', '13,15,18']);

// In the page: decode a screenshot and sample it every 24 px, skipping words, pictures, fields and seat-coloured
// marks (content, not the finish), then read the header lamp's centre pixel (#house-light::before).
const SAMPLE = `async (png) => {
  const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
  const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bmp, 0, 0);
  const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
  const at = (x, y) => { const i = (Math.round(y) * bmp.width + Math.round(x)) * 4; return [px[i], px[i + 1], px[i + 2]]; };
  const masks = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.data.trim()) continue;
    const range = document.createRange(); range.selectNodeContents(n); masks.push(...range.getClientRects());
  }
  for (const el of document.querySelectorAll('img, svg, canvas, video, input, textarea, select, [style*="--agent"], [style*="--office"], [style*="background"], [style*="color"], .badge, .identity, kbd')) {
    masks.push(...el.getClientRects());
  }
  const masked = (x, y) => masks.some((r) => x >= r.left - 3 && x <= r.right + 3 && y >= r.top - 3 && y <= r.bottom + 3);
  const samples = [];
  for (let y = 4; y < innerHeight; y += 24) for (let x = 4; x < innerWidth; x += 24) {
    if (masked(x, y)) continue;
    const hit = document.elementFromPoint(x, y);
    samples.push([x, y, at(x, y), hit ? hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') : '']);
  }
  const light = document.getElementById('house-light');
  let lamp = null;
  if (light && light.getClientRects().length) {
    const box = light.getBoundingClientRect(); const dot = getComputedStyle(light, '::before');
    const x = box.left + parseFloat(getComputedStyle(light).paddingLeft || 0) + parseFloat(dot.marginLeft || 0) + (parseFloat(dot.width) || 8) / 2;
    const y = box.top + box.height / 2;
    lamp = { x: Math.round(x), y: Math.round(y), rgb: at(x, y) };
  }
  return { samples, lamp };
}`;

test('Chrome: gunmetal from the first frame, on main, in the Inbox and back on main, at all four hours, in painted pixels too (the header lamp included)', {
  skip: chrome ? false : 'set CHROME to run the browser check',
  timeout: 600_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wave-gunmetal-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir);
  const registry = loadRegistry({ dataDir, env: {} });
  const boardClient = { async getJson() { throw new Error('Board unavailable in this test'); } };
  const server = createServer({ dataDir, registry, boardClient });
  const profile = join(dir, 'chrome');
  const browser = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--hide-scrollbars', '--disable-background-networking',
    '--password-store=basic', '--use-mock-keychain', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const browserStopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  const waitFor = async (check, what, ms = 60_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const value = await check().catch(() => null);
      if (value) return value;
      await delay(100);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  let tab;
  try {
    await once(server.listen(0, HOST), 'listening');
    const base = `http://${HOST}:${server.address().port}`;
    const portFile = join(profile, 'DevToolsActivePort');
    await waitFor(async () => existsSync(portFile), 'Chrome');
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl, 60_000);
    await tab.open();
    await tab.send('Page.enable');
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    // Every painted background in a region: its colour and each gradient stop, composited over the page.
    const paint = (label) => tab.eval(`(() => {
      const out = [];
      const body = getComputedStyle(document.body).backgroundColor;
      for (const sel of ['html', 'body', '#main', '.stage', '#view-home', '#view-room-inbox', '#view-room-inbox > *', '#lane9-inbox', '#banner-scene']) {
        for (const el of document.querySelectorAll(sel)) {
          if (el.closest('[hidden]') || !el.checkVisibility({ visibilityProperty: true })) continue;
          const s = getComputedStyle(el);
          out.push({ sel, color: s.backgroundColor, image: s.backgroundImage });
          for (const pseudo of ['::before', '::after']) {
            const p = getComputedStyle(el, pseudo);
            if (p.content !== 'none' && p.display !== 'none') out.push({ sel: sel + pseudo, color: p.backgroundColor, image: p.backgroundImage });
          }
        }
      }
      return { label: ${JSON.stringify(label)}, body, out };
    })()`);
    const assertSteel = async (label) => {
      const { body, out } = await paint(label);
      const ground = parse(body)[0];
      const brown = [];
      for (const { sel, color, image } of out) {
        for (const c of [...parse(color), ...parse(image)]) {
          if (c[3] < 0.02) continue;
          const painted = over(c, ground);
          if (isBrown(painted)) brown.push(`${sel} ${c.join(',')} -> rgb(${painted.join(',')})`);
        }
      }
      assert.ok(out.length >= 3, `${label}: regions found`);
      assert.deepEqual(brown, [], `${label}: brown or warm paint`);
    };

    // 0. The default entrance (plain /#/) before the wave boots (review v3 #1), at 17:30 and at the two hours
    // app.css paints brown (14:00 and 20:00: its --bg #3a2c1c and #16130f). boot.js is held, so only the head
    // stylesheets paint: app.css, cockpit-a11y.css, tableau.css and window-light.css must not win over the theme
    // the head imports. The held frame must already be what the theme paints once it mounts, --bg included.
    for (const [hour, minute] of [[17, 30], [14, 0], [20, 0]]) {
      const at = `${hour}:${String(minute).padStart(2, '0')}`;
      const target = Date.UTC(2026, 11, 4, hour + 8, minute);
      const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
        const Real = Date; const shift = ${target} - Real.now();
        class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
        globalThis.Date = Pinned;
      })();` });
      let held = null;
      const reply = tab.ws.onmessage;
      tab.ws.onmessage = (message) => {
        const msg = JSON.parse(message.data);
        if (msg.method === 'Fetch.requestPaused') held = msg.params.requestId;
        reply(message);
      };
      await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/ui/wave/boot.js' }] });
      const surfaces = () => tab.eval(`(() => {
        const out = { '--bg': getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() };
        for (const [sel, pseudo] of [['body'], ['#tableau'], ['.tableau-window'], ['.tableau-window', '::before'], ['.tableau-window', '::after'],
          ['.tableau-hearth'], ['.tableau-floor'], ['.tableau-floor', '::before']]) {
          const s = getComputedStyle(document.querySelector(sel), pseudo ?? null);
          out[sel + (pseudo ?? '')] = [s.backgroundColor, s.backgroundImage, s.boxShadow].join(' | ');
        }
        return out;
      })()`);
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: `${base}/#/` });
      await waitFor(async () => held, 'boot.js held');
      await waitFor(() => tab.eval("!!document.documentElement.dataset.house && document.elementFromPoint(640, 450)?.closest('#tableau') !== null"), `the entrance painted before boot at ${at}`);
      const before = await surfaces();
      assert.equal(await tab.eval('!!window.__agentRoomWave'), false, 'the wave has not booted');
      await tab.send('Fetch.continueRequest', { requestId: held });
      await tab.send('Fetch.disable');
      tab.ws.onmessage = reply;
      await waitFor(() => tab.eval('!!window.__agentRoomWave'), `the wave booted at ${at}`);
      await waitFor(() => tab.eval("[...document.querySelectorAll('link[href*=\"/ui/wave/\"][rel=stylesheet]')].every((l) => l.sheet)"), `the wave stylesheets at ${at}`);
      await delay(500);
      assert.deepEqual(before, await surfaces(), `${at} entrance before boot paints what the mounted theme paints`);
      const hex = before['--bg'].replace('#', '');
      assert.ok(GUNMETAL_BG.has([0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(',')), `${at} --bg before boot is ${before['--bg']}`);
      const ground = parse(before.body)[0];
      for (const [sel, paint] of Object.entries(before)) {
        if (sel === '--bg') continue;
        // The walls, floor and frames: each surface's own colour and its linear-gradient stops. The radial lamp,
        // the fire and the window's glass (daylight through it) are the one warm accent; the equality above
        // already pins them, and the window frame (a box-shadow), to the theme's.
        if (sel === '.tableau-window') continue;
        const [color, image] = paint.split(' | ');
        const base = [color, ...[...image.matchAll(/(?:repeating-)?linear-gradient\((?:[^()]|\([^()]*\))*\)/g)].map(([g]) => g)].join(' ');
        const brown = parse(base).filter((c) => c[3] >= 0.02).map((c) => over(c, ground)).filter(isBrown);
        assert.deepEqual(brown, [], `${at} entrance before boot: ${sel} paints brown (${base.slice(0, 160)})`);
      }
      await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    }

    // The painted pixels at one step: no sampled point and not the header lamp may be brown.
    const assertPixels = async (label) => {
      const { data } = await tab.send('Page.captureScreenshot', { format: 'png' });
      const { samples, lamp } = await tab.eval(`(${SAMPLE})(${JSON.stringify(data)})`);
      assert.ok(samples.length >= 200, `${label}: ${samples.length} pixels sampled`);
      assert.ok(lamp, `${label}: the header lamp is on screen`);
      assert.ok(!isBrown(lamp.rgb), `${label}: the header lamp at (${lamp.x},${lamp.y}) paints brown rgb(${lamp.rgb.join(',')})`);
      const brown = samples.filter(([, , rgb]) => isBrown(rgb)).map(([x, y, rgb, hit]) => `(${x},${y}) rgb(${rgb.join(',')}) ${hit}`);
      assert.deepEqual(brown, [], `${label}: painted brown pixels`);
    };

    // Evening and afternoon first (the hours app.css paints brown), then morning and night.
    for (const hour of [20, 14, 9, 22]) {
      const target = Date.UTC(2026, 11, 4, hour + 8, 0);
      const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
        const Real = Date; const shift = ${target} - Real.now();
        class Pinned extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } }
        globalThis.Date = Pinned;
        window.__firstFrame = null;
        requestAnimationFrame(() => { window.__firstFrame = document.body ? getComputedStyle(document.body).backgroundColor : 'no body'; });
      })();` });

      // 1. The first frame: the body is already gunmetal, never the legacy near-black, gray or brown.
      await tab.send('Page.navigate', { url: 'about:blank' });
      await tab.send('Page.navigate', { url: `${base}/?entry=room#/` });
      await waitFor(() => tab.eval("!!document.querySelector('#agent-list > *') && !!document.getElementById('lane9-open')"), `home at ${hour}:00`);
      const first = await waitFor(() => tab.eval('window.__firstFrame'), 'the first frame');
      const rgb = parse(first)[0];
      assert.ok(rgb && GUNMETAL_BG.has(rgb.slice(0, 3).join(',')), `${hour}:00 first frame body ${first} is not gunmetal`);
      await delay(1500); // the wave lanes have mounted
      await assertSteel(`${hour}:00 main`);
      await assertPixels(`${hour}:00 main`);
      // A moment raised away from the menu (joining a circle in a thread) replays its 60 s scene over the whole
      // page on the next menu move: the Inbox page, then main. That replay is the "brown again" on the way back.
      await tab.eval(`localStorage.setItem('agent-room-moment', JSON.stringify({ text: 'Joined the circle.', kind: '', color: '', at: Date.now(), left: true, scenePlayed: false })); true`);

      // 2. main -> Inbox page -> main (Back).
      await tab.eval("document.querySelector('a[href=\"#/inbox\"]')?.click() ?? (location.hash = '#/inbox')");
      await waitFor(() => tab.eval("location.hash === '#/inbox' && !document.getElementById('view-room-inbox').hidden"), 'the Inbox page');
      await waitFor(() => tab.eval("!!document.getElementById('banner-scene') && !document.getElementById('banner-scene').hidden"), 'the scene replays');
      await delay(800);
      await assertSteel(`${hour}:00 Inbox page, with the scene playing`);
      await assertPixels(`${hour}:00 Inbox page, with the scene playing`);
      await tab.eval('history.back()');
      await waitFor(() => tab.eval("location.hash === '#/' && !document.getElementById('view-home').hidden"), 'main again');
      await waitFor(() => tab.eval("!document.getElementById('banner-scene').hidden"), 'the scene still playing on the way back');
      await delay(800);
      await assertSteel(`${hour}:00 main after the Inbox page, with the scene playing`);
      await assertPixels(`${hour}:00 main after the Inbox page (Back), with the scene playing`);

      // 3. main -> the header's Inbox dialog -> main. On main (PLACE) the scene's light is sweeping.
      const SWEEP = "document.getAnimations().filter((a) => a.effect?.target?.id === 'banner-scene').map((a) => a.animationName)";
      assert.deepEqual(await tab.eval(`({ mode: document.documentElement.dataset.roomMode, sweep: ${SWEEP} })`),
        { mode: 'place', sweep: ['banner-scene'] }, `${hour}:00 main before the dialog`);
      await tab.eval("document.getElementById('lane9-open').click()");
      await waitFor(() => tab.eval("!!document.getElementById('lane9-inbox')?.open"), 'the Inbox dialog');
      await delay(800);
      await assertSteel(`${hour}:00 Inbox dialog`);
      await assertPixels(`${hour}:00 Inbox dialog`);
      // The dialog is work, like the Inbox page: the room is WORK behind it and the scene's sweep stands still.
      const behind = await tab.eval(`({ mode: document.documentElement.dataset.roomMode,
        scene: !document.getElementById('banner-scene').hidden, sweep: ${SWEEP} })`);
      assert.deepEqual(behind, { mode: 'work', scene: true, sweep: [] }, `${hour}:00 behind the Inbox dialog`);
      await tab.eval("document.getElementById('lane9-inbox').close()");
      await delay(800);
      await assertSteel(`${hour}:00 main after the Inbox dialog`);
      await assertPixels(`${hour}:00 main after the Inbox dialog`);
      await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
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
