import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { AREAS, DOORS, PROP_ONLY, areaById, areaOfRoute, digitArea, routeOf } from '../src/ui/wave/stage/areas.js';
import { figureSvg, stanceOf } from '../src/ui/wave/stage/figure.js';
import { renderStage } from '../src/ui/wave/stage/index.js';
import {
  SEATS, STATIONS, ageOf, changesBetween, computeLayout, evidenceLine, rovingIndex, walkMs,
} from '../src/ui/wave/stage/layout.js';
import { SAFE, canMove, dockFor, fitStage } from '../src/ui/wave/stage/motion.js';
import { PIECES, roomSvg } from '../src/ui/wave/stage/room.js';
import { createBus } from '../src/ui/wave/core/bus.js';

const STAGE = new URL('../src/ui/wave/stage/', import.meta.url).pathname;
const GENERATED = '2026-12-05T12:00:00.000Z';
const NOW = Date.parse(GENERATED);

// ---- Fixtures ----
function seat(id, activity = 'working', extra = {}) {
  const base = SEATS.find((item) => item.id === id);
  return { id, name: base?.name ?? id, color: null, activity, group: null, discussing: null,
    evidence: [], freshness: {}, actions: [], lastRun: null, ...extra };
}
const group = (key) => ({ key, kind: 'pr', label: key });
function snap(overrides = {}, discussions = [], extraSeats = []) {
  const seats = SEATS.map(({ id }) => (id in overrides ? overrides[id] : seat(id))).filter(Boolean);
  return { seq: 1, generatedAt: GENERATED, seats: [...seats, ...extraSeats], groups: [], discussions,
    nextMoves: [{}], sources: { board: { state: 'ok', ageMs: 0 } } };
}
const by = (layout, id) => layout.seats.find((item) => item.id === id);

// No two seats ever stand on the same spot.
function lay(snapshot, options = { now: NOW }) {
  const layout = computeLayout(snapshot, options);
  const spots = layout.seats.map((item) => `${item.x},${item.y}`);
  assert.equal(new Set(spots).size, spots.length, `overlap in ${spots.join(' ')}`);
  return layout;
}

// ---- 1. Null and error ----
test('null snapshot: every seat present, still, unknown, loading', () => {
  const layout = lay(null);
  assert.deepEqual(layout.seats.map((item) => item.id), SEATS.map((item) => item.id));
  for (const item of layout.seats) {
    assert.equal(item.pose, 'still');
    assert.equal(item.state, 'unknown');
    assert.equal(item.evidence, 'Unknown');
  }
  assert.equal(layout.status, 'Loading room activity.');
});

test('error with a retained snapshot claims no live activity', () => {
  const ev = [{ source: 'pr', text: 'Reviewing PR #229', at: GENERATED, href: null }];
  const layout = lay(snap({ claude: seat('claude', 'working', { evidence: ev }) }), { now: NOW, error: 'down' });
  assert.ok(layout.seats.every((item) => item.state !== 'working' && item.evidence === 'Unknown' && item.pose === 'still'));
  assert.equal(layout.status, 'Room activity unavailable.');
});

test('error drops the circle and every group', () => {
  const layout = lay(snap({ ...Object.fromEntries(['architect', 'eggbot'].map((id) => [id, seat(id, 'working', { group: group('pr-1') })])),
    claude: seat('claude', 'discussing'), scout: seat('scout', 'discussing') }, [{ threadId: 't1', seats: ['claude', 'scout'] }]),
  { now: NOW, error: 'x' });
  assert.equal(layout.circle, null);
  for (const item of layout.seats) {
    assert.notEqual(item.station, 'circle', item.id);
    assert.equal(item.group, null, item.id);
    assert.equal(item.pose, 'still', item.id);
    assert.equal(item.state, 'unknown', item.id);
  }
});

// ---- 2. Homes and poses ----
test('working seats go to their home zones with pose work', () => {
  const layout = lay(snap());
  const homes = { claude: 'nook', architect: 'drafting', scout: 'window', grok: 'table', gpt: 'table', steward: 'lectern', eggbot: 'bench' };
  for (const [id, station] of Object.entries(homes)) {
    assert.equal(by(layout, id).station, station, id);
    assert.equal(by(layout, id).pose, 'work', id);
  }
  assert.deepEqual([by(layout, 'grok').x, by(layout, 'grok').y], [STATIONS.table.slots[0].x, STATIONS.table.slots[0].y]);
  assert.notEqual(by(layout, 'gpt').x, 800);
  assert.equal(layout.status, 'The room is working.');
});

test('idle rests; waiting, blocked, failed and unknown stand still', () => {
  const layout = lay(snap({ claude: seat('claude', 'idle'), scout: seat('scout', 'waiting'), grok: seat('grok', 'blocked'),
    gpt: seat('gpt', 'failed'), eggbot: seat('eggbot', 'unknown'), steward: seat('steward', 'bogus') }));
  assert.equal(by(layout, 'claude').pose, 'rest');
  for (const id of ['scout', 'grok', 'gpt', 'eggbot', 'steward']) assert.equal(by(layout, id).pose, 'still', id);
  assert.equal(by(layout, 'steward').state, 'unknown');
});

// ---- 3. Mini-groups ----
test('two busy seats sharing a group key form one mini-group at one station', () => {
  const layout = lay(snap({ architect: seat('architect', 'working', { group: group('pr-1') }),
    eggbot: seat('eggbot', 'waiting', { group: group('pr-1') }) }));
  const [a, e] = [by(layout, 'architect'), by(layout, 'eggbot')];
  assert.equal(a.station, e.station);
  assert.equal(a.group, 'pr-1');
  assert.equal(e.group, 'pr-1');
  assert.notDeepEqual([a.x, a.y], [e.x, e.y]);
});

test('a group with grok sits at the table and grok keeps the head slot', () => {
  const layout = lay(snap({ grok: seat('grok', 'working', { group: group('g') }), scout: seat('scout', 'working', { group: group('g') }) }));
  assert.equal(by(layout, 'grok').station, 'table');
  assert.equal(by(layout, 'scout').station, 'table');
  assert.deepEqual([by(layout, 'grok').x, by(layout, 'grok').y], [STATIONS.table.slots[0].x, STATIONS.table.slots[0].y]);
  assert.equal(by(layout, 'gpt').station, 'table');
});

test('a group without grok gathers at a member home, not the table', () => {
  const layout = lay(snap({ gpt: seat('gpt', 'working', { group: group('h') }), scout: seat('scout', 'working', { group: group('h') }) }));
  assert.equal(by(layout, 'gpt').station, 'window');
  assert.equal(by(layout, 'scout').station, 'window');
  assert.equal(by(layout, 'gpt').group, 'h');
});

test('idle or unknown seats with a group key are not grouped', () => {
  for (const activity of ['idle', 'unknown']) {
    const layout = lay(snap({ architect: seat('architect', 'working', { group: group('k') }),
      eggbot: seat('eggbot', activity, { group: group('k') }), scout: seat('scout', 'working', { group: group('k') }) }));
    assert.equal(by(layout, 'eggbot').group, null, activity);
    assert.equal(by(layout, 'eggbot').station, 'bench', activity);
    assert.equal(by(layout, 'architect').group, 'k');
  }
});

// ---- 4. Discussions ----
const talk = (ids, activity = 'discussing') => Object.fromEntries(ids.map((id) => [id, seat(id, activity)]));

test('a real discussion puts its seats in the circle, keeping their own activity', () => {
  const layout = lay(snap({ ...talk(['claude', 'scout']), architect: seat('architect', 'working') },
    [{ threadId: 't1', seats: ['claude', 'scout'] }]));
  for (const id of ['claude', 'scout']) {
    assert.equal(by(layout, id).station, 'circle');
    assert.equal(by(layout, id).state, 'discussing');
    assert.equal(by(layout, id).pose, 'work');
  }
  assert.equal(layout.status, 'The room is talking it through.');
  // A working seat pulled into the circle still reads as working.
  const working = lay(snap({}, [{ threadId: 't1', seats: ['claude', 'scout'] }]));
  assert.equal(by(working, 'claude').station, 'circle');
  assert.equal(by(working, 'claude').state, 'working');
});

test('a blocked seat in the circle stays blocked and still', () => {
  const layout = lay(snap({ claude: seat('claude', 'discussing'), scout: seat('scout', 'blocked') },
    [{ threadId: 't1', seats: ['claude', 'scout'] }]));
  assert.equal(by(layout, 'scout').station, 'circle');
  assert.equal(by(layout, 'scout').state, 'blocked');
  assert.equal(by(layout, 'scout').pose, 'still');
  assert.ok(layout.detail.includes('1 blocked'), layout.detail);
});

test('changesBetween: a growing circle and a state change inside it are told', () => {
  const two = lay(snap(talk(['claude', 'scout', 'eggbot']), [{ threadId: 't1', seats: ['claude', 'scout'] }]));
  const three = lay(snap(talk(['claude', 'scout', 'eggbot']), [{ threadId: 't1', seats: ['claude', 'scout', 'eggbot'] }]));
  assert.ok(changesBetween(two, three).some((line) => line.startsWith('The room is talking it through.')));
  const blocked = lay(snap({ ...talk(['claude', 'eggbot']), scout: seat('scout', 'blocked') },
    [{ threadId: 't1', seats: ['claude', 'scout', 'eggbot'] }]));
  const lines = changesBetween(three, blocked);
  assert.ok(lines.includes('Scout, in the circle by the hearth, blocked.'), lines.join('|'));
  assert.ok(!lines.some((line) => line.startsWith('Claude Hub')), lines.join('|'));
});

test('one known seat or unknown ids make no circle', () => {
  for (const seats of [['claude'], ['claude', 'claude'], ['claude', 'ghost'], ['ghost', 'phantom']]) {
    const layout = lay(snap({}, [{ threadId: 't1', seats }]));
    assert.equal(layout.circle, null, seats.join());
    assert.ok(layout.seats.every((item) => item.station !== 'circle'), seats.join());
  }
});

test('overlapping discussions make one circle, independent of input order', () => {
  const extra = [seat('zed', 'working'), seat('amy', 'idle')];
  const discussions = [{ threadId: 't1', seats: ['claude', 'scout'] }, { threadId: 't2', seats: ['scout', 'eggbot'] }];
  const layout = lay(snap({}, discussions, extra));
  assert.deepEqual(layout.seats.filter((item) => item.station === 'circle').map((item) => item.id).sort(), ['claude', 'scout']);
  assert.equal(layout.seats.filter((item) => item.id === 'scout').length, 1);
  assert.notEqual(by(layout, 'eggbot').station, 'circle');
  const shuffled = snap({}, [], extra);
  shuffled.seats.reverse();
  shuffled.discussions = discussions.map((item) => ({ ...item, seats: [...item.seats].reverse() })).reverse();
  assert.deepEqual(lay(shuffled), layout);
});

// ---- 5. Expiry ----
test('an expired discussion sends seats home and is reported', () => {
  const talking = lay(snap({}, [{ threadId: 't1', seats: ['claude', 'scout'] }]));
  const after = lay(snap());
  assert.equal(by(after, 'claude').station, 'nook');
  assert.equal(by(after, 'scout').station, 'window');
  assert.deepEqual(after, lay(snap()));
  const lines = changesBetween(talking, after);
  assert.ok(lines.some((line) => line.startsWith('The room is working.')), lines.join('|'));
  assert.ok(lines.some((line) => line.startsWith('Claude Hub, in the reading chair')), lines.join('|'));
  assert.ok(lines.some((line) => line.startsWith('Scout, at the window')), lines.join('|'));
});

// ---- 6. Evidence ----
test('evidenceLine and ageOf', () => {
  const at = new Date(NOW - 4 * 60000).toISOString();
  const live = seat('claude', 'working', { evidence: [{ source: 'pr', text: 'Reviewing PR #229', at, href: null }] });
  assert.equal(evidenceLine(live, NOW), 'Reviewing PR #229 · 4 min');
  assert.equal(by(lay(snap({ claude: live })), 'claude').evidence, 'Reviewing PR #229 · 4 min');
  assert.equal(evidenceLine(seat('claude'), NOW), 'Unknown');
  assert.equal(evidenceLine({ evidence: [{ text: '  ' }] }, NOW), 'Unknown');
  assert.equal(evidenceLine(null, NOW), 'Unknown');
  assert.equal(evidenceLine({ evidence: [{ text: 'No stamp', at: 'nope' }] }, NOW), 'No stamp');
  const min = 60000;
  assert.equal(ageOf(NOW, NOW), 'now');
  assert.equal(ageOf(NOW + 30000, NOW), 'now');
  assert.equal(ageOf(NOW + 2 * min, NOW), '');
  assert.equal(ageOf('garbage', NOW), '');
  assert.equal(ageOf(undefined, NOW), '');
  assert.equal(ageOf(NOW, NaN), '');
  assert.equal(ageOf(NOW - 59 * min, NOW), '59 min');
  assert.equal(ageOf(NOW - 60 * min, NOW), '1 h');
  assert.equal(ageOf(NOW - 47 * 60 * min, NOW), '47 h');
  assert.equal(ageOf(NOW - 48 * 60 * min, NOW), '2 d');
});

// ---- 7. Keys, walks, fit, motion ----
test('rovingIndex steps, jumps and wraps', () => {
  assert.equal(rovingIndex('ArrowRight', 0, 3), 1);
  assert.equal(rovingIndex('ArrowDown', 2, 3), 0);
  assert.equal(rovingIndex('ArrowLeft', 0, 3), 2);
  assert.equal(rovingIndex('ArrowUp', 1, 3), 0);
  assert.equal(rovingIndex('Home', 2, 3), 0);
  assert.equal(rovingIndex('End', 0, 3), 2);
  assert.equal(rovingIndex('a', 0, 3), -1);
  assert.equal(rovingIndex('Home', 0, 0), -1);
});

test('walkMs stays in 600..900 and is 0 for no move', () => {
  assert.equal(walkMs(null, { x: 1, y: 1 }), 0);
  assert.equal(walkMs({ x: 5, y: 5 }, { x: 5, y: 5 }), 0);
  assert.equal(walkMs({ x: 5, y: 5 }, { x: 7, y: 7 }), 0);
  for (const d of [4, 10, 300, 700, 5000]) {
    const ms = walkMs({ x: 0, y: 0 }, { x: d, y: 0 });
    assert.ok(ms >= 600 && ms <= 900, `${d} -> ${ms}`);
  }
});

test('fitStage keeps the safe area in view above the dock', () => {
  for (const [w, h] of [[1280, 900], [1440, 900], [1280, 680], [1366, 657]]) {
    const { scale, left, top } = fitStage(w, h);
    const tol = 1; // rounding of scale and offsets
    assert.ok(left + SAFE.x * scale >= -tol, `${w}x${h} left`);
    assert.ok(left + (SAFE.x + SAFE.width) * scale <= w + tol, `${w}x${h} right`);
    assert.ok(top + SAFE.y * scale >= -tol, `${w}x${h} top`);
    assert.ok(top + (SAFE.y + SAFE.height) * scale <= h - dockFor(w, h) + tol, `${w}x${h} bottom`);
  }
});

test('canMove is false in work mode, reduced motion and hidden pages', () => {
  assert.equal(canMove({ mode: 'place', reduced: false, hidden: false }), true);
  assert.equal(canMove({ mode: 'work', reduced: false, hidden: false }), false);
  assert.equal(canMove({ mode: 'place', reduced: true, hidden: false }), false);
  assert.equal(canMove({ mode: 'place', reduced: false, hidden: true }), false);
});

// ---- 8. Digit keys ----
test('digitArea maps bare digits and ignores typing and modifiers', () => {
  const target = (tag) => ({ closest: (sel) => (sel.split(',').map((s) => s.trim()).includes(tag) ? {} : null) });
  const key = (code, extra = {}) => ({ code, key: code.slice(-1), target: target('div'), ...extra });
  AREAS.forEach((area, i) => assert.equal(digitArea(key(`Digit${i + 1}`)), area));
  AREAS.forEach((area, i) => assert.equal(digitArea(key(`Numpad${i + 1}`)), area));
  assert.equal(AREAS.length, 9);
  assert.equal(digitArea(key('Numpad3')).id, 'threads');
  assert.equal(digitArea(key('Digit0')), null);
  assert.equal(digitArea({ key: '1', code: 'KeyQ', target: target('div') }), null);
  assert.equal(digitArea({ key: '1', target: target('div') }), null);
  for (const mod of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey', 'repeat', 'isComposing', 'defaultPrevented']) {
    assert.equal(digitArea(key('Digit1', { [mod]: true })), null, mod);
  }
  for (const tag of ['input', 'textarea', '[contenteditable="true"]', '[contenteditable=""]']) {
    assert.equal(digitArea(key('Digit1', { target: target(tag) })), null, tag);
  }
  assert.equal(digitArea(null), null);
});

// ---- 9. Static checks ----
const sources = readdirSync(STAGE).filter((name) => name.endsWith('.js')).map((name) => [name, readFileSync(join(STAGE, name), 'utf8')]);

function balanced(textIn, start, open, close) {
  let depth = 0;
  for (let i = start; i < textIn.length; i += 1) {
    if (textIn[i] === open) depth += 1;
    else if (textIn[i] === close && --depth === 0) return textIn.slice(start, i + 1);
  }
  return textIn.slice(start);
}

test('no setInterval and no self-rescheduling animation frame', () => {
  let calls = 0;
  for (const [name, src] of sources) {
    assert.ok(!/setInterval/.test(src), `${name} uses setInterval`);
    for (const match of src.matchAll(/requestAnimationFrame\(/g)) {
      calls += 1;
      const arg = balanced(src, match.index + match[0].length - 1, '(', ')').slice(1, -1).trim();
      let body = arg;
      if (/^[\w$]+$/.test(arg)) {
        const def = new RegExp(`(?:function\\s+${arg}\\s*\\(|(?:const|let|var)\\s+${arg}\\s*=)`).exec(src);
        assert.ok(def, `${name}: no definition for ${arg}`);
        body = balanced(src, src.indexOf('{', def.index), '{', '}');
      }
      assert.ok(!body.includes('requestAnimationFrame'), `${name}: frame callback reschedules itself`);
    }
  }
  assert.ok(calls >= 1);
});

test('figure, room and piece markup draw no SVG text', () => {
  const stances = [{ seat: null, arms: 'down', prop: null }, { seat: 'stool', arms: 'hold', prop: null }];
  const markup = [roomSvg(), ...PIECES.map((piece) => piece.svg)];
  for (const item of computeLayout(snap(), { now: NOW }).seats) {
    markup.push(figureSvg(item, stanceOf(item.id, item)), ...stances.map((s) => figureSvg(item, s, '-card')));
  }
  for (const piece of markup) assert.ok(!piece.includes('<text'), piece.slice(0, 80));
});

const css = readFileSync(join(STAGE, 'index.css'), 'utf8');

test('index.css stops motion in work mode and under reduced motion', () => {
  const offRule = /animation:\s*none\s*!important;\s*transition:\s*none\s*!important/;
  for (const selector of [':root[data-room-mode="work"] .ws *', ':root[data-motion="reduced"] .ws *']) {
    const at = css.indexOf(selector);
    assert.ok(at >= 0, selector);
    assert.match(balanced(css, css.indexOf('{', at), '{', '}'), offRule, selector);
  }
  const media = css.indexOf('@media (prefers-reduced-motion: reduce)');
  assert.ok(media >= 0);
  assert.match(balanced(css, css.indexOf('{', media), '{', '}'), /animation:\s*none\s*!important;\s*transition:\s*none\s*!important/);
});

test('keyframes animate only transform and opacity', () => {
  let count = 0;
  for (const match of css.matchAll(/@keyframes\s+([\w-]+)\s*/g)) {
    count += 1;
    const block = balanced(css, css.indexOf('{', match.index), '{', '}').slice(1, -1);
    for (const inner of block.matchAll(/\{([^}]*)\}/g)) {
      for (const decl of inner[1].split(';').map((d) => d.trim()).filter(Boolean)) {
        assert.ok(['transform', 'opacity'].includes(decl.split(':')[0].trim()), `${match[1]}: ${decl}`);
      }
    }
  }
  assert.ok(count >= 5);
});

// ---- 10. DOM behaviour with a minimal fake DOM ----
class El {
  constructor(doc, tag) {
    Object.assign(this, { ownerDocument: doc, tagName: tag.toUpperCase(), children: [], parentNode: null, attrs: {},
      listeners: {}, dataset: {}, innerHTML: '', textContent: '', tabIndex: -1, title: '', classes: new Set(),
      offsetWidth: 120, offsetHeight: 24 });
    const props = {};
    this.style = { setProperty: (k, v) => { props[k] = String(v); }, getPropertyValue: (k) => props[k] ?? '' };
    this.classList = { add: (c) => this.classes.add(c), remove: (c) => this.classes.delete(c),
      contains: (c) => this.classes.has(c), toggle: (c, on) => (on ? this.classes.add(c) : this.classes.delete(c)) };
  }
  set className(value) { this.classes = new Set(value.split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classes].join(' '); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
  insertBefore(node, ref) {
    node.remove();
    node.parentNode = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    this.children.splice(i < 0 ? this.children.length : i, 0, node);
  }
  remove() { if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn); }
  dispatch(type, event = {}) { for (const fn of this.listeners[type] ?? []) fn({ target: this, preventDefault() {}, ...event }); }
  focus() { this.ownerDocument.activeElement = this; this.dispatch('focus'); }
  click() { this.dispatch('click'); }
  getBoundingClientRect() { return { x: 0, y: 0, width: 0, height: 0 }; }
}
const find = (node, pred, out = []) => { if (pred(node)) out.push(node); for (const c of node.children) find(c, pred, out); return out; };

function fakeDom(t, { mode = 'place', leave } = {}) {
  const timers = new Map();
  let next = 1;
  const win = { innerWidth: 1440, innerHeight: 900, location: { hash: '' }, matchMedia: () => ({ matches: false }),
    addEventListener() {}, removeEventListener() {}, timers,
    setTimeout: (fn, ms) => { timers.set(next, { fn, ms }); return next++; },
    clearTimeout: (id) => timers.delete(id), requestAnimationFrame: () => 0, cancelAnimationFrame() {} };
  const doc = { defaultView: win, hidden: false, activeElement: null, listeners: {} };
  Object.assign(doc, { createElement: (tag) => new El(doc, tag), createElementNS: (_ns, tag) => new El(doc, tag), addEventListener: El.prototype.addEventListener, removeEventListener: El.prototype.removeEventListener });
  doc.documentElement = new El(doc, 'html');
  const container = new El(doc, 'div');
  const bus = createBus();
  const ctx = { bus, mode: { getMode: () => ctx.modeNow }, modeNow: mode };
  const events = [];
  for (const type of ['agent:focus', 'room:navigate', 'help:open', 'settings:open']) bus.on(type, (detail) => events.push([type, detail]));
  const stage = renderStage(container, ctx, leave ? { leave } : {});
  t.after(() => stage.destroy());
  const plates = () => find(stage.root, (n) => n.tagName === 'BUTTON' && n.classes.has('ws-seat'));
  const fig = (id) => find(stage.root, (n) => n.classes.has('ws-fig') && n.attrs['data-seat'] === id)[0];
  const area = (id) => find(stage.root, (n) => n.classes.has('ws-area') && n.attrs['data-area'] === id)[0];
  return { win, doc, bus, ctx, stage, events, plates, fig, area };
}
const part = (plate, cls) => plate.children.find((c) => c.classes.has(cls));

test('renderStage: one plate per seat, stable nodes across updates, roving tab stop', (t) => {
  const dom = fakeDom(t);
  assert.deepEqual(Object.keys(dom.stage).sort(), ['destroy', 'focusSeat', 'go', 'root', 'settle', 'update']);
  const first = dom.plates();
  assert.equal(first.length, SEATS.length);
  assert.deepEqual(first.map((plate) => part(plate, 'ws-name').textContent).sort(), SEATS.map((s) => s.name).sort());
  first[2].focus();
  dom.bus.emit('scene:update', { snapshot: snap() });
  dom.bus.emit('scene:update', { snapshot: snap({ claude: seat('claude', 'idle') }) });
  assert.deepEqual(dom.plates(), first);
  assert.equal(dom.doc.activeElement, first[2]);
  assert.ok(first[2].parentNode);
  assert.equal(dom.plates().filter((plate) => plate.tabIndex === 0).length, 1);
  assert.equal(first[2].tabIndex, 0);
  // Roving keys read event.code; a key without the code does nothing.
  first[2].parentNode.dispatch('keydown', { key: 'End', code: '', target: first[2] });
  assert.equal(dom.doc.activeElement, first[2]);
  first[2].parentNode.dispatch('keydown', { key: 'End', code: 'End', target: first[2] });
  assert.notEqual(dom.doc.activeElement, first[2]);
  assert.equal(dom.plates().filter((plate) => plate.tabIndex === 0).length, 1);
});

test('renderStage: plate text is rewritten only when name or evidence change', (t) => {
  const dom = fakeDom(t);
  dom.bus.emit('scene:update', { snapshot: snap() });
  const plate = dom.plates().find((p) => p.attrs['data-seat'] === 'scout');
  const [name, ev] = [part(plate, 'ws-name'), part(plate, 'ws-ev')];
  name.textContent = 'untouched';
  dom.bus.emit('scene:update', { snapshot: snap({ claude: seat('claude', 'idle') }) });
  assert.equal(name.textContent, 'untouched');
  const evidence = [{ source: 'pr', text: 'Reading docs', at: new Date(Date.now()).toISOString(), href: null }];
  dom.bus.emit('scene:update', { snapshot: snap({ scout: seat('scout', 'working', { evidence }) }) });
  assert.equal(part(plate, 'ws-name'), name);
  assert.equal(name.textContent, 'Scout');
  assert.equal(ev.textContent, 'Reading docs · now');
});

test('renderStage: twelve area buttons, nine numbered and three prop-only', (t) => {
  const dom = fakeDom(t);
  const buttons = find(dom.stage.root, (n) => n.classes.has('ws-area'));
  assert.equal(buttons.length, 12);
  assert.deepEqual(buttons.filter((b) => b.attrs['aria-keyshortcuts']).map((b) => b.attrs['data-area']), AREAS.map((a) => a.id));
  const extras = find(dom.stage.root, (n) => n.tagName === 'LI' && n.classes.has('ws-area-extra'));
  assert.deepEqual(extras.map((li) => li.children[0].attrs['data-area']), ['board', 'hearth', 'dot']);
  assert.ok(extras.every((li) => !li.children[0].attrs['aria-keyshortcuts']));
});

test('renderStage: activation focuses; double activation asks to open the thread', (t) => {
  const dom = fakeDom(t);
  const href = '#/threads/abc';
  dom.bus.emit('scene:update', { snapshot: snap({ scout: seat('scout', 'working', { actions: [{ id: 'open-thread', target: { region: 'thread', href } }] }) }) });
  let clock = 1_000_000;
  t.mock.method(Date, 'now', () => clock);
  const plate = dom.plates().find((p) => p.attrs['data-seat'] === 'scout');
  plate.click();
  assert.deepEqual(dom.events.at(-1), ['agent:focus', { seat: 'scout', rect: { x: 0, y: 0, width: 0, height: 0 } }]);
  clock += 300;
  plate.click();
  assert.deepEqual(dom.events.at(-1), ['room:navigate', { from: 'room', to: href, via: 'figure', area: 'agent' }]);
  assert.equal(dom.win.location.hash, ''); // the stage never moves the page itself
  clock += 2000;
  plate.click();
  clock += 500;
  plate.click();
  assert.equal(dom.events.filter(([type]) => type === 'room:navigate').length, 1);
});

test('routeOf and areaOfRoute: every area has its own route', () => {
  const want = { inbox: '#/inbox', acp: '#/acp', steer: '#/?area=steer', threads: '#/?area=threads', shelf: '#/?area=shelf',
    flow: '#/?area=flow', today: '#/?area=today', board: '#/?area=board', hearth: '#/?area=hearth',
    help: '#/?area=help', settings: '#/?area=settings' };
  for (const [id, route] of Object.entries(want)) assert.equal(routeOf(areaById(id)), route, id);
  assert.equal(areaOfRoute('#/?area=shelf'), areaById('shelf'));
  assert.equal(areaOfRoute('#/?area=help'), areaById('help'));
  for (const hash of ['#/?area=inbox', '#/?area=dot', '#/?area=nope', '#/', '', undefined]) assert.equal(areaOfRoute(hash), null, String(hash));
});

test('DOORS: all twelve areas are reachable from a prop in the scene', () => {
  assert.equal(DOORS.length, 12);
  const opened = new Set(DOORS.map((door) => door.area));
  for (const id of [...AREAS.map((area) => area.id), ...PROP_ONLY]) assert.ok(opened.has(id), id);
  for (const [id, area] of [['dial', 'settings'], ['plan', 'help'], ['quill', 'steer']]) {
    assert.equal(DOORS.find((door) => door.id === id)?.area, area, id);
  }
});

test('renderStage: every area asks room:navigate and never writes location.hash', (t) => {
  for (const handle of [false, true]) {
    const left = [];
    const dom = fakeDom(t, { leave: (...args) => left.push(args) });
    if (handle) dom.bus.on('room:navigate', (detail) => { detail.handled = true; });
    dom.area('inbox').click();
    assert.deepEqual(dom.events.at(-1)[1], { from: 'room', to: '#/inbox', via: 'shortcut', area: 'inbox', ...(handle ? { handled: true } : {}) });
    find(dom.stage.root, (n) => n.classes.has('ws-door') && n.attrs['data-area'] === 'acp')[0].click();
    assert.deepEqual([dom.events.at(-1)[1].via, dom.events.at(-1)[1].to], ['door', '#/acp']);
    dom.stage.go(areaById('flow'), 'key');
    assert.deepEqual([dom.events.at(-1)[1].via, dom.events.at(-1)[1].to], ['key', '#/?area=flow']);
    dom.area('help').click();
    dom.area('settings').click();
    assert.deepEqual(dom.events.slice(-2).map(([type, d]) => [type, d.to, d.area]),
      [['room:navigate', '#/?area=help', 'help'], ['room:navigate', '#/?area=settings', 'settings']]);
    assert.ok(!dom.events.some(([type]) => type === 'help:open' || type === 'settings:open'));
    assert.equal(dom.win.location.hash, '', `handled=${handle}`);
    // Only a move Crossing performed steps out of the entrance; an unhandled ask leaves it open.
    assert.deepEqual(left, handle ? [[], [], [], [], []] : [], `handled=${handle}`);
  }
});

test("renderStage: Dot's thread uses gpt's open-thread href", (t) => {
  const dom = fakeDom(t);
  const href = '#/threads/dot';
  dom.bus.emit('scene:update', { snapshot: snap({ gpt: seat('gpt', 'working', { actions: [{ id: 'open-thread', target: { region: 'thread', href } }] }) }) });
  dom.area('dot').click();
  assert.deepEqual(dom.events.at(-1), ['room:navigate', { from: 'room', to: href, via: 'shortcut', area: 'dot' }]);
  assert.equal(dom.win.location.hash, '');
});

test('renderStage: work mode never walks; otherwise one walk timer per moved seat', (t) => {
  const walkTimers = (win) => [...win.timers.values()].filter((timer) => timer.ms >= 600 && timer.ms <= 900);
  const moved = snap({ gpt: seat('gpt', 'working', { group: group('h') }), scout: seat('scout', 'working', { group: group('h') }) });

  const work = fakeDom(t, { mode: 'work' });
  work.bus.emit('scene:update', { snapshot: snap() });
  work.bus.emit('scene:update', { snapshot: moved });
  for (const id of SEATS.map((s) => s.id)) assert.equal(work.fig(id).style.getPropertyValue('--ws-t'), '0ms', id);
  assert.equal(walkTimers(work.win).length, 0);

  const place = fakeDom(t);
  place.bus.emit('scene:update', { snapshot: snap() });
  place.bus.emit('scene:update', { snapshot: moved });
  const ms = parseInt(place.fig('gpt').style.getPropertyValue('--ws-t'), 10);
  assert.ok(ms >= 600 && ms <= 900, String(ms));
  assert.ok(place.fig('gpt').classes.has('is-walking'));
  assert.equal(place.fig('claude').style.getPropertyValue('--ws-t'), '0ms');
  const walking = SEATS.filter((s) => place.fig(s.id).classes.has('is-walking'));
  assert.equal(walkTimers(place.win).length, walking.length);
  // A second snapshot mid-walk replaces the timer instead of adding one.
  place.bus.emit('scene:update', { snapshot: snap() });
  assert.ok(walkTimers(place.win).length <= SEATS.length);
  assert.equal(walkTimers(place.win).length, SEATS.filter((s) => place.fig(s.id).classes.has('is-walking')).length);
});

test('standing figures never cover each other by more than 15%, across random snapshots', async () => {
  const { boxOf, overlapRatio } = await import('../src/ui/wave/stage/layout.js');
  let s = 11;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const acts = ['working', 'waiting', 'discussing', 'blocked', 'failed', 'idle', 'unknown'];
  for (let run = 0; run < 1500; run += 1) {
    const seats = SEATS.map(({ id }) => ({
      id,
      activity: acts[Math.floor(rnd() * acts.length)],
      group: rnd() < 0.5 ? { key: rnd() < 0.5 ? 'task:a' : 'pr:b', kind: 'task', label: 'x' } : null,
      evidence: [],
    }));
    const talkers = SEATS.map(({ id }) => id).filter(() => rnd() < 0.4);
    const layout = computeLayout({
      generatedAt: GENERATED,
      seats,
      discussions: talkers.length >= 2 && rnd() < 0.5 ? [{ threadId: 't', seats: talkers }] : [],
    }, { now: NOW });
    const list = layout.seats;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        if (list[i].station === 'circle' && list[j].station === 'circle') continue;
        const ratio = overlapRatio(boxOf(list[i]), boxOf(list[j]));
        assert.ok(ratio <= 0.15, `run ${run}: ${list[i].id} and ${list[j].id} overlap ${ratio.toFixed(2)}`);
      }
    }
  }
});
