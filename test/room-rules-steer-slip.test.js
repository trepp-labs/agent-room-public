import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadRegistry } from '../src/agents/registry.js';
import { ROOM_RULES_BLOCK } from '../src/agents/room-rules.js';

test('seat prompts explain which step to slip and what would unblock it', () => {
  const registry = loadRegistry();
  const originalSlipRule = '- If a step needs Warren (a login, a key, a payment, a decision), slip it: say why in one line, mark the task blocked, and move on to other work.';
  assert.ok(ROOM_RULES_BLOCK.split('\n').includes(originalSlipRule));
  assert.match(ROOM_RULES_BLOCK, /^- When you slip, include step\b.*\band unblock\b/m);

  for (const seat of registry.list()) {
    if (seat.kind === 'guest') continue;
    assert.ok(registry.systemPrompt(seat.id).includes(ROOM_RULES_BLOCK), seat.id);
  }
});
