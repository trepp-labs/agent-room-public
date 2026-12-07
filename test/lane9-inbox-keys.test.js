import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canDispatchShortcut, decisionChoice, inboxKey, inboxShortcut } from '../src/ui/keys.js';

test('room shortcuts yield to typing, other dialogs, modifiers, and handled events', () => {
  for (const tag of ['input', 'textarea', 'select', '[role="textbox"]']) {
    const target = { closest: (selector) => selector.split(', ').includes(tag) };
    assert.equal(canDispatchShortcut({ target }), false, tag);
    assert.equal(canDispatchShortcut({ composedPath: () => [target], target: {} }), false, tag);
  }
  assert.equal(canDispatchShortcut({ target: { isContentEditable: true } }), false);
  for (const flag of ['metaKey', 'ctrlKey', 'altKey', 'isComposing', 'defaultPrevented']) {
    assert.equal(canDispatchShortcut({ [flag]: true }), false, flag);
  }
  assert.equal(canDispatchShortcut({ keyCode: 229 }), false);
  assert.equal(canDispatchShortcut({ key: 'j' }, { blockedByDialog: true }), false);
  assert.equal(canDispatchShortcut({ key: '?', shiftKey: true }), true);
  assert.equal(canDispatchShortcut({ key: 'k', metaKey: true, target: { isContentEditable: true } },
    { allowModifiers: true, allowTyping: true }), true);
});

test('inbox keys map to navigation, persistence actions and one-based card options', () => {
  for (const [key, action] of Object.entries({
    j: 'next', k: 'previous', Enter: 'open', o: 'open', e: 'done', u: 'undo', '?': 'help',
  })) assert.equal(inboxKey(key), action);
  assert.equal(inboxKey('j', true), 'next');
  for (const key of ['e', 'u', 'Enter', 'o', '?']) assert.equal(inboxKey(key, true), null);
  assert.equal(decisionChoice('1', ['yes', 'no']), 'yes');
  assert.equal(decisionChoice('2', ['yes', 'no']), 'no');
  assert.equal(decisionChoice('9', [...'abcdefghi']), 'i');
  for (const key of ['0', '3', '9', '10', '1\n', 'x']) assert.equal(decisionChoice(key, ['yes', 'no']), undefined);
});

test('inbox shortcuts require an open inbox and yield to other dialogs and editable fields', () => {
  const context = { inboxOpen: true, focus: 'list' };
  for (const key of ['?', 'j', 'e', 'u', '1']) {
    assert.equal(inboxShortcut({ key }, { ...context, inboxOpen: false }), null);
  }
  assert.deepEqual(inboxShortcut({ key: '?', shiftKey: true }, context), { action: 'help' });
  assert.equal(inboxShortcut({ key: '?' }, { ...context, blockedByDialog: true }), null);
  assert.equal(inboxShortcut({ key: '?', target: { isContentEditable: true } }, context), null);
  assert.equal(inboxShortcut({ key: '?', metaKey: true }, context), null);
});

test('Enter and arrows belong to the list, and numbers answer only open Warren cards in the list or detail', () => {
  const card = { status: 'open', addressedTo: 'warren', options: ['yes', 'no'] };
  const context = { inboxOpen: true, focus: 'list', item: { card } };
  const shortcut = (key, options = {}, event = {}) => inboxShortcut({ key, ...event }, { ...context, ...options });
  assert.deepEqual(shortcut('Enter'), { action: 'open' });
  assert.deepEqual(shortcut('ArrowDown'), { action: 'next' });
  assert.equal(shortcut('Enter', { focus: 'detail' }), null);
  assert.equal(shortcut('ArrowUp', { focus: 'detail' }), null);
  assert.deepEqual(shortcut('o', { focus: 'detail' }), { action: 'open' });
  assert.equal(shortcut('Enter', { item: undefined }), null);
  for (const focus of ['list', 'detail']) {
    assert.deepEqual(shortcut('2', { focus }), { action: 'answer', choice: 'no' });
  }
  assert.equal(shortcut('2', { focus: 'other' }), null);
  assert.equal(shortcut('2', { item: { card: { ...card, status: 'answered' } } }), null);
  assert.equal(shortcut('2', { item: { card: { ...card, addressedTo: 'gpt' } } }), null);
  assert.equal(shortcut('2', { item: {} }), null);
  assert.equal(shortcut('2', {}, { repeat: true }), null);
  assert.equal(shortcut('9'), null);
});
