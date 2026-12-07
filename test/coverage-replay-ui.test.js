import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { replayStrip } from '../src/ui/lane7-replay-strip.js';
import { installDom } from './helpers.js';

function replayFixture(t, api) {
  installDom(t);
  // installDom does not parse innerHTML. Supply the parts of the replay template used by the widget.
  const create = document.createElement;
  const section = create('section');
  const nodes = new Map();
  for (const [selector, tag] of [
    ['[data-widget-status]', 'p'], ['.replay-track', 'div'], ['input', 'input'],
    ['.replay-position', 'span'], ['.replay-meta span', 'span'], ['time', 'time'],
    ['.replay-description', 'p'], ['.replay-run', 'button'], ['.run-cost-tree', 'ol'], ['a', 'a'],
  ]) {
    const el = create(tag);
    const events = new EventTarget();
    el.addEventListener = events.addEventListener.bind(events);
    el.dispatchEvent = events.dispatchEvent.bind(events);
    nodes.set(selector, el);
  }
  nodes.get('.replay-track').hidden = true;
  Object.defineProperty(nodes.get('input'), 'valueAsNumber', { get() { return Number(this.value); } });
  t.mock.method(section, 'querySelector', (selector) => nodes.get(selector));
  t.mock.method(document, 'createElement', (tag) => tag === 'section' ? section : create(tag));
  const strip = replayStrip('a/b', api);
  return { strip, get: (selector) => nodes.get(selector) };
}

test('Replay opens on the newest event, preserves a collapsed run, and reopens on a different run', async (t) => {
  const makeEvent = (seq, run, fields = {}) => ({
    seq, run, repo: 'trepp-labs/agent-room', time: '2026-12-04T12:00:00Z',
    kind: 'node.end', url: `https://board.test/replay?run=${run}`, ...fields,
  });
  const { strip, get } = replayFixture(t, async (path) => {
    assert.equal(path, '/api/agents/a%2Fb/replay');
    return { events: [
      makeEvent(1, 'older'),
      makeEvent(2, 'current', { agent: 'Dot', handoff: 'review', tool: 'read', cost: 2 }),
      makeEvent(3, 'current', { pr: 166, result: 'done' }),
    ] };
  });
  assert.equal(strip.dataset.state, 'loading');
  await settle();
  const slider = get('input');
  const tree = get('.run-cost-tree');
  const run = get('.replay-run');
  assert.equal(strip.dataset.state, 'ok');
  assert.equal(get('.replay-track').hidden, false);
  assert.equal(slider.disabled, false);
  assert.equal(slider.valueAsNumber, 2);
  assert.equal(get('.replay-position').textContent, '3 / 3');
  assert.equal(run.textContent, 'trepp-labs/agent-room #166 · current');
  assert.equal(get('a').getAttribute('href'), 'https://board.test/replay?run=current');
  assert.match(slider.getAttribute('aria-valuetext'), /^Event 3 of 3, node.end · done,/);
  assert.equal(tree.querySelectorAll('li').length, 4);
  assert.equal(tree.querySelectorAll('li').at(-1).textContent, 'Cost 2');

  run.dispatchEvent(new Event('click'));
  assert.equal(tree.hidden, true);
  assert.equal(run.getAttribute('aria-expanded'), 'false');
  slider.value = 1;
  slider.dispatchEvent(new Event('input'));
  assert.equal(tree.hidden, true);
  slider.value = 0;
  slider.dispatchEvent(new Event('input'));
  assert.equal(tree.hidden, false);
  assert.equal(run.getAttribute('aria-expanded'), 'true');
  assert.equal(run.getAttribute('aria-label'), 'Open run older');
  assert.equal(get('.replay-meta span').textContent, 'Sequence 1');
  assert.equal(tree.querySelectorAll('li').at(-1).textContent, 'Cost unknown');
});

test('Replay leaves its track hidden on an empty response or a failed Board read', async (t) => {
  for (const [state, api, message] of [
    ['empty', async () => ({ events: [] }), 'No run activity recorded for this agent.'],
    ['error', async () => { throw new Error('offline'); }, 'Board unreachable'],
  ]) {
    await t.test(state, async (subtest) => {
      const { strip, get } = replayFixture(subtest, api);
      await settle();
      assert.equal(strip.dataset.state, state);
      assert.equal(get('.replay-track').hidden, true);
      assert.equal(get('[data-widget-status]').querySelector('.widget-status-msg').textContent, message);
    });
  }
});
