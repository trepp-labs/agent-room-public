import assert from 'node:assert/strict';
import { test } from 'node:test';
import { paintRunCost, runCostTree } from '../src/ui/lane7-replay-strip.js';
import { installDom } from './helpers.js';

const run = 'shared/run + work';

test('a run with no figure is a tree that says unknown', (t) => {
  const tree = runCostTree([
    { run, agent: 'codex', handoff: 'unknown', tool: 'unknown', cost: 'unknown' },
    { run, agent: 'unknown', handoff: 'unknown', tool: 'unknown', cost: 'unknown' },
    { run, agent: 'codex', handoff: 'unknown', tool: 'unknown', cost: 'unknown' },
  ], run);
  assert.deepEqual(tree, [{
    agent: 'codex',
    handoffs: [{ handoff: 'unknown', tools: [{ tool: 'unknown', cost: 'unknown' }] }],
  }]);
  const dom = installDom(t);
  const list = dom.add('ol');
  paintRunCost(list, tree);
  assert.match(list.textContent, /Agent · codex/);
  assert.match(list.textContent, /Handoff · unknown/);
  assert.match(list.textContent, /Tool · unknown/);
  assert.match(list.textContent, /Cost unknown/);
  assert.doesNotMatch(list.textContent, /Agent · unknown/);
});

test('a cost figure is shown once and two different figures say unknown', (t) => {
  const tree = runCostTree([
    { run, agent: 'codex', handoff: 'architect', tool: 'read', cost: 0.02 },
    { run, agent: 'codex', handoff: 'unknown', tool: 'unknown', cost: 'unknown' },
    { run, agent: 'codex', handoff: 'architect', tool: 'edit', cost: 1 },
    { run, agent: 'codex', handoff: 'architect', tool: 'edit', cost: 2 },
    { run, agent: 'claude', handoff: 'unknown', tool: 'search', cost: '0.02' },
  ], run);
  assert.deepEqual(tree, [
    {
      agent: 'codex',
      handoffs: [{
        handoff: 'architect',
        tools: [
          { tool: 'read', cost: 0.02 },
          { tool: 'edit', cost: 'unknown' },
        ],
      }],
    },
    {
      agent: 'claude',
      handoffs: [{ handoff: 'unknown', tools: [{ tool: 'search', cost: '0.02' }] }],
    },
  ]);
  const dom = installDom(t);
  const list = dom.add('ol');
  paintRunCost(list, tree);
  assert.match(list.textContent, /Agent · codex/);
  assert.match(list.textContent, /Handoff · architect/);
  assert.match(list.textContent, /Tool · read/);
  assert.match(list.textContent, /Cost 0\.02/);
  assert.match(list.textContent, /Tool · edit/);
  assert.match(list.textContent, /Cost unknown/);
  assert.match(list.textContent, /Agent · claude/);
  assert.match(list.textContent, /Tool · search/);
  assert.equal(list.textContent.includes('budget'), false);
  assert.equal((list.textContent.match(/0\.02/g) ?? []).length, 2);
});
