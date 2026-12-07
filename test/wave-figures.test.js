import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Tab } from '../scripts/shots.mjs';
import { parseYaml } from '../src/agents/yaml.js';
import { createServer, HOST } from '../src/server.js';
import { createBus } from '../src/ui/wave/core/bus.js';

const KIT = new URL('../src/ui/wave/figures/', import.meta.url);
const NS = 'http://www.w3.org/2000/svg';

// Just enough DOM for the kit: it only uses createElementNS, setAttribute, append and textContent.
class El {
  constructor(namespaceURI, tagName) {
    this.namespaceURI = namespaceURI;
    this.tagName = tagName;
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this.text = '';
  }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  hasAttribute(k) { return this.attributes.has(k); }
  append(...nodes) { for (const n of nodes) { n.parentNode = this; this.children.push(n); } }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this.children = []; this.text = String(v); }
  set innerHTML(_) { throw new Error('innerHTML used'); }
}
function walk(node, fn) { fn(node); for (const c of node.children) walk(c, fn); }
function fakeDocument() {
  const documentElement = new El(null, 'html');
  const head = new El(null, 'head');
  const body = new El(null, 'body');
  documentElement.append(head, body);
  return {
    documentElement, head, body,
    createElementNS: (ns, tag) => new El(ns, tag),
    getElementById(id) {
      let hit = null;
      walk(documentElement, (n) => { if (!hit && n.getAttribute('id') === id) hit = n; });
      return hit;
    },
  };
}
function all(node, pred) { const out = []; walk(node, (n) => { if (pred(n)) out.push(n); }); return out; }

globalThis.document = fakeDocument();
const kit = await import('../src/ui/wave/figures/index.js');
const { figure, portrait, seats, SEAT_IDS, POSE_NAMES, PORTRAIT_SIZES, ensureSprite } = kit;

function spriteIndex(doc) {
  const sprite = doc.getElementById('wf-sprite');
  const ids = new Map();
  walk(sprite, (n) => { const id = n.getAttribute('id'); if (id) { assert.ok(!ids.has(id), `duplicate sprite id ${id}`); ids.set(id, n); } });
  return ids;
}

// Every <use href> lands on a drawable part and every url(#id) on a paint server or clip.
function assertRefsResolve(svg, ids) {
  walk(svg, (n) => {
    if (n.tagName === 'use') {
      const target = ids.get(n.getAttribute('href').slice(1));
      assert.ok(target, `missing part ${n.getAttribute('href')}`);
      assert.equal(target.tagName, 'g');
    }
    for (const [key, value] of n.attributes) {
      for (const [, id] of value.matchAll(/url\(#([^)]+)\)/g)) {
        const target = ids.get(id);
        assert.ok(target, `missing ${id} in ${key}`);
        const want = key === 'clip-path' ? ['clipPath'] : key === 'mask' ? ['mask'] : ['linearGradient', 'radialGradient'];
        assert.ok(want.includes(target.tagName), `${key} -> ${id} is a ${target.tagName}`);
      }
    }
  });
}

test('every seat renders in every pose and every portrait size, with references that resolve', () => {
  const doc = fakeDocument();
  ensureSprite(doc);
  const ids = spriteIndex(doc);
  // The sprite's own parts point at its gradients and clip too.
  assertRefsResolve(doc.getElementById('wf-sprite'), ids);
  assert.equal(SEAT_IDS.length, 7);
  assert.deepEqual(POSE_NAMES, ['standing', 'working-at-desk', 'walking', 'leaning-in', 'seated-circle', 'pointing', 'dozing']);
  for (const id of [...SEAT_IDS, 'field-agent']) {
    for (const pose of POSE_NAMES) {
      const svg = figure(id, { pose, size: 220, document: doc });
      assert.equal(svg.namespaceURI, NS);
      assert.equal(svg.getAttribute('viewBox'), '0 0 120 240');
      assert.equal(svg.getAttribute('height'), '220');
      assert.equal(svg.getAttribute('width'), '110');
      assert.equal(svg.getAttribute('data-pose'), pose);
      assert.equal(svg.getAttribute('data-seat'), id);
      const parts = all(svg, (n) => n.tagName === 'use').map((n) => n.getAttribute('href'));
      assert.ok(parts.includes('#wf-torso') && parts.includes('#wf-head'), `${id} ${pose} has a body`);
      assert.equal(parts.includes('#wf-shut'), pose === 'dozing', `${id} ${pose} eyes`);
      assertRefsResolve(svg, ids);
    }
    for (const size of PORTRAIT_SIZES) {
      const svg = portrait(id, { size, document: doc });
      assert.equal(svg.getAttribute('width'), String(size));
      assert.equal(svg.getAttribute('height'), String(size));
      assert.equal(svg.getAttribute('data-detail'), size <= 20 ? 'small' : 'full');
      const ring = all(svg, (n) => n.getAttribute('class') === 'wf-ring')[0];
      const w = Number(ring.getAttribute('stroke-width'));
      assert.ok((w * size) / 48 >= 1.49, `${id} ${size}px ring is at least 1.5 px`);
      assert.ok(Number(ring.getAttribute('r')) + w / 2 <= 24, `${id} ${size}px ring stays inside the box`);
      const key = all(svg, (n) => n.getAttribute('class') === 'wf-keyline')[0];
      const k = Number(key.getAttribute('stroke-width'));
      assert.ok((k * size) / 48 >= 0.99 && Number(key.getAttribute('r')) + k / 2 <= 24.001, `${id} ${size}px keyline`);
      assert.ok(Number(ring.getAttribute('r')) + w / 2 <= Number(key.getAttribute('r')) - k / 2 + 0.001, `${id} ${size}px ring sits inside the keyline`);
      assertRefsResolve(svg, ids);
    }
  }
});

test('the sprite goes in once, and fifty renders add no ids', () => {
  const doc = fakeDocument();
  for (let i = 0; i < 50; i++) {
    const seat = SEAT_IDS[i % SEAT_IDS.length];
    doc.body.append(figure(seat, { pose: POSE_NAMES[i % POSE_NAMES.length], document: doc }));
    doc.body.append(portrait(seat, { size: PORTRAIT_SIZES[i % PORTRAIT_SIZES.length], document: doc }));
  }
  const sprites = all(doc.documentElement, (n) => n.getAttribute('id') === 'wf-sprite');
  assert.equal(sprites.length, 1);
  assert.equal(sprites[0].parentNode, doc.body);
  assert.notEqual(sprites[0].getAttribute('style').includes('display:none'), true);
  const ids = all(doc.documentElement, (n) => n.hasAttribute('id')).map((n) => n.getAttribute('id'));
  assert.equal(new Set(ids).size, ids.length, 'no duplicate ids');
  assert.ok(ids.every((id) => id.startsWith('wf-')), 'every id is wf- prefixed');
  assert.equal(ids.length, spriteIndex(doc).size, 'only the sprite carries ids');
});

test('an unknown seat gets a neutral figure with its initials, never broken art', () => {
  const doc = fakeDocument();
  for (const [id, initials] of [['field-agent', 'FA'], ['zed', 'ZE'], ['__proto__', 'PR'], ['constructor', 'CO'], ['', '?'], [undefined, '?']]) {
    const fig = figure(id, { pose: 'not-a-pose', document: doc });
    assert.equal(fig.getAttribute('data-pose'), 'standing');
    assert.match(fig.getAttribute('style'), /--wf-seat:#8a8f99/);
    assert.equal(all(fig, (n) => n.tagName === 'text')[0].textContent, initials);
    assert.equal(all(fig, (n) => n.getAttribute('class')?.startsWith('wf-prop')).length, 0);
    assert.equal(all(portrait(id, { document: doc }), (n) => n.tagName === 'text')[0].textContent, initials);
  }
  // A registry seat can bring its own colour and initials; anything that is not a hex colour is dropped.
  const own = portrait('night-owl', { seat: { color: '#123abc', initials: 'n<o>w' }, label: true, document: doc });
  assert.match(own.getAttribute('style'), /--wf-seat:#123abc/);
  assert.equal(all(own, (n) => n.tagName === 'text')[0].textContent, 'NO');
  const bad = figure('night-owl', { seat: { color: 'red;background:url(x)' }, document: doc });
  assert.match(bad.getAttribute('style'), /--wf-seat:#8a8f99;/);
});

test('labels: hidden by default, named on request', () => {
  const doc = fakeDocument();
  const quiet = portrait('claude', { document: doc });
  assert.equal(quiet.getAttribute('aria-hidden'), 'true');
  assert.equal(quiet.getAttribute('role'), null);
  assert.equal(quiet.getAttribute('focusable'), 'false');
  const named = figure('gpt', { label: true, document: doc });
  assert.equal(named.getAttribute('role'), 'img');
  assert.equal(named.getAttribute('aria-label'), 'ChatGPT Dot');
  assert.equal(named.getAttribute('aria-hidden'), null);
  assert.equal(portrait('grok', { label: 'TOP DAWG, online', document: doc }).getAttribute('aria-label'), 'TOP DAWG, online');
  assert.equal(portrait('grok', { label: '  ', document: doc }).getAttribute('aria-hidden'), 'true');
});

test('seat names, initials and colours match config/agents.yaml', () => {
  const registry = parseYaml(readFileSync(new URL('../config/agents.yaml', import.meta.url), 'utf8'));
  assert.deepEqual(seats.map((x) => x.id), registry.map((a) => a.id).filter((id) => SEAT_IDS.includes(id)), 'registry order');
  for (const seat of seats) {
    const entry = registry.find((a) => a.id === seat.id);
    assert.ok(entry, `${seat.id} is in the registry`);
    assert.equal(seat.color.toLowerCase(), entry.color.toLowerCase());
    assert.equal(seat.name, entry.name);
    assert.equal(seat.initials, entry.initials);
  }
});

test('portrait rings hold 3:1 on every ground, for registry colours too', () => {
  const { ringColor, contrast, RING_GROUNDS } = kit;
  const doc = fakeDocument();
  const css = readFileSync(new URL('index.css', KIT), 'utf8');
  assert.match(css, /:root\[data-house="morning"\] \.wf-portrait \.wf-ring \{ stroke: var\(--wf-ring-morning\); \}/);
  // The seven seats keep their own colour outside the morning.
  for (const seat of seats) assert.equal(ringColor(seat.color), seat.color);
  const custom = ['#000000', '#0b0c0f', '#24170f', '#3a2618', '#485170', '#6e8eae', '#1a2240', '#ff0000', '#ffffff'];
  for (const color of [...seats.map((x) => x.color), ...custom]) {
    const svg = portrait('guest-seat', { seat: { color }, document: doc });
    const room = all(svg, (n) => n.getAttribute('class') === 'wf-ring')[0].getAttribute('stroke');
    const morning = /--wf-ring-morning:(#[0-9a-f]{6})/.exec(svg.getAttribute('style'))[1];
    for (const bg of RING_GROUNDS.room) assert.ok(contrast(room, bg) >= 3, `${color} ring ${room} on ${bg}: ${contrast(room, bg).toFixed(2)}:1`);
    for (const bg of RING_GROUNDS.morning) assert.ok(contrast(morning, bg) >= 3, `${color} morning ring ${morning} on ${bg}: ${contrast(morning, bg).toFixed(2)}:1`);
    // The dark keyline outside the ring: the ring holds 3:1 against it in every hour, so the edge reads
    // on composited grounds (lit panels, hover rows) the list above cannot enumerate.
    const keyline = all(svg, (n) => n.getAttribute('class') === 'wf-keyline')[0];
    assert.equal(keyline.getAttribute('stroke'), kit.KEYLINE);
    for (const ring of [room, morning]) assert.ok(contrast(ring, kit.KEYLINE) >= 3, `${color} ring ${ring} on its keyline`);
  }
  // The grounds are the room's own: afternoon and morning panels in app.css.
  const app = readFileSync(new URL('../src/ui/app.css', import.meta.url), 'utf8');
  for (const bg of ['#3a2c1c', '#4a3824', '#3a4156', '#414964', '#485170']) assert.ok(app.includes(bg), bg);
  assert.equal(contrast('#000000', '#ffffff').toFixed(0), '21');
});

const sources = () => readdirSync(KIT).filter((f) => /\.(js|css)$/.test(f)).map((f) => [f, readFileSync(join(KIT.pathname, f), 'utf8')]);

test('the kit never parses markup', () => {
  for (const [file, text] of sources()) {
    assert.doesNotMatch(text, /innerHTML|outerHTML|insertAdjacentHTML|DOMParser|createContextualFragment|document\.write/, file);
  }
});

test('ChatGPT Dot carries no OpenAI mark', () => {
  for (const [file, text] of [...sources(), ['figures-sheet.mjs', readFileSync(new URL('../scripts/figures-sheet.mjs', import.meta.url), 'utf8')]]) {
    assert.doesNotMatch(text, /open\s*ai|blossom|rosette/i, file);
  }
  const svg = figure('gpt', { document: fakeDocument() });
  assert.equal(all(svg, (n) => n.tagName === 'image' || n.tagName === 'text').length, 0, 'no logo image or lettering on Dot');
});

test('reduced motion, work mode and still figures stop every animation', () => {
  const css = readFileSync(new URL('index.css', KIT), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const kill = /([^{}]+)\{\s*animation:\s*none\s*!important;\s*\}/g;
  const killers = [...css.matchAll(kill)].map((m) => m[1]);
  const joined = killers.join(' ');
  assert.match(joined, /:root\[data-motion="reduced"\] :is\(\.wf-fig, \.wf-fig \*\)/);
  assert.match(joined, /:root\[data-room-mode="work"\] :is\(\.wf-fig, \.wf-fig \*\)/);
  assert.match(joined, /\.wf-fig\.wf-still, \.wf-fig\.wf-still \*/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*:root:not\(\[data-motion\]\) :is\(\.wf-fig, \.wf-fig \*\) \{ animation: none !important; \}/);
  // Every animated rule targets something inside a figure, so the `.wf-fig *` kills cover it.
  const animated = [...css.matchAll(/([^{}]+)\{[^{}]*animation:\s*wf-[^{}]*\}/g)];
  assert.ok(animated.length >= 11, `expected the idle and presence animations, found ${animated.length}`);
  for (const m of animated) {
    assert.match(m[0], /--wf-dur:\s*[0-9.]+s;/, 'each animation names its --wf-dur so Full can restore it');
    for (const sel of m[1].split(/,(?![^(]*\))/)) assert.match(sel.trim(), /^\.wf-fig\b/, `animated selector ${sel.trim()} is a figure or inside one`);
  }
  // Animated groups carry no transform attribute for a CSS transform to clobber.
  const doc = fakeDocument();
  for (const id of SEAT_IDS) for (const pose of POSE_NAMES) {
    for (const n of all(figure(id, { pose, document: doc }), (x) => /\bwf-(sway|blink|bob|zz|move)\b/.test(x.getAttribute('class') ?? ''))) {
      assert.equal(n.getAttribute('transform'), null, `${id} ${pose} ${n.getAttribute('class')}`);
    }
  }
});

test('mount puts the sprite in and announces the kit on the bus', async () => {
  globalThis.document = fakeDocument();
  const bus = createBus();
  let ready;
  bus.on('figures:ready', (detail) => { ready = detail; });
  const ctx = Object.freeze({ bus, mode: {}, settings: {}, regions: {} });
  kit.default(ctx);
  assert.equal(typeof ready.figure, 'function');
  assert.equal(typeof ready.portrait, 'function');
  assert.equal(ready.seats.length, 7);
  assert.ok(globalThis.document.getElementById('wf-sprite'));
  kit.default(ctx);
  assert.equal(all(globalThis.document.documentElement, (n) => n.getAttribute('id') === 'wf-sprite').length, 1);
});

test('presence signatures: every seat has one, active is a data flag, Dot sits small and low', () => {
  const doc = fakeDocument();
  assert.deepEqual(Object.keys(kit.PRESENCE).sort(), [...SEAT_IDS].sort());
  for (const seat of seats) assert.equal(kit.PRESENCE[seat.id].color, seat.color);
  assert.deepEqual(Object.fromEntries(Object.entries(kit.PRESENCE).map(([id, p]) => [id, p.motion])),
    { claude: null, grok: null, architect: 'lamp', scout: 'chameleon', steward: 'still', eggbot: 'pulse', gpt: 'hover' });
  assert.equal(kit.presenceOf('__proto__'), null);
  const fig = figure('eggbot', { active: true, document: doc });
  assert.equal(fig.getAttribute('data-active'), 'true');
  assert.equal(figure('eggbot', { document: doc }).getAttribute('data-active'), null);
  const pose = (svg) => all(svg, (n) => n.getAttribute('class') === 'wf-pose')[0].getAttribute('transform');
  assert.match(pose(figure('gpt', { document: doc })), /scale\(0\.88\)/);
  assert.match(pose(figure('grok', { document: doc })), /scale\(1\.08\)/);
  assert.equal(pose(figure('claude', { document: doc })), null);
  const css = readFileSync(new URL('index.css', KIT), 'utf8');
  for (const id of SEAT_IDS) assert.match(css, new RegExp(`\\.wf-fig\\[data-seat="${id}"\\] \\{ --wf-glow: ${kit.PRESENCE[id].accent}; \\}`));
});

test('presence motion is opacity and transform only, and an active Floor Steward is completely still', () => {
  const css = readFileSync(new URL('index.css', KIT), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /@property/);
  const frames = [...css.matchAll(/@keyframes (wf-[a-z-]+) \{([^\n]*)\}\n/g)];
  assert.ok(frames.length >= 9, `found ${frames.length} keyframes`);
  for (const [, name, body] of frames) {
    for (const [, prop] of body.matchAll(/([a-z-]+)\s*:/g)) assert.ok(['opacity', 'transform'].includes(prop), `${name} animates ${prop}`);
  }
  assert.match(css, /\.wf-fig\[data-active\]\[data-seat="steward"\],\s*\.wf-fig\[data-active\]\[data-seat="steward"\] \* \{ animation: none !important; \}/);
  const doc = fakeDocument();
  const glows = (id) => all(figure(id, { active: true, document: doc }), (n) => /\bwf-glow\b/.test(n.getAttribute('class') ?? ''));
  assert.equal(glows('scout').length, 3, 'Moira cross-fades three glow layers');
  for (const id of SEAT_IDS.filter((x) => x !== 'scout')) assert.equal(glows(id).length, 1, id);
  for (const n of glows('scout')) assert.equal(n.getAttribute('mask'), 'url(#wf-glow-mask)');
});

test('a lane that mounts after figures gets the API from figures.js through the real boot path', async (t) => {
  const { createServer } = await import('../src/server.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const http = await import('node:http');
  const dataDir = mkdtempSync(join(tmpdir(), 'wave-figures-'));
  const server = createServer({ dataDir });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const get = (path) => new Promise((done, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => done({ status: res.statusCode, type: res.headers['content-type'], body }));
    }).on('error', reject);
  });
  const manifest = JSON.parse((await get('/api/wave/manifest')).body);
  assert.deepEqual(manifest.mounts.find((m) => m.dir === 'figures'), { dir: 'figures', js: '/ui/wave/figures/index.js', css: '/ui/wave/figures/index.css' });
  assert.match((await get('/ui/wave/boot.js')).body, /\/ui\/wave\/figures\/index\.js/);
  // Walk the module graph as the browser would and confirm every file is served as JavaScript.
  const seen = new Set();
  const visit = async (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const res = await get(`/ui/wave/figures/${file}`);
    assert.equal(res.status, 200, file);
    assert.match(res.type, /javascript/, file);
    for (const [, dep] of res.body.matchAll(/from '\.\/([a-z0-9.-]+\.js)'/g)) await visit(dep);
  };
  await visit('index.js');
  await visit('figures.js');
  assert.deepEqual([...seen].sort(), ['defs.js', 'figures.js', 'index.js', 'poses.js', 'presence.js']);
  // Figures mounts first; a later lane imports figures.js and gets the same live module and one sprite.
  globalThis.document = fakeDocument();
  kit.default(Object.freeze({ bus: createBus(), mode: {}, settings: {}, regions: {} }));
  const late = await import('../src/ui/wave/figures/figures.js');
  assert.equal(late.figure, kit.figure);
  assert.equal(late.portrait, kit.portrait);
  assert.equal(late.seats, kit.seats);
  globalThis.document.body.append(late.figure('architect'), late.portrait('scout', { size: 16 }));
  assert.equal(all(globalThis.document.documentElement, (n) => n.getAttribute('id') === 'wf-sprite').length, 1);
});

const rgb = (hex) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;

// Real-browser regressions for every bug fixed in this lane, in the served room, with the OS asking
// for reduced motion so the room's own blanket rule (cockpit-a11y.css) is in play.
test('headless Chrome: boot mounts figures, a later lane draws from figures.js, and every fixed bug stays fixed', {
  skip: process.env.CHROME ? false : 'Set CHROME to a headless Chrome binary',
  timeout: 30_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wave-figures-chrome-'));
  const server = createServer({ dataDir: dir, boardClient: { async getJson() { throw new Error('Board unavailable in figures test'); } } });
  const profile = join(dir, 'chrome');
  // The keychain flags keep headless Chrome from prompting for the macOS keychain.
  const browser = spawn(process.env.CHROME, [
    '--headless', '--no-sandbox', '--disable-background-networking', '--use-mock-keychain', '--password-store=basic',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  const errors = [];
  try {
    await new Promise((done) => server.listen(0, HOST, done));
    const portFile = join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !existsSync(portFile); i += 1) await delay(50);
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl, 8_000);
    await tab.open();
    tab.ws.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.text);
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
    });
    await tab.send('Runtime.enable');
    await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await tab.send('Page.navigate', { url: `http://${HOST}:${server.address().port}/` });
    const { result, exceptionDetails } = await tab.send('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        // Only the figures mount, started by /ui/wave/boot.js, can put the sprite in before this code imports anything.
        for (let i = 0; i < 200 && !document.getElementById('wf-sprite'); i += 1) await new Promise((r) => setTimeout(r, 50));
        const mountedByBoot = !!document.getElementById('wf-sprite');
        // Boot appends the stylesheet links before the lanes load; wait for ours before reading styles.
        const css = () => [...document.styleSheets].some((s) => (s.href || '').endsWith('/ui/wave/figures/index.css'));
        for (let i = 0; i < 200 && !css(); i += 1) await new Promise((r) => setTimeout(r, 50));
        const loaded = performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname);
        const wave = window.__agentRoomWave;
        const root = document.documentElement;
        // A lane that mounts later imports the canonical module.
        const lane = await import('/ui/wave/figures/figures.js');
        const put = (node) => { document.body.append(node); return node; };
        const anim = (node) => { const s = getComputedStyle(node); return s.animationName + ' ' + s.animationIterationCount; };

        const fig = put(lane.figure('architect', { pose: 'seated-circle', size: 160 }));
        const icon = put(lane.portrait('scout', { size: 16 }));
        // The torso is a <use> into the sprite: its box is empty unless the sprite part renders.
        const box = fig.querySelector('use[href="#wf-torso"]').getBBox();
        const shirt = getComputedStyle(fig.querySelector('use[href="#wf-torso"]')).getPropertyValue('--wf-seat').trim();

        // The room picks the house hour from the Pacific clock; pin each hour to read both ring colours.
        const hour = root.dataset.house;
        // cockpit-a11y.css turns every change into a 0.01 ms transition under reduced motion; let it settle.
        const ringAt = async (svg, house) => { root.dataset.house = house; await new Promise((r) => setTimeout(r, 60)); return getComputedStyle(svg.querySelector('.wf-ring')).stroke; };
        const ring = { afternoon: await ringAt(icon, 'afternoon'), morning: await ringAt(icon, 'morning') };
        const custom = put(lane.portrait('guest-seat', { size: 16, seat: { color: '#0b0c0f' } }));
        const customRing = { afternoon: await ringAt(custom, 'afternoon'), morning: await ringAt(custom, 'morning') };
        const keyline = getComputedStyle(custom.querySelector('.wf-keyline')).stroke;
        if (hour) root.dataset.house = hour; else delete root.dataset.house;

        // Motion: an explicit Full beats the room's OS reduced-motion rule; Reduced, Work and Still stop it.
        wave.mode.setMode('place', { reason: 'figures test' });
        wave.settings.set('motion', 'full');
        const motion = { full: anim(fig.querySelector('.wf-sway')) };
        const karen = put(lane.figure('steward', { pose: 'dozing', active: true }));
        motion.karenActive = [karen, ...karen.querySelectorAll('*')].map(anim).filter((a) => !a.startsWith('none')).length;
        motion.moira = anim(put(lane.figure('scout', { active: true })).querySelector('.wf-glow-b'));
        motion.still = anim(put(lane.figure('gpt', { still: true })).querySelector('.wf-sway'));
        wave.mode.setMode('work', { reason: 'figures test' });
        motion.work = anim(fig.querySelector('.wf-sway'));
        wave.mode.setMode('place', { reason: 'figures test' });
        wave.settings.set('motion', 'reduced');
        motion.reduced = anim(fig.querySelector('.wf-sway'));
        wave.settings.set('motion', 'system');
        motion.systemWithOsReduce = anim(fig.querySelector('.wf-sway'));

        // The invisible glow never takes the pointer: a point inside the glow but outside the body hits what is under it.
        const glow = fig.querySelector('.wf-glow-a');
        const r = glow.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width * 0.08, r.top + r.height * 0.5);
        const glowHit = !!hit?.closest?.('.wf-glow');

        const out = {
          mountedByBoot, sprites: document.querySelectorAll('#wf-sprite').length,
          bootLoaded: loaded.includes('/ui/wave/boot.js'), indexLoaded: loaded.includes('/ui/wave/figures/index.js'),
          cssLoaded: [...document.styleSheets].some((s) => (s.href || '').endsWith('/ui/wave/figures/index.css')),
          drawn: box.width > 40 && box.height > 50, shirt, ring, customRing, keyline, motion,
          glowPointer: getComputedStyle(glow).pointerEvents, glowHit,
          global: 'figures' in wave,
        };
        document.querySelectorAll('.wf-fig, .wf-portrait').forEach((n) => n.remove());
        return out;
      })()`,
    });
    assert.equal(exceptionDetails, undefined, exceptionDetails?.exception?.description);
    const { ringColor, RING_GROUNDS } = kit;
    assert.deepEqual(result.value, {
      mountedByBoot: true, sprites: 1, bootLoaded: true, indexLoaded: true, cssLoaded: true, drawn: true, shirt: '#6e8eae',
      ring: { afternoon: rgb(ringColor('#e06ca0')), morning: rgb(ringColor('#e06ca0', RING_GROUNDS.morning)) },
      customRing: { afternoon: rgb(ringColor('#0b0c0f')), morning: rgb(ringColor('#0b0c0f', RING_GROUNDS.morning)) },
      keyline: rgb('#0b0c0f'),
      motion: {
        full: 'wf-sway infinite', karenActive: 0, moira: 'wf-shift infinite', still: 'none 1',
        work: 'none 1', reduced: 'none 1', systemWithOsReduce: 'none 1',
      },
      glowPointer: 'none', glowHit: false, global: false,
    });
    assert.deepEqual(errors, [], 'no console errors or uncaught exceptions');
  } finally {
    tab?.ws.close();
    // Bounded shutdown, as in scripts/shots.mjs: SIGTERM, then SIGKILL if Chrome hangs.
    if (browser.exitCode === null && browser.signalCode === null) {
      browser.kill();
      const gone = await Promise.race([stopped.then(() => true), delay(2000).then(() => false)]);
      if (!gone) { browser.kill('SIGKILL'); await Promise.race([stopped, delay(1000)]); }
    }
    server.closeAllConnections?.();
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review delta (#254): a white registry seat's initials sat on a white-tinted plate at 4.04:1.
test('unknown-seat initials sit on the plain plate and hold 4.5:1 for any seat colour', () => {
  const doc = fakeDocument();
  ensureSprite(doc);
  const plate = all(doc.getElementById('wf-sprite'), (n) => n.getAttribute('id') === 'wf-plate')[0];
  const stops = plate.children.map((s) => s.getAttribute('stop-color'));
  assert.ok(stops.length >= 2);
  for (const color of ['#ffffff', '#f4f1ea', '#0b0c0f', '#ff0000', undefined]) {
    for (const size of PORTRAIT_SIZES) {
      const svg = portrait('guest-seat', { size, seat: { color, initials: 'WW' }, document: doc });
      const washes = all(svg, (n) => (n.getAttribute('style') ?? '').includes('fill:var(--wf-seat'));
      assert.equal(washes.length, 0, `${color} ${size}px: no seat-colour wash under the initials`);
      const text = all(svg, (n) => n.tagName === 'text')[0];
      assert.equal(text.textContent, 'WW');
      for (const stop of stops) {
        const ratio = kit.contrast(text.getAttribute('fill'), stop);
        assert.ok(ratio >= 4.5, `${color} ${size}px initials on plate stop ${stop}: ${ratio.toFixed(2)}:1`);
      }
    }
  }
  // Illustrated seats keep the wash that outlines dark hair.
  assert.equal(all(portrait('claude', { document: doc }), (n) => (n.getAttribute('style') ?? '').includes('fill:var(--wf-seat')).length, 1);
});

// The same, on painted pixels in headless Chrome: a bare same-origin page with only the kit's module and CSS.
test('headless Chrome: white registry-seat initials paint at 4.5:1 or better at every portrait size', {
  skip: process.env.CHROME ? false : 'Set CHROME to a headless Chrome binary',
  timeout: 30_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wave-figures-paint-'));
  const server = createServer({ dataDir: dir, boardClient: { async getJson() { throw new Error('Board unavailable in figures test'); } } });
  const profile = join(dir, 'chrome');
  const browser = spawn(process.env.CHROME, [
    '--headless', '--no-sandbox', '--disable-background-networking', '--use-mock-keychain', '--password-store=basic',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const stopped = new Promise((resolve) => { browser.once('exit', resolve); browser.once('error', resolve); });
  let tab;
  try {
    await new Promise((done) => server.listen(0, HOST, done));
    const portFile = join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !existsSync(portFile); i += 1) await delay(50);
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const targets = await fetch(`http://${HOST}:${port}/json/list`).then((r) => r.json());
    tab = new Tab(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl, 8_000);
    await tab.open();
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 600, height: 300, deviceScaleFactor: 2, mobile: false });
    await tab.send('Page.navigate', { url: `http://${HOST}:${server.address().port}/api/wave/manifest` });
    for (let i = 0; i < 100 && (await tab.eval('document.readyState')) !== 'complete'; i += 1) await delay(50);
    // The room's own page hides injected content behind its opening scene, so lay out a bare page.
    const count = await tab.eval(`(async () => {
      const d = document;
      d.documentElement.replaceChildren(d.createElement('head'), d.createElement('body'));
      d.body.style.cssText = 'margin:0;background:#0b0c0f';
      const link = d.createElement('link');
      link.rel = 'stylesheet';
      link.href = '/ui/wave/figures/index.css';
      d.head.append(link);
      await new Promise((r) => { link.onload = r; link.onerror = r; });
      const m = await import('/ui/wave/figures/figures.js');
      const row = d.createElement('div');
      row.style.cssText = 'display:flex;gap:16px;align-items:center;padding:16px';
      for (const size of m.PORTRAIT_SIZES) {
        const p = m.portrait('guest-seat', { size, seat: { color: '#ffffff', initials: 'WW' } });
        p.dataset.size = size;
        row.append(p);
      }
      d.body.append(row);
      await d.fonts.ready;
      return d.querySelectorAll('[data-size]').length;
    })()`);
    assert.equal(count, 5);
    const { data: png } = await tab.send('Page.captureScreenshot', { format: 'png' });
    const ratios = await tab.eval(`(async () => {
      const img = new Image();
      img.src = 'data:image/png;base64,${png}';
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const k = img.width / innerWidth;
      const px = (x, y) => [...g.getImageData(Math.floor(x * k), Math.floor(y * k), 1, 1).data].slice(0, 3);
      const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      const lum = ([r, gg, b]) => 0.2126 * lin(r) + 0.7152 * lin(gg) + 0.0722 * lin(b);
      const out = {};
      for (const el of document.querySelectorAll('[data-size]')) {
        const r = el.getBoundingClientRect();
        let text = [0, 0, 0];
        for (let x = r.left + r.width * 0.25; x < r.left + r.width * 0.75; x += 0.5) {
          for (let y = r.top + r.height * 0.38; y < r.top + r.height * 0.62; y += 0.5) {
            const p = px(x, y);
            if (lum(p) > lum(text)) text = p;
          }
        }
        // The lightest plate pixel around the text is the worst case for light initials.
        const plate = [[0.5, 0.26], [0.5, 0.74], [0.22, 0.5], [0.78, 0.5], [0.3, 0.3]]
          .map(([fx, fy]) => px(r.left + r.width * fx, r.top + r.height * fy))
          .reduce((a, b) => (lum(b) > lum(a) ? b : a));
        out[el.dataset.size] = +((lum(text) + 0.05) / (lum(plate) + 0.05)).toFixed(2);
      }
      return out;
    })()`);
    for (const size of PORTRAIT_SIZES) assert.ok(ratios[size] >= 4.5, `${size}px white-seat initials paint at ${ratios[size]}:1`);
  } finally {
    tab?.ws.close();
    if (browser.exitCode === null && browser.signalCode === null) {
      browser.kill();
      const gone = await Promise.race([stopped.then(() => true), delay(2000).then(() => false)]);
      if (!gone) { browser.kill('SIGKILL'); await Promise.race([stopped, delay(1000)]); }
    }
    server.closeAllConnections?.();
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
});
