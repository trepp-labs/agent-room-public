// Property tests for the seat figures kit (#254). wave-figures.test.js checks the seven seats and a
// dozen hand-picked colours; review rounds kept finding colours and ids outside that list (a white
// registry seat at 4.04:1, rings under 3:1 on the morning panel). These sweep seeded random inputs.
import assert from 'node:assert/strict';
import test from 'node:test';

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
function all(node, pred) { const out = []; walk(node, (n) => { if (pred(n)) out.push(n); }); return out; }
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

globalThis.document = fakeDocument();
const kit = await import('../src/ui/wave/figures/index.js');
const { figure, portrait, ringColor, contrast, RING_GROUNDS, KEYLINE, PORTRAIT_SIZES, POSE_NAMES, SEAT_IDS, ensureSprite, initialsOf } = kit;

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(254);
const hex = () => `#${Math.floor(rand() * 0x1000000).toString(16).padStart(6, '0')}`;
// Random colours plus the corners of the cube, where rounding bugs live.
const COLOURS = [
  ...Array.from({ length: 400 }, hex),
  '#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff', '#ff00ff', '#7f7f7f', '#808080',
  '#FFFFFF', '#AbCdEf',
];

test('every registry colour gets a ring that holds 3:1 on every ground and on its own keyline, in both hours', () => {
  const doc = fakeDocument();
  for (const colour of COLOURS) {
    const svg = portrait('guest-seat', { seat: { color: colour }, document: doc });
    const room = all(svg, (n) => n.getAttribute('class') === 'wf-ring')[0].getAttribute('stroke');
    const morning = /--wf-ring-morning:(#[0-9a-f]{6})/.exec(svg.getAttribute('style'))?.[1];
    assert.match(room, /^#[0-9a-f]{6}$/, `${colour}: room ring ${room}`);
    assert.ok(morning, `${colour}: no morning ring`);
    for (const bg of RING_GROUNDS.room) assert.ok(contrast(room, bg) >= 3, `${colour} ring ${room} on ${bg}`);
    for (const bg of RING_GROUNDS.morning) assert.ok(contrast(morning, bg) >= 3, `${colour} morning ring ${morning} on ${bg}`);
    for (const ring of [room, morning]) assert.ok(contrast(ring, KEYLINE) >= 3, `${colour} ring ${ring} on the keyline`);
  }
});

test('ringColor leaves a colour alone when it already holds, and otherwise only lightens it', () => {
  for (const colour of COLOURS.filter((c) => /^#[0-9a-f]{6}$/.test(c))) {
    const ring = ringColor(colour);
    const holds = RING_GROUNDS.room.every((g) => contrast(colour, g) >= 3);
    if (holds) assert.equal(ring, colour, colour);
    // Lightening toward white never darkens a channel.
    for (const i of [1, 3, 5]) {
      assert.ok(parseInt(ring.slice(i, i + 2), 16) >= parseInt(colour.slice(i, i + 2), 16), `${colour} -> ${ring}`);
    }
  }
});

test('unknown-seat initials hold 4.5:1 on every plate stop for any colour, at every size', () => {
  const doc = fakeDocument();
  ensureSprite(doc);
  const plate = all(doc.getElementById('wf-sprite'), (n) => n.getAttribute('id') === 'wf-plate')[0];
  const stops = plate.children.map((s) => s.getAttribute('stop-color'));
  assert.ok(stops.length >= 2);
  for (const colour of COLOURS) {
    for (const size of PORTRAIT_SIZES) {
      const svg = portrait('guest-seat', { size, seat: { color: colour, initials: 'WW' }, document: doc });
      assert.equal(all(svg, (n) => (n.getAttribute('style') ?? '').includes('fill:var(--wf-seat')).length, 0, `${colour}: wash under initials`);
      const text = all(svg, (n) => n.tagName === 'text')[0];
      for (const stop of stops) {
        assert.ok(contrast(text.getAttribute('fill'), stop) >= 4.5, `${colour} ${size}px on ${stop}`);
      }
    }
  }
});

// Ids a registry or a URL can hand the kit: markup, quotes, unicode, prototype names, huge strings.
const NASTY_IDS = [
  '<script>alert(1)</script>', '"><img src=x onerror=alert(1)>', "o'neil", 'a&b', 'émile-zola', '数据-助手', '🙂-bot',
  '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'x'.repeat(5000), '   ', '-', '--', '0', 'a-b-c-d-e',
  'url(#wf-plate)', 'javascript:alert(1)', '\u0000​', ...Array.from({ length: 60 }, () => {
    const chars = 'abcXYZ019-_ <>"\'&;:/#()é漢🙂';
    return Array.from({ length: 1 + Math.floor(rand() * 24) }, () => chars[Math.floor(rand() * chars.length)]).join('');
  }),
];

test('any seat id renders a neutral figure with safe initials, no ids and no markup', () => {
  const doc = fakeDocument();
  for (const id of NASTY_IDS) {
    const initials = initialsOf(id);
    assert.match(initials, /^(?:[A-Z0-9]{1,2}|\?)$/, `initials of ${JSON.stringify(id)}: ${initials}`);
    for (const pose of [...POSE_NAMES, 'no-such-pose']) {
      const fig = figure(id, { pose, label: true, document: doc });
      const nodes = all(fig, () => true);
      assert.ok(nodes.every((n) => n.namespaceURI === 'http://www.w3.org/2000/svg'), `${JSON.stringify(id)}: only SVG nodes`);
      assert.ok(nodes.every((n) => !n.hasAttribute('id')), `${JSON.stringify(id)}: a figure carries no ids`);
      for (const n of nodes) {
        for (const [key, value] of n.attributes) {
          assert.ok(!/^on/i.test(key), `${JSON.stringify(id)}: event attribute ${key}`);
          if (key === 'href') assert.match(value, /^#wf-[\w-]+$/, `${JSON.stringify(id)}: href ${value}`);
          if (key === 'style') assert.doesNotMatch(value, /url\(|expression|javascript:/i, `${JSON.stringify(id)}: style ${value}`);
        }
      }
      assert.equal(all(fig, (n) => n.tagName === 'text')[0].textContent, initials);
    }
    const label = portrait(id, { label: true, document: doc }).getAttribute('aria-label');
    assert.equal(typeof label, 'string');
  }
  // The sprite is still exactly one, after all of that.
  assert.equal(all(doc.documentElement, (n) => n.getAttribute('id') === 'wf-sprite').length, 1);
});

test('the seven known seats are untouched by registry extras: colour, name and initials cannot be overridden', () => {
  const doc = fakeDocument();
  for (const id of SEAT_IDS) {
    const plain = portrait(id, { document: doc });
    const pushed = portrait(id, { seat: { color: '#ff00ff', initials: 'ZZ', name: 'Impostor' }, label: true, document: doc });
    assert.equal(
      all(pushed, (n) => n.getAttribute('class') === 'wf-ring')[0].getAttribute('stroke'),
      all(plain, (n) => n.getAttribute('class') === 'wf-ring')[0].getAttribute('stroke'), id,
    );
    assert.notEqual(pushed.getAttribute('aria-label'), 'Impostor', id);
    assert.equal(all(pushed, (n) => n.tagName === 'text').length, 0, `${id} is drawn, not lettered`);
  }
});
