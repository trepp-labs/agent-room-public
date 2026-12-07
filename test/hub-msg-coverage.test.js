import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import {
  assertUniqueJson, loadSigningKey, parseHubFence, signHubMsg, verifyHubMsg,
} from '../src/transports/hub-msg.js';

test('Hub reads a single CRLF message fence and rejects an unfinished fence', () => {
  assert.deepEqual(parseHubFence('Context\r\n```hub-msg \r\n{\r\n  "body":"hi"\r\n}\r\n``` \r\nTail'), {
    jsonText: '{\n  "body":"hi"\n}',
  });
  assert.deepEqual(parseHubFence('```hub-msg\n{}'), { error: 'expected one hub-msg block' });
});

test('Hub JSON accepts nested sequences and escaped strings and rejects malformed JSON', () => {
  const valid = String.raw`{"body":["one\u0020line","one\tcolumn",{},[],true,false,null,-4.2e-3]}`;
  assert.doesNotThrow(() => assertUniqueJson(valid));
  for (const value of [String.raw`"\uWXYZ"`, String.raw`"\q"`, '"unfinished', '[true false]', '{"a":1 "b":2}', '{} []']) {
    assert.throws(() => assertUniqueJson(value), /invalid message schema/, value);
  }
});

test('Hub signing requires a configured key and validates signed control messages', () => {
  assert.throws(() => loadSigningKey(), /signing key is not configured/);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keys = { sender: publicKey };
  const verifyClaim = (fields, context = { issue: 7 }) => verifyHubMsg(signHubMsg({
    v: 1, thread: 7, seq: 1, from: 'sender', to: 'sender',
    kind: 'claim', body: 'working on it', sent: '2026-12-04T12:00:00+00:00', ...fields,
  }, privateKey).json, keys, context);

  assert.equal(verifyClaim({ seq: Number.MAX_SAFE_INTEGER }).class, 'control');
  assert.deepEqual(verifyClaim({ seq: Number.MAX_SAFE_INTEGER + 1 }), {
    ok: false, reason: 'invalid sequence, kind or sent time',
  });
  assert.deepEqual(verifyClaim({ thread: 'new' }, { opener: true }), {
    ok: false, reason: 'invalid control message routing',
  });
  assert.deepEqual(verifyClaim({ kind: 'release' }), {
    ok: false, reason: 'expected an empty control message body',
  });
  assert.deepEqual(verifyClaim({ kind: 'ack', body: '' }, { issue: 7, lastEditedAt: '2026-12-04T12:01:00Z' }), {
    ok: false, reason: 'edited message',
  });
});
