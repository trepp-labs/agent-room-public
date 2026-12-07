import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, HOST } from '../src/server.js';
import { loadRegistry } from '../src/agents/registry.js';
import { closeInbox } from '../src/inbox/inbox.js';
import { inboxItem } from '../src/inbox/item.js';
import { SOURCES } from '../src/inbox/sources/index.js';
import * as mismatch from '../src/inbox/sources/mismatch.js';

const updatedAt = '2026-12-04T23:39:00.000Z';
const at = '2026-12-04T23:40:00.000Z';
const now = Date.parse(at) + 1000;
const seat = { id: 'builder', name: 'Builder' };
const held = { id: 'held', title: 'wire inbox', status: 'claimed', claim: { agent: seat.id }, updatedAt };
const finished = { id: 'finished', title: 'wire filters', status: 'done', agent: seat.id, updatedAt };
const message = (text, fields = {}) => ({ role: 'agent', agent: seat.id, text, at, ...fields });
const chat = (id, ...messages) => ({ id, messages });
const find = (tasks, ...chats) => mismatch.findMismatches({ tasks, chats, agents: [seat], now });

test('status helpers recognize short affirmative and negative updates', () => {
  for (const text of ['Done.', 'I finished the task.', 'Shipped the change.', 'The PR is merged.',
    'Landed.', 'The work is complete.', 'Tests are all green.', '## Done\nThe test passed.']) {
    assert.equal(mismatch.claimsDone(text), true, text);
    assert.equal(mismatch.claimsNotDone(text), false, text);
  }
  for (const text of ['Not done yet.', 'It isn’t finished.', "I haven't shipped it.", 'Still working on it.',
    'I am blocked on CI.', 'I’m still blocked.', 'Tests are failing.', 'Retrying.']) {
    assert.equal(mismatch.claimsDone(text), false, text);
    assert.equal(mismatch.claimsNotDone(text), true, text);
  }
});

test('questions, attributed quotes, and other ambiguous text do not flag either way', () => {
  for (const text of ['Is it done?', 'Not done yet?', 'Blocked?', 'Will finish soon.', 'Almost done.',
    'If it is done, let me know.', 'Scout said "done".', '"Still working," said Scout.',
    "'I’m done,' said Scout.", '> Done\nI saw this from Scout.', '> Blocked', '`Done` is the label.',
    '```text\nDone.\n```', 'Scout wrote “This is my update.\nDone.”', 'Done. Still working.', 'It is not blocked.']) {
    assert.equal(mismatch.claimsDone(text), false, text);
    assert.equal(mismatch.claimsNotDone(text), false, text);
    assert.deepEqual(find([held], chat('one', message(text))), []);
    assert.deepEqual(find([finished], chat('one', message(text))), []);
  }
  assert.deepEqual(find([held], chat('one', message('Not done yet.'))), []);
});

test('uses the latest message by the seat and picks its held task before a finished one', () => {
  const newer = new Date(now).toISOString();
  assert.deepEqual(find([held, { ...finished, updatedAt: at }],
    chat('earlier', message('Still working.', { at: '2026-12-04T23:39:30.000Z' })),
    chat('latest', message('All green.'), message('Still working.', { role: 'user', at: newer }),
      message('Still working.', { agent: 'scout', at: newer }))), [{
    agent: 'builder', taskId: 'held', threadId: 'latest', at, chatSays: 'done', recordSays: 'claimed',
    reason: 'Builder reported the work done at 3:40 PM, but task “wire inbox” is still claimed.',
  }]);
  const older = { ...finished, id: 'older', updatedAt: '2026-12-04T23:38:00.000Z' };
  const [reverse] = find([older, finished], chat('later', message('Still working.')));
  assert.equal(reverse.taskId, finished.id);
  assert.equal(reverse.chatSays, 'not done');
  assert.equal(reverse.recordSays, 'done');
});

test('stale, simultaneous, future, matching, and superseded reports leave no mismatch', () => {
  for (const time of ['2026-12-04T23:38:00.000Z', updatedAt, '2026-12-04T23:41:00.000Z']) {
    assert.deepEqual(find([held], chat('one', message('Done.', { at: time }))), []);
  }
  assert.deepEqual(find([finished], chat('one', message('Done.'))), []);
  assert.deepEqual(find([held], chat('one', message('Done.')), chat('two',
    message('Thanks for asking.', { at: new Date(now).toISOString() }))), []);
  assert.deepEqual(find([{ ...held, claim: { agent: seat.id, leasedUntil: now } }],
    chat('one', message('Done.'))), []);
});

test('finished unassigned work uses the matching holder from the event log', () => {
  const coord = {
    state: { tasks: { [finished.id]: { ...finished, agent: null, claim: null, claimEpoch: 2 } } },
    events: [
      { type: 'task.claimed', task: { id: finished.id, claim: { agent: seat.id, epoch: 1 } } },
      { type: 'task.claimed', task: { id: finished.id, claim: { agent: seat.id, epoch: 2 } } },
    ],
  };
  const ctx = {
    coord, registry: { list: () => [seat] }, now: () => now,
    store: { chats: [chat('one', message('Still working.'))] },
  };
  const [item] = mismatch.collect(ctx);
  assert.equal(item?.id, `mismatch:${seat.id}:${finished.id}`);
  assert.deepEqual(item.detail, { taskId: finished.id, chatSays: 'not done', recordSays: 'done' });
  assert.equal(coord.state.tasks[finished.id].agent, null);
  assert.deepEqual(mismatch.collect({ ...ctx, coord: { state: coord.state } }), []);
  assert.deepEqual(mismatch.collect({ ...ctx, coord: { ...coord, events: coord.events.slice(0, 1) } }), []);
});

test('the mismatch source has no browser UI imports', () => {
  const source = fs.readFileSync(new URL('../src/inbox/sources/mismatch.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /['"](?:\.\.\/)+ui\//);
});

test('registered source compares real coordinator tasks with room chat and emits a speakable item', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-mismatch-'));
  const registry = loadRegistry({ dataDir });
  let coordinatorTime = Date.now() - 1000;
  const server = createServer({ dataDir, registry, coordinatorNow: () => coordinatorTime });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    closeInbox(dataDir);
    fs.rmSync(dataDir, { recursive: true });
  });
  await new Promise((resolve) => server.listen(0, HOST, resolve));
  const post = async (url, body, headers = {}) => {
    const res = await fetch(`http://${HOST}:${server.address().port}${url}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    assert.ok(res.ok, `${url} returned ${res.status}`);
    return res.json();
  };
  const room = await post('/api/chats', { agent: 'gpt', project: { kind: 'new', name: 'Inbox test' } });
  const fakeSecret = `ghp_${'x'.repeat(24)}`;
  const task = await post('/api/coordinator/tasks', { title: `Wire **inbox**\n${fakeSecret}`, grade: 'A', effort: 'medium' });
  const taskPath = `/api/coordinator/tasks/${task.id}`;
  const { token, task: claimed } = await post(`${taskPath}/claim`, { agent: 'gpt' });
  const say = async (text) => {
    const reply = await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'post', arguments: { chatId: room.id, text },
    } }, { accept: 'application/json, text/event-stream', 'x-room-agent': 'gpt' });
    assert.equal(reply.error, undefined);
    assert.equal(reply.result.isError, false);
  };
  const source = SOURCES.find(({ kind }) => kind === 'mismatch');
  const chatsPath = path.join(dataDir, 'chats.json');
  const items = (now = Date.now) => source.collect({
    coord: server.coord, registry, store: { chats: JSON.parse(fs.readFileSync(chatsPath, 'utf8')) },
    now,
  });
  await say(`Done. ${fakeSecret}`);
  const [item] = items();
  assert.deepEqual(item, inboxItem(item));
  assert.equal(item.id, `mismatch:gpt:${task.id}`);
  assert.equal(item.agent, 'gpt');
  assert.equal(item.threadId, room.id);
  assert.equal(item.waiting, false);
  assert.deepEqual(item.actions, ['open', 'skip']);
  assert.deepEqual(item.detail, { taskId: task.id, chatSays: 'done', recordSays: 'claimed' });
  assert.match(item.text, /Wire inbox redacted: possible secret/);
  assert.doesNotMatch(JSON.stringify(item), /ghp_/);
  assert.doesNotMatch(item.text, /[*\[\]\n]/);
  assert.ok(!JSON.stringify(item).includes(token), 'the item omits the lease token');

  const statePath = path.join(dataDir, 'coordinator.json');
  const before = fs.readFileSync(statePath);
  coordinatorTime = Date.parse(claimed.claim.leasedUntil);
  assert.deepEqual(items(() => coordinatorTime), []);
  assert.ok(fs.readFileSync(statePath).equals(before), 'collect does not write an expired lease');

  coordinatorTime = Date.parse(item.at) - 1;
  await post(`${taskPath}/complete`, { token });
  assert.deepEqual(items(), []);
  await say('Still working.');
  const [reverse] = items();
  assert.equal(reverse.id, item.id);
  assert.deepEqual(reverse.detail, { taskId: task.id, chatSays: 'not done', recordSays: 'done' });
});
