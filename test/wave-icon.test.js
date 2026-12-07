import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_OPTION, ICNS_TYPES, OPTIONS, SOURCE_STAMP, WAVE_FILES,
  check, decodeArgb, decodePng, encodeArgb, icnsFromPngDir, packIcns, parseIcns, pngFiles, pngSize, sha256,
} from '../scripts/build-icons.mjs';
import { createServer, HOST } from '../src/server.js';
import mount, { FAVICON, TOUCH_ICON } from '../src/ui/wave/icon/index.js';

const ICONS = new URL('../assets/icons/', import.meta.url);
const at = (rel) => new URL(rel, ICONS);
const alphaAt = ({ width, rgba }, x, y) => rgba[(y * width + x) * 4 + 3];

test('every option and the default ship every PNG size at its stated dimensions', () => {
  for (const option of [...OPTIONS, 'default']) {
    for (const [file, size] of pngFiles()) {
      const dims = pngSize(fs.readFileSync(at(`${option}/png/${file}`)));
      assert.deepEqual(dims, { width: size, height: size }, `${option}/png/${file}`);
    }
    for (const [file, size] of WAVE_FILES) {
      if (option === 'default') continue;
      assert.deepEqual(pngSize(fs.readFileSync(at(`${option}/web/${file}`))), { width: size, height: size }, `${option}/web/${file}`);
    }
  }
});

test('each .icns has a valid header, exact length, a TOC, and the expected chunks', () => {
  for (const option of [...OPTIONS, 'default']) {
    const buf = fs.readFileSync(at(`${option}/icon.icns`));
    assert.equal(buf.toString('latin1', 0, 4), 'icns', option);
    assert.equal(buf.readUInt32BE(4), buf.length, `${option}: header length is the file size`);
    const chunks = parseIcns(buf);
    assert.equal(chunks[0].type, 'TOC ', `${option}: TOC first`);
    const rest = chunks.slice(1);
    // Written out, not read from the packer: the slots macOS looks up, smallest first.
    assert.deepEqual(rest.map((c) => c.type), ['ic04', 'ic05', 'ic11', 'ic12', 'ic07', 'ic13', 'ic08', 'ic14', 'ic09', 'ic10'], option);
    assert.equal(chunks[0].data.length, rest.length * 8);
    rest.forEach((c, i) => {
      assert.equal(chunks[0].data.toString('latin1', i * 8, i * 8 + 4), c.type, `${option}: TOC entry ${i}`);
      assert.equal(chunks[0].data.readUInt32BE(i * 8 + 4), c.data.length + 8, `${option}: TOC length for ${c.type}`);
    });
    for (const [type, size, format] of ICNS_TYPES) {
      const { data } = rest.find((c) => c.type === type);
      const source = decodePng(fs.readFileSync(at(`${option}/png/icon-${size}.png`)));
      if (format === 'png') {
        assert.deepEqual(pngSize(data), { width: size, height: size }, `${option} ${type}`);
      } else {
        assert.equal(data.toString('latin1', 0, 4), 'ARGB', `${option} ${type}`);
        assert.ok(decodeArgb(data, size, size).equals(source.rgba), `${option} ${type} decodes to the ${size} px PNG`);
      }
    }
  }
});

test('the committed .icns files are exactly what the packer makes from the committed PNGs', () => {
  for (const option of [...OPTIONS, 'default']) {
    // fileURLToPath, not URL.pathname: the path stays right when the checkout path has spaces or %-escapes.
    assert.ok(icnsFromPngDir(fileURLToPath(new URL(`${option}/png/`, ICONS))).equals(fs.readFileSync(at(`${option}/icon.icns`))), `${option}/icon.icns is stale`);
  }
});

test('the ARGB encoder matches hand-derived bytes, keeping straight (not premultiplied) alpha', () => {
  // 4x1: three half-transparent pure reds, then one fully transparent pixel with colour left in it.
  const translucent = Buffer.from([255, 0, 0, 128, 255, 0, 0, 128, 255, 0, 0, 128, 10, 20, 30, 0]);
  assert.deepEqual([...encodeArgb({ width: 4, height: 1, rgba: translucent })], [
    ...Buffer.from('ARGB'),
    0x80, 128, 0x00, 0, // A: run of three 128s, then one literal 0
    0x80, 255, 0x00, 10, // R
    0x80, 0, 0x00, 20, // G
    0x80, 0, 0x00, 30, // B
  ]);
  // 3x1 with no repeats in colour: one literal packet of three per colour plane.
  const literal = Buffer.from([1, 4, 7, 9, 2, 5, 8, 9, 3, 6, 9, 9]);
  assert.deepEqual([...encodeArgb({ width: 3, height: 1, rgba: literal })], [
    ...Buffer.from('ARGB'), 0x80, 9, 0x02, 1, 2, 3, 0x02, 4, 5, 6, 0x02, 7, 8, 9,
  ]);
  // The longest run is 130 (0xff); the 131st byte starts a new packet.
  const long = Buffer.alloc(131 * 4, 0);
  assert.deepEqual([...encodeArgb({ width: 131, height: 1, rgba: long })].slice(4, 8), [0xff, 0, 0x00, 0]);
});

test('the packer and parser reject malformed containers', () => {
  const ok = packIcns([['ic07', Buffer.from('x')]]);
  assert.equal(parseIcns(ok).length, 2);
  const short = Buffer.from(ok);
  short.writeUInt32BE(ok.length + 1, 4);
  assert.throws(() => parseIcns(short), /length/);
  const badChunk = Buffer.from(ok);
  badChunk.writeUInt32BE(4, 12);
  assert.throws(() => parseIcns(badChunk), /bad length/);
  assert.throws(() => parseIcns(Buffer.from('nope0000')), /not an icns/);
  assert.throws(() => packIcns([['toolong', Buffer.alloc(0)]]), /bad icns type/);
});

test('ARGB RLE round-trips runs, literals and run-length edges', () => {
  const width = 300;
  const height = 1;
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width; i++) {
    const v = i < 131 ? 7 : i < 133 ? 9 : i % 3 === 0 ? 200 : i;
    rgba.set([v, 255 - (v & 0xff), i & 0xff, i < 140 ? 0 : 255], i * 4);
  }
  assert.ok(decodeArgb(encodeArgb({ width, height, rgba }), width, height).equals(rgba));
  const data = encodeArgb({ width, height, rgba });
  assert.throws(() => decodeArgb(Buffer.concat([data, Buffer.from([0])]), width, height), /trailing/);
  assert.throws(() => decodeArgb(data.subarray(0, data.length - 2), width, height), /truncated/);
});

test('--check finds nothing to fix, and every option was rendered from its current SVG', () => {
  assert.deepEqual(check(), []);
  for (const option of OPTIONS) {
    assert.equal(fs.readFileSync(at(`${option}/${SOURCE_STAMP}`), 'utf8').trim(), sha256(fs.readFileSync(at(`${option}/icon.svg`))), option);
  }
});

test('the default is a byte copy of the recommended option', () => {
  assert.equal(fs.readFileSync(at('default/OPTION'), 'utf8').trim(), DEFAULT_OPTION);
  for (const rel of ['icon.svg', 'icon.icns', ...pngFiles().map(([f]) => `png/${f}`), ...WAVE_FILES.map(([f]) => `web/${f}`)]) {
    assert.ok(fs.readFileSync(at(`default/${rel}`)).equals(fs.readFileSync(at(`${DEFAULT_OPTION}/${rel}`))), rel);
  }
  for (const [file] of WAVE_FILES) {
    const served = fs.readFileSync(new URL(`../src/ui/wave/icon/${file}`, import.meta.url));
    assert.ok(served.equals(fs.readFileSync(at(`${DEFAULT_OPTION}/web/${file}`))), `src/ui/wave/icon/${file}`);
  }
});

test('every SVG is self-contained: no script, handler, external reference, raster, foreign object or text', () => {
  for (const option of [...OPTIONS, 'default']) {
    const svg = fs.readFileSync(at(`${option}/icon.svg`), 'utf8');
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 1024 1024"/, option);
    assert.match(svg, /<title>[^<]+<\/title>/, `${option}: has a title`);
    assert.doesNotMatch(svg, /<\s*(script|image|foreignObject|text|a|iframe|video|audio)\b/i, option);
    assert.doesNotMatch(svg, /\son[a-z]+\s*=/i, `${option}: no event handlers`);
    assert.doesNotMatch(svg, /@import|javascript:|data:/i, option);
    for (const [, ref] of svg.matchAll(/\b(?:xlink:)?href\s*=\s*"([^"]*)"/g)) assert.match(ref, /^#[\w-]+$/, `${option}: href ${ref}`);
    for (const [, ref] of svg.matchAll(/url\(\s*([^)]*)\)/g)) assert.match(ref, /^#[\w-]+$/, `${option}: url(${ref})`);
    // Small-size geometry is hidden by attribute, so a renderer without CSS draws the large art only.
    assert.match(svg, /<g class="small" display="none"/, `${option}: small geometry is off by default`);
  }
});

// The gunmetal body, its greys and the neutral cream. Every other colour in an icon counts as accent.
const NEUTRALS = new Set([
  '#000000', '#ffffff', '#0c0d10', '#0e0f12', '#111317', '#15171b', '#1b1e23', '#202227', '#262a31',
  '#2a2c30', '#2e323a', '#363b44', '#3a3a39', '#3b4049', '#4b515c', '#5a616d', '#e8e3d7',
]);
const PAINT = /\b(fill|stroke|stop-color|flood-color|lighting-color|color)\s*=\s*"([^"]*)"/g;

function hue(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

// Problems with an icon's colour: any paint that is not 6-digit hex, none or url(#id); any colour in CSS;
// accent hues (everything outside NEUTRALS) spread over more than 30 degrees of the colour wheel.
function accentProblems(svg) {
  const problems = [];
  const accents = new Set();
  for (const [, attr, value] of svg.matchAll(PAINT)) {
    if (value === 'none' || /^url\(#[\w-]+\)$/.test(value)) continue;
    if (!/^#[0-9a-f]{6}$/.test(value)) problems.push(`${attr}="${value}" is not lowercase 6-digit hex`);
    else if (!NEUTRALS.has(value)) accents.add(value);
  }
  for (const [, css] of svg.matchAll(/<style>([\s\S]*?)<\/style>/g)) {
    if (/#|rgb|hsl|color|fill|stroke/i.test(css)) problems.push('colour set in CSS');
  }
  if (/\bstyle\s*=/.test(svg)) problems.push('inline style attribute');
  if (!accents.size) problems.push('no accent colour');
  const hues = [...accents].map(hue).sort((x, y) => x - y);
  // Smallest arc of the colour wheel that holds every accent hue.
  const gaps = hues.map((h, i) => (i ? h - hues[i - 1] : h + 360 - hues[hues.length - 1]));
  const spread = hues.length ? 360 - Math.max(...gaps) : 0;
  if (spread > 30) problems.push(`accent hues span ${spread.toFixed(0)} degrees (${[...accents].join(' ')})`);
  return problems;
}

test('each option keeps to one accent hue on its gunmetal body, in both size variants', () => {
  for (const option of [...OPTIONS, 'default']) {
    assert.deepEqual(accentProblems(fs.readFileSync(at(`${option}/icon.svg`), 'utf8')), [], option);
  }
});

test('the accent check rejects a second accent however it is spelled', () => {
  const mark = fs.readFileSync(at('mark/icon.svg'), 'utf8');
  const seat = '<circle cx="256" cy="356" r="21" fill="#e8e3d7"/>';
  assert.ok(mark.includes(seat));
  for (const green of ['#00ff00', '#0f0', 'lime', 'rgb(0 255 0)', '#00ff00ff', '#88aa88', 'currentColor']) {
    const problems = accentProblems(mark.replace(seat, seat.replace('#e8e3d7', green)));
    assert.ok(problems.length > 0, `a ${green} seat should be rejected`);
  }
  assert.ok(accentProblems(mark.replace('<style>', '<style>\n    circle { fill: lime }')).length > 0, 'colour in CSS');
  assert.ok(accentProblems(mark.replace(seat, seat.replace('fill="#e8e3d7"', 'style="fill:lime"'))).length > 0, 'inline style');
});

test('grid PNGs have transparent margins, tab tiles transparent corners, the touch icon none', () => {
  for (const option of OPTIONS) {
    const grid = decodePng(fs.readFileSync(at(`${option}/png/icon-1024.png`)));
    assert.equal(alphaAt(grid, 0, 0), 0, `${option}: grid corner`);
    assert.equal(alphaAt(grid, 512, 60), 0, `${option}: grid top margin`);
    assert.equal(alphaAt(grid, 512, 512), 255, `${option}: grid centre`);
    const tile = decodePng(fs.readFileSync(at(`${option}/web/favicon-32.png`)));
    assert.equal(alphaAt(tile, 0, 0), 0, `${option}: tile corner`);
    assert.equal(alphaAt(tile, 16, 1), 255, `${option}: tile reaches its top edge`);
    const touch = decodePng(fs.readFileSync(at(`${option}/web/apple-touch-icon.png`)));
    assert.equal(alphaAt(touch, 0, 0), 255, `${option}: touch icon is opaque to the corner`);
  }
});

test('the wave mount serves the favicon set as PNG', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'wave-icon-'));
  const server = createServer({ dataDir });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const base = `http://${HOST}:${server.address().port}`;
  for (const url of [FAVICON, TOUCH_ICON, ...WAVE_FILES.map(([f]) => `/ui/wave/icon/${f}`)]) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get('content-type'), 'image/png', url);
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(await readFile(new URL(`../src/ui/wave/icon/${path.basename(url)}`, import.meta.url))), url);
  }
  const manifest = await fetch(`${base}/api/wave/manifest`).then((r) => r.json());
  assert.deepEqual(manifest.mounts.find((m) => m.dir === 'icon'), { dir: 'icon', js: '/ui/wave/icon/index.js', css: null });
});

function fakeDocument(links) {
  const writes = [];
  const make = (attrs = {}) => {
    const a = { ...attrs };
    return {
      attrs: a,
      getAttribute: (k) => a[k] ?? null,
      setAttribute: (k, v) => { writes.push([a.rel, k]); a[k] = String(v); },
    };
  };
  const head = {
    links: links.map(make),
    querySelector(sel) {
      if (sel === 'link[rel~="icon"]') return this.links.find((l) => (l.attrs.rel ?? '').split(/\s+/).includes('icon')) ?? null;
      if (sel === 'link[rel="apple-touch-icon"]') return this.links.find((l) => l.attrs.rel === 'apple-touch-icon') ?? null;
      throw new Error(`unexpected selector ${sel}`);
    },
    append(el) { this.links.push(el); },
  };
  return { head, writes, createElement: () => make() };
}

test('mount retargets the one existing icon link and adds one touch icon, idempotently', () => {
  const doc = fakeDocument([{ rel: 'stylesheet', href: '/ui/app.css' }, { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' }]);
  mount({ doc });
  mount({ doc });
  const icons = doc.head.links.filter((l) => l.attrs.rel === 'icon');
  assert.equal(icons.length, 1);
  assert.deepEqual(icons[0].attrs, { rel: 'icon', href: FAVICON, type: 'image/png', sizes: '32x32' });
  const touch = doc.head.links.filter((l) => l.attrs.rel === 'apple-touch-icon');
  assert.equal(touch.length, 1);
  assert.deepEqual(touch[0].attrs, { rel: 'apple-touch-icon', sizes: '180x180', href: TOUCH_ICON });
  assert.equal(doc.head.links.length, 3);
});

test('mount sets type and sizes before href, so the browser never fetches a mislabelled icon', () => {
  const doc = fakeDocument([{ rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' }]);
  mount({ doc });
  const iconWrites = doc.writes.filter(([rel]) => rel === 'icon').map(([, k]) => k);
  assert.deepEqual(iconWrites, ['type', 'sizes', 'href']);
  const touchWrites = doc.writes.filter(([rel]) => rel === 'apple-touch-icon').map(([, k]) => k);
  assert.deepEqual(touchWrites, ['sizes', 'href']);
});

test('mount adds an icon link when the page has none, and is a no-op without a document', () => {
  const doc = fakeDocument([]);
  mount({ doc });
  assert.equal(doc.head.links.filter((l) => l.attrs.rel === 'icon').length, 1);
  assert.doesNotThrow(() => mount({ doc: null }));
});
