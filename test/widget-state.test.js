import test from 'node:test';
import assert from 'node:assert/strict';
import { describeState, formatAge } from '../src/ui/widget-state.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const ago = (ms) => new Date(NOW - ms).toISOString();

test('widget state: loading is busy, ok and empty pass through while fresh', () => {
  assert.deepEqual(describeState({ state: 'loading' }, NOW),
    { state: 'loading', busy: true, message: 'Loading…', age: '' });
  assert.deepEqual(describeState({ state: 'ok', updatedAt: ago(1_000), intervalMs: 10_000 }, NOW),
    { state: 'ok', busy: false, message: '', age: '' });
  assert.deepEqual(describeState({ state: 'empty', message: 'All clear', updatedAt: ago(5_000), intervalMs: 10_000 }, NOW),
    { state: 'empty', busy: false, message: 'All clear', age: '' });
});

test('widget state: stale threshold is exactly 2x the poll interval', () => {
  const at = (ms) => describeState({ state: 'ok', updatedAt: ago(ms), intervalMs: 30_000 }, NOW).state;
  assert.equal(at(60_000), 'ok');
  assert.equal(at(60_001), 'stale');
  // No interval (one-shot widgets) never ages into stale on its own.
  assert.equal(describeState({ state: 'ok', updatedAt: ago(3_600_000) }, NOW).state, 'ok');
});

test('widget state: stale data shows its age and drops an all-clear message', () => {
  const view = describeState({ state: 'empty', message: 'All clear', updatedAt: ago(3 * 60_000), intervalMs: 10_000 }, NOW);
  assert.equal(view.state, 'stale');
  assert.doesNotMatch(view.message, /all clear/i);
  assert.equal(view.age, 'updated 3 min ago');
  // A caller that already knows the data is stale keeps its own message.
  assert.deepEqual(describeState({ state: 'stale', message: 'Board data stale', updatedAt: ago(130_000) }, NOW),
    { state: 'stale', busy: false, message: 'Board data stale', age: 'updated 2 min ago' });
});

test('widget state: error never reads as zero or all clear, with or without old data', () => {
  for (const opts of [{ state: 'error' }, { state: 'error', message: '' }, { state: 'bogus' }]) {
    const view = describeState(opts, NOW);
    assert.equal(view.state, 'error');
    assert.ok(view.message.length > 0);
    assert.doesNotMatch(`${view.message} ${view.age}`, /\b0\b|^(all clear|ok)\b/i);
    assert.equal(view.age, 'no data yet');
  }
  const old = describeState({ state: 'error', message: 'Board unreachable', updatedAt: ago(90 * 60_000), intervalMs: 10_000 }, NOW);
  assert.deepEqual(old, { state: 'error', busy: false, message: 'Board unreachable', age: 'last data 1 h ago' });
});

test('widget state: age text', () => {
  assert.equal(formatAge(0), 'just now');
  assert.equal(formatAge(-5_000), 'just now');
  assert.equal(formatAge(42_000), '42 s ago');
  assert.equal(formatAge(3 * 60_000 + 59_000), '3 min ago');
  assert.equal(formatAge(5 * 3_600_000), '5 h ago');
  assert.equal(formatAge(3 * 86_400_000), '3 days ago');
});

// Just enough DOM for setWidgetState: elements with attributes, children and a [data-widget-status] lookup.
class FakeEl {
  constructor(tag) { this.tag = tag; this.attrs = new Map(); this.children = []; this.dataset = {}; this.hidden = false; this.textContent = ''; this.isConnected = true; }
  get className() { return this.attrs.get('class') ?? ''; }
  set className(v) { this.attrs.set('class', v); }
  get classList() { return { add: (c) => this.attrs.set('class', `${this.className} ${c}`.trim()) }; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  append(...kids) { this.children.push(...kids); }
  replaceChildren(...kids) { this.children = kids; }
  querySelector(sel) {
    for (const kid of this.children) {
      if (typeof kid === 'string') continue;
      const hit = (sel === '[data-widget-status]' && kid.hasAttribute('data-widget-status'))
        || (sel === '.widget-status-msg' && kid.className === 'widget-status-msg') || sel === kid.tag;
      if (hit) return kid;
      const deep = kid.querySelector(sel);
      if (deep) return deep;
    }
    return null;
  }
}

test('setWidgetState: sets data-state, aria-busy and a status line whose age is not live', async (t) => {
  globalThis.document = { createElement: (tag) => new FakeEl(tag) };
  t.after(() => { delete globalThis.document; });
  const { setWidgetState: set } = await import('../src/ui/widget-state.js');
  const el = new FakeEl('section');
  set(el, { state: 'loading' });
  assert.equal(el.dataset.state, 'loading');
  assert.equal(el.getAttribute('aria-busy'), 'true');
  const line = el.querySelector('[data-widget-status]');
  assert.equal(line.getAttribute('role'), 'status');
  assert.equal(line.querySelector('time').getAttribute('aria-live'), 'off');

  set(el, { state: 'ok', updatedAt: new Date().toISOString(), intervalMs: 10_000 });
  assert.equal(el.getAttribute('aria-busy'), 'false');
  assert.equal(line.hidden, true, 'fresh ok data needs no status line');
  assert.equal(el.querySelector('[data-widget-status]'), line, 'the same line is reused');

  set(el, { state: 'ok', updatedAt: new Date(Date.now() - 25_000).toISOString(), intervalMs: 10_000 });
  assert.equal(el.dataset.state, 'stale');
  assert.equal(line.hidden, false);
  assert.match(line.querySelector('time').textContent, /^updated \d+ s ago$/);
  el.isConnected = false; // let the shared ticker drop it
});
