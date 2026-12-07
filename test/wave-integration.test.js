// Wave 1 integration: the lanes under src/ui/wave/ work together as one room.
// Server checks run everywhere. The browser checks need CHROME (a headless Chrome binary).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { freePort, Tab } from '../scripts/shots.mjs';
import { loadRegistry } from '../src/agents/registry.js';
import { createServer, HOST } from '../src/server.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const waveDir = join(root, 'src/ui/wave');
const FIRST = ['theme', 'settings', 'scene'];
const TYPES = {
  '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.json': 'application/json', '.woff2': 'font/woff2', '.webp': 'image/webp',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
};
const browserOnly = { skip: process.env.CHROME ? false : 'Set CHROME to a headless Chrome binary' };

// Lane folders on disk: every directory except W0's core and the example.
function laneDirs() {
  return readdirSync(waveDir).filter((dir) => !['core', '_example'].includes(dir) && statSync(join(waveDir, dir)).isDirectory());
}
const has = (dir, file) => existsSync(join(waveDir, dir, file));
const mountable = (dir) => has(dir, 'index.js') || has(dir, 'index.css');

async function withRoom(t, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'wave-integration-'));
  // The Board is down for this room, at once, so no page waits on a Board timeout.
  const boardClient = { async getJson() { throw new Error('Board unavailable in the wave integration test'); } };
  const server = createServer({ dataDir: dir, registry: loadRegistry({ dataDir: dir, env: {} }), boardClient });
  t.after(() => {
    server.close();
    server.closeAllConnections?.();
    rmSync(dir, { recursive: true, force: true });
  });
  await once(server.listen(0, HOST), 'listening');
  return fn(`http://${HOST}:${server.address().port}`);
}

// The browser checks run the room as its own process: an in-process server shares the test's event
// loop and serves each page load several times slower.
async function startRoom(t) {
  const data = mkdtempSync(join(tmpdir(), 'wave-integration-room-'));
  const port = await freePort();
  const room = spawn(process.execPath, ['src/server.js'], { cwd: root, env: { ...process.env, PORT: String(port), DATA_DIR: data }, stdio: 'ignore' });
  const stopped = new Promise((resolve) => { room.once('exit', resolve); room.once('error', resolve); });
  t.after(async () => {
    if (room.exitCode == null && room.signalCode == null) process.kill(room.pid);
    await stopped;
    rmSync(data, { recursive: true, force: true });
  });
  const base = `http://${HOST}:${port}`;
  for (let i = 0; i < 400; i += 1) {
    if (await fetch(`${base}/api/wave/manifest`).then((response) => response.ok, () => false)) return base;
    await delay(50);
  }
  throw new Error('the room did not start');
}

async function startChrome(t) {
  const profile = mkdtempSync(join(tmpdir(), 'wave-integration-chrome-'));
  const browser = spawn(process.env.CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--use-mock-keychain', '--password-store=basic',
    '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  t.after(async () => {
    tab?.ws.close();
    if (browser.exitCode == null && browser.signalCode == null) process.kill(browser.pid);
    await stopped;
    rmSync(profile, { recursive: true, force: true });
  });
  const portFile = join(profile, 'DevToolsActivePort');
  // Chrome writes the port, then a newline: read it only once the first line is whole.
  const portLine = () => (existsSync(portFile) ? readFileSync(portFile, 'utf8') : '').match(/^(\d+)\n/)?.[1];
  for (let i = 0; i < 600 && !portLine(); i += 1) await delay(50);
  const port = portLine();
  if (!port) throw new Error('Chrome never opened DevTools');
  const targets = await fetch(`http://${HOST}:${port}/json/list`).then((response) => response.json());
  tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl, 60_000);
  await tab.open();
  await tab.send('Runtime.enable');
  await tab.send('Page.enable');
  await tab.send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => {});
  return tab;
}

async function waitFor(tab, expression, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await tab.eval(expression).catch(() => false)) return true;
    await delay(100);
  }
  return false;
}

const viewport = (tab, width, height) => tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });

// Navigate through about:blank, and return once the room's document is the one answering. The origin,
// not the exact URL: the page's own boot script rewrites ?entry=room out of the address.
async function load(tab, url) {
  await tab.send('Page.navigate', { url: 'about:blank' });
  await waitFor(tab, "location.href === 'about:blank'", 30_000);
  await tab.send('Page.navigate', { url });
  if (!await waitFor(tab, `location.origin === ${JSON.stringify(new URL(url).origin)}`, 60_000)) throw new Error(`${url} never loaded`);
}

test('boot.js mounts every lane folder present, theme, settings and scene first', async (t) => {
  await withRoom(t, async (base) => {
    const manifest = await (await fetch(`${base}/api/wave/manifest`)).json();
    const listed = manifest.mounts.map((lane) => lane.dir);
    const present = laneDirs().filter(mountable);
    assert.deepEqual([...listed].sort(), [...present].sort(), 'a lane folder outside the loader allowlist never mounts');

    const response = await fetch(`${base}/ui/wave/boot.js`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/javascript/);
    const boot = await response.text();
    const order = [...boot.matchAll(/dir: "([a-z0-9-]+)"/g)].map((match) => match[1]);
    const expected = [...FIRST.filter((dir) => present.includes(dir)), ...present.filter((dir) => !FIRST.includes(dir)).sort()];
    assert.deepEqual(order, expected);
    for (const dir of present) {
      const lane = manifest.mounts.find((entry) => entry.dir === dir);
      assert.equal(lane.js, has(dir, 'index.js') ? `/ui/wave/${dir}/index.js` : null, dir);
      assert.equal(lane.css, has(dir, 'index.css') ? `/ui/wave/${dir}/index.css` : null, dir);
      if (lane.js) assert.match(boot, new RegExp(`load: \\(\\) => import\\("/ui/wave/${dir}/index\\.js"\\)`), dir);
    }
  });
});

test('every file a lane ships is served with its media type', async (t) => {
  await withRoom(t, async (base) => {
    for (const dir of ['core', ...laneDirs()]) {
      for (const file of readdirSync(join(waveDir, dir))) {
        if (dir === 'core' && file === 'README.md') continue;
        const type = TYPES[extname(file)];
        assert.ok(type, `${dir}/${file}: the loader has no media type for ${extname(file) || 'this name'}`);
        const response = await fetch(`${base}/ui/wave/${dir}/${file}`);
        assert.equal(response.status, 200, `${dir}/${file}`);
        assert.equal(response.headers.get('content-type').split(';')[0], type, `${dir}/${file}`);
        await response.arrayBuffer();
      }
    }
  });
});

test('element ids a lane creates belong to that lane alone and never repeat the page', () => {
  const page = readFileSync(join(root, 'src/ui/index.html'), 'utf8');
  const pageIds = new Set([...page.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const created = [
    /\.id\s*=\s*['"`]([a-z][\w-]*)['"`]/g,
    /\bid="([a-z][\w-]*)"/g,
    /setAttribute\(\s*['"]id['"]\s*,\s*['"`]([a-z][\w-]*)['"`]/g,
  ];
  const owners = new Map();
  for (const dir of laneDirs()) {
    for (const file of readdirSync(join(waveDir, dir)).filter((name) => name.endsWith('.js'))) {
      const source = readFileSync(join(waveDir, dir, file), 'utf8');
      for (const pattern of created) {
        for (const [, id] of source.matchAll(pattern)) {
          if (!owners.has(id)) owners.set(id, new Set());
          owners.get(id).add(dir);
        }
      }
    }
  }
  for (const [id, dirs] of owners) {
    assert.equal(dirs.size, 1, `#${id} is created by ${[...dirs].join(' and ')}`);
    assert.equal(pageIds.has(id), false, `#${id} from ${[...dirs][0]} repeats an id in index.html`);
  }
});

// Each lane's index.js is swapped for a wrapper that records its mount. The victim's wrapper throws
// in its mount; every other lane must still finish mounting. A lane whose module
// has no default mount function is recorded apart, never as mounted.
// The wrapper re-exports the real module's named exports, since a lane's own files may import its index.js.
function wrapper(dir, victim) {
  return `export * from '/ui/wave/${dir}/index.js?real';
const log = (globalThis.__waveIntegration ??= { ok: [], threw: [], nomount: [] });
export default async function mount(ctx) {
  if (${JSON.stringify(dir)} === ${JSON.stringify(victim)}) {
    log.threw.push(${JSON.stringify(dir)});
    throw new Error('wave integration test: ${dir} throws on mount');
  }
  const { default: real } = await import('/ui/wave/${dir}/index.js?real');
  if (typeof real !== 'function') { log.nomount.push(${JSON.stringify(dir)}); return undefined; }
  const result = await real(ctx);
  log.ok.push(${JSON.stringify(dir)});
  return result;
}
`;
}

test('every lane still mounts when another lane throws, and boot leaves no duplicate ids', { ...browserOnly, timeout: 900_000 }, async (t) => {
  const lanes = laneDirs().filter((dir) => has(dir, 'index.js'));
  const styled = laneDirs().filter((dir) => has(dir, 'index.css'));
  if (!lanes.length && !styled.length) { t.skip('no lane is present'); return; }
  const base = await startRoom(t);
  const tab = await startChrome(t);

  let victim = null;
  const warnings = [];
  tab.ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'warning') {
      warnings.push(message.params.args.map((arg) => arg.value ?? '').join(' '));
    }
    if (message.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = message.params;
    const lane = /\/ui\/wave\/([a-z0-9-]+)\/index\.js$/.exec(new URL(request.url).pathname)?.[1];
    if (!lane || new URL(request.url).search) {
      void tab.send('Fetch.continueRequest', { requestId }).catch(() => {});
      return;
    }
    void tab.send('Fetch.fulfillRequest', {
      requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/javascript; charset=utf-8' }, { name: 'cache-control', value: 'no-store' }],
      body: Buffer.from(wrapper(lane, victim)).toString('base64'),
    }).catch(() => {});
  });
  await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/ui/wave/*/index.js', requestStage: 'Request' }] });

  const read = () => tab.eval(`globalThis.__waveIntegration && location.href.startsWith(${JSON.stringify(base)})
    ? JSON.parse(JSON.stringify(globalThis.__waveIntegration)) : null`).catch(() => null);
  // Done when every other lane mounted (or showed it has no mount) and the victim threw and core warned.
  const settle = async (others) => {
    const end = Date.now() + 60_000;
    let log = null;
    while (Date.now() < end) {
      log = await read();
      const finished = log && others.every((dir) => log.ok.includes(dir) || log.nomount.includes(dir));
      const reported = !victim || (log?.threw.includes(victim) && warnings.some((text) => text.includes(`Wave UI could not load ${victim}`)));
      if (finished && reported) return log;
      await delay(100);
    }
    return log;
  };

  const problems = [];
  for (victim of [null, ...lanes]) {
    warnings.length = 0;
    await load(tab, `${base}/?entry=room#/`);
    const others = lanes.filter((dir) => dir !== victim);
    const log = await settle(others);
    const label = victim ? `with ${victim} throwing` : 'with every lane healthy';
    const missing = others.filter((dir) => !log?.ok.includes(dir) && !log?.nomount.includes(dir));
    if (missing.length) {
      const page = await tab.eval('JSON.stringify({ url: location.href, ready: document.readyState, core: !!window.__agentRoomWave })').catch((error) => error.message);
      problems.push(`${label}: ${missing.join(', ')} did not finish mounting (${warnings.join(' | ') || 'no warning'}; page ${page})`);
    }
    if (log?.nomount.length) problems.push(`${label}: ${log.nomount.join(', ')} has an index.js with no default mount function`);
    if (victim && !log?.threw.includes(victim)) problems.push(`${label}: its wrapper never ran`);
    if (victim && !warnings.some((text) => text.includes(`Wave UI could not load ${victim}`))) problems.push(`${label}: core did not report it`);
    if (!victim) {
      const duplicates = await tab.eval(`(() => {
        const seen = new Map();
        for (const el of document.querySelectorAll('[id]')) seen.set(el.id, (seen.get(el.id) ?? 0) + 1);
        return [...seen].filter(([, n]) => n > 1).map(([id]) => id);
      })()`);
      if (duplicates.length) problems.push(`duplicate element ids after every lane mounted: ${duplicates.join(', ')}`);
      const sheets = JSON.stringify(styled.map((dir) => `/ui/wave/${dir}/index.css`));
      await waitFor(tab, `${sheets}.every((href) => document.querySelector('link[href="' + href + '"]')?.sheet)`, 30_000);
      const loaded = await tab.eval(`${sheets}.filter((href) => document.querySelector('link[href="' + href + '"]')?.sheet)`);
      const unstyled = styled.filter((dir) => !loaded.includes(`/ui/wave/${dir}/index.css`));
      if (unstyled.length) problems.push(`stylesheets that never loaded: ${unstyled.join(', ')}`);
    }
  }
  assert.deepEqual(problems, []);
});

// Regression for the wave 1 boot flash: the old entrance ("The room is sitting." and its chairs)
// painted for one to six seconds on every cold load before the stage mounted.
const WATCH = `(() => {
  const watch = (globalThis.__bootWatch = { frames: 0, old: 0, start: performance.now() });
  const shown = (el) => !!el && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const tick = () => {
    const root = document.documentElement;
    if (root && root.classList.contains('tableau-open')) {
      watch.frames += 1;
      const title = document.getElementById('tableau-title');
      const old = shown(document.querySelector('#tableau .tableau-room')) || (shown(title) && /room is sitting/i.test(title.textContent));
      if (old) { watch.old += 1; watch.first ??= Math.round(performance.now() - watch.start); }
    }
    if (performance.now() - watch.start < 15000) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})();`;

test('the old entrance never paints before the stage, and comes back when the stage is absent or fails', { ...browserOnly, timeout: 180_000 }, async (t) => {
  const base = await startRoom(t);
  const tab = await startChrome(t);
  await viewport(tab, 1280, 900);
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH });
  const manifest = await (await fetch(`${base}/api/wave/manifest`)).json();
  const stage = manifest.mounts.some((lane) => lane.dir === 'stage' && lane.js);
  // The guard arms in <head>, so only a parsed document can show it lifted.
  const lifted = "document.readyState !== 'loading' && !document.documentElement.classList.contains('wave-boot')";
  const watch = () => tab.eval('JSON.parse(JSON.stringify(globalThis.__bootWatch))');

  await load(tab, `${base}/#/`);
  assert.ok(await waitFor(tab, lifted, 20_000), 'the boot guard never lifted');
  if (stage) {
    assert.ok(await waitFor(tab, "document.documentElement.classList.contains('ws-on') && !!document.querySelector('#tableau .ws-world')", 30_000), 'the stage never rendered');
    await delay(300);
    const seen = await watch();
    assert.ok(seen.frames > 0, 'no frame was watched');
    assert.equal(seen.old, 0, `the old entrance painted in ${seen.old} frames, first at ${seen.first} ms`);

    // A stage that claims the entrance and then throws: the guard holds, then the CSS fallback brings
    // the old room back 8 s after first paint.
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/ui/wave/stage/index.js', requestStage: 'Request' }] });
    const partial = Buffer.from("export default function mount() { document.documentElement.classList.add('ws-on'); throw new Error('partial stage mount'); }").toString('base64');
    const fulfil = ({ data }) => {
      const message = JSON.parse(data);
      if (message.method !== 'Fetch.requestPaused') return;
      void tab.send('Fetch.fulfillRequest', {
        requestId: message.params.requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'content-type', value: 'text/javascript; charset=utf-8' }],
        body: partial,
      }).catch(() => {});
    };
    tab.ws.addEventListener('message', fulfil);
    await load(tab, `${base}/#/`);
    assert.ok(await waitFor(tab, "document.documentElement.classList.contains('ws-on')", 20_000), 'the partial stage never ran');
    assert.ok(await waitFor(tab, "document.querySelector('#tableau .tableau-room').checkVisibility({ visibilityProperty: true })", 20_000), 'the old room never came back after a partial mount');
    const held = await watch();
    assert.ok(held.first >= 7000, `the old room came back at ${held.first} ms, before the 8 s fallback`);
    tab.ws.removeEventListener('message', fulfil);
    await tab.send('Fetch.disable');
  } else {
    // Without a stage lane the guard lifts on the manifest, well before its 8 s timer.
    await waitFor(tab, 'globalThis.__bootWatch?.first != null', 10_000);
    const seen = await watch();
    assert.ok(seen.first != null && seen.first < 7000, `the old entrance first painted at ${seen.first} ms`);
  }
});

// Regression for the pre-boot glow (integration preview, Dec 5): while the stage loads, the entrance showed
// the legacy lamp and hearth glows, maroon rgba(120, 48, 28) among them, which the mounted stage then
// replaced with its flat backdrop. With boot.js held, every house hour must already paint that backdrop.
const pinHour = (hour) => `(() => {
  const Real = Date;
  const shift = ${Date.UTC(2026, 11, 4, 8, 0)} + ${hour * 3_600_000} - Real.now();
  class Pinned extends Real {
    constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); }
    static now() { return Real.now() + shift; }
  }
  globalThis.Date = Pinned;
})();`;

test('before the stage mounts, the entrance paints the stage backdrop at every house hour, never the legacy glows', { ...browserOnly, timeout: 180_000 }, async (t) => {
  const base = await startRoom(t);
  const manifest = await (await fetch(`${base}/api/wave/manifest`)).json();
  if (!manifest.mounts.some((lane) => lane.dir === 'stage' && lane.js)) { t.skip('no stage lane: the guard lifts at once'); return; }
  const tab = await startChrome(t);
  await viewport(tab, 1280, 900);
  // boot.js never answers, so the guard stays up for as long as the checks take.
  await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/ui/wave/boot.js', requestStage: 'Request' }] });
  for (const hour of [9, 14, 17.5, 22]) {
    const { identifier } = await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: pinHour(hour) });
    await load(tab, `${base}/#/`);
    assert.ok(await waitFor(tab, "document.readyState !== 'loading' && document.documentElement.classList.contains('wave-boot') && !!document.getElementById('tableau')", 30_000), `${hour}: the guard is not up`);
    const paint = JSON.parse(await tab.eval(`JSON.stringify((() => {
      const style = getComputedStyle(document.getElementById('tableau'));
      return { phase: document.documentElement.dataset.tableauPhase, color: style.backgroundColor, image: style.backgroundImage };
    })())`));
    assert.deepEqual({ color: paint.color, image: paint.image }, { color: 'rgb(16, 18, 22)', image: 'none' }, `${hour} (${paint.phase}) before boot`);
    await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
  await tab.send('Fetch.disable');
});

// Regression for the wave 1 header overflow: ten controls from five lanes pushed the row 203 px
// wide at 1024 and cut the search placeholder. (Main alone already cuts it to 55 px at 1024.)
test('the header never scrolls sideways at 1024, 1280 and 1600, and from 1280 keeps one row and the search placeholder whole', { ...browserOnly, timeout: 180_000 }, async (t) => {
  const base = await startRoom(t);
  const tab = await startChrome(t);
  const problems = [];
  for (const [width, height] of [[1024, 768], [1280, 900], [1600, 1000]]) {
    await viewport(tab, width, height);
    for (const route of ['/?entry=room#/', '/#/threads/wave-integration']) {
      await load(tab, `${base}${route}`);
      await waitFor(tab, "document.readyState === 'complete' && !!window.__agentRoomWave", 20_000);
      await tab.eval('document.fonts.ready.then(() => true)');
      await delay(2500);
      const m = await tab.eval(`(() => {
        const q = document.getElementById('q');
        const style = getComputedStyle(q);
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.font = style.font;
        const need = ctx.measureText(q.placeholder).width + ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'].reduce((sum, key) => sum + parseFloat(style[key]), 0);
        const top = document.querySelector('.room-header .top');
        const boxes = [...top.children].filter((el) => el.checkVisibility()).map((el) => el.getBoundingClientRect()).filter((box) => box.width > 0);
        return {
          sideways: document.documentElement.scrollWidth - innerWidth,
          search: Math.round(q.getBoundingClientRect().width), need: Math.ceil(need),
          oneRow: Math.max(...boxes.map((box) => box.top)) < Math.min(...boxes.map((box) => box.bottom)),
        };
      })()`);
      const at = `${width} ${route}`;
      if (m.sideways > 0) problems.push(`${at}: scrolls ${m.sideways} px sideways`);
      if (width >= 1280 && m.search < m.need) problems.push(`${at}: the search is ${m.search} px, its placeholder needs ${m.need}`);
      if (width >= 1280 && !m.oneRow) problems.push(`${at}: the header wraps`);
    }
  }
  assert.deepEqual(problems, []);
});

// Regression for Cmd/Ctrl+K on event.key: a non-Latin layout sends another key for the K position.
test('Ctrl+K opens the palette by key position on a non-Latin layout', { ...browserOnly, timeout: 120_000 }, async (t) => {
  const base = await startRoom(t);
  const tab = await startChrome(t);
  await viewport(tab, 1280, 900);
  await load(tab, `${base}/?entry=room#/`);
  await waitFor(tab, "document.readyState === 'complete' && !!window.__agentRoomWave", 20_000);
  await delay(2000);
  const key = { code: 'KeyK', key: 'л', modifiers: 2, windowsVirtualKeyCode: 75 };
  await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
  await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  // The palette module loads on first use.
  assert.ok(await waitFor(tab, "!!document.querySelector('dialog.palette')?.open", 20_000), 'Ctrl+K at the K position did not open the palette');
});
