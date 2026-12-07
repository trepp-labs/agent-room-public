import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import waveUi from '../src/api/extra/wave-ui.js';
import { createServer } from '../src/server.js';
import { createBus } from '../src/ui/wave/core/bus.js';
import { createMode } from '../src/ui/wave/core/mode.js';
import { createSettings } from '../src/ui/wave/core/settings.js';

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'wave-core-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
  return (path, { method = 'GET', headers = {} } = {}) => new Promise((done, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path, method, headers }, (res) => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (text) => { body += text; });
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function fixture(t) {
  const outside = temp(t);
  const root = join(outside, 'wave');
  mkdirSync(root);
  for (const dir of ['core', '_example', 'unknown', 'work', 'help', 'scene', 'figures', 'stage', 'theme', 'nav', 'settings', 'rooms', 'banners', 'retro', 'layout']) {
    mkdirSync(join(root, dir));
  }
  const send = (res, code, data) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  const route = waveUi({ send, waveRoot: root });
  const request = await listen(t, http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (route.match(req, url)) route.handle(req, res);
      else send(res, 404, { error: 'not found' });
    } catch (error) {
      send(res, error.statusCode ?? 500, { error: error.message });
    }
  }));
  return { outside, root, request };
}

test('wave assets enforce the allowlist, path and loopback boundaries', async (t) => {
  const { outside, root, request } = await fixture(t);
  for (const dir of ['work', 'unknown', '_example']) writeFileSync(join(root, dir, 'index.js'), 'export {};');
  const outsideFile = join(outside, 'outside.js');
  writeFileSync(outsideFile, 'outside');
  symlinkSync(outsideFile, join(root, 'work', 'out.js'));
  symlinkSync(outside, join(root, 'icon'));
  const bad = [
    'work/%2e%2e/core/mount.js', 'work/%2Findex.js', 'work%2findex.js',
    'work/.index.js', 'work/index.txt', 'work/some..thing.js', 'work/sub/index.js',
    'work//index.js', 'unknown/index.js', '_example/index.js', 'work/out.js', 'icon/outside.js',
  ];
  for (const path of bad) {
    const miss = await request(`/ui/wave/${path}`);
    assert.equal(miss.status, 404, path);
    assert.match(miss.headers['content-type'], /^application\/json/);
  }
  for (const path of ['/ui/wave/work/index.js', '/ui/wave/boot.js', '/api/wave/manifest']) {
    const refused = await request(path, { method: 'POST' });
    assert.equal(refused.status, 405);
    assert.equal(refused.headers.allow, 'GET');
    assert.equal((await request(path, { headers: { Host: 'foreign.example' } })).status, 403);
    assert.equal((await request(path, { headers: { Origin: 'http://foreign.example' } })).status, 403);
  }
});

test('wave assets serve every allowlisted content type and revalidate ETags', async (t) => {
  const { root, request } = await fixture(t);
  const types = {
    js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png',
    json: 'application/json', woff2: 'font/woff2', webp: 'image/webp',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg',
  };
  for (const [ext, type] of Object.entries(types)) {
    writeFileSync(join(root, 'work', `asset.${ext}`), ext);
    const url = `/ui/wave/work/asset.${ext}`;
    const asset = await request(url);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers['content-type'].split(';')[0], type);
    assert.equal(asset.headers['x-content-type-options'], 'nosniff');
    assert.equal(asset.headers['cache-control'], 'no-cache');
    assert.equal(asset.body, ext);
    assert.equal((await request(url, { headers: { 'if-none-match': `W/${asset.headers.etag}` } })).status, 304);
  }
});

test('audio assets enforce the byte cap at the boundary', async (t) => {
  const { root, request } = await fixture(t);
  const clip = join(root, 'work', 'clip.mp3');
  writeFileSync(clip, Buffer.alloc(200_000));
  const allowed = await request('/ui/wave/work/clip.mp3');
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.length, 200_000);
  writeFileSync(clip, Buffer.alloc(200_001));
  const refused = await request('/ui/wave/work/clip.mp3');
  assert.equal(refused.status, 413);
  assert.match(refused.headers['content-type'], /^application\/json/);
});

test('manifest and boot discover only present lanes and pick up new entry files', async (t) => {
  const { root, request } = await fixture(t);
  for (const dir of ['scene', 'work', 'core', '_example', 'unknown', 'nav', 'settings', 'rooms', 'banners', 'retro', 'layout']) {
    writeFileSync(join(root, dir, 'index.js'), 'export {};');
  }
  writeFileSync(join(root, 'figures', 'index.css'), '');
  writeFileSync(join(root, 'theme', 'index.css'), '');
  const manifest = await request('/api/wave/manifest');
  assert.deepEqual(JSON.parse(manifest.body).mounts, [
    { dir: 'banners', js: '/ui/wave/banners/index.js', css: null },
    { dir: 'figures', js: null, css: '/ui/wave/figures/index.css' },
    { dir: 'help', js: null, css: null },
    { dir: 'layout', js: '/ui/wave/layout/index.js', css: null },
    { dir: 'nav', js: '/ui/wave/nav/index.js', css: null },
    { dir: 'retro', js: '/ui/wave/retro/index.js', css: null },
    { dir: 'rooms', js: '/ui/wave/rooms/index.js', css: null },
    { dir: 'scene', js: '/ui/wave/scene/index.js', css: null },
    { dir: 'settings', js: '/ui/wave/settings/index.js', css: null },
    { dir: 'stage', js: null, css: null },
    { dir: 'theme', js: null, css: '/ui/wave/theme/index.css' },
    { dir: 'work', js: '/ui/wave/work/index.js', css: null },
  ]);
  const boot = await request('/ui/wave/boot.js');
  assert.equal(boot.status, 200);
  assert.match(boot.headers['content-type'], /^text\/javascript/);
  const decode = ({ body }) => import(`data:text/javascript,${encodeURIComponent(body)}`);
  const { default: entries } = await decode(boot);
  assert.deepEqual(entries.map(({ dir }) => dir), ['theme', 'settings', 'scene', 'banners', 'figures', 'layout', 'nav', 'retro', 'rooms', 'work']);
  assert.equal(entries[0].css, '/ui/wave/theme/index.css');
  assert.match(entries[2].load.toString(), /import\("\/ui\/wave\/scene\/index\.js"\)/);
  assert.equal(entries[4].css, '/ui/wave/figures/index.css');
  assert.equal(entries[4].load, null);

  writeFileSync(join(root, 'help', 'index.js'), 'export {};');
  const updated = await request('/ui/wave/boot.js', { headers: { 'if-none-match': boot.headers.etag } });
  assert.equal(updated.status, 200);
  assert.deepEqual((await decode(updated)).default.map(({ dir }) => dir), ['theme', 'settings', 'scene', 'banners', 'figures', 'help', 'layout', 'nav', 'retro', 'rooms', 'work']);
});

test('the real room serves the one mount tag and its complete core import graph', async (t) => {
  const request = await listen(t, createServer({ dataDir: temp(t) }));
  const room = await request('/');
  assert.equal(room.status, 200);
  const tag = '<script src="/ui/wave/core/mount.js" type="module"></script>';
  const source = readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
  assert.ok(source.endsWith(`${tag}\n</body>\n</html>\n`));
  assert.equal(room.body.split(tag).length, 2);
  for (const name of ['boot', 'core/mount', 'core/bus', 'core/mode', 'core/settings', 'core/regions']) {
    assert.equal((await request(`/ui/wave/${name}.js`)).status, 200, name);
  }
  assert.equal((await request('/ui/wave/boot.js', { headers: { Host: 'foreign.example' } })).status, 403);
  assert.equal((await request('/ui/wave/boot.js', { headers: { Origin: 'http://foreign.example' } })).status, 403);
});

function settingsPage(saved, { blocked = false } = {}) {
  const page = new EventTarget();
  const media = Object.assign(new EventTarget(), { matches: false });
  const dataset = {};
  Object.assign(page, {
    document: { documentElement: { dataset } },
    matchMedia: () => media,
    localStorage: {
      getItem() { if (blocked) throw new Error('blocked'); return saved; },
      setItem(key, value) { assert.equal(key, 'agentRoom.settings.v1'); if (blocked) throw new Error('quota'); saved = value; },
    },
  });
  return { page, media, dataset };
}

test('settings validate persisted values and update effective motion live', () => {
  const bus = createBus();
  const { page, media, dataset } = settingsPage('{"sound":true,"music":"true","motion":"bad","tourDismissedAt":-1,"extra":1}');
  const settings = createSettings(bus, page);
  assert.deepEqual(settings.all(), {
    sound: true, music: false, motion: 'system', transitions: true,
    tourDone: false, tourDismissedAt: null, skipEntrance: false,
  });
  assert.throws(() => settings.set('music', 'yes'), TypeError);
  assert.throws(() => settings.set('extra', true), TypeError);
  assert.equal(dataset.motion, 'full');
  media.matches = true;
  media.dispatchEvent(new Event('change'));
  assert.equal(dataset.motion, 'reduced');
  const changes = [];
  const off = settings.subscribe((detail) => changes.push(detail));
  settings.set('motion', 'full');
  settings.set('motion', 'full');
  off();
  settings.set('skipEntrance', true);
  assert.deepEqual(changes, [{ key: 'motion', previous: 'system', value: 'full' }]);
  assert.equal(settings.reducedMotion(), false);
  assert.equal(dataset.motion, 'full');
  assert.equal(createSettings(bus, page).get('skipEntrance'), true);
  page.dispatchEvent(new Event('keydown'));
  assert.equal(settings.userHasInteracted(), false);
});

test('settings fall back from corrupt or blocked local storage', () => {
  for (const { page } of [settingsPage('{'), settingsPage('', { blocked: true })]) {
    const settings = createSettings(createBus(), page);
    assert.equal(settings.get('sound'), false);
    settings.set('sound', true);
    assert.equal(settings.get('sound'), true);
  }
  const { page } = settingsPage('{"sound":false,"music":false}');
  const save = page.localStorage.setItem;
  page.localStorage.setItem = () => { throw new Error('quota'); };
  const settings = createSettings(createBus(), page);
  settings.set('sound', true);
  settings.set('music', true);
  assert.equal(settings.get('sound'), true);
  assert.equal(settings.get('music'), true);
  page.localStorage.setItem = save;
  settings.set('transitions', false);
  assert.equal(createSettings(createBus(), page).get('sound'), true);
  assert.equal(createSettings(createBus(), page).get('music'), true);
});

test('writing a setting from a stale tab preserves other settings', () => {
  const { page: first } = settingsPage(null);
  const { page: second, dataset } = settingsPage(null);
  second.localStorage = first.localStorage;
  const settings = createSettings(createBus(), first);
  const stale = createSettings(createBus(), second);
  settings.set('tourDone', true);
  stale.set('sound', true);
  assert.equal(stale.get('tourDone'), true);
  assert.equal(stale.get('sound'), true);

  const incoming = [];
  stale.subscribe((detail) => incoming.push(detail));
  settings.set('motion', 'reduced');
  const storage = Object.assign(new Event('storage'), {
    key: 'agentRoom.settings.v1', storageArea: second.localStorage,
  });
  second.dispatchEvent(storage);
  assert.equal(stale.get('sound'), true);
  assert.equal(dataset.motion, 'reduced');
  assert.deepEqual(incoming, [{ key: 'motion', previous: 'system', value: 'reduced' }]);
});

test('mode tracks active views and preserves Steer on window blur', async () => {
  let entrance = true;
  let areas = [];
  let observe;
  const bus = createBus();
  const changes = [];
  const events = new Map();
  bus.on('mode:change', (detail) => changes.push(detail));
  const doc = {
    documentElement: { classList: { contains: () => entrance }, dataset: {} },
    body: {},
    defaultView: { MutationObserver: class {
      constructor(fn) { observe = fn; }
      observe() {}
    } },
    querySelectorAll: () => areas,
    addEventListener(type, fn) { events.set(type, fn); },
  };
  const mode = createMode(bus, doc);
  assert.equal(doc.documentElement.dataset.roomMode, 'place');
  areas = [{ closest: () => null }];
  observe();
  assert.equal(mode.getMode(), 'place');
  entrance = false;
  observe();
  assert.equal(doc.documentElement.dataset.roomMode, 'work');
  mode.setMode('place', { reason: 'crossing' });
  observe();
  assert.equal(doc.documentElement.dataset.roomMode, 'place');
  assert.deepEqual(changes, [
    { from: 'place', to: 'work', reason: 'view' },
    { from: 'work', to: 'place', reason: 'crossing' },
  ]);

  areas = [];
  const steer = { closest: () => null };
  doc.activeElement = { closest: () => steer };
  events.get('focusin')({ target: doc.activeElement });
  assert.equal(mode.getMode(), 'work');
  const count = changes.length;
  events.get('focusout')({ relatedTarget: null });
  await new Promise((done) => setTimeout(done));
  assert.equal(changes.length, count);
  assert.equal(mode.getMode(), 'work');

  doc.activeElement = null;
  events.get('focusout')({ relatedTarget: null });
  await new Promise((done) => setTimeout(done));
  assert.equal(mode.getMode(), 'place');
});
