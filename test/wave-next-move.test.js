import assert from 'node:assert/strict';
import test from 'node:test';
import { rankNextMoves } from '../src/house/next-move.js';

const target = { region: 'threads', href: '#/threads/room-build' };
const evidence = { source: 'coordinator', text: 'A stopped task' };

test('next moves follow the six tiers, oldest first with stable ID ties', () => {
  const inputs = {
    asks: [
      { id: 'late', at: 30, text: 'The newer ask', target },
      { id: 'b', at: 10, text: 'Same minute', target },
      { id: 'a', at: 10, text: 'The first ask', target },
    ],
    problems: [{ id: 'scout', at: 9, name: 'Scout', activity: 'failed', evidence, target }],
    stale: [{ id: 'word:architect', at: 8, name: 'Architect', evidence, target }],
    unread: [{ id: 'room-build', at: 7, label: 'Build', target }],
    boardSetup: { why: 'The Board refused access.', target },
  };
  const moves = rankNextMoves(inputs);
  assert.deepEqual(moves.map(({ id }) => id), [
    'ask:a', 'ask:b', 'ask:late', 'problem:scout', 'stale:word:architect', 'unread:room-build', 'board:connect',
  ]);
  assert.deepEqual(rankNextMoves({ ...inputs, asks: [...inputs.asks].reverse() }), moves);
  assert.equal(moves[0].why, 'Inbox · The first ask');
  assert.equal(moves[3].title, 'Check what failed for Scout');
  assert.equal(moves[6].title, 'Connect the Board');
  assert.equal(moves[6].target, target);
});

test('next-move titles are short plain lines, and an empty room is quiet', () => {
  const [move] = rankNextMoves({ unread: [{ id: 'x', at: 0, label: `Build!\n${'🙂'.repeat(60)}`, target }] });
  assert.ok(move.title.length <= 60);
  assert.equal(move.title.isWellFormed(), true);
  assert.doesNotMatch(move.title, /[!\n]/);
  assert.deepEqual(rankNextMoves(), [{
    id: 'quiet', title: 'Nothing needs you right now.', why: 'Scene · No current item needs your attention.',
    target: { region: 'awareness', action: 'none' }, source: 'scene',
  }]);
});
