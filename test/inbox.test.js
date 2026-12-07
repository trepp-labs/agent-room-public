import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeInbox, openInbox } from '../src/inbox/inbox.js';

function dir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-room-inbox-'));
}

function later() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('a message sent while the agent is asleep is delivered on wake and only then', async () => {
  const dataDir = dir();
  const seen = [];
  const inbox = openInbox(dataDir);
  inbox.enqueue({ agentId: 'claude', id: 'm1', text: 'hello' });
  assert.equal(seen.length, 0);
  assert.equal(inbox.get('m1').status, 'pending');

  await inbox.wake('claude', async (message) => {
    seen.push(message);
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, 'm1');
  assert.equal(seen[0].text, 'hello');
  assert.equal(inbox.get('m1').status, 'done');

  await inbox.wake('claude', async () => {
    seen.push('again');
  });
  assert.deepEqual(seen.map((item) => item.id || item), ['m1']);
  closeInbox(dataDir);
});

test('done is written only after the handler finishes', async () => {
  const dataDir = dir();
  const file = path.join(dataDir, 'delivery-queue.json');
  const inbox = openInbox(dataDir, { schedule: () => () => {} });
  inbox.enqueue({ agentId: 'claude', id: 'm1', text: 'hold' });
  assert.throws(() => inbox.ack('claude', 'm1'), /not been delivered/);

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const waking = inbox.wake('claude', () => gate);
  await later();
  assert.equal(inbox.get('m1').status, 'pending');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).messages[0].status, 'pending');
  release();
  await waking;
  assert.equal(inbox.get('m1').status, 'done');

  inbox.sleep('claude');
  inbox.enqueue({ agentId: 'claude', id: 'm2', text: 'nope' });
  await assert.rejects(inbox.wake('claude', async () => {
    throw new Error('not handled');
  }), /not handled/);
  assert.equal(inbox.get('m2').status, 'pending');

  inbox.sleep('claude');
  inbox.enqueue({ agentId: 'claude', id: 'm3', text: 'later' });
  await inbox.wake('claude', async (message) => {
    if (message.id === 'm2' || message.id === 'm3') return { handled: false };
    return undefined;
  });
  assert.equal(inbox.get('m3').status, 'pending');
  inbox.ack('claude', 'm3');
  assert.equal(inbox.get('m3').status, 'done');
  inbox.ack('claude', 'm3');
  closeInbox(dataDir);
});

test('the same message id is stored once and a failed delivery is retried on the next wake', async () => {
  const dataDir = dir();
  const inbox = openInbox(dataDir, { schedule: () => () => {} });
  inbox.enqueue({ agentId: 'claude', id: 'm1', text: 'one' });
  inbox.enqueue({ agentId: 'claude', id: 'm1', text: 'two' });
  assert.equal(inbox.pending('claude').length, 1);
  assert.equal(inbox.get('m1').text, 'one');

  const seen = [];
  await assert.rejects(inbox.wake('claude', async (message) => {
    seen.push(message.id);
    throw new Error('down');
  }));
  inbox.sleep('claude');
  inbox.enqueue({ agentId: 'claude', id: 'm2', text: 'second' });
  assert.deepEqual(seen, ['m1']);

  await inbox.wake('claude', async (message) => {
    seen.push(message.id);
  });
  assert.deepEqual(seen, ['m1', 'm1', 'm2']);
  assert.equal(inbox.pending('claude').length, 0);
  closeInbox(dataDir);
});

test('the queue survives a restart and a handled message is not delivered again', async () => {
  const dataDir = dir();
  const first = openInbox(dataDir);
  first.enqueue({ agentId: 'claude', id: 'm1', text: 'keep' });
  await first.wake('claude', async () => ({ handled: false }));
  closeInbox(dataDir);

  const second = openInbox(dataDir);
  assert.equal(second.get('m1').status, 'pending');
  const seen = [];
  await second.wake('claude', async (message) => {
    seen.push(message.text);
  });
  assert.deepEqual(seen, ['keep']);
  closeInbox(dataDir);

  const third = openInbox(dataDir);
  await third.wake('claude', async () => {
    seen.push('nope');
  });
  assert.deepEqual(seen, ['keep']);
  closeInbox(dataDir);
});

test('a sleeping agent does not poll, and a failed wake backs off', async () => {
  const dataDir = dir();
  const scheduled = [];
  const inbox = openInbox(dataDir, {
    schedule(fn, ms) {
      const entry = { fn, ms, cancelled: false };
      scheduled.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  });
  inbox.enqueue({ agentId: 'claude', id: 'm1', text: 'quiet' });
  assert.equal(scheduled.length, 0);

  await assert.rejects(inbox.wake('claude', async () => {
    throw new Error('down');
  }));
  assert.equal(scheduled[0].ms, 1000);
  await scheduled[0].fn();
  assert.equal(scheduled[1].ms, 2000);
  inbox.sleep('claude');
  assert.equal(scheduled[1].cancelled, true);
  const seen = [];
  await scheduled[1].fn();
  await inbox.wake('claude', async (message) => {
    seen.push(message.id);
  });
  assert.deepEqual(seen, ['m1']);
  assert.equal(scheduled.length, 2);
  closeInbox(dataDir);
});

test('secrets are redacted before they are stored', async () => {
  const dataDir = dir();
  const inbox = openInbox(dataDir);
  const token = `ghp_${'a'.repeat(24)}`;
  inbox.enqueue({ agentId: 'claude', id: 'm1', text: `see ${token} please` });
  const raw = fs.readFileSync(path.join(dataDir, 'delivery-queue.json'), 'utf8');
  assert.equal(raw.includes(token), false);
  assert.equal(raw.includes('BEGIN'), false);
  assert.match(inbox.get('m1').text, /\[redacted: possible secret\]/);
  closeInbox(dataDir);
});

test('a running Dot turn does not block Claude delivery', async (t) => {
  const dataDir = dir();
  const inbox = openInbox(dataDir);
  t.after(() => {
    closeInbox(dataDir);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  inbox.enqueue({ agentId: 'gpt', id: 'dot', text: 'hold' });
  inbox.enqueue({ agentId: 'claude', id: 'hub', text: 'deliver' });
  const dot = inbox.wake('gpt', () => pending);
  const hub = inbox.wake('claude', () => {});
  try {
    await later();
    assert.equal(inbox.get('hub').status, 'done');
    assert.equal(inbox.get('dot').status, 'pending');
  } finally {
    release();
    await Promise.all([dot, hub]);
  }
});
