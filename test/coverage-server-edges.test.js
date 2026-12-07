import assert from 'node:assert/strict';
import test from 'node:test';
import { parseYaml } from '../src/agents/yaml.js';
import { createTools } from '../src/mcp/tools.js';

test('Agent YAML preserves commas and comments inside quotes and accepts an empty config', () => {
  assert.deepEqual(parseYaml(`# seat options
labels: ["read, write", 'review #2', true, false, ~] # comment
notes:
  - first
  - 'second # note'
`), { labels: ['read, write', 'review #2', true, false, null], notes: ['first', 'second # note'] });
  assert.equal(parseYaml('\r\n# No seats\r\n'), null);
  assert.throws(() => parseYaml('seats:\n  - dot\n - scout'), /could not be read near line 3/);
});

test('MCP post rolls back an unsaved message and only notifies after a successful retry', async (t) => {
  for (const shape of ['room', 'shared', 'solo']) {
    await t.test(shape, async (subtest) => {
      const original = { id: 'old' };
      const chat = { id: 'chat', agent: 'gpt', project: { name: 'Fixture' }, messages: [original], unread: 2 };
      if (shape === 'room') Object.assign(chat, { room: true, seats: ['gpt'] });
      if (shape === 'shared') chat.shared = true;

      const writeError = new Error('fixture write failed');
      let saveError = writeError;
      const store = { chats: [chat], save: () => { if (saveError) throw saveError; } };
      const noteAgentMessage = subtest.mock.fn();
      const enqueue = subtest.mock.fn();
      const tools = createTools({ store, lane: {
        registry: { get: () => ({ kind: 'agent' }), list: () => [] },
        inbox: { enqueue },
        noteAgentMessage,
      } });
      const post = () => tools.call('post', { chatId: chat.id, text: '  review the draft  ' }, { agent: 'gpt' });
      await assert.rejects(post(), (error) => error === writeError);
      assert.deepEqual(chat.messages, [original]);
      assert.equal(chat.unread, 2);
      assert.equal(noteAgentMessage.mock.callCount(), 0);
      assert.equal(enqueue.mock.callCount(), 0);

      saveError = null;
      const { out } = await post();
      assert.equal(chat.messages.length, 2);
      const message = chat.messages.at(-1);
      assert.equal(message.text, 'review the draft');
      assert.equal(out.messageId, message.id);
      assert.deepEqual(out.to, shape === 'solo' ? ['warren'] : []);
      assert.equal(chat.unread, shape === 'room' ? 3 : 2);
      assert.deepEqual(noteAgentMessage.mock.calls[0].arguments, [chat, message]);
      assert.equal(noteAgentMessage.mock.callCount(), 1);
      assert.equal(enqueue.mock.callCount(), 0);
    });
  }
});
