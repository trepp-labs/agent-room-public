import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { formatReplayTime, replayPreview, replayStrip, replayTimeline } from '../src/ui/lane7-replay-strip.js';
import { installDom } from './helpers.js';

const at = '2026-12-05T17:06:01Z';
function event(seq, fields = {}) {
  return {
    seq, run: 'run-1', time: at, kind: 'node.end',
    url: 'http://127.0.0.1:4000/replay?run=run-1', ...fields,
  };
}

test('timeline follows first recorded activity across seats and resolves costs across the run', () => {
  const timeline = replayTimeline([
    event(1, { agent: 'codex', tool: 'read', cost: 0 }),
    event(2, { agent: 'claude', tool: 'search', cost: 1 }),
    event(3, { agent: 'codex', handoff: 'claude-hub', time: '2026-12-05T17:07:00Z' }),
    event(4, { agent: 'claude', tool: 'search', cost: 2 }),
    event(5, { agent: 'codex', tool: 'read', cost: 0 }),
    event(6, { agent: 'codex', tool: 'read', cost: 5, run: 'another-run' }),
    event(7, { agent: 'codex' }),
    event(8, { agent: 'claude', tool: 'check' }),
  ], 'run-1');
  assert.deepEqual(timeline, [
    { agent: 'codex', handoff: 'unknown', tool: 'read', cost: 0, time: at },
    { agent: 'claude', handoff: 'unknown', tool: 'search', cost: 'unknown', time: at },
    { agent: 'codex', handoff: 'claude-hub', tool: 'unknown', cost: 'unknown', time: '2026-12-05T17:07:00Z' },
    { agent: 'claude', handoff: 'unknown', tool: 'check', cost: 'unknown', time: at },
  ]);
  assert.deepEqual(replayTimeline([event(1)], 'run-1'), [
    { agent: 'unknown', handoff: 'unknown', tool: 'unknown', cost: 'unknown', time: at },
  ]);
});

test('timeline previews four steps and keeps the remaining steps available', () => {
  const rows = [1, 2, 3, 4, 5, 6];
  assert.deepEqual(replayPreview([]), { visible: [], extra: 0 });
  assert.deepEqual(replayPreview(rows.slice(0, 4)), { visible: [1, 2, 3, 4], extra: 0 });
  assert.deepEqual(replayPreview(rows), { visible: [1, 2, 3, 4], extra: 2 });
  assert.deepEqual(replayPreview(rows, true), { visible: rows, extra: 2 });
});

test('timestamps use Pacific civil time through both offsets and over midnight', () => {
  assert.equal(formatReplayTime(at), 'Dec 5, 2026, 9:06:01 AM PST');
  assert.equal(formatReplayTime('2026-07-05T06:59:59Z'), 'Jul 4, 2026, 11:59:59 PM PDT');
  assert.equal(formatReplayTime(at, true), 'Dec 5, 9:06:01 AM');
  assert.equal(formatReplayTime('bad'), 'Time unknown');
  assert.equal(formatReplayTime(null), 'Time unknown');
});

function fixture(t, api) {
  const { add } = installDom(t);
  const create = document.createElement;
  const section = add('section');
  const nodes = new Map();
  // The fake DOM does not parse the widget's fixed template.
  for (const [selector, tag] of [
    ['[data-widget-status]', 'p'], ['.replay-track', 'div'], ['input', 'input'],
    ['.replay-position', 'span'], ['.replay-meta span', 'span'], ['time', 'time'],
    ['.replay-description', 'p'], ['.replay-run', 'button'], ['.run-cost-tree', 'ol'], ['a', 'a'],
  ]) {
    const parent = nodes.get('.replay-track') ?? section;
    const node = add(tag, undefined, parent);
    const target = new EventTarget();
    node.addEventListener = target.addEventListener.bind(target);
    node.dispatchEvent = target.dispatchEvent.bind(target);
    nodes.set(selector, node);
  }
  const slider = nodes.get('input');
  Object.defineProperty(slider, 'valueAsNumber', { get() { return Number(this.value); } });
  nodes.get('.replay-track').hidden = true;
  t.mock.method(section, 'querySelector', (selector) => nodes.get(selector));
  t.mock.method(document, 'createElement', (tag) => tag === 'section' ? section : create(tag));
  const strip = replayStrip('gpt/seat', api);
  return { strip, get: (selector) => nodes.get(selector) };
}

test('Retry re-fetches the same endpoint once and an empty response keeps the track hidden', async (t) => {
  const paths = [];
  let finish;
  const { strip, get } = fixture(t, (path) => {
    paths.push(path);
    if (paths.length === 1) return Promise.reject(new Error('offline'));
    return new Promise((resolve) => { finish = resolve; });
  });
  const retry = strip.lastElementChild;
  assert.equal(strip.dataset.state, 'loading');
  assert.equal(retry.hidden, true);
  await settle();
  assert.equal(strip.dataset.state, 'error');
  assert.equal(retry.hidden, false);
  const request = retry.onclick();
  await retry.onclick();
  assert.equal(strip.dataset.state, 'loading');
  assert.equal(retry.getAttribute('aria-disabled'), 'true');
  assert.deepEqual(paths, ['/api/agents/gpt%2Fseat/replay', '/api/agents/gpt%2Fseat/replay']);
  finish({ events: [] });
  await request;
  assert.equal(strip.dataset.state, 'empty');
  assert.equal(retry.hidden, true);
  assert.equal(get('.replay-track').hidden, true);
});

test('Show all and Show fewer update the run and keep untrusted content as text', async (t) => {
  const text = '<img src=x onerror=alert(1)>';
  const events = Array.from({ length: 6 }, (_, i) => event(i + 1, {
    agent: text, tool: `tool ${i}`, url: 'javascript:alert(1)',
  }));
  const { strip, get } = fixture(t, async () => ({ events }));
  await settle();
  assert.equal(strip.dataset.state, 'ok');
  const track = get('.replay-track');
  const tree = get('.run-cost-tree');
  const more = track.querySelector('.replay-more');
  assert.equal(tree.children.length, 4);
  assert.match(tree.textContent, /Cost unknown/);
  assert.ok(tree.textContent.includes(text));
  assert.equal(tree.querySelector('img'), null);
  assert.equal(get('a').hidden, true);
  assert.equal(get('a').getAttribute('href'), null);
  assert.equal(more.textContent, 'Show all 6 steps');
  more.onclick();
  assert.equal(more.getAttribute('aria-expanded'), 'true');
  assert.equal(tree.children.length, 6);
  more.onclick();
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.equal(tree.children.length, 4);
});
